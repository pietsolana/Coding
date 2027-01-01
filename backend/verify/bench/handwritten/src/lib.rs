//! Benchmark baseline, written by hand: the Piet logo's fee split without Piet.
//! Same interface as the compiled picture: no accounts, 8 bytes of
//! instruction data (u64 amount, little-endian), return data community then
//! creator as two u64 values. community = amount / 5, creator = the rest.
#![cfg_attr(target_os = "solana", no_std)]
#[cfg(target_os = "solana")]
mod sys;

/// (community, creator) for an amount. Never loses a lamport.
pub fn split(amount: u64) -> (u64, u64) {
    let community = amount / 5;
    (community, amount - community)
}

#[cfg(test)]
mod tests {
    #[test]
    fn conserves() {
        for a in [0u64, 1, 7, 100, 101, 999_999, u64::MAX] {
            let (c, k) = super::split(a);
            assert_eq!(c + k, a);
        }
        assert_eq!(super::split(100), (20, 80));
    }
}

#[cfg(target_os = "solana")]
mod entry {
    use super::sys::{abort, sol_set_return_data};

    /// # Safety
    /// Called only by the runtime with a valid serialized input buffer.
    #[no_mangle]
    pub unsafe extern "C" fn entrypoint(input: *mut u8) -> u64 {
        if core::ptr::read_unaligned(input as *const u64) != 0 {
            return 1;
        }
        if core::ptr::read_unaligned(input.add(8) as *const u64) != 8 {
            return 2;
        }
        let amount = core::ptr::read_unaligned(input.add(16) as *const u64);
        let (community, creator) = super::split(amount);
        let out = [community, creator];
        sol_set_return_data(out.as_ptr() as *const u8, 16);
        0
    }

    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo) -> ! {
        unsafe { abort() }
    }
}
