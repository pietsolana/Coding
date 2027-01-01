//! Piet easel: one Solana program that runs any picture. No dependencies.
//!
//! Instead of compiling each picture into its own program, the picture's
//! codels are stored in a "canvas" account and this program interprets them,
//! following the browser interpreter (dist/piet.js) and the compiled looping
//! programs (backend/program/src/vm.rs, copied here as src/vm.rs).
//!
//! Canvas account (owned by this program), little-endian:
//!   0..8    magic "PIETCNV1"
//!   8..40   authority: the only key that may write, seal or close it
//!   40..42  width u16        42..44 height u16
//!   44..46  block capacity u16 (set at Init; Seal fails if the picture has more)
//!   46      sealed (0 or 1)  47 sealing started (0 or 1)
//!   48..50  colour blocks u16 (set by Seal)   50..54 Seal cursor u32   54..56 reserved
//!   56..88  sha256(width u16 LE ‖ height u16 LE ‖ codels), set by Seal
//!   88..    codels, one byte each (0..17 colours in hue-major order as in
//!           dist/piet.js, 18 white, 19 black), row by row
//!   then    block label per codel, u16 (0xffff for white and black)
//!   then    per block: size u32, then for each (dp, cc) at index dp*2+cc the
//!           codel the pointer moves into from the block's exit codel, u32
//!           (0xffffffff when that move leaves the canvas)
//! Labels and blocks are written by Seal on chain, never by the client.
//!
//! Instructions (first byte is the tag):
//!   0 InitCanvas [0, width u16, height u16, capacity u16]
//!                [canvas (w, s), authority (s)]   canvas fresh, exact size
//!   1 WriteChunk [1, offset u32, codels..]   [canvas (w), authority (s)]   before Seal only
//!   2 Seal       [2] or [2, budget u32]      [canvas (w), authority (s)]
//!                computes blocks, then the hash; afterwards nothing can change.
//!                With a budget, does that much work (canvas::label_step) and
//!                stops; call again until it returns the hash. Writes stop at
//!                the first Seal. Needs a heap of 2 bytes per codel
//!                (RequestHeapFrame above 16,384 codels).
//!                return: the 32-byte hash once sealed, nothing before
//!   3 Run        [3, input u64 × 0..16]      [canvas]   sealed canvases only
//!                return: one u64 per Write number, in order
//!   4 Close      [4]                         [canvas (w), authority (s), destination (w)]
//!                unsealed canvases only (an abandoned upload); sealed ones are permanent
#![cfg_attr(target_os = "solana", no_std)]

pub mod canvas;
pub mod machine;
#[cfg(target_os = "solana")]
mod sys;
mod vm;

pub use vm::{MAX_INPUTS, MAX_STACK, MAX_STEPS, MAX_TEXT, MAX_WHITE_TRAVEL};

/// Program error codes, returned as `custom program error: 0x<code>`.
/// Codes 2..19 mean the same as in the compiled programs (backend/program).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u64)]
pub enum Fault {
    UnknownInstruction = 1,
    InvalidInstructionLength = 2,
    Overflow = 3,
    OutputOutOfRange = 4,
    DivisionByZero = 5,
    StepLimit = 13,
    StackLimit = 14,
    InputMissing = 15,
    OutputCount = 16,
    OutputLimit = 17,
    InvalidCharacter = 18,
    WhitePathLimit = 19,
    /// The top-left codel is black (the browser's "Start with a colour").
    StartsOnBlack = 20,
    /// Wrong number of accounts, a duplicate, or a missing writable flag.
    InvalidAccounts = 21,
    /// Not owned by this program, wrong size, bad magic, or not initialised.
    InvalidCanvas = 22,
    /// The authority did not sign, or is not the canvas authority.
    Unauthorised = 23,
    AlreadyInitialised = 24,
    /// The canvas is sealed and can no longer change.
    Sealed = 25,
    /// Run on a canvas that is not sealed yet.
    NotSealed = 26,
    /// Width or height is 0, or more than canvas::MAX_CODELS codels.
    InvalidSize = 27,
    /// A codel value above 19.
    InvalidColour = 28,
    /// A chunk that runs past the last codel.
    ChunkOutOfRange = 29,
    /// The picture has more colour blocks than the capacity given at Init.
    TooManyBlocks = 30,
    /// The sha256 syscall failed.
    HashFailed = 31,
    /// WriteChunk after Seal has started.
    SealInProgress = 32,
}

/// The value as i64 when it fits. 128-bit multiply and divide are slow
/// software routines on sBPF; the fast paths below give identical results.
#[inline(always)]
fn narrow(v: i128) -> Option<i64> {
    let n = v as i64;
    if n as i128 == v {
        Some(n)
    } else {
        None
    }
}

/// Floor division, matching the browser interpreter.
#[inline(always)]
pub fn floor_div(a: i128, b: i128) -> Result<i128, Fault> {
    if b == 0 {
        return Err(Fault::DivisionByZero);
    }
    if let (Some(x), Some(y)) = (narrow(a), narrow(b)) {
        if !(x == i64::MIN && y == -1) {
            let (q, r) = (x / y, x % y);
            return Ok(if r != 0 && ((r < 0) != (y < 0)) { q as i128 - 1 } else { q as i128 });
        }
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
    if let (Some(x), Some(y)) = (narrow(a), narrow(b)) {
        if !(x == i64::MIN && y == -1) {
            let r = x % y;
            return Ok(if r != 0 && ((r < 0) != (y < 0)) { r as i128 + y as i128 } else { r as i128 });
        }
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
    // Both within 32 bits: the product fits in 64 bits, no overflow check needed.
    if (a as i32) as i128 == a && (b as i32) as i128 == b {
        return Ok(((a as i64).wrapping_mul(b as i64)) as i128);
    }
    a.checked_mul(b).ok_or(Fault::Overflow)
}

#[inline(always)]
pub fn output(v: i128) -> Result<u64, Fault> {
    u64::try_from(v).map_err(|_| Fault::OutputOutOfRange)
}

/// Writes `n` in decimal into `buf` at `at`; returns the new position.
pub fn put_u64(buf: &mut [u8], mut at: usize, n: u64) -> usize {
    let mut tmp = [0u8; 20];
    let mut i = 20;
    let mut v = n;
    loop {
        i -= 1;
        tmp[i] = b'0' + (v % 10) as u8;
        v /= 10;
        if v == 0 {
            break;
        }
    }
    for &c in &tmp[i..] {
        if at < buf.len() {
            buf[at] = c;
            at += 1;
        }
    }
    at
}

/// Appends `s` into `buf` at `at`; returns the new position.
pub fn put_str(buf: &mut [u8], mut at: usize, s: &[u8]) -> usize {
    for &c in s {
        if at < buf.len() {
            buf[at] = c;
            at += 1;
        }
    }
    at
}

/// The log line Run writes: "piet: <steps> steps, out <n> <n> ..." (at most 8 numbers shown).
pub fn run_log(buf: &mut [u8; 240], steps: u32, out: &[u64]) -> usize {
    let mut at = put_str(buf, 0, b"piet: ");
    at = put_u64(buf, at, steps as u64);
    at = put_str(buf, at, b" steps, out");
    for n in out.iter().take(8) {
        at = put_str(buf, at, b" ");
        at = put_u64(buf, at, *n);
    }
    if out.len() > 8 {
        at = put_str(buf, at, b" ...");
    }
    at
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn floor_division_matches_browser() {
        assert_eq!(floor_div(-7, 3), Ok(-3));
        assert_eq!(floor_mod(-7, 3), Ok(2));
        assert_eq!(floor_div(7, -3), Ok(-3));
        assert_eq!(floor_mod(7, -3), Ok(-2));
        assert_eq!(floor_div(i128::MIN, -1), Err(Fault::Overflow));
        assert_eq!(floor_mod(i128::MIN, -1), Ok(0));
    }

    /// The i64 fast paths agree with plain 128-bit arithmetic.
    #[test]
    fn fast_paths_match_wide_arithmetic() {
        let edge = [0i128, 1, -1, 2, -2, 3, -3, 7, -7, 100, i32::MAX as i128, i32::MIN as i128, i32::MAX as i128 + 1, i32::MIN as i128 - 1,
            i64::MAX as i128, i64::MIN as i128, i64::MAX as i128 + 1, i64::MIN as i128 - 1, 1 << 100, -(1 << 100), i128::MAX, i128::MIN];
        let slow_div = |a: i128, b: i128| -> Result<i128, Fault> {
            let q = a.checked_div(b).ok_or(Fault::Overflow)?;
            let r = a.checked_rem(b).ok_or(Fault::Overflow)?;
            if r != 0 && ((r < 0) != (b < 0)) { q.checked_sub(1).ok_or(Fault::Overflow) } else { Ok(q) }
        };
        let slow_mod = |a: i128, b: i128| -> Result<i128, Fault> {
            if b == -1 { return Ok(0); }
            let r = a.checked_rem(b).ok_or(Fault::Overflow)?;
            if r != 0 && ((r < 0) != (b < 0)) { r.checked_add(b).ok_or(Fault::Overflow) } else { Ok(r) }
        };
        for &a in &edge {
            for &b in &edge {
                assert_eq!(mul(a, b), a.checked_mul(b).ok_or(Fault::Overflow), "mul {a} {b}");
                if b != 0 {
                    assert_eq!(floor_div(a, b), slow_div(a, b), "div {a} {b}");
                    assert_eq!(floor_mod(a, b), slow_mod(a, b), "mod {a} {b}");
                }
            }
        }
    }

    #[test]
    fn log_line() {
        let mut b = [0u8; 240];
        let n = run_log(&mut b, 17, &[20, 80]);
        assert_eq!(&b[..n], b"piet: 17 steps, out 20 80");
        let n = run_log(&mut b, 0, &[]);
        assert_eq!(&b[..n], b"piet: 0 steps, out");
        let n = run_log(&mut b, 1, &[u64::MAX; 9]);
        assert!(b[..n].ends_with(b"18446744073709551615 ..."));
    }
}

#[cfg(target_os = "solana")]
mod entry {
    use super::canvas::{self, HEADER};
    use super::machine::{self, Text, MAX_OUTPUTS};
    use super::sys::{abort, sol_log_, sol_set_return_data, sol_sha256};
    use super::{run_log, Fault, MAX_INPUTS};

    const NON_DUP_MARKER: u8 = u8::MAX;
    const MAX_PERMITTED_DATA_INCREASE: usize = 10 * 1024;
    const MAX_ACCOUNTS: usize = 3;
    /// Start of the program heap (32 KiB by default; more with RequestHeapFrame).
    const HEAP_START: usize = 0x300000000;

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

    fn log(msg: &[u8]) {
        unsafe { sol_log_(msg.as_ptr(), msg.len() as u64) }
    }

    /// The canvas account: owned by this program, not a duplicate, data at least a header.
    unsafe fn canvas_data<'a>(a: &Account, program_id: &[u8; 32]) -> Result<&'a mut [u8], Fault> {
        if a.dup || &*a.owner != program_id || (a.data_len as usize) < HEADER {
            return Err(Fault::InvalidCanvas);
        }
        Ok(core::slice::from_raw_parts_mut(a.data, a.data_len as usize))
    }

    /// The authority signed and matches the canvas.
    unsafe fn authorise(d: &[u8], authority: &Account) -> Result<(), Fault> {
        let h = canvas::header(d)?;
        if authority.dup || !authority.is_signer || *authority.key != h.authority {
            return Err(Fault::Unauthorised);
        }
        Ok(())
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
                if data.len() != 7 {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != 2 {
                    return Err(Fault::InvalidAccounts);
                }
                let (c, authority) = (&accounts[0], &accounts[1]);
                let d = canvas_data(c, program_id)?;
                if !c.is_writable {
                    return Err(Fault::InvalidAccounts);
                }
                // The canvas key signs too, so nobody can take over an account another payer created.
                if !c.is_signer || authority.dup || !authority.is_signer {
                    return Err(Fault::Unauthorised);
                }
                let w = u16::from_le_bytes([data[1], data[2]]);
                let h = u16::from_le_bytes([data[3], data[4]]);
                let cap = u16::from_le_bytes([data[5], data[6]]);
                canvas::init(d, &*authority.key, w, h, cap)
            }
            Some(1) => {
                if data.len() < 6 {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != 2 {
                    return Err(Fault::InvalidAccounts);
                }
                let d = canvas_data(&accounts[0], program_id)?;
                if !accounts[0].is_writable {
                    return Err(Fault::InvalidAccounts);
                }
                authorise(d, &accounts[1])?;
                let offset = u32::from_le_bytes([data[1], data[2], data[3], data[4]]);
                canvas::write_chunk(d, offset as usize, &data[5..])
            }
            Some(2) => {
                let budget = match data.len() {
                    1 => u32::MAX,
                    5 => u32::from_le_bytes([data[1], data[2], data[3], data[4]]),
                    _ => return Err(Fault::InvalidInstructionLength),
                };
                if count != 2 {
                    return Err(Fault::InvalidAccounts);
                }
                let d = canvas_data(&accounts[0], program_id)?;
                if !accounts[0].is_writable {
                    return Err(Fault::InvalidAccounts);
                }
                authorise(d, &accounts[1])?;
                let h = canvas::header(d)?;
                if h.sealed {
                    return Err(Fault::Sealed);
                }
                // Depth-first stack, one u16 per codel, on the heap.
                let n = h.width as usize * h.height as usize;
                let stack = core::slice::from_raw_parts_mut(HEAP_START as *mut u16, n);
                if canvas::label_step(d, stack, budget)?.is_none() {
                    log(b"piet: sealing, call Seal again");
                    return Ok(());
                }
                let dims = canvas::dims_bytes(&h);
                let grid = canvas::grid(d, &h);
                let vals: [[u64; 2]; 2] = [[dims.as_ptr() as u64, 4], [grid.as_ptr() as u64, grid.len() as u64]];
                let mut hash = [0u8; 32];
                if sol_sha256(vals.as_ptr() as *const u8, 2, hash.as_mut_ptr()) != 0 {
                    return Err(Fault::HashFailed);
                }
                canvas::finish_seal(d, &hash);
                sol_set_return_data(hash.as_ptr(), 32);
                log(b"piet: canvas sealed");
                Ok(())
            }
            Some(3) => {
                if (data.len() - 1) % 8 != 0 || data.len() - 1 > MAX_INPUTS * 8 {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != 1 {
                    return Err(Fault::InvalidAccounts);
                }
                let d = canvas_data(&accounts[0], program_id)?;
                let mut words = [0u64; MAX_INPUTS];
                let k = (data.len() - 1) / 8;
                for (i, w) in words.iter_mut().enumerate().take(k) {
                    let mut b = [0u8; 8];
                    b.copy_from_slice(&data[1 + i * 8..9 + i * 8]);
                    *w = u64::from_le_bytes(b);
                }
                let h = canvas::header(d)?;
                // White-slide visit marks: 4 bits per codel, at most 32 KiB, the default heap.
                let visited = core::slice::from_raw_parts_mut(HEAP_START as *mut u8, machine::visited_len(&h));
                let mut out = [0u64; MAX_OUTPUTS];
                let mut text = Text::new();
                let done = machine::run(d, &words[..k], visited, &mut out, &mut text)?;
                let mut ret = [0u8; MAX_OUTPUTS * 8];
                for (chunk, n) in ret.chunks_exact_mut(8).zip(out.iter()).take(done.count) {
                    chunk.copy_from_slice(&n.to_le_bytes());
                }
                let mut line = [0u8; 240];
                let len = run_log(&mut line, done.steps, &out[..done.count]);
                log(&line[..len]);
                let mut tl = [0u8; 12 + machine::TEXT_BYTES + 3];
                let mut at = super::put_str(&mut tl, 0, b"piet text: ");
                at = super::put_str(&mut tl, at, text.as_bytes());
                if text.cut {
                    at = super::put_str(&mut tl, at, b"...");
                }
                log(&tl[..at]);
                sol_set_return_data(ret.as_ptr(), (done.count * 8) as u64);
                Ok(())
            }
            Some(4) => {
                if data.len() != 1 {
                    return Err(Fault::InvalidInstructionLength);
                }
                if count != 3 {
                    return Err(Fault::InvalidAccounts);
                }
                // The destination may be the authority itself (a duplicate of account 1).
                let c = &accounts[0];
                let dest = if accounts[2].dup && accounts[2].dup_of == 1 { &accounts[1] } else { &accounts[2] };
                let d = canvas_data(c, program_id)?;
                if !c.is_writable || dest.dup || !dest.is_writable {
                    return Err(Fault::InvalidAccounts);
                }
                authorise(d, &accounts[1])?;
                if canvas::header(d)?.sealed {
                    return Err(Fault::Sealed);
                }
                let lamports = *c.lamports;
                *dest.lamports = (*dest.lamports).checked_add(lamports).ok_or(Fault::InvalidAccounts)?;
                *c.lamports = 0;
                d.fill(0);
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
