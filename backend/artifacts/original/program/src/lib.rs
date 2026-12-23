//! Piet calculation program: fixed template.
//!
//! The Piet compiler writes `generated.rs` from a picture's pixels. This file
//! never changes between pictures. It has no dependencies, takes no accounts,
//! writes no state and moves no funds.
//!
//! Instruction data: exactly 8 bytes, one unsigned 64-bit little-endian amount.
//! Return data: one unsigned 64-bit little-endian value per Write number, in
//! program order (for the Piet logo: community, then creator).
#![cfg_attr(target_os = "solana", no_std)]

mod generated;
#[cfg(target_os = "solana")]
mod sys;

pub use generated::OUTPUT_COUNT;

/// Program error codes, returned as `custom program error: 0x<code>`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u64)]
pub enum Fault {
    /// The instruction listed accounts. This program takes none.
    AccountsNotAccepted = 1,
    /// Instruction data was not exactly 8 bytes.
    InvalidInstructionLength = 2,
    /// An intermediate result left the signed 128-bit range.
    Overflow = 3,
    /// A written number was negative or larger than u64::MAX.
    OutputOutOfRange = 4,
    /// Division by zero. The compiler rejects this; kept as a guard.
    DivisionByZero = 5,
}

pub const RETURN_BYTES: usize = OUTPUT_COUNT * 8;

/// Floor division, matching the browser interpreter.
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

/// Floor modulo (result takes the sign of the divisor), matching the browser.
#[inline(always)]
pub fn floor_mod(a: i128, b: i128) -> Result<i128, Fault> {
    if b == 0 {
        return Err(Fault::DivisionByZero);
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

/// Runs the compiled calculation on raw instruction data.
pub fn process(data: &[u8]) -> Result<[u8; RETURN_BYTES], Fault> {
    let bytes: [u8; 8] = data.try_into().map_err(|_| Fault::InvalidInstructionLength)?;
    let mut numbers = [0u64; OUTPUT_COUNT];
    generated::run(u64::from_le_bytes(bytes), &mut numbers)?;
    let mut out = [0u8; RETURN_BYTES];
    for (chunk, n) in out.chunks_exact_mut(8).zip(numbers.iter()) {
        chunk.copy_from_slice(&n.to_le_bytes());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn floor_division_matches_browser() {
        // Same cases as studio.test.js: -7 / 3 = -3, -7 mod 3 = 2.
        assert_eq!(floor_div(-7, 3), Ok(-3));
        assert_eq!(floor_mod(-7, 3), Ok(2));
        assert_eq!(floor_div(7, -3), Ok(-3));
        assert_eq!(floor_mod(7, -3), Ok(-2));
        assert_eq!(floor_div(101, 5), Ok(20));
        assert_eq!(floor_div(i128::MIN, -1), Err(Fault::Overflow));
        assert_eq!(floor_div(1, 0), Err(Fault::DivisionByZero));
    }

    #[test]
    fn checked_arithmetic_and_output_range() {
        assert_eq!(add(i128::MAX, 1), Err(Fault::Overflow));
        assert_eq!(sub(i128::MIN, 1), Err(Fault::Overflow));
        assert_eq!(mul(1 << 64, 1 << 63), Err(Fault::Overflow));
        assert_eq!(output(-1), Err(Fault::OutputOutOfRange));
        assert_eq!(output(u64::MAX as i128 + 1), Err(Fault::OutputOutOfRange));
        assert_eq!(output(u64::MAX as i128), Ok(u64::MAX));
        assert_eq!((gt(2, 1), gt(1, 2), not(0), not(5)), (1, 0, 1, 0));
    }

    #[test]
    fn instruction_data_must_be_eight_bytes() {
        for len in [0usize, 1, 7, 9, 16] {
            assert_eq!(process(&vec![0u8; len]), Err(Fault::InvalidInstructionLength));
        }
        assert!(process(&[0u8; 8]).is_ok());
    }
}

#[cfg(target_os = "solana")]
mod entry {
    use super::sys::{abort, sol_set_return_data};
    use super::{process, Fault};

    /// Solana loader entrypoint. `input` uses the standard serialization:
    /// u64 account count, the accounts, u64 data length, data, program id.
    /// Any account makes the call fail before the data is read.
    ///
    /// # Safety
    /// Called only by the runtime with a valid serialized input buffer.
    #[no_mangle]
    pub unsafe extern "C" fn entrypoint(input: *mut u8) -> u64 {
        let accounts = core::ptr::read_unaligned(input as *const u64);
        if accounts != 0 {
            return Fault::AccountsNotAccepted as u64;
        }
        let len = core::ptr::read_unaligned(input.add(8) as *const u64) as usize;
        let data = core::slice::from_raw_parts(input.add(16), len);
        match process(data) {
            Ok(out) => {
                sol_set_return_data(out.as_ptr(), out.len() as u64);
                0
            }
            Err(fault) => fault as u64,
        }
    }

    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo) -> ! {
        unsafe { abort() }
    }
}
