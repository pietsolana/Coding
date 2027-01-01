//! Piet settlement program: fixed template.
//!
//! The Piet compiler writes `generated.rs` (the calculation, identical to the
//! calculator program) and `recipients.rs` (one fixed address per Write number)
//! from a picture. This file never changes between pictures. No dependencies.
//!
//! Model: fees are paid into a vault, an account owned by this program with no
//! data. Anyone may call Distribute. The program takes the vault's balance above
//! its rent-exempt minimum, runs the compiled calculation on it, checks that the
//! outputs add up to exactly that amount, and moves the lamports to the compiled
//! recipients. Once the program is Permanent, no key can send vault funds anywhere else.
//!
//! Instructions (first byte is the tag):
//!   0 Calculate   [0, amount: u64 LE]   no accounts      return: outputs
//!   1 Distribute  [1]                   [vault (w), recipient 0 (w), ...]
//!                                                         return: amount, outputs
#![cfg_attr(target_os = "solana", no_std)]

mod generated;
mod recipients; mod vm; // vm: the Piet machine for looping pictures, as in the calculator program
#[cfg(target_os = "solana")]
mod sys;

pub use generated::OUTPUT_COUNT;
pub use recipients::RECIPIENTS;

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
    /// Wrong number of accounts, a duplicate account, or a missing writable flag.
    InvalidAccounts = 7,
    /// The vault is not owned by this program or has data.
    InvalidVault = 8,
    /// A recipient account is not the compiled recipient for that position.
    WrongRecipient = 9,
    /// The vault holds nothing above its rent-exempt minimum.
    NothingToDistribute = 10,
    UnknownInstruction = 11,
    RentUnavailable = 12, StepLimit = 13, StackLimit = 14, InputMissing = 15, OutputCount = 16, OutputLimit = 17, InvalidCharacter = 18, WhitePathLimit = 19, // 13-19: looping pictures (vm.rs), same codes as the calculator program. Kept on one line so line numbers below are unchanged.
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers_match_browser_semantics() {
        assert_eq!(floor_div(-7, 3), Ok(-3));
        assert_eq!(floor_mod(-7, 3), Ok(2));
        assert_eq!(floor_mod(i128::MIN, -1), Ok(0));
        assert_eq!(add(i128::MAX, 1), Err(Fault::Overflow));
        assert_eq!(output(-1), Err(Fault::OutputOutOfRange));
    }

    #[test]
    fn rent_formula_matches_runtime_defaults() {
        // Legacy Rent: 3480 lamports/byte-year, threshold 2.0. 0-byte account: 890880.
        assert_eq!(rent_minimum(3480, 2.0, 0), 890_880);
        assert_eq!(rent_minimum(3480, 2.0, 165), 2_039_280);
        // Mainnet Rent read on 2026-12-19: 2575 lamports/byte-year, threshold 1.0.
        assert_eq!(rent_minimum(2575, 1.0, 0), 329_600);
    }

    #[test]
    fn recipients_are_distinct() {
        for i in 0..OUTPUT_COUNT {
            for j in 0..i {
                assert_ne!(RECIPIENTS[i], RECIPIENTS[j]);
            }
        }
    }
}

#[cfg(target_os = "solana")]
mod entry {
    use super::sys::{abort, sol_get_sysvar, sol_set_return_data, RENT_SYSVAR_ID};
    use super::*;

    const NON_DUP_MARKER: u8 = u8::MAX;
    const MAX_PERMITTED_DATA_INCREASE: usize = 10 * 1024;

    /// View into one serialized account (aligned loader ABI).
    struct Account {
        dup: bool,
        is_writable: bool,
        key: *const [u8; 32],
        owner: *const [u8; 32],
        lamports: *mut u64,
        data_len: u64,
    }

    unsafe fn rd_u64(p: *const u8) -> u64 {
        core::ptr::read_unaligned(p as *const u64)
    }

    const MAX_ACCOUNTS: usize = OUTPUT_COUNT + 1;

    #[no_mangle]
    pub unsafe extern "C" fn entrypoint(input: *mut u8) -> u64 {
        match run(input) {
            Ok(()) => 0,
            Err(f) => f as u64,
        }
    }

    unsafe fn run(input: *mut u8) -> Result<(), Fault> {
        let count = rd_u64(input) as usize;
        let mut p = input.add(8);
        if count > MAX_ACCOUNTS {
            return Err(Fault::InvalidAccounts);
        }
        let mut accounts: [Account; MAX_ACCOUNTS] = core::array::from_fn(|_| Account {
            dup: false,
            is_writable: false,
            key: core::ptr::null(),
            owner: core::ptr::null(),
            lamports: core::ptr::null_mut(),
            data_len: 0,
        });
        for acct in accounts.iter_mut().take(count) {
            if *p != NON_DUP_MARKER {
                acct.dup = true;
                p = p.add(8);
                continue;
            }
            acct.is_writable = *p.add(2) != 0;
            acct.key = p.add(8) as *const [u8; 32];
            acct.owner = p.add(40) as *const [u8; 32];
            acct.lamports = p.add(72) as *mut u64;
            acct.data_len = rd_u64(p.add(80));
            p = p.add(88 + acct.data_len as usize + MAX_PERMITTED_DATA_INCREASE);
            p = p.add((p as usize).wrapping_neg() & 7); // align to 8
            p = p.add(8); // rent epoch
        }
        let data_len = rd_u64(p) as usize;
        let data = core::slice::from_raw_parts(p.add(8), data_len);
        let program_id = &*(p.add(8 + data_len) as *const [u8; 32]);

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
                if data.len() != 1 {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != MAX_ACCOUNTS || accounts.iter().any(|a| a.dup || !a.is_writable) {
                    return Err(Fault::InvalidAccounts);
                }
                let vault = &accounts[0];
                if &*vault.owner != program_id || vault.data_len != 0 {
                    return Err(Fault::InvalidVault);
                }
                for (i, r) in accounts[1..].iter().enumerate() {
                    if *r.key != RECIPIENTS[i] {
                        return Err(Fault::WrongRecipient);
                    }
                }
                // Rent sysvar bytes: lamports_per_byte_year u64, exemption_threshold f64, burn_percent u8.
                let mut rent = [0u8; 17];
                if sol_get_sysvar(RENT_SYSVAR_ID.as_ptr(), rent.as_mut_ptr(), 0, 17) != 0 {
                    return Err(Fault::RentUnavailable);
                }
                let per_byte_year = u64::from_le_bytes(rent[0..8].try_into().unwrap_or([0; 8]));
                let threshold = f64::from_le_bytes(rent[8..16].try_into().unwrap_or([0; 8]));
                let reserve = rent_minimum(per_byte_year, threshold, vault.data_len);
                let balance = *vault.lamports;
                let amount = balance.saturating_sub(reserve);
                if amount == 0 {
                    return Err(Fault::NothingToDistribute);
                }
                let out = split(amount)?;
                *vault.lamports = balance - amount;
                for (r, v) in accounts[1..].iter().zip(out.iter()) {
                    *r.lamports = (*r.lamports).checked_add(*v).ok_or(Fault::Overflow)?;
                }
                let mut ret = [0u8; 8 + OUTPUT_COUNT * 8];
                ret[..8].copy_from_slice(&amount.to_le_bytes());
                for (c, v) in ret[8..].chunks_exact_mut(8).zip(out.iter()) {
                    c.copy_from_slice(&v.to_le_bytes());
                }
                sol_set_return_data(ret.as_ptr(), ret.len() as u64);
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
