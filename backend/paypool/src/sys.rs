//! Solana syscalls without dependencies. SBPF v3 (the only version mainnet
//! accepts for new deployments since SIMD-0500) calls syscalls by the murmur3
//! hash of their name; older versions link them by symbol. Same scheme as the
//! `solana-define-syscall` crate (Apache-2.0).
#![allow(dead_code)]

/// Rent sysvar address, SysvarRent111111111111111111111111111111111.
pub const RENT_SYSVAR_ID: [u8; 32] = [
    6, 167, 213, 23, 25, 44, 92, 81, 33, 140, 201, 76, 61, 74, 241, 127, 88, 218, 238, 8, 155, 161, 253, 68, 227, 219,
    217, 138, 0, 0, 0, 0,
];

/// Clock sysvar address, SysvarC1ock11111111111111111111111111111111.
pub const CLOCK_SYSVAR_ID: [u8; 32] = [
    6, 167, 213, 23, 24, 199, 116, 201, 40, 86, 99, 152, 105, 29, 94, 182, 139, 94, 184, 163, 155, 75, 109, 92, 115,
    85, 91, 33, 0, 0, 0, 0,
];

#[cfg(target_feature = "static-syscalls")]
const fn murmur3_32(buf: &[u8]) -> u32 {
    const fn pre_mix(b: [u8; 4]) -> u32 {
        u32::from_le_bytes(b).wrapping_mul(0xcc9e2d51).rotate_left(15).wrapping_mul(0x1b873593)
    }
    let mut hash: u32 = 0;
    let mut i = 0;
    while i < buf.len() / 4 {
        hash ^= pre_mix([buf[i * 4], buf[i * 4 + 1], buf[i * 4 + 2], buf[i * 4 + 3]]);
        hash = hash.rotate_left(13).wrapping_mul(5).wrapping_add(0xe6546b64);
        i += 1;
    }
    match buf.len() % 4 {
        1 => hash ^= pre_mix([buf[i * 4], 0, 0, 0]),
        2 => hash ^= pre_mix([buf[i * 4], buf[i * 4 + 1], 0, 0]),
        3 => hash ^= pre_mix([buf[i * 4], buf[i * 4 + 1], buf[i * 4 + 2], 0]),
        _ => {}
    }
    hash ^= buf.len() as u32;
    hash ^= hash >> 16;
    hash = hash.wrapping_mul(0x85ebca6b);
    hash ^= hash >> 13;
    hash = hash.wrapping_mul(0xc2b2ae35);
    hash ^ (hash >> 16)
}

macro_rules! syscall {
    (fn $name:ident($($arg:ident: $typ:ty),*) -> $ret:ty) => {
        #[cfg(target_feature = "static-syscalls")]
        #[inline(always)]
        pub unsafe fn $name($($arg: $typ),*) -> $ret {
            #[repr(usize)]
            enum Code { Hash = murmur3_32(stringify!($name).as_bytes()) as usize }
            let f: extern "C" fn($($typ),*) -> $ret = core::mem::transmute(Code::Hash);
            f($($arg),*)
        }
        #[cfg(not(target_feature = "static-syscalls"))]
        #[inline(always)]
        pub unsafe fn $name($($arg: $typ),*) -> $ret {
            extern "C" { fn $name($($arg: $typ),*) -> $ret; }
            $name($($arg),*)
        }
    };
}

syscall!(fn sol_set_return_data(data: *const u8, length: u64) -> ());
syscall!(fn sol_get_sysvar(sysvar_id: *const u8, result: *mut u8, offset: u64, length: u64) -> u64);
syscall!(fn abort() -> !);
