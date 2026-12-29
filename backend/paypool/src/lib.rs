//! Daily Paint Pay vault. No dependencies.
//!
//! A vault is an account owned by this program holding the payout budget. Its
//! 96 bytes of data name two keys:
//!   - the owner (a cold wallet): may withdraw and reconfigure, never limited;
//!   - the operator (the daily payout job's hot key): may pay anyone, but never
//!     more than `daily_cap` lamports per UTC day, by the chain's own clock.
//! If the operator key leaks, at most two caps can leave before the next UTC day
//! (one just before midnight, one just after), then one cap per day until the
//! owner runs Configure. The day comes from the chain clock, which can differ
//! from wall-clock UTC by minutes.
//!
//! Data layout (little-endian):
//!   0..8   magic "PIETPAY1"
//!   8..40  owner
//!   40..72 operator
//!   72..80 daily_cap (lamports)
//!   80..88 day (unix_timestamp / 86400 of the last payment)
//!   88..96 spent (lamports paid on `day`)
//!
//! Instructions (first byte is the tag):
//!   0 Init       [0, owner, operator, cap u64]   [vault (w, s)]  vault must be fresh (all-zero data)
//!                                                 and sign, so only its creator can initialise it
//!   1 Pay        [1, amount u64 × n]              [vault (w), operator (s), recipient (w) × n]
//!                                                 return: day u64, spent u64
//!   2 Withdraw   [2, amount u64]                  [vault (w), owner (s), destination (w)]
//!                                                 the destination may be the owner itself
//!   3 Configure  [3, operator, cap u64]           [vault (w), owner (s)]
//!   4 SetOwner   [4, new_owner]                   [vault (w), owner (s)]
//! Keys of all zeros are refused everywhere: they would lock the vault.
#![cfg_attr(target_os = "solana", no_std)]

#[cfg(target_os = "solana")]
mod sys;

pub const MAGIC: [u8; 8] = *b"PIETPAY1";
pub const DATA_LEN: usize = 96;
pub const MAX_RECIPIENTS: usize = 24;
pub const SECONDS_PER_DAY: i64 = 86_400;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u64)]
pub enum Fault {
    UnknownInstruction = 1,
    InvalidInstructionLength = 2,
    /// Wrong number of accounts, a duplicate, or a missing writable flag.
    InvalidAccounts = 3,
    /// Not owned by this program, wrong size, or not initialised.
    InvalidVault = 4,
    AlreadyInitialised = 5,
    /// The signer is not the vault's operator (Pay) or owner (Withdraw, Configure).
    Unauthorised = 6,
    /// This payment would take today's total above the daily cap.
    OverDailyCap = 7,
    /// The vault cannot pay this and stay rent-exempt.
    InsufficientFunds = 8,
    Overflow = 9,
    ClockUnavailable = 10,
    RentUnavailable = 11,
    ZeroCap = 12,
    ClockWentBackwards = 13,
    /// A key of all zeros, which nobody can sign for.
    ZeroKey = 14,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct State {
    pub owner: [u8; 32],
    pub operator: [u8; 32],
    pub cap: u64,
    pub day: u64,
    pub spent: u64,
}

fn u64_at(d: &[u8], at: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[at..at + 8]);
    u64::from_le_bytes(b)
}
fn key_at(d: &[u8], at: usize) -> [u8; 32] {
    let mut k = [0u8; 32];
    k.copy_from_slice(&d[at..at + 32]);
    k
}

impl State {
    pub fn read(d: &[u8]) -> Result<State, Fault> {
        if d.len() != DATA_LEN || d[0..8] != MAGIC {
            return Err(Fault::InvalidVault);
        }
        Ok(State { owner: key_at(d, 8), operator: key_at(d, 40), cap: u64_at(d, 72), day: u64_at(d, 80), spent: u64_at(d, 88) })
    }
    pub fn write(&self, d: &mut [u8]) {
        d[0..8].copy_from_slice(&MAGIC);
        d[8..40].copy_from_slice(&self.owner);
        d[40..72].copy_from_slice(&self.operator);
        d[72..80].copy_from_slice(&self.cap.to_le_bytes());
        d[80..88].copy_from_slice(&self.day.to_le_bytes());
        d[88..96].copy_from_slice(&self.spent.to_le_bytes());
    }
}

/// UTC day number from the chain clock.
pub fn day_of(unix_timestamp: i64) -> u64 {
    if unix_timestamp <= 0 { 0 } else { (unix_timestamp / SECONDS_PER_DAY) as u64 }
}

/// Admits a payment of `total` on `today`. Returns (day, spent) to store.
/// A new day resets the running total; the cap applies to the whole day.
pub fn admit(state: &State, today: u64, total: u64) -> Result<(u64, u64), Fault> {
    if today < state.day {
        return Err(Fault::ClockWentBackwards);
    }
    let spent = if today == state.day { state.spent } else { 0 };
    let after = spent.checked_add(total).ok_or(Fault::Overflow)?;
    if after > state.cap {
        return Err(Fault::OverDailyCap);
    }
    Ok((today, after))
}

/// Lamports the vault can pay out and stay rent-exempt.
pub fn available(balance: u64, reserve: u64) -> u64 {
    balance.saturating_sub(reserve)
}

/// A usable key: not all zeros.
pub fn key_ok(k: &[u8; 32]) -> bool {
    k.iter().any(|b| *b != 0)
}

/// Rent-exempt minimum, same formula as the runtime's Rent::minimum_balance.
pub fn rent_minimum(lamports_per_byte_year: u64, exemption_threshold: f64, data_len: u64) -> u64 {
    const ACCOUNT_STORAGE_OVERHEAD: u64 = 128;
    (((ACCOUNT_STORAGE_OVERHEAD + data_len) * lamports_per_byte_year) as f64 * exemption_threshold) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn st(cap: u64, day: u64, spent: u64) -> State {
        State { owner: [1; 32], operator: [2; 32], cap, day, spent }
    }

    #[test]
    fn cap_holds_within_a_day() {
        let s = st(100, 20_000, 60);
        assert_eq!(admit(&s, 20_000, 40), Ok((20_000, 100)));
        assert_eq!(admit(&s, 20_000, 41), Err(Fault::OverDailyCap));
    }

    #[test]
    fn a_new_day_resets_the_total() {
        let s = st(100, 20_000, 100);
        assert_eq!(admit(&s, 20_000, 1), Err(Fault::OverDailyCap));
        assert_eq!(admit(&s, 20_001, 100), Ok((20_001, 100)));
        assert_eq!(admit(&s, 20_001, 101), Err(Fault::OverDailyCap));
        assert_eq!(admit(&s, 19_999, 1), Err(Fault::ClockWentBackwards));
    }

    #[test]
    fn overflow_is_refused() {
        let s = st(u64::MAX, 5, u64::MAX - 1);
        assert_eq!(admit(&s, 5, 2), Err(Fault::Overflow));
    }

    #[test]
    fn days_follow_utc_midnight() {
        assert_eq!(day_of(1_797_897_599), 20_808); // 2026-12-21 23:59:59Z
        assert_eq!(day_of(1_797_897_600), 20_809); // 2026-12-22 00:00:00Z
        assert_eq!(day_of(-5), 0);
    }

    #[test]
    fn state_round_trips_and_checks_magic() {
        let s = st(7, 8, 9);
        let mut d = [0u8; DATA_LEN];
        s.write(&mut d);
        assert_eq!(State::read(&d), Ok(s));
        d[0] = b'X';
        assert_eq!(State::read(&d), Err(Fault::InvalidVault));
        assert_eq!(State::read(&[0u8; 95]), Err(Fault::InvalidVault));
    }

    #[test]
    fn two_caps_across_midnight_then_one_per_day() {
        let s = st(100, 20_000, 0);
        let (day, spent) = admit(&s, 20_000, 100).unwrap();
        let s = State { day, spent, ..s };
        assert_eq!(admit(&s, 20_000, 1), Err(Fault::OverDailyCap));
        let (day, spent) = admit(&s, 20_001, 100).unwrap();
        let s = State { day, spent, ..s };
        assert_eq!(admit(&s, 20_001, 1), Err(Fault::OverDailyCap));
    }

    #[test]
    fn zero_keys_are_unusable() {
        assert!(!key_ok(&[0; 32]));
        let mut k = [0u8; 32];
        k[31] = 1;
        assert!(key_ok(&k));
    }

    #[test]
    fn rent_reserve_matches_runtime() {
        assert_eq!(rent_minimum(3480, 2.0, 96), 1_559_040);
        assert_eq!(available(1_559_040, 1_559_040), 0);
        assert_eq!(available(10, 20), 0);
    }
}

#[cfg(target_os = "solana")]
mod entry {
    use super::sys::{abort, sol_get_sysvar, sol_set_return_data, CLOCK_SYSVAR_ID, RENT_SYSVAR_ID};
    use super::*;

    const NON_DUP_MARKER: u8 = u8::MAX;
    const MAX_PERMITTED_DATA_INCREASE: usize = 10 * 1024;
    const MAX_ACCOUNTS: usize = MAX_RECIPIENTS + 2;

    /// View into one serialized account (aligned loader ABI).
    struct Account {
        dup: bool,
        /// For a duplicate: the index of the account it repeats.
        dup_of: usize,
        is_signer: bool,
        is_writable: bool,
        key: *const [u8; 32],
        owner: *const [u8; 32],
        lamports: *mut u64,
        data: *mut u8,
        data_len: u64,
    }

    unsafe fn rd_u64(p: *const u8) -> u64 {
        core::ptr::read_unaligned(p as *const u64)
    }

    #[no_mangle]
    pub unsafe extern "C" fn entrypoint(input: *mut u8) -> u64 {
        match run(input) {
            Ok(()) => 0,
            Err(f) => f as u64,
        }
    }

    unsafe fn rent_reserve() -> Result<u64, Fault> {
        let mut rent = [0u8; 17];
        if sol_get_sysvar(RENT_SYSVAR_ID.as_ptr(), rent.as_mut_ptr(), 0, 17) != 0 {
            return Err(Fault::RentUnavailable);
        }
        let per_byte_year = u64::from_le_bytes(rent[0..8].try_into().unwrap_or([0; 8]));
        let threshold = f64::from_le_bytes(rent[8..16].try_into().unwrap_or([0; 8]));
        Ok(rent_minimum(per_byte_year, threshold, DATA_LEN as u64))
    }

    unsafe fn today() -> Result<u64, Fault> {
        // Clock: slot u64, epoch_start_timestamp i64, epoch u64, leader_schedule_epoch u64, unix_timestamp i64.
        let mut ts = [0u8; 8];
        if sol_get_sysvar(CLOCK_SYSVAR_ID.as_ptr(), ts.as_mut_ptr(), 32, 8) != 0 {
            return Err(Fault::ClockUnavailable);
        }
        Ok(day_of(i64::from_le_bytes(ts)))
    }

    unsafe fn vault_state(vault: &Account, program_id: &[u8; 32]) -> Result<State, Fault> {
        if vault.dup || !vault.is_writable || &*vault.owner != program_id || vault.data_len != DATA_LEN as u64 {
            return Err(Fault::InvalidVault);
        }
        State::read(core::slice::from_raw_parts(vault.data, DATA_LEN))
    }

    unsafe fn run(input: *mut u8) -> Result<(), Fault> {
        let count = rd_u64(input) as usize;
        let mut p = input.add(8);
        if count > MAX_ACCOUNTS {
            return Err(Fault::InvalidAccounts);
        }
        let mut accounts: [Account; MAX_ACCOUNTS] = core::array::from_fn(|_| Account {
            dup: false,
            dup_of: 0,
            is_signer: false,
            is_writable: false,
            key: core::ptr::null(),
            owner: core::ptr::null(),
            lamports: core::ptr::null_mut(),
            data: core::ptr::null_mut(),
            data_len: 0,
        });
        for acct in accounts.iter_mut().take(count) {
            if *p != NON_DUP_MARKER {
                acct.dup = true;
                acct.dup_of = *p as usize;
                p = p.add(8);
                continue;
            }
            acct.is_signer = *p.add(1) != 0;
            acct.is_writable = *p.add(2) != 0;
            acct.key = p.add(8) as *const [u8; 32];
            acct.owner = p.add(40) as *const [u8; 32];
            acct.lamports = p.add(72) as *mut u64;
            acct.data_len = rd_u64(p.add(80));
            acct.data = p.add(88);
            p = p.add(88 + acct.data_len as usize + MAX_PERMITTED_DATA_INCREASE);
            p = p.add((p as usize).wrapping_neg() & 7); // align to 8
            p = p.add(8); // rent epoch
        }
        let data_len = rd_u64(p) as usize;
        let data = core::slice::from_raw_parts(p.add(8), data_len);
        let program_id = &*(p.add(8 + data_len) as *const [u8; 32]);

        match data.first() {
            Some(0) => {
                if data.len() != 1 + 32 + 32 + 8 {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != 1 {
                    return Err(Fault::InvalidAccounts);
                }
                let vault = &accounts[0];
                if vault.dup || !vault.is_writable || &*vault.owner != program_id || vault.data_len != DATA_LEN as u64 {
                    return Err(Fault::InvalidVault);
                }
                if !vault.is_signer {
                    return Err(Fault::Unauthorised);
                }
                let d = core::slice::from_raw_parts_mut(vault.data, DATA_LEN);
                if d.iter().any(|b| *b != 0) {
                    return Err(Fault::AlreadyInitialised);
                }
                let cap = u64_at(data, 65);
                if cap == 0 {
                    return Err(Fault::ZeroCap);
                }
                let (owner, operator) = (key_at(data, 1), key_at(data, 33));
                if !key_ok(&owner) || !key_ok(&operator) {
                    return Err(Fault::ZeroKey);
                }
                State { owner, operator, cap, day: 0, spent: 0 }.write(d);
                Ok(())
            }
            Some(1) => {
                let n = (data.len().saturating_sub(1)) / 8;
                if data.len() < 9 || (data.len() - 1) % 8 != 0 || n > MAX_RECIPIENTS {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != n + 2 {
                    return Err(Fault::InvalidAccounts);
                }
                let mut state = vault_state(&accounts[0], program_id)?;
                let operator = &accounts[1];
                if operator.dup || !operator.is_signer || *operator.key != state.operator {
                    return Err(Fault::Unauthorised);
                }
                if accounts[2..count].iter().any(|r| r.dup || !r.is_writable) {
                    return Err(Fault::InvalidAccounts);
                }
                let mut total: u64 = 0;
                for i in 0..n {
                    total = total.checked_add(u64_at(data, 1 + i * 8)).ok_or(Fault::Overflow)?;
                }
                let (day, spent) = admit(&state, today()?, total)?;
                let vault = &accounts[0];
                if total > available(*vault.lamports, rent_reserve()?) {
                    return Err(Fault::InsufficientFunds);
                }
                *vault.lamports -= total;
                for (i, r) in accounts[2..count].iter().enumerate() {
                    *r.lamports = (*r.lamports).checked_add(u64_at(data, 1 + i * 8)).ok_or(Fault::Overflow)?;
                }
                state.day = day;
                state.spent = spent;
                state.write(core::slice::from_raw_parts_mut(vault.data, DATA_LEN));
                let mut ret = [0u8; 16];
                ret[..8].copy_from_slice(&day.to_le_bytes());
                ret[8..].copy_from_slice(&spent.to_le_bytes());
                sol_set_return_data(ret.as_ptr(), 16);
                Ok(())
            }
            Some(2) => {
                if data.len() != 9 {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != 3 {
                    return Err(Fault::InvalidAccounts);
                }
                let state = vault_state(&accounts[0], program_id)?;
                let owner = &accounts[1];
                if owner.dup || !owner.is_signer || *owner.key != state.owner {
                    return Err(Fault::Unauthorised);
                }
                // The destination may be the owner's own wallet (passed as a duplicate of account 1).
                let dest = if accounts[2].dup && accounts[2].dup_of == 1 { &accounts[1] } else { &accounts[2] };
                if dest.dup || !dest.is_writable {
                    return Err(Fault::InvalidAccounts);
                }
                let amount = u64_at(data, 1);
                let vault = &accounts[0];
                if amount > available(*vault.lamports, rent_reserve()?) {
                    return Err(Fault::InsufficientFunds);
                }
                *vault.lamports -= amount;
                *dest.lamports = (*dest.lamports).checked_add(amount).ok_or(Fault::Overflow)?;
                Ok(())
            }
            Some(3) => {
                if data.len() != 1 + 32 + 8 {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != 2 {
                    return Err(Fault::InvalidAccounts);
                }
                let mut state = vault_state(&accounts[0], program_id)?;
                let owner = &accounts[1];
                if owner.dup || !owner.is_signer || *owner.key != state.owner {
                    return Err(Fault::Unauthorised);
                }
                let cap = u64_at(data, 33);
                if cap == 0 {
                    return Err(Fault::ZeroCap);
                }
                let operator = key_at(data, 1);
                if !key_ok(&operator) {
                    return Err(Fault::ZeroKey);
                }
                state.operator = operator;
                state.cap = cap;
                state.write(core::slice::from_raw_parts_mut(accounts[0].data, DATA_LEN));
                Ok(())
            }
            Some(4) => {
                if data.len() != 1 + 32 {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != 2 {
                    return Err(Fault::InvalidAccounts);
                }
                let mut state = vault_state(&accounts[0], program_id)?;
                let owner = &accounts[1];
                if owner.dup || !owner.is_signer || *owner.key != state.owner {
                    return Err(Fault::Unauthorised);
                }
                let new_owner = key_at(data, 1);
                if !key_ok(&new_owner) {
                    return Err(Fault::ZeroKey);
                }
                state.owner = new_owner;
                state.write(core::slice::from_raw_parts_mut(accounts[0].data, DATA_LEN));
                Ok(())
            }
            _ => Err(Fault::UnknownInstruction),
        }
    }

    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo) -> ! {
        unsafe { abort() }
    }
}
