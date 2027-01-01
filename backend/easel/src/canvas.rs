//! Canvas account layout, InitCanvas, WriteChunk and Seal's block labelling.
//! Pure functions over the account bytes, so they run in host tests too.
#![forbid(unsafe_code)]

use super::Fault;

pub const MAGIC: [u8; 8] = *b"PIETCNV1";
pub const HEADER: usize = 88;
pub const BLOCK_BYTES: usize = 36;
/// Labels are u16 and the Seal stack holds u16 codel indices.
pub const MAX_CODELS: usize = 65536;
pub const NONE: u16 = 0xffff;
/// Extra Seal work counted per block (writing its record costs about two codels).
pub const BLOCK_WORK: u32 = 2;
/// A block exit that leaves the canvas.
pub const OFF_CANVAS: u32 = u32::MAX;
pub const WHITE: u8 = 18;
pub const BLACK: u8 = 19;

const AUTHORITY: usize = 8;
const WIDTH: usize = 40;
const HEIGHT: usize = 42;
const CAPACITY: usize = 44;
const SEALED: usize = 46;
const LABELLING: usize = 47;
const BLOCKS: usize = 48;
const CURSOR: usize = 50;
const HASH: usize = 56;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Header {
    pub authority: [u8; 32],
    pub width: u16,
    pub height: u16,
    pub capacity: u16,
    pub sealed: bool,
    /// Seal has started (it may take several transactions); no more writes.
    pub labelling: bool,
    pub blocks: u16,
    pub hash: [u8; 32],
}

impl Header {
    pub fn codels(&self) -> usize {
        self.width as usize * self.height as usize
    }
}

/// Bytes a canvas account needs, or None for an unsupported size.
pub fn data_len(width: u16, height: u16, capacity: u16) -> Option<usize> {
    let n = width as usize * height as usize;
    if n == 0 || n > MAX_CODELS || capacity as usize > n || capacity == NONE {
        return None;
    }
    Some(HEADER + 3 * n + BLOCK_BYTES * capacity as usize)
}

#[inline(always)]
fn u16_at(d: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([d[at], d[at + 1]])
}
#[inline(always)]
pub fn u32_at(d: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([d[at], d[at + 1], d[at + 2], d[at + 3]])
}
#[inline(always)]
fn put_u16(d: &mut [u8], at: usize, v: u16) {
    d[at..at + 2].copy_from_slice(&v.to_le_bytes());
}
#[inline(always)]
fn put_u32(d: &mut [u8], at: usize, v: u32) {
    d[at..at + 4].copy_from_slice(&v.to_le_bytes());
}

/// Reads and checks the header: magic, size and length must agree.
pub fn header(d: &[u8]) -> Result<Header, Fault> {
    if d.len() < HEADER || d[0..8] != MAGIC {
        return Err(Fault::InvalidCanvas);
    }
    let (width, height, capacity) = (u16_at(d, WIDTH), u16_at(d, HEIGHT), u16_at(d, CAPACITY));
    if data_len(width, height, capacity) != Some(d.len()) || d[SEALED] > 1 || d[LABELLING] > 1 {
        return Err(Fault::InvalidCanvas);
    }
    let mut authority = [0u8; 32];
    authority.copy_from_slice(&d[AUTHORITY..AUTHORITY + 32]);
    let mut hash = [0u8; 32];
    hash.copy_from_slice(&d[HASH..HASH + 32]);
    Ok(Header { authority, width, height, capacity, sealed: d[SEALED] == 1, labelling: d[LABELLING] == 1, blocks: u16_at(d, BLOCKS), hash })
}

/// Offsets of the three regions after the header.
pub fn regions(h: &Header) -> (usize, usize, usize) {
    let n = h.codels();
    (HEADER, HEADER + n, HEADER + 3 * n)
}

pub fn grid<'a>(d: &'a [u8], h: &Header) -> &'a [u8] {
    let (g, l, _) = regions(h);
    &d[g..l]
}

pub fn dims_bytes(h: &Header) -> [u8; 4] {
    let w = h.width.to_le_bytes();
    let hh = h.height.to_le_bytes();
    [w[0], w[1], hh[0], hh[1]]
}

/// InitCanvas: the account must be fresh (header all zeros) and exactly the right size.
pub fn init(d: &mut [u8], authority: &[u8; 32], width: u16, height: u16, capacity: u16) -> Result<(), Fault> {
    if d.len() < HEADER {
        return Err(Fault::InvalidCanvas);
    }
    if d[..HEADER].iter().any(|b| *b != 0) {
        return Err(Fault::AlreadyInitialised);
    }
    match data_len(width, height, capacity) {
        None => return Err(Fault::InvalidSize),
        Some(len) if len != d.len() => return Err(Fault::InvalidCanvas),
        _ => {}
    }
    d[0..8].copy_from_slice(&MAGIC);
    d[AUTHORITY..AUTHORITY + 32].copy_from_slice(authority);
    put_u16(d, WIDTH, width);
    put_u16(d, HEIGHT, height);
    put_u16(d, CAPACITY, capacity);
    Ok(())
}

/// WriteChunk: codels at `offset`, before Seal only. Fresh codels are 0 (light red).
pub fn write_chunk(d: &mut [u8], offset: usize, codels: &[u8]) -> Result<(), Fault> {
    let h = header(d)?;
    if h.sealed {
        return Err(Fault::Sealed);
    }
    if h.labelling {
        return Err(Fault::SealInProgress);
    }
    let n = h.codels();
    if offset > n || codels.len() > n - offset {
        return Err(Fault::ChunkOutOfRange);
    }
    if codels.iter().any(|c| *c > BLACK) {
        return Err(Fault::InvalidColour);
    }
    d[HEADER + offset..HEADER + offset + codels.len()].copy_from_slice(codels);
    Ok(())
}

/// The neighbour of `cell` in direction `dir` (0 right, 1 down, 2 left, 3 up).
#[inline(always)]
pub fn next(cell: usize, dir: u8, w: usize, h: usize) -> Option<usize> {
    let (x, y) = (cell % w, cell / w);
    match dir & 3 {
        0 if x + 1 < w => Some(cell + 1),
        1 if y + 1 < h => Some(cell + w),
        2 if x > 0 => Some(cell - 1),
        3 if y > 0 => Some(cell - w),
        _ => None,
    }
}

/// Seal, first half: labels every colour codel with its block and writes each
/// block's size and its 8 exit codels, chosen exactly as dist/piet.js does
/// (furthest along the direction pointer, then furthest to the chooser's side).
/// `stack` must hold one entry per codel. Returns the number of blocks.
pub fn label(d: &mut [u8], stack: &mut [u16]) -> Result<u16, Fault> {
    label_step(d, stack, u32::MAX).map(|done| done.unwrap_or(0))
}

/// Seal work a codel costs in `label_step`'s budget: a block's size plus
/// BLOCK_WORK when the codel starts a new block, otherwise 1. Clients plan
/// budgets with the same rule (backend/easel/client.mjs sealBudgets).
///
/// One step of labelling, so a large picture can be sealed over several
/// transactions. Starting at the stored cursor, takes whole blocks until the
/// work done reaches `budget`, then stores the cursor. Returns Some(blocks)
/// once every codel is done. The first step checks the colours, clears the
/// labels and stops further writes.
pub fn label_step(d: &mut [u8], stack: &mut [u16], budget: u32) -> Result<Option<u16>, Fault> {
    let h = header(d)?;
    if h.sealed {
        return Err(Fault::Sealed);
    }
    let (w, hh, n) = (h.width as usize, h.height as usize, h.codels());
    if stack.len() < n {
        return Err(Fault::InvalidCanvas);
    }
    let (g, l, b) = regions(&h);
    if !h.labelling {
        if d[g..l].iter().any(|c| *c > BLACK) {
            return Err(Fault::InvalidColour);
        }
        d[l..l + (n << 1)].fill(0xff); // every label NONE
        d[LABELLING] = 1;
        put_u16(d, BLOCKS, 0);
        put_u32(d, CURSOR, 0);
    }
    let mut count = u16_at(d, BLOCKS) as usize;
    let mut seed = u32_at(d, CURSOR) as usize;
    let mut work: u32 = 0;
    while seed < n {
        if work >= budget {
            break;
        }
        let colour = d[g + seed];
        if colour >= WHITE || u16_at(d, l + (seed << 1)) != NONE {
            seed += 1;
            work = work.saturating_add(1);
            continue;
        }
        if count >= h.capacity as usize {
            return Err(Fault::TooManyBlocks);
        }
        let id = count as u16;
        count += 1;
        put_u16(d, l + (seed << 1), id);
        stack[0] = seed as u16;
        let mut top = 1usize;
        let mut size: u32 = 0;
        // The block's extremes. dist/piet.js picks, for each direction pointer,
        // the codels furthest along it, then the one furthest to the chooser's
        // side (left of the pointer for cc 0, right for cc 1). Tracking the
        // extremes gives the same codels as its scores, without multiplying.
        let (sx, sy) = (seed % w, seed / w);
        let (mut max_x, mut r_lo, mut r_hi) = (sx, sy, sy); // right: y range at max x
        let (mut max_y, mut d_lo, mut d_hi) = (sy, sx, sx); // down: x range at max y
        let (mut min_x, mut l_lo, mut l_hi) = (sx, sy, sy); // left: y range at min x
        let (mut min_y, mut u_lo, mut u_hi) = (sy, sx, sx); // up: x range at min y
        while top > 0 {
            top -= 1;
            let cell = stack[top] as usize;
            size += 1;
            let (x, y) = (cell % w, cell / w);
            if x > max_x {
                (max_x, r_lo, r_hi) = (x, y, y);
            } else if x == max_x {
                r_lo = r_lo.min(y);
                r_hi = r_hi.max(y);
            }
            if y > max_y {
                (max_y, d_lo, d_hi) = (y, x, x);
            } else if y == max_y {
                d_lo = d_lo.min(x);
                d_hi = d_hi.max(x);
            }
            if x < min_x {
                (min_x, l_lo, l_hi) = (x, y, y);
            } else if x == min_x {
                l_lo = l_lo.min(y);
                l_hi = l_hi.max(y);
            }
            if y < min_y {
                (min_y, u_lo, u_hi) = (y, x, x);
            } else if y == min_y {
                u_lo = u_lo.min(x);
                u_hi = u_hi.max(x);
            }
            // Same-coloured, unlabelled neighbours join the block.
            macro_rules! visit {
                ($nb:expr) => {{
                    let nb = $nb;
                    if d[g + nb] == colour && u16_at(d, l + (nb << 1)) == NONE {
                        put_u16(d, l + (nb << 1), id);
                        stack[top] = nb as u16;
                        top += 1;
                    }
                }};
            }
            if x + 1 < w {
                visit!(cell + 1);
            }
            if y + 1 < hh {
                visit!(cell + w);
            }
            if x > 0 {
                visit!(cell - 1);
            }
            if y > 0 {
                visit!(cell - w);
            }
        }
        // Store where the pointer lands from each exit codel (index dp*2+cc),
        // so Run needs no neighbour arithmetic for colour-to-colour moves.
        // Wrapping multiplication: y < h and x < w, so y·w + x < 65,536; checked
        // multiplication is a slow software call on sBPF.
        let at = |x: usize, y: usize| y.wrapping_mul(w).wrapping_add(x) as u32;
        let right = |y: usize| if max_x + 1 < w { at(max_x + 1, y) } else { OFF_CANVAS };
        let down = |x: usize| if max_y + 1 < hh { at(x, max_y + 1) } else { OFF_CANVAS };
        let left = |y: usize| if min_x > 0 { at(min_x - 1, y) } else { OFF_CANVAS };
        let up = |x: usize| if min_y > 0 { at(x, min_y - 1) } else { OFF_CANVAS };
        let exits = [right(r_lo), right(r_hi), down(d_hi), down(d_lo), left(l_hi), left(l_lo), up(u_lo), up(u_hi)];
        let rec = b + (id as usize).wrapping_mul(BLOCK_BYTES);
        put_u32(d, rec, size);
        for (k, e) in exits.iter().enumerate() {
            put_u32(d, rec + 4 + (k << 2), *e);
        }
        work = work.saturating_add(size + BLOCK_WORK);
        seed += 1;
    }
    put_u16(d, BLOCKS, count as u16);
    put_u32(d, CURSOR, seed as u32);
    Ok(if seed >= n { Some(count as u16) } else { None })
}

/// Seal, second half: stores the hash and seals. Nothing can change afterwards.
pub fn finish_seal(d: &mut [u8], hash: &[u8; 32]) {
    d[HASH..HASH + 32].copy_from_slice(hash);
    d[SEALED] = 1;
}

/// Seal for host tests and tools, with a caller-supplied hash function.
pub fn seal_with(d: &mut [u8], stack: &mut [u16], hash: impl FnOnce(&[u8; 4], &[u8]) -> [u8; 32]) -> Result<u16, Fault> {
    let blocks = label(d, stack)?;
    let h = header(d)?;
    let digest = hash(&dims_bytes(&h), grid(d, &h));
    finish_seal(d, &digest);
    Ok(blocks)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh(w: u16, h: u16, cap: u16) -> Vec<u8> {
        let mut d = vec![0u8; data_len(w, h, cap).unwrap()];
        init(&mut d, &[7; 32], w, h, cap).unwrap();
        d
    }

    #[test]
    fn init_checks_size_and_freshness() {
        assert_eq!(data_len(0, 5, 0), None);
        assert_eq!(data_len(256, 257, 1), None);
        assert_eq!(data_len(256, 256, 1), Some(HEADER + 3 * 65536 + 36));
        assert_eq!(data_len(2, 2, 5), None);
        let mut d = vec![0u8; data_len(4, 4, 3).unwrap()];
        assert_eq!(init(&mut d, &[1; 32], 4, 4, 4), Err(Fault::InvalidCanvas));
        assert_eq!(init(&mut d, &[1; 32], 0, 4, 0), Err(Fault::InvalidSize));
        init(&mut d, &[1; 32], 4, 4, 3).unwrap();
        assert_eq!(init(&mut d, &[1; 32], 4, 4, 3), Err(Fault::AlreadyInitialised));
        let h = header(&d).unwrap();
        assert_eq!((h.width, h.height, h.capacity, h.sealed, h.authority), (4, 4, 3, false, [1; 32]));
        d[0] = b'X';
        assert_eq!(header(&d), Err(Fault::InvalidCanvas));
    }

    #[test]
    fn chunks_are_bounded_and_coloured() {
        let mut d = fresh(3, 2, 6);
        assert_eq!(write_chunk(&mut d, 4, &[1, 2, 3]), Err(Fault::ChunkOutOfRange));
        assert_eq!(write_chunk(&mut d, 7, &[]), Err(Fault::ChunkOutOfRange));
        assert_eq!(write_chunk(&mut d, usize::MAX, &[1]), Err(Fault::ChunkOutOfRange));
        assert_eq!(write_chunk(&mut d, 0, &[20]), Err(Fault::InvalidColour));
        write_chunk(&mut d, 3, &[18, 19, 4]).unwrap();
        assert_eq!(&d[HEADER..HEADER + 6], &[0, 0, 0, 18, 19, 4]);
    }

    #[test]
    fn seal_labels_blocks_and_freezes() {
        // 3x2: [1 1 18 / 2 1 19] -> blocks {0,1,4} colour 1 and {3} colour 2.
        let mut d = fresh(3, 2, 2);
        write_chunk(&mut d, 0, &[1, 1, 18, 2, 1, 19]).unwrap();
        let mut stack = vec![0u16; 6];
        let blocks = seal_with(&mut d, &mut stack, |dims, g| {
            let mut x = [0u8; 32];
            x[..4].copy_from_slice(dims);
            x[4..10].copy_from_slice(g);
            x
        })
        .unwrap();
        assert_eq!(blocks, 2);
        let h = header(&d).unwrap();
        assert!(h.sealed);
        assert_eq!(&h.hash[..10], &[3, 0, 2, 0, 1, 1, 18, 2, 1, 19]);
        let (_, l, b) = regions(&h);
        let labels: Vec<u16> = (0..6).map(|i| u16_at(&d, l + 2 * i)).collect();
        assert_eq!(labels, vec![0, 0, NONE, 1, 0, NONE]);
        assert_eq!(u32_at(&d, b), 3);
        // dp right, cc left (k=0): the edge codel is the upper of the furthest-right
        // cells (1 and 4), cell 1; the pointer lands on cell 2.
        assert_eq!(u32_at(&d, b + 4), 2);
        // dp right, cc right (k=1): the lower one, cell 4, lands on cell 5.
        assert_eq!(u32_at(&d, b + 8), 5);
        // dp up, cc left (k=6): furthest up is row 0 (cells 0, 1), leftmost is 0; up leaves the canvas.
        assert_eq!(u32_at(&d, b + 4 + 6 * 4), OFF_CANVAS);
        assert_eq!(write_chunk(&mut d, 0, &[3]), Err(Fault::Sealed));
        assert_eq!(label(&mut d, &mut stack), Err(Fault::Sealed));
    }

    /// The exits Seal stores equal dist/piet.js's score rule, on random pictures.
    #[test]
    fn exits_match_the_browser_score_rule() {
        let mut seed: u64 = 12345;
        let mut rand = |m: u64| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) % m
        };
        for _ in 0..300 {
            let (w, h) = (1 + rand(9) as usize, 1 + rand(9) as usize);
            let palette = 1 + rand(5);
            let codels: Vec<u8> = (0..w * h).map(|_| [0u8, 4, 18, 19, 7][rand(palette) as usize]).collect();
            let cap = codels.iter().filter(|c| **c < WHITE).count() as u16;
            let mut d = vec![0u8; data_len(w as u16, h as u16, cap).unwrap()];
            init(&mut d, &[1; 32], w as u16, h as u16, cap).unwrap();
            write_chunk(&mut d, 0, &codels).unwrap();
            let blocks = label(&mut d, &mut vec![0u16; w * h]).unwrap() as usize;
            let hd = header(&d).unwrap();
            let (_, l, b) = regions(&hd);
            for blk in 0..blocks {
                let cells: Vec<usize> = (0..w * h).filter(|&i| u16_at(&d, l + 2 * i) as usize == blk).collect();
                assert_eq!(u32_at(&d, b + BLOCK_BYTES * blk) as usize, cells.len());
                for k in 0..8 {
                    let (dir, cc) = (k / 2, k % 2);
                    let (dx, dy) = [(1i64, 0i64), (0, 1), (-1, 0), (0, -1)][dir];
                    let side = if cc == 1 { -1 } else { 1 };
                    let span = (w + h) as i64;
                    let best = *cells
                        .iter()
                        .max_by_key(|&&c| {
                            let (x, y) = ((c % w) as i64, (c / w) as i64);
                            (dx * x + dy * y) * span + side * (dy * x - dx * y)
                        })
                        .unwrap();
                    let want = next(best, dir as u8, w, h).map_or(OFF_CANVAS, |c| c as u32);
                    assert_eq!(u32_at(&d, b + BLOCK_BYTES * blk + 4 + 4 * k), want, "{w}x{h} {codels:?} block {blk} k {k}");
                }
            }
        }
    }

    /// Sealing in many small steps gives the same account as one step.
    #[test]
    fn stepwise_seal_matches_one_step() {
        let (w, h) = (13u16, 9u16);
        let codels: Vec<u8> = (0..117u32).map(|i| [0u8, 4, 18, 19, 7, 4][((i * 7 + i / 5) % 6) as usize]).collect();
        let cap = codels.iter().filter(|c| **c < WHITE).count() as u16;
        let mut one = vec![0u8; data_len(w, h, cap).unwrap()];
        init(&mut one, &[1; 32], w, h, cap).unwrap();
        write_chunk(&mut one, 0, &codels).unwrap();
        let mut many = one.clone();
        let blocks = label(&mut one, &mut [0u16; 117]).unwrap();
        let mut steps = 0;
        loop {
            steps += 1;
            if let Some(b) = label_step(&mut many, &mut [0u16; 117], 1 + steps % 5).unwrap() {
                assert_eq!(b, blocks);
                break;
            }
            assert_eq!(write_chunk(&mut many, 0, &[1]), Err(Fault::SealInProgress));
        }
        assert!(steps > 10);
        assert_eq!(one, many);
    }

    #[test]
    fn too_many_blocks_is_refused() {
        let mut d = fresh(2, 1, 1);
        write_chunk(&mut d, 0, &[0, 1]).unwrap();
        assert_eq!(label(&mut d, &mut [0u16; 2]), Err(Fault::TooManyBlocks));
    }
}
