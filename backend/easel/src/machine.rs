//! Run: interprets a sealed canvas step by step, exactly like Machine.step()
//! in dist/piet.js, with the stack rules and limits of src/vm.rs.
#![forbid(unsafe_code)]

use super::canvas::{self, next, u32_at, Header, BLACK, BLOCK_BYTES, OFF_CANVAS, WHITE};
use super::vm::Vm;
use super::Fault;

/// Return data holds at most 1,024 bytes: 128 numbers.
pub const MAX_OUTPUTS: usize = 128;

/// Bytes of written text kept for the log (UTF-8, whole characters/numbers only).
pub const TEXT_BYTES: usize = 180;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Done {
    /// Numbers written (each is in `out`).
    pub count: usize,
    /// Steps taken, counted like the browser's step counter.
    pub steps: u32,
}

/// The written text, as the browser's Output shows it, for the log line.
pub struct Text {
    pub bytes: [u8; TEXT_BYTES],
    pub len: usize,
    /// Some output did not fit and was left out (the log ends with "...").
    pub cut: bool,
}

impl Text {
    pub fn new() -> Self {
        Text { bytes: [0; TEXT_BYTES], len: 0, cut: false }
    }
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes[..self.len]
    }
    fn push(&mut self, piece: &[u8]) {
        if self.cut || self.len + piece.len() > TEXT_BYTES {
            self.cut = true;
            return;
        }
        self.bytes[self.len..self.len + piece.len()].copy_from_slice(piece);
        self.len += piece.len();
    }
    fn number(&mut self, n: u64) {
        let mut b = [0u8; 20];
        let len = super::put_u64(&mut b, 0, n);
        self.push(&b[..len]);
    }
    fn char(&mut self, c: u32) {
        let mut b = [0u8; 4];
        let len = match c {
            0..=0x7f => {
                b[0] = c as u8;
                1
            }
            0x80..=0x7ff => {
                b[0] = 0xc0 | (c >> 6) as u8;
                b[1] = 0x80 | (c & 0x3f) as u8;
                2
            }
            0x800..=0xffff => {
                b[0] = 0xe0 | (c >> 12) as u8;
                b[1] = 0x80 | ((c >> 6) & 0x3f) as u8;
                b[2] = 0x80 | (c & 0x3f) as u8;
                3
            }
            _ => {
                b[0] = 0xf0 | (c >> 18) as u8;
                b[1] = 0x80 | ((c >> 12) & 0x3f) as u8;
                b[2] = 0x80 | ((c >> 6) & 0x3f) as u8;
                b[3] = 0x80 | (c & 0x3f) as u8;
                4
            }
        };
        self.push(&b[..len]);
    }
}

impl Default for Text {
    fn default() -> Self {
        Self::new()
    }
}

/// Bytes of white-slide visit marks Run needs: 4 bits per codel.
pub fn visited_len(h: &Header) -> usize {
    (h.codels() * 4).div_ceil(8)
}

/// The command for a move between two colours, as in dist/piet.js.
#[inline(always)]
pub fn command(from: u8, to: u8) -> u8 {
    // Unsigned on purpose: signed remainder is a software routine on sBPF.
    let (f, t) = (from as u32, to as u32);
    (((t / 3 + 6 - f / 3) % 6) * 3 + (t + 18 - f) % 3) as u8
}

struct Picture<'a> {
    grid: &'a [u8],
    labels: &'a [u8],
    blocks: &'a [u8],
    w: usize,
    h: usize,
}

impl Picture<'_> {
    #[inline(always)]
    fn label(&self, cell: usize) -> usize {
        u16::from_le_bytes([self.labels[cell << 1], self.labels[(cell << 1) | 1]]) as usize
    }
    // Offsets use wrapping multiplication: block < 65,535 and checked
    // multiplication is a slow software call on sBPF. Indexing stays checked.
    #[inline(always)]
    fn size(&self, block: usize) -> u32 {
        u32_at(self.blocks, block.wrapping_mul(BLOCK_BYTES))
    }
    #[inline(always)]
    fn exit(&self, block: usize, k: usize) -> u32 {
        u32_at(self.blocks, block.wrapping_mul(BLOCK_BYTES) + 4 + (k << 2))
    }
    #[inline(always)]
    fn next(&self, cell: usize, dir: u8) -> Option<usize> {
        next(cell, dir, self.w, self.h)
    }
}

struct State<'a, 'v> {
    pos: usize,
    dp: u8,
    cc: u8,
    steps: u32,
    vm: Vm<'a>,
    visited: &'v mut [u8],
}

impl State<'_, '_> {
    #[inline(always)]
    fn mark(&mut self, key: usize) -> bool {
        let (byte, bit) = (key >> 3, 1u8 << (key & 7));
        let seen = self.visited[byte] & bit != 0;
        self.visited[byte] |= bit;
        seen
    }

    /// One white slide, as crossWhite in dist/piet.js. Returns false when the
    /// slide repeats itself, which ends the program without an error.
    fn cross_white(&mut self, pic: &Picture, mut cell: usize) -> Result<bool, Fault> {
        let (start, start_dp) = (cell, self.dp);
        let mut marked: u32 = 0;
        let mut looped = false;
        while pic.grid[cell] == WHITE {
            self.vm.travel(1)?;
            if self.mark((cell << 2) | self.dp as usize) {
                looped = true;
                break;
            }
            marked += 1;
            match pic.next(cell, self.dp) {
                Some(n) if pic.grid[n] != BLACK => cell = n,
                _ => {
                    self.cc ^= 1;
                    self.dp = (self.dp + 1) % 4;
                }
            }
        }
        // Clear the marks by walking the same slide again.
        let (mut c, mut dp) = (start, start_dp);
        for _ in 0..marked {
            let key = (c << 2) | dp as usize;
            self.visited[key >> 3] &= !(1u8 << (key & 7));
            match pic.next(c, dp) {
                Some(n) if pic.grid[n] != BLACK => c = n,
                _ => dp = (dp + 1) % 4,
            }
        }
        if looped {
            return Ok(false);
        }
        self.pos = cell;
        self.vm.step()?;
        self.steps += 1;
        Ok(true)
    }

    fn instruction(&mut self, op: u8, size: u32, out: &mut [u64], text: &mut Text) -> Result<(), Fault> {
        let vm = &mut self.vm;
        // Record the text only once the write has succeeded.
        if op == 16 || op == 17 {
            let top = vm.top();
            if op == 16 {
                vm.write_number(out)?;
            } else {
                vm.write_char()?;
            }
            if let Some(v) = top {
                if op == 16 {
                    text.number(v as u64);
                } else {
                    text.char(v as u32);
                }
            }
            return Ok(());
        }
        match op {
            1 => vm.push(size as i128),
            2 => {
                vm.pop();
                Ok(())
            }
            3 => vm.add(),
            4 => vm.sub(),
            5 => vm.mul(),
            6 => vm.div(),
            7 => vm.rem(),
            8 => {
                vm.not();
                Ok(())
            }
            9 => vm.gt(),
            10 => {
                self.dp = vm.pointer(self.dp);
                Ok(())
            }
            11 => {
                if vm.switch() {
                    self.cc ^= 1;
                }
                Ok(())
            }
            12 => vm.dup(),
            13 => {
                vm.roll();
                Ok(())
            }
            14 | 15 => vm.read(),
            _ => Ok(()),
        }
    }
}

/// Runs a sealed canvas on `input`. `visited` must be visited_len() zero bytes;
/// it is left zeroed. Writes the numbers into `out`.
pub fn run(d: &[u8], input: &[u64], visited: &mut [u8], out: &mut [u64; MAX_OUTPUTS], text: &mut Text) -> Result<Done, Fault> {
    let h = canvas::header(d)?;
    if !h.sealed {
        return Err(Fault::NotSealed);
    }
    if visited.len() < visited_len(&h) {
        return Err(Fault::InvalidCanvas);
    }
    let (g, l, b) = canvas::regions(&h);
    let n = h.codels();
    let pic = Picture { grid: &d[g..l], labels: &d[l..l + 2 * n], blocks: &d[b..], w: h.width as usize, h: h.height as usize };
    if pic.grid[0] == BLACK {
        return Err(Fault::StartsOnBlack);
    }
    let mut s = State { pos: 0, dp: 0, cc: 0, steps: 0, vm: Vm::new(input), visited };
    'run: loop {
        s.vm.check()?;
        let from = pic.grid[s.pos];
        if from == WHITE {
            if !s.cross_white(&pic, s.pos)? {
                break;
            }
            continue;
        }
        let block = pic.label(s.pos);
        for i in 0..8 {
            let exit = pic.exit(block, ((s.dp as usize) << 1) | s.cc as usize);
            match (exit != OFF_CANVAS).then_some(exit as usize) {
                Some(to) if pic.grid[to] != BLACK => {
                    if pic.grid[to] == WHITE {
                        if !s.cross_white(&pic, to)? {
                            break 'run;
                        }
                        continue 'run;
                    }
                    let op = command(from, pic.grid[to]);
                    s.pos = to;
                    s.vm.step()?;
                    s.steps += 1;
                    s.instruction(op, pic.size(block), out, text)?;
                    continue 'run;
                }
                _ => {
                    if i % 2 == 1 {
                        s.dp = (s.dp + 1) % 4;
                    } else {
                        s.cc ^= 1;
                    }
                }
            }
        }
        break;
    }
    let count = s.vm.finish(MAX_OUTPUTS, false)?;
    Ok(Done { count, steps: s.steps })
}

#[cfg(test)]
mod tests {
    use super::super::canvas::{data_len, init, seal_with, write_chunk};
    use super::*;

    /// Builds and seals a canvas from codels (fake hash).
    pub fn sealed(w: u16, h: u16, codels: &[u8]) -> Vec<u8> {
        let n = w as usize * h as usize;
        let cap = codels.iter().filter(|c| **c < WHITE).count().max(0) as u16;
        let mut d = vec![0u8; data_len(w, h, cap).unwrap()];
        init(&mut d, &[9; 32], w, h, cap).unwrap();
        for (i, chunk) in codels.chunks(900).enumerate() {
            write_chunk(&mut d, i * 900, chunk).unwrap();
        }
        seal_with(&mut d, &mut vec![0u16; n], |_, _| [0; 32]).unwrap();
        d
    }

    pub fn exec(d: &[u8], input: &[u64]) -> Result<Vec<u64>, Fault> {
        exec_text(d, input).map(|(n, _)| n)
    }

    pub fn exec_text(d: &[u8], input: &[u64]) -> Result<(Vec<u64>, String), Fault> {
        let h = canvas::header(d).unwrap();
        let mut visited = vec![0u8; visited_len(&h)];
        let mut out = [0u64; MAX_OUTPUTS];
        let mut text = Text::new();
        let r = run(d, input, &mut visited, &mut out, &mut text)
            .map(|done| (out[..done.count].to_vec(), String::from_utf8(text.as_bytes().to_vec()).unwrap() + if text.cut { "..." } else { "" }));
        if r.is_ok() {
            assert!(visited.iter().all(|b| *b == 0), "visit marks left behind");
        }
        r
    }

    fn parse(text: &str) -> (u16, u16, Vec<u8>) {
        let mut it = text.split_whitespace();
        let w: u16 = it.next().unwrap().parse().unwrap();
        let h: u16 = it.next().unwrap().parse().unwrap();
        let codels = it.next().unwrap().bytes().map(code).collect();
        (w, h, codels)
    }
    /// Codels are written one per character: 0-9 then a-j for 10-19.
    fn code(c: u8) -> u8 {
        if c.is_ascii_digit() {
            c - b'0'
        } else {
            c - b'a' + 10
        }
    }

    /// Text in the corpus is hex UTF-8 ("-" for none).
    fn unhex(s: &str) -> String {
        if s == "-" {
            return String::new();
        }
        let b: Vec<u8> = (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect();
        String::from_utf8(b).unwrap()
    }

    #[test]
    fn text_log_is_the_browser_output() {
        let (w, h, c) = parse(include_str!("../fixtures/piet.codels"));
        let d = sealed(w, h, &c);
        assert_eq!(exec_text(&d, &[100]), Ok((vec![20, 80], "20\n80".to_string())));
        let mut t = Text::new();
        t.char(0x41);
        t.char(0xe9);
        t.char(0x20ac);
        t.char(0x1f600);
        assert_eq!(t.as_bytes(), "Aé€😀".as_bytes());
        for _ in 0..100 {
            t.number(12345);
        }
        assert!(t.cut && t.len <= TEXT_BYTES);
    }

    #[test]
    fn commands_match_the_browser_table() {
        assert_eq!(command(0, 1), 1); // lighter -> normal: Push
        assert_eq!(command(0, 2), 2); // Pop
        assert_eq!(command(0, 3), 3); // one hue: Add
        assert_eq!(command(17, 0), 4); // one hue on, one step lighter: Subtract
        assert_eq!(command(0, 17), 17);
        assert_eq!(command(4, 4), 0);
    }

    #[test]
    fn logo_splits_100_into_20_then_80() {
        let (w, h, c) = parse(include_str!("../fixtures/piet.codels"));
        let d = sealed(w, h, &c);
        assert_eq!(exec(&d, &[100]), Ok(vec![20, 80]));
        assert_eq!(exec(&d, &[]), Err(Fault::InputMissing));
    }

    #[test]
    fn edited_logo_splits_100_into_25_then_75() {
        let (w, h, mut c) = parse(include_str!("../fixtures/piet.codels"));
        c[40] = c[41];
        let d = sealed(w, h, &c);
        assert_eq!(exec(&d, &[100]), Ok(vec![25, 75]));
    }

    #[test]
    fn loop_counts_down() {
        let (w, h, c) = parse(include_str!("../fixtures/loop.codels"));
        let d = sealed(w, h, &c);
        assert_eq!(exec(&d, &[5]), Ok(vec![5, 4, 3, 2, 1]));
    }

    #[test]
    fn black_start_and_unsealed_are_refused() {
        let d = sealed(2, 1, &[19, 0]);
        assert_eq!(exec(&d, &[]), Err(Fault::StartsOnBlack));
        let mut d = vec![0u8; data_len(1, 1, 1).unwrap()];
        init(&mut d, &[1; 32], 1, 1, 1).unwrap();
        let mut out = [0u64; MAX_OUTPUTS];
        assert_eq!(run(&d, &[], &mut [0u8; 1], &mut out, &mut Text::new()), Err(Fault::NotSealed));
    }

    #[test]
    fn white_loops_end_quietly() {
        // All white: the slide repeats, the program ends with no output.
        let d = sealed(3, 3, &[18; 9]);
        assert_eq!(exec(&d, &[]), Ok(vec![]));
        // A lone colour codel with no exits ends at once.
        let d = sealed(1, 1, &[5]);
        assert_eq!(exec(&d, &[]), Ok(vec![]));
    }

    /// Cases generated from dist/piet.js by backend/easel/make-corpus.mjs:
    /// "w h codels | input words | ok n n .. or fault code".
    #[test]
    fn corpus_matches_the_browser() {
        let text = include_str!("../fixtures/corpus.txt");
        let mut cases = 0;
        for line in text.lines().filter(|l| !l.is_empty() && !l.starts_with('#')) {
            let parts: Vec<&str> = line.split('|').map(str::trim).collect();
            let (w, h, c) = parse(parts[0]);
            let words: Vec<u64> = parts[1].split_whitespace().map(|s| s.parse().unwrap()).collect();
            let d = sealed(w, h, &c);
            let got = exec_text(&d, &words);
            let mut want = parts[2].split_whitespace();
            match want.next().unwrap() {
                "ok" => {
                    let text = unhex(want.next().unwrap());
                    assert_eq!(got, Ok((want.map(|s| s.parse().unwrap()).collect(), text)), "case {line}")
                }
                "fault" => {
                    let code: u64 = want.next().unwrap().parse().unwrap();
                    assert_eq!(got.map_err(|f| f as u64), Err(code), "case {line}")
                }
                _ => panic!("bad case"),
            }
            cases += 1;
        }
        assert!(cases >= 300, "only {cases} cases");
    }
}
