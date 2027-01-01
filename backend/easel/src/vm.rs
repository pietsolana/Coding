//! Copied unchanged from backend/program/src/vm.rs (the compiled looping
//! programs' machine), so the easel and the compiled programs share the same
//! stack rules, limits and fault codes. Keep the two files in step:
//! easel.test.mjs fails if the code between this header and the "easel
//! additions" marker at the end differs.
//!
//! Piet machine for pictures whose path depends on data: fixed template.
//!
//! Straight-line pictures never use this file. For pictures with Pointer,
//! Switch, Roll, loops or several reads, the compiler writes `generated.rs` as
//! a `loop { match state { .. } }` over the reachable (block, direction,
//! chooser) states, and each state calls one method here. This file never
//! changes between pictures.
//!
//! The rules follow the browser interpreter (dist/piet.js) exactly, including
//! which instructions are skipped, with these on-chain limits:
//!   * values are signed 128-bit; a result outside that range faults
//!   * the stack holds at most MAX_STACK values
//!   * at most MAX_STEPS steps (the browser's own limit) and MAX_WHITE_TRAVEL
//!     codels of white sliding, the browser's limits
//!   * Read number and Read character take the next unsigned 64-bit input word
//!   * written text (numbers and characters) is limited to MAX_TEXT units like
//!     the browser; only numbers are returned, characters are checked but not
//!     returned
//! Any fault aborts the whole call; nothing is partly returned.
#![forbid(unsafe_code)]
#![allow(dead_code)]

use super::{floor_div, floor_mod, output, Fault};

pub const MAX_STEPS: u32 = 10_000;
pub const MAX_WHITE_TRAVEL: u32 = 100_000;
pub const MAX_STACK: usize = 64;
pub const MAX_INPUTS: usize = 16;
pub const MAX_TEXT: u32 = 8192;

/// Splits instruction data into unsigned 64-bit little-endian input words.
pub fn read_words(data: &[u8], words: &mut [u64; MAX_INPUTS]) -> Result<usize, Fault> {
    if data.len() % 8 != 0 || data.len() > MAX_INPUTS * 8 {
        return Err(Fault::InvalidInstructionLength);
    }
    for (w, c) in words.iter_mut().zip(data.chunks_exact(8)) {
        let mut b = [0u8; 8];
        b.copy_from_slice(c);
        *w = u64::from_le_bytes(b);
    }
    Ok(data.len() / 8)
}

/// Decimal digits of a written number, for the browser's text limit.
fn digits(mut n: u64) -> u32 {
    let mut d = 1;
    while n >= 10 {
        n /= 10;
        d += 1;
    }
    d
}

pub struct Vm<'a> {
    stack: [i128; MAX_STACK],
    len: usize,
    steps: u32,
    travel: u32,
    input: &'a [u64],
    next_input: usize,
    outputs: usize,
    text: u32,
}

impl<'a> Vm<'a> {
    pub fn new(input: &'a [u64]) -> Self {
        Vm { stack: [0; MAX_STACK], len: 0, steps: 0, travel: 0, input, next_input: 0, outputs: 0, text: 0 }
    }

    /// The browser checks the step limit before every step, including the
    /// final one that finds no way out.
    #[inline(always)]
    pub fn check(&self) -> Result<(), Fault> {
        if self.steps >= MAX_STEPS {
            Err(Fault::StepLimit)
        } else {
            Ok(())
        }
    }

    #[inline(always)]
    pub fn step(&mut self) -> Result<(), Fault> {
        self.check()?;
        self.steps += 1;
        Ok(())
    }

    /// Adds the codels of one white slide to the running total.
    #[inline(always)]
    pub fn travel(&mut self, codels: u32) -> Result<(), Fault> {
        self.travel += codels;
        if self.travel > MAX_WHITE_TRAVEL {
            Err(Fault::WhitePathLimit)
        } else {
            Ok(())
        }
    }

    #[inline(always)]
    pub fn push(&mut self, v: i128) -> Result<(), Fault> {
        if self.len >= MAX_STACK {
            return Err(Fault::StackLimit);
        }
        self.stack[self.len] = v;
        self.len += 1;
        Ok(())
    }

    #[inline(always)]
    pub fn pop(&mut self) {
        if self.len >= 1 {
            self.len -= 1;
        }
    }

    /// Replaces the top two values (a below b) with f(a, b). Skipped with
    /// fewer than two values, as in the browser.
    #[inline(always)]
    fn binary(&mut self, f: fn(i128, i128) -> Result<i128, Fault>) -> Result<(), Fault> {
        if self.len < 2 {
            return Ok(());
        }
        let v = f(self.stack[self.len - 2], self.stack[self.len - 1])?;
        self.len -= 1;
        self.stack[self.len - 1] = v;
        Ok(())
    }

    pub fn add(&mut self) -> Result<(), Fault> {
        self.binary(super::add)
    }
    pub fn sub(&mut self) -> Result<(), Fault> {
        self.binary(super::sub)
    }
    pub fn mul(&mut self) -> Result<(), Fault> {
        self.binary(super::mul)
    }
    /// Divide and Modulo by zero are skipped, as in the browser.
    pub fn div(&mut self) -> Result<(), Fault> {
        if self.len >= 2 && self.stack[self.len - 1] == 0 {
            return Ok(());
        }
        self.binary(floor_div)
    }
    pub fn rem(&mut self) -> Result<(), Fault> {
        if self.len >= 2 && self.stack[self.len - 1] == 0 {
            return Ok(());
        }
        self.binary(floor_mod)
    }
    pub fn gt(&mut self) -> Result<(), Fault> {
        self.binary(|a, b| Ok((a > b) as i128))
    }

    pub fn not(&mut self) {
        if self.len >= 1 {
            self.stack[self.len - 1] = (self.stack[self.len - 1] == 0) as i128;
        }
    }

    /// Returns the new direction pointer (0 right, 1 down, 2 left, 3 up).
    pub fn pointer(&mut self, dp: u8) -> u8 {
        if self.len == 0 {
            return dp;
        }
        self.len -= 1;
        ((dp as i128 + self.stack[self.len].rem_euclid(4)) % 4) as u8
    }

    /// Returns true when the codel chooser flips (the popped value is odd).
    pub fn switch(&mut self) -> bool {
        if self.len == 0 {
            return false;
        }
        self.len -= 1;
        self.stack[self.len] & 1 == 1
    }

    pub fn dup(&mut self) -> Result<(), Fault> {
        if self.len == 0 {
            return Ok(());
        }
        self.push(self.stack[self.len - 1])
    }

    /// Roll: depth below, count on top. Skipped unless 0 < depth <= the
    /// values beneath the two arguments, as in the browser.
    pub fn roll(&mut self) {
        if self.len < 2 {
            return;
        }
        let depth = self.stack[self.len - 2];
        let rolls = self.stack[self.len - 1];
        if depth <= 0 || depth > (self.len - 2) as i128 {
            return;
        }
        self.len -= 2;
        let r = rolls.rem_euclid(depth) as usize;
        let d = depth as usize;
        self.stack[self.len - d..self.len].rotate_right(r);
    }

    /// Read number and Read character: the next input word.
    pub fn read(&mut self) -> Result<(), Fault> {
        let w = *self.input.get(self.next_input).ok_or(Fault::InputMissing)?;
        self.next_input += 1;
        self.push(w as i128)
    }

    pub fn write_number(&mut self, out: &mut [u64]) -> Result<(), Fault> {
        if self.len == 0 {
            return Ok(());
        }
        self.len -= 1;
        let n = output(self.stack[self.len])?;
        // Numbers past the end of `out` are counted, not stored; finish()
        // then faults. Faulting here instead would differ from the browser
        // for runs that go on to hit the step limit.
        if let Some(slot) = out.get_mut(self.outputs) {
            *slot = n;
        }
        self.outputs += 1;
        self.text += digits(n);
        if self.text > MAX_TEXT {
            return Err(Fault::OutputLimit);
        }
        Ok(())
    }

    /// Checks the character like the browser; it is not returned.
    pub fn write_char(&mut self) -> Result<(), Fault> {
        if self.len == 0 {
            return Ok(());
        }
        let c = self.stack[self.len - 1];
        if !(0..=0x10ffff).contains(&c) || (0xd800..=0xdfff).contains(&c) {
            return Err(Fault::InvalidCharacter);
        }
        self.len -= 1;
        self.text += if c > 0xffff { 2 } else { 1 };
        if self.text > MAX_TEXT {
            return Err(Fault::OutputLimit);
        }
        Ok(())
    }

    /// End of the program. At most `capacity` numbers may have been written;
    /// with `exact`, exactly that many.
    pub fn finish(&self, capacity: usize, exact: bool) -> Result<usize, Fault> {
        if self.outputs > capacity || (exact && self.outputs != capacity) {
            return Err(Fault::OutputCount);
        }
        Ok(self.outputs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skipped_instructions_match_the_browser() {
        let mut vm = Vm::new(&[]);
        vm.add().unwrap();
        vm.pop();
        vm.not();
        assert_eq!(vm.pointer(2), 2);
        assert!(!vm.switch());
        vm.push(7).unwrap();
        vm.push(0).unwrap();
        vm.div().unwrap();
        assert_eq!((vm.len, vm.stack[1]), (2, 0));
        assert_eq!(vm.read(), Err(Fault::InputMissing));
    }

    #[test]
    fn pointer_roll_and_switch() {
        let mut vm = Vm::new(&[]);
        vm.push(-1).unwrap();
        assert_eq!(vm.pointer(0), 3);
        vm.push(5).unwrap();
        assert_eq!(vm.pointer(1), 2);
        vm.push(-3).unwrap();
        assert!(vm.switch());
        // [1 2 3] roll depth 3 count 1 -> [3 1 2]
        for v in [1, 2, 3, 3, 1] {
            vm.push(v).unwrap();
        }
        vm.roll();
        assert_eq!(&vm.stack[..vm.len], &[3, 1, 2]);
        // depth larger than the stack below: skipped, arguments stay
        vm.push(9).unwrap();
        vm.push(1).unwrap();
        vm.roll();
        assert_eq!(vm.len, 5);
        // negative count rolls the other way: [3 1 2] depth 3 count -1 -> [1 2 3]
        let mut vm = Vm::new(&[]);
        for v in [3, 1, 2, 3, -1] {
            vm.push(v).unwrap();
        }
        vm.roll();
        assert_eq!(&vm.stack[..vm.len], &[1, 2, 3]);
    }

    #[test]
    fn limits_fault() {
        let mut vm = Vm::new(&[4]);
        for _ in 0..MAX_STACK {
            vm.push(1).unwrap();
        }
        assert_eq!(vm.push(1), Err(Fault::StackLimit));
        let mut vm = Vm::new(&[]);
        vm.push(0xd800).unwrap();
        assert_eq!(vm.write_char(), Err(Fault::InvalidCharacter));
        vm.push(-1).unwrap();
        assert_eq!(vm.write_number(&mut [0]), Err(Fault::OutputOutOfRange));
        let mut out = [0u64; 1];
        vm.push(1).unwrap();
        vm.push(2).unwrap();
        vm.write_number(&mut out).unwrap();
        assert_eq!(vm.finish(1, true), Ok(1));
        assert_eq!(vm.finish(2, true), Err(Fault::OutputCount));
        assert_eq!(vm.finish(2, false), Ok(1));
        vm.write_number(&mut out).unwrap(); // a second number: counted, not stored
        assert_eq!(out, [2]);
        assert_eq!(vm.finish(1, false), Err(Fault::OutputCount));
        let mut words = [0u64; MAX_INPUTS];
        assert_eq!(read_words(&[1, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0], &mut words), Ok(2));
        assert_eq!(words[..2], [1, 2]);
        assert_eq!(read_words(&[0; 7], &mut words), Err(Fault::InvalidInstructionLength));
        assert_eq!(read_words(&[0; 136], &mut words), Err(Fault::InvalidInstructionLength));
        let mut vm = Vm::new(&[]);
        for _ in 0..MAX_STEPS {
            vm.step().unwrap();
        }
        assert_eq!(vm.check(), Err(Fault::StepLimit));
        assert_eq!(vm.travel(MAX_WHITE_TRAVEL + 1), Err(Fault::WhitePathLimit));
    }
}

// ---- easel additions (not in backend/program/src/vm.rs) ----

impl Vm<'_> {
    /// The value Write number or Write character is about to take, for the
    /// easel's text log. None when the stack is empty (the write is skipped).
    pub fn top(&self) -> Option<i128> {
        if self.len == 0 {
            None
        } else {
            Some(self.stack[self.len - 1])
        }
    }
}
