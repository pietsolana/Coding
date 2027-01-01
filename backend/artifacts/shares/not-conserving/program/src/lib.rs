//! Piet share vault: fixed template.
//!
//! "Pictures that earn." The Piet compiler writes `generated.rs` (the
//! calculation, identical to the calculator and settlement programs) from a
//! picture. This file never changes between pictures. No dependencies.
//!
//! The percentages come from the pixels and are compiled into the executable,
//! exactly like the settlement program. The difference is who gets paid: in a
//! settlement vault each output goes to a fixed wallet compiled into the
//! program; in a share vault output `i` goes to whoever currently holds share
//! token `i`. Each share token is a classic SPL Token mint with supply 1,
//! 0 decimals, no mint authority and no freeze authority, so exactly one unit
//! exists forever. Selling the token sells that share of the income.
//!
//! Vault account (owned by this program), `32 + 40 * OUTPUT_COUNT` bytes:
//!   0..8    magic "PIETSHR1"
//!   8       share count (== OUTPUT_COUNT), 9..16 zero
//!   16..24  total ever split (u64 LE)
//!   24..32  number of distributions (u64 LE)
//!   32+40i  share i: mint (32 bytes), accrued lamports (u64 LE)
//!
//! "Accrued" lamports belong to share i but have not been paid yet: a caller
//! may skip a share (its holder cannot be paid right now, e.g. the token was
//! burned or sits with an owner that cannot receive lamports). Its part is
//! kept in the vault for that share and paid with the next distribution that
//! includes it. Skipping never moves value between shares, so no holder can
//! block or take another holder's income.
//!
//! Instructions (first byte is the tag):
//!   0 Calculate   [0, amount: u64 LE]  no accounts       return: outputs
//!   1 Distribute  [1] or [1, skip: u16 LE]
//!                 accounts: vault (w), then for each share NOT skipped, in
//!                 share order: its token account (r), its holder wallet (w)
//!                                                         return: amount, outputs, paid
//!   2 Init        [2]  accounts: vault (w, signer, zeroed data), mint 0..N-1
#![cfg_attr(target_os = "solana", no_std)]

mod generated;
mod vm; // the Piet machine for looping pictures, as in the calculator program
#[cfg(target_os = "solana")]
mod sys;

pub use generated::OUTPUT_COUNT;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u64)]
pub enum Fault {
    AccountsNotAccepted = 1,
    InvalidInstructionLength = 2,
    Overflow = 3,
    OutputOutOfRange = 4,
    DivisionByZero = 5,
    /// The outputs do not add up to the distributed amount.
    NotConserved = 6,
    /// Wrong number of accounts, a disallowed duplicate, or a missing writable/signer flag.
    InvalidAccounts = 7,
    /// The vault is not owned by this program, has the wrong size or is not initialised.
    InvalidVault = 8,
    /// The vault holds nothing new and no accrued share is being paid.
    NothingToDistribute = 10,
    UnknownInstruction = 11,
    RentUnavailable = 12,
    StepLimit = 13,
    StackLimit = 14,
    InputMissing = 15,
    OutputCount = 16,
    OutputLimit = 17,
    InvalidCharacter = 18,
    WhitePathLimit = 19,
    /// A share token or mint account is not owned by the SPL Token program.
    WrongTokenProgram = 20,
    /// A token account is for a different mint than the share recorded in the vault.
    WrongMint = 21,
    /// A token account does not hold the share (amount != 1, not initialised, frozen, or not a token account).
    NotHolder = 22,
    /// The holder wallet passed is not the owner of the share's token account.
    WrongHolder = 23,
    /// Init: a mint is not a fixed single-unit token (supply 1, 0 decimals, no mint or freeze authority).
    InvalidShareMint = 24,
    /// Init: the vault already holds data.
    AlreadyInitialized = 25,
    /// Distribute: the skip mask names a share that does not exist.
    InvalidSkip = 26,
}

pub const MAGIC: [u8; 8] = *b"PIETSHR1";
pub const HEADER_LEN: usize = 32;
pub const SHARE_LEN: usize = 40;
pub const fn state_len(shares: usize) -> usize {
    HEADER_LEN + SHARE_LEN * shares
}
pub const STATE_LEN: usize = state_len(OUTPUT_COUNT);
/// Distribute takes a u16 skip mask and at most 1 + 2 * 16 accounts.
pub const MAX_SHARES: usize = 16;
const _: () = assert!(OUTPUT_COUNT >= 1 && OUTPUT_COUNT <= MAX_SHARES);

/// TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA (classic SPL Token).
pub const TOKEN_PROGRAM_ID: [u8; 32] = [
    6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133, 237, 95, 91, 55, 145, 58,
    140, 245, 133, 126, 255, 0, 169,
];
pub const MINT_LEN: usize = 82;
pub const TOKEN_ACCOUNT_LEN: usize = 165;

#[inline(always)]
pub fn floor_div(a: i128, b: i128) -> Result<i128, Fault> {
    if b == 0 {
        return Err(Fault::DivisionByZero);
    }
    let q = a.checked_div(b).ok_or(Fault::Overflow)?;
    let r = a.checked_rem(b).ok_or(Fault::Overflow)?;
    if r != 0 && ((r < 0) != (b < 0)) {
        q.checked_sub(1).ok_or(Fault::Overflow)
    } else {
        Ok(q)
    }
}

#[inline(always)]
pub fn floor_mod(a: i128, b: i128) -> Result<i128, Fault> {
    if b == 0 {
        return Err(Fault::DivisionByZero);
    }
    if b == -1 {
        return Ok(0); // x mod -1 is always 0, even for i128::MIN (matches the browser)
    }
    let r = a.checked_rem(b).ok_or(Fault::Overflow)?;
    if r != 0 && ((r < 0) != (b < 0)) {
        r.checked_add(b).ok_or(Fault::Overflow)
    } else {
        Ok(r)
    }
}

#[inline(always)]
pub fn add(a: i128, b: i128) -> Result<i128, Fault> {
    a.checked_add(b).ok_or(Fault::Overflow)
}
#[inline(always)]
pub fn sub(a: i128, b: i128) -> Result<i128, Fault> {
    a.checked_sub(b).ok_or(Fault::Overflow)
}
#[inline(always)]
pub fn mul(a: i128, b: i128) -> Result<i128, Fault> {
    a.checked_mul(b).ok_or(Fault::Overflow)
}
#[inline(always)]
pub fn gt(a: i128, b: i128) -> i128 {
    (a > b) as i128
}
#[inline(always)]
pub fn not(a: i128) -> i128 {
    (a == 0) as i128
}
#[inline(always)]
pub fn output(v: i128) -> Result<u64, Fault> {
    u64::try_from(v).map_err(|_| Fault::OutputOutOfRange)
}

/// Runs the compiled rule and checks that it conserves the amount.
pub fn split(amount: u64) -> Result<[u64; OUTPUT_COUNT], Fault> {
    let mut out = [0u64; OUTPUT_COUNT];
    generated::run(amount, &mut out)?;
    let mut total: u64 = 0;
    for v in out.iter() {
        total = total.checked_add(*v).ok_or(Fault::NotConserved)?;
    }
    if total != amount {
        return Err(Fault::NotConserved);
    }
    Ok(out)
}

/// Outputs of the plain calculation (no conservation requirement).
pub fn calculate(amount: u64) -> Result<[u64; OUTPUT_COUNT], Fault> {
    let mut out = [0u64; OUTPUT_COUNT];
    generated::run(amount, &mut out)?;
    Ok(out)
}

/// Rent-exempt minimum, same formula as the runtime's Rent::minimum_balance.
pub fn rent_minimum(lamports_per_byte_year: u64, exemption_threshold: f64, data_len: u64) -> u64 {
    const ACCOUNT_STORAGE_OVERHEAD: u64 = 128;
    (((ACCOUNT_STORAGE_OVERHEAD + data_len) * lamports_per_byte_year) as f64 * exemption_threshold) as u64
}

fn u64_at(d: &[u8], at: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[at..at + 8]);
    u64::from_le_bytes(b)
}
fn put_u64(d: &mut [u8], at: usize, v: u64) {
    d[at..at + 8].copy_from_slice(&v.to_le_bytes());
}

// ------------------------------------------------------------ SPL Token reads

/// Checks that an account is a share mint: classic SPL Token, 82 bytes,
/// initialised, supply exactly 1, 0 decimals, and no mint or freeze authority
/// (COption tag 0). With no mint authority the supply can never grow, so at
/// most one token account in existence can hold the share.
pub fn check_share_mint(owner: &[u8; 32], data: &[u8]) -> Result<(), Fault> {
    if *owner != TOKEN_PROGRAM_ID {
        return Err(Fault::WrongTokenProgram);
    }
    if data.len() != MINT_LEN
        || data[0..4] != [0u8; 4]       // mint_authority: None
        || u64_at(data, 36) != 1        // supply
        || data[44] != 0                // decimals
        || data[45] != 1                // is_initialized
        || data[46..50] != [0u8; 4]
    // freeze_authority: None
    {
        return Err(Fault::InvalidShareMint);
    }
    Ok(())
}

/// Reads who holds a share from its token account. The account must be owned
/// by the classic SPL Token program, be a 165-byte token account for exactly
/// this mint, be initialised (not frozen) and hold amount 1. Returns the
/// token account's owner wallet, which is the address to pay.
pub fn share_holder(owner: &[u8; 32], data: &[u8], mint: &[u8; 32]) -> Result<[u8; 32], Fault> {
    if *owner != TOKEN_PROGRAM_ID {
        return Err(Fault::WrongTokenProgram);
    }
    if data.len() != TOKEN_ACCOUNT_LEN {
        return Err(Fault::NotHolder);
    }
    if data[0..32] != mint[..] {
        return Err(Fault::WrongMint);
    }
    if data[108] != 1 || u64_at(data, 64) != 1 {
        return Err(Fault::NotHolder);
    }
    let mut holder = [0u8; 32];
    holder.copy_from_slice(&data[32..64]);
    Ok(holder)
}

// ------------------------------------------------------------ vault state

/// Writes a fresh vault. The data must be exactly the vault size and all zero.
pub fn init_state(data: &mut [u8], mints: &[[u8; 32]; OUTPUT_COUNT]) -> Result<(), Fault> {
    if data.len() != STATE_LEN {
        return Err(Fault::InvalidVault);
    }
    if data.iter().any(|b| *b != 0) {
        return Err(Fault::AlreadyInitialized);
    }
    for i in 0..OUTPUT_COUNT {
        for j in 0..i {
            if mints[i] == mints[j] {
                return Err(Fault::InvalidAccounts);
            }
        }
    }
    data[0..8].copy_from_slice(&MAGIC);
    data[8] = OUTPUT_COUNT as u8;
    for (i, m) in mints.iter().enumerate() {
        let at = HEADER_LEN + SHARE_LEN * i;
        data[at..at + 32].copy_from_slice(m);
    }
    Ok(())
}

pub fn check_state(data: &[u8]) -> Result<(), Fault> {
    if data.len() != STATE_LEN || data[0..8] != MAGIC || data[8] as usize != OUTPUT_COUNT {
        return Err(Fault::InvalidVault);
    }
    Ok(())
}

pub fn state_mint(data: &[u8], i: usize) -> [u8; 32] {
    let at = HEADER_LEN + SHARE_LEN * i;
    let mut m = [0u8; 32];
    m.copy_from_slice(&data[at..at + 32]);
    m
}
pub fn accrued(data: &[u8], i: usize) -> u64 {
    u64_at(data, HEADER_LEN + SHARE_LEN * i + 32)
}
pub fn total_split(data: &[u8]) -> u64 {
    u64_at(data, 16)
}
pub fn distributions(data: &[u8]) -> u64 {
    u64_at(data, 24)
}

/// Parses Distribute instruction data: `[1]` or `[1, skip u16 LE]`.
pub fn skip_mask(data: &[u8]) -> Result<u16, Fault> {
    let mask = match data.len() {
        1 => 0,
        3 => u16::from_le_bytes([data[1], data[2]]),
        _ => return Err(Fault::InvalidInstructionLength),
    };
    if OUTPUT_COUNT < 16 && (mask >> OUTPUT_COUNT) != 0 {
        return Err(Fault::InvalidSkip);
    }
    Ok(mask)
}

pub fn skipped(mask: u16, i: usize) -> bool {
    (mask >> i) & 1 == 1
}

#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    /// New lamports split this time (balance above rent and above all accrued lamports).
    pub amount: u64,
    /// The compiled rule's outputs for `amount` (they add up to exactly `amount`).
    pub outputs: [u64; OUTPUT_COUNT],
    /// Lamports sent to each share's holder now (0 for skipped shares).
    pub paid: [u64; OUTPUT_COUNT],
    /// Total leaving the vault.
    pub total_paid: u64,
}

/// Works out a distribution and updates the vault state (accrued lamports
/// and counters). Pure: the caller moves the lamports. Invariant after the
/// call: `balance - total_paid == reserve + sum(accrued)`.
pub fn plan(data: &mut [u8], balance: u64, reserve: u64, mask: u16) -> Result<Plan, Fault> {
    check_state(data)?;
    let mut held: u64 = 0;
    for i in 0..OUTPUT_COUNT {
        held = held.checked_add(accrued(data, i)).ok_or(Fault::Overflow)?;
    }
    let amount = balance
        .checked_sub(reserve)
        .and_then(|x| x.checked_sub(held))
        .ok_or(Fault::InvalidVault)?;
    let outputs = if amount == 0 { [0u64; OUTPUT_COUNT] } else { split(amount)? };
    let mut paid = [0u64; OUTPUT_COUNT];
    let mut total_paid: u64 = 0;
    let mut new_held: u64 = 0;
    for i in 0..OUTPUT_COUNT {
        let at = HEADER_LEN + SHARE_LEN * i + 32;
        let owed = accrued(data, i).checked_add(outputs[i]).ok_or(Fault::Overflow)?;
        if skipped(mask, i) {
            put_u64(data, at, owed);
            new_held = new_held.checked_add(owed).ok_or(Fault::Overflow)?;
        } else {
            put_u64(data, at, 0);
            paid[i] = owed;
            total_paid = total_paid.checked_add(owed).ok_or(Fault::Overflow)?;
        }
    }
    if total_paid == 0 && amount == 0 {
        return Err(Fault::NothingToDistribute);
    }
    // Conservation: every lamport above rent is either paid now or still
    // earmarked for its share.
    let left = balance.checked_sub(total_paid).ok_or(Fault::NotConserved)?;
    if left != reserve.checked_add(new_held).ok_or(Fault::NotConserved)? {
        return Err(Fault::NotConserved);
    }
    let t = total_split(data).checked_add(amount).ok_or(Fault::Overflow)?;
    put_u64(data, 16, t);
    let n = distributions(data).checked_add(1).ok_or(Fault::Overflow)?;
    put_u64(data, 24, n);
    Ok(Plan { amount, outputs, paid, total_paid })
}

#[cfg(test)]
mod tests;

#[cfg(target_os = "solana")]
mod entry {
    use super::sys::{abort, sol_get_sysvar, sol_set_return_data, RENT_SYSVAR_ID};
    use super::*;

    const NON_DUP_MARKER: u8 = u8::MAX;
    const MAX_PERMITTED_DATA_INCREASE: usize = 10 * 1024;
    const MAX_ACCOUNTS: usize = 1 + 2 * OUTPUT_COUNT;

    /// View into one serialized account (aligned loader ABI).
    #[derive(Clone, Copy)]
    struct Account {
        /// For a duplicate: the index of the first occurrence.
        dup_of: Option<usize>,
        is_signer: bool,
        is_writable: bool,
        key: *const [u8; 32],
        owner: *const [u8; 32],
        lamports: *mut u64,
        data: *mut u8,
        data_len: usize,
    }

    impl Account {
        unsafe fn data(&self) -> &[u8] {
            core::slice::from_raw_parts(self.data, self.data_len)
        }
        unsafe fn data_mut(&self) -> &mut [u8] {
            core::slice::from_raw_parts_mut(self.data, self.data_len)
        }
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

    unsafe fn reserve_for(len: usize) -> Result<u64, Fault> {
        // Rent sysvar bytes: lamports_per_byte_year u64, exemption_threshold f64, burn_percent u8.
        let mut rent = [0u8; 17];
        if sol_get_sysvar(RENT_SYSVAR_ID.as_ptr(), rent.as_mut_ptr(), 0, 17) != 0 {
            return Err(Fault::RentUnavailable);
        }
        let per_byte_year = u64::from_le_bytes(rent[0..8].try_into().unwrap_or([0; 8]));
        let threshold = f64::from_le_bytes(rent[8..16].try_into().unwrap_or([0; 8]));
        Ok(rent_minimum(per_byte_year, threshold, len as u64))
    }

    unsafe fn run(input: *mut u8) -> Result<(), Fault> {
        let count = rd_u64(input) as usize;
        let mut p = input.add(8);
        if count > MAX_ACCOUNTS {
            return Err(Fault::InvalidAccounts);
        }
        let mut accounts: [Account; MAX_ACCOUNTS] = [Account {
            dup_of: None,
            is_signer: false,
            is_writable: false,
            key: core::ptr::null(),
            owner: core::ptr::null(),
            lamports: core::ptr::null_mut(),
            data: core::ptr::null_mut(),
            data_len: 0,
        }; MAX_ACCOUNTS];
        for i in 0..count {
            if *p != NON_DUP_MARKER {
                let first = *p as usize;
                if first >= i {
                    return Err(Fault::InvalidAccounts);
                }
                // Same serialized account: point at the first occurrence's fields.
                let mut a = accounts[first];
                a.dup_of = Some(first);
                accounts[i] = a;
                p = p.add(8);
                continue;
            }
            let a = &mut accounts[i];
            a.is_signer = *p.add(1) != 0;
            a.is_writable = *p.add(2) != 0;
            a.key = p.add(8) as *const [u8; 32];
            a.owner = p.add(40) as *const [u8; 32];
            a.lamports = p.add(72) as *mut u64;
            a.data_len = rd_u64(p.add(80)) as usize;
            a.data = p.add(88);
            p = p.add(88 + a.data_len + MAX_PERMITTED_DATA_INCREASE);
            p = p.add((p as usize).wrapping_neg() & 7); // align to 8
            p = p.add(8); // rent epoch
        }
        let data_len = rd_u64(p) as usize;
        let data = core::slice::from_raw_parts(p.add(8), data_len);
        let program_id = &*(p.add(8 + data_len) as *const [u8; 32]);
        let accounts = &accounts[..count];

        match data.first() {
            Some(0) => {
                if count != 0 {
                    return Err(Fault::AccountsNotAccepted);
                }
                let bytes: [u8; 8] = data[1..].try_into().map_err(|_| Fault::InvalidInstructionLength)?;
                let out = calculate(u64::from_le_bytes(bytes))?;
                let mut ret = [0u8; OUTPUT_COUNT * 8];
                for (c, v) in ret.chunks_exact_mut(8).zip(out.iter()) {
                    c.copy_from_slice(&v.to_le_bytes());
                }
                sol_set_return_data(ret.as_ptr(), ret.len() as u64);
                Ok(())
            }
            Some(1) => {
                let mask = skip_mask(data)?;
                let paid_shares = (0..OUTPUT_COUNT).filter(|i| !skipped(mask, *i)).count();
                if count != 1 + 2 * paid_shares {
                    return Err(Fault::InvalidAccounts);
                }
                let vault = accounts[0];
                if !vault.is_writable {
                    return Err(Fault::InvalidAccounts);
                }
                if &*vault.owner != program_id {
                    return Err(Fault::InvalidVault);
                }
                check_state(vault.data())?;
                // Resolve each paid share's holder from its token account.
                let mut payee: [*mut u64; OUTPUT_COUNT] = [core::ptr::null_mut(); OUTPUT_COUNT];
                let mut slot = 1;
                for i in 0..OUTPUT_COUNT {
                    if skipped(mask, i) {
                        continue;
                    }
                    let token = accounts[slot];
                    let wallet = accounts[slot + 1];
                    // Token accounts may never repeat; a holder wallet may repeat
                    // only an earlier holder wallet (one wallet holding several
                    // shares), never the vault or a token account.
                    if token.dup_of.is_some() {
                        return Err(Fault::InvalidAccounts);
                    }
                    match wallet.dup_of {
                        Some(first) if first < 2 || first % 2 != 0 => return Err(Fault::InvalidAccounts),
                        _ => {}
                    }
                    if !wallet.is_writable {
                        return Err(Fault::InvalidAccounts);
                    }
                    let holder = share_holder(&*token.owner, token.data(), &state_mint(vault.data(), i))?;
                    if *wallet.key != holder {
                        return Err(Fault::WrongHolder);
                    }
                    payee[i] = wallet.lamports;
                    slot += 2;
                }
                let reserve = reserve_for(vault.data_len)?;
                let balance = *vault.lamports;
                let plan = plan(vault.data_mut(), balance, reserve, mask)?;
                *vault.lamports = balance - plan.total_paid;
                for i in 0..OUTPUT_COUNT {
                    if !skipped(mask, i) {
                        *payee[i] = (*payee[i]).checked_add(plan.paid[i]).ok_or(Fault::Overflow)?;
                    }
                }
                let mut ret = [0u8; 8 + OUTPUT_COUNT * 16];
                ret[..8].copy_from_slice(&plan.amount.to_le_bytes());
                for i in 0..OUTPUT_COUNT {
                    ret[8 + 8 * i..16 + 8 * i].copy_from_slice(&plan.outputs[i].to_le_bytes());
                    let at = 8 + 8 * OUTPUT_COUNT + 8 * i;
                    ret[at..at + 8].copy_from_slice(&plan.paid[i].to_le_bytes());
                }
                sol_set_return_data(ret.as_ptr(), ret.len() as u64);
                Ok(())
            }
            Some(2) => {
                if data.len() != 1 {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != 1 + OUTPUT_COUNT || accounts.iter().any(|a| a.dup_of.is_some()) {
                    return Err(Fault::InvalidAccounts);
                }
                let vault = accounts[0];
                if !vault.is_writable || !vault.is_signer {
                    return Err(Fault::InvalidAccounts);
                }
                if &*vault.owner != program_id {
                    return Err(Fault::InvalidVault);
                }
                let mut mints = [[0u8; 32]; OUTPUT_COUNT];
                for (i, m) in accounts[1..].iter().enumerate() {
                    check_share_mint(&*m.owner, m.data())?;
                    mints[i] = *m.key;
                }
                init_state(vault.data_mut(), &mints)
            }
            _ => Err(Fault::UnknownInstruction),
        }
    }

    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo) -> ! {
        unsafe { abort() }
    }
}
