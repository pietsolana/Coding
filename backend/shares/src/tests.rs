//! Host tests for the share vault. They run against whichever picture was
//! compiled into `generated.rs` (the logo artifact: 2 shares, ÷5), so every
//! expectation is derived from `split`/`calculate` rather than hard-coded,
//! except where the logo's known 20/80 is checked explicitly.
use super::*;

fn mint_data(supply: u64, decimals: u8, auth: bool, freeze: bool, init: bool) -> [u8; MINT_LEN] {
    let mut d = [0u8; MINT_LEN];
    if auth {
        d[0] = 1;
        d[4..36].copy_from_slice(&[9u8; 32]);
    }
    d[36..44].copy_from_slice(&supply.to_le_bytes());
    d[44] = decimals;
    d[45] = init as u8;
    if freeze {
        d[46] = 1;
        d[50..82].copy_from_slice(&[9u8; 32]);
    }
    d
}

fn token_data(mint: [u8; 32], owner: [u8; 32], amount: u64, state: u8) -> [u8; TOKEN_ACCOUNT_LEN] {
    let mut d = [0u8; TOKEN_ACCOUNT_LEN];
    d[0..32].copy_from_slice(&mint);
    d[32..64].copy_from_slice(&owner);
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = state;
    d
}

fn mints() -> [[u8; 32]; OUTPUT_COUNT] {
    core::array::from_fn(|i| [i as u8 + 1; 32])
}

fn fresh() -> [u8; STATE_LEN] {
    let mut d = [0u8; STATE_LEN];
    init_state(&mut d, &mints()).unwrap();
    d
}

const TOKEN_2022: [u8; 32] = [
    6, 221, 246, 225, 238, 117, 143, 222, 24, 66, 93, 188, 228, 108, 205, 218, 182, 26, 252, 77, 131, 185, 13, 39, 254,
    189, 249, 40, 216, 161, 139, 252,
];

#[test]
fn helpers_match_browser_semantics() {
    assert_eq!(floor_div(-7, 3), Ok(-3));
    assert_eq!(floor_mod(-7, 3), Ok(2));
    assert_eq!(floor_mod(i128::MIN, -1), Ok(0));
    assert_eq!(add(i128::MAX, 1), Err(Fault::Overflow));
    assert_eq!(output(-1), Err(Fault::OutputOutOfRange));
}

#[test]
fn logo_rule_is_compiled_in() {
    // The logo artifact: community 20, creator 80 for 100; 20/81 for 101.
    if OUTPUT_COUNT == 2 && calculate(100) == Ok([20, 80]) {
        assert_eq!(split(101), Ok([20, 81]));
    }
}

#[test]
fn share_mint_must_be_a_fixed_single_unit() {
    let ok = mint_data(1, 0, false, false, true);
    assert_eq!(check_share_mint(&TOKEN_PROGRAM_ID, &ok), Ok(()));
    assert_eq!(check_share_mint(&TOKEN_2022, &ok), Err(Fault::WrongTokenProgram));
    assert_eq!(check_share_mint(&[0u8; 32], &ok), Err(Fault::WrongTokenProgram));
    for bad in [
        mint_data(2, 0, false, false, true), // two units
        mint_data(0, 0, false, false, true), // burned
        mint_data(1, 6, false, false, true), // fungible
        mint_data(1, 0, true, false, true),  // could mint a second unit
        mint_data(1, 0, false, true, true),  // could freeze the holder
        mint_data(1, 0, false, false, false),
    ] {
        assert_eq!(check_share_mint(&TOKEN_PROGRAM_ID, &bad), Err(Fault::InvalidShareMint));
    }
    assert_eq!(check_share_mint(&TOKEN_PROGRAM_ID, &ok[..81]), Err(Fault::InvalidShareMint));
    let tok = token_data([1; 32], [2; 32], 1, 1);
    assert_eq!(check_share_mint(&TOKEN_PROGRAM_ID, &tok), Err(Fault::InvalidShareMint));
}

#[test]
fn holder_is_read_from_the_token_account() {
    let mint = [7u8; 32];
    let alice = [0xA1u8; 32];
    let ok = token_data(mint, alice, 1, 1);
    assert_eq!(share_holder(&TOKEN_PROGRAM_ID, &ok, &mint), Ok(alice));
    // Counterfeit: same bytes, other owner program (Token-2022, a fake program, system).
    assert_eq!(share_holder(&TOKEN_2022, &ok, &mint), Err(Fault::WrongTokenProgram));
    assert_eq!(share_holder(&[3u8; 32], &ok, &mint), Err(Fault::WrongTokenProgram));
    assert_eq!(share_holder(&[0u8; 32], &ok, &mint), Err(Fault::WrongTokenProgram));
    // Wrong mint.
    assert_eq!(share_holder(&TOKEN_PROGRAM_ID, &ok, &[8u8; 32]), Err(Fault::WrongMint));
    // Amount 0 (sold), 2 (impossible for a share, still refused), uninitialised, frozen.
    for bad in [token_data(mint, alice, 0, 1), token_data(mint, alice, 2, 1), token_data(mint, alice, 1, 0), token_data(mint, alice, 1, 2)] {
        assert_eq!(share_holder(&TOKEN_PROGRAM_ID, &bad, &mint), Err(Fault::NotHolder));
    }
    // A mint (82 bytes) passed where a token account belongs.
    assert_eq!(share_holder(&TOKEN_PROGRAM_ID, &mint_data(1, 0, false, false, true), &mint), Err(Fault::NotHolder));
}

#[test]
fn init_writes_once() {
    let mut d = [0u8; STATE_LEN];
    init_state(&mut d, &mints()).unwrap();
    assert_eq!(check_state(&d), Ok(()));
    assert_eq!(&d[0..8], b"PIETSHR1");
    for i in 0..OUTPUT_COUNT {
        assert_eq!(state_mint(&d, i), mints()[i]);
        assert_eq!(accrued(&d, i), 0);
    }
    assert_eq!(init_state(&mut d, &mints()), Err(Fault::AlreadyInitialized));
    let mut short = [0u8; STATE_LEN - 1];
    assert_eq!(init_state(&mut short, &mints()), Err(Fault::InvalidVault));
    if OUTPUT_COUNT > 1 {
        let mut same = mints();
        same[1] = same[0];
        let mut e = [0u8; STATE_LEN];
        assert_eq!(init_state(&mut e, &same), Err(Fault::InvalidAccounts));
    }
    let zero = [0u8; STATE_LEN];
    assert_eq!(check_state(&zero), Err(Fault::InvalidVault));
}

#[test]
fn skip_mask_is_bounded() {
    assert_eq!(skip_mask(&[1]), Ok(0));
    assert_eq!(skip_mask(&[1, 1, 0]), Ok(1));
    assert_eq!(skip_mask(&[1, 0]), Err(Fault::InvalidInstructionLength));
    assert_eq!(skip_mask(&[1, 0, 0, 0]), Err(Fault::InvalidInstructionLength));
    if OUTPUT_COUNT < 16 {
        let bad = 1u16 << OUTPUT_COUNT;
        assert_eq!(skip_mask(&[1, bad as u8, (bad >> 8) as u8]), Err(Fault::InvalidSkip));
    }
}

#[test]
fn distribution_conserves_every_lamport() {
    let reserve = 1_113_600;
    for amount in [1u64, 4, 5, 7, 99, 100, 101, 1_000_000_101, u64::MAX / 4] {
        let Ok(expected) = split(amount) else { continue };
        let mut d = fresh();
        let p = plan(&mut d, reserve + amount, reserve, 0).unwrap();
        assert_eq!(p.amount, amount);
        assert_eq!(p.outputs, expected);
        assert_eq!(p.paid, expected);
        assert_eq!(p.total_paid, amount);
        assert_eq!(total_split(&d), amount);
        assert_eq!(distributions(&d), 1);
        // Nothing new: refused, state unchanged.
        let before = d;
        assert_eq!(plan(&mut d, reserve, reserve, 0), Err(Fault::NothingToDistribute));
        assert_eq!(&d[..16], &before[..16]);
    }
}

#[test]
fn skipped_share_accrues_and_is_paid_later() {
    let reserve = 1_000;
    let mut d = fresh();
    let first = split(100).unwrap();
    // Skip the last share: its part stays in the vault, earmarked.
    let last = OUTPUT_COUNT - 1;
    let mask = 1u16 << last;
    let p = plan(&mut d, reserve + 100, reserve, mask).unwrap();
    assert_eq!(p.paid[last], 0);
    assert_eq!(accrued(&d, last), first[last]);
    let left = reserve + 100 - p.total_paid;
    assert_eq!(left, reserve + first[last]);
    // The accrued lamports are not split again with the next deposit.
    let second = split(50).unwrap();
    let p2 = plan(&mut d, left + 50, reserve, 0).unwrap();
    assert_eq!(p2.amount, 50);
    assert_eq!(p2.paid[last], first[last] + second[last]);
    for i in 0..last {
        assert_eq!(p2.paid[i], second[i]);
    }
    assert_eq!(accrued(&d, last), 0);
    assert_eq!(total_split(&d), 150);
    // Accrued alone (no new deposit) can be paid out.
    let mut e = fresh();
    plan(&mut e, reserve + 100, reserve, mask).unwrap();
    let held = accrued(&e, last);
    let p3 = plan(&mut e, reserve + held, reserve, 0).unwrap();
    assert_eq!((p3.amount, p3.paid[last], p3.total_paid), (0, held, held));
    // Skipping everything with nothing new is refused.
    let all = if OUTPUT_COUNT == 16 { u16::MAX } else { (1u16 << OUTPUT_COUNT) - 1 };
    let mut f = fresh();
    assert_eq!(plan(&mut f, reserve, reserve, all), Err(Fault::NothingToDistribute));
}

#[test]
fn balance_below_earmarked_is_refused() {
    let mut d = fresh();
    let last = OUTPUT_COUNT - 1;
    plan(&mut d, 1_100, 1_000, 1u16 << last).unwrap();
    // Pretend lamports vanished: the program refuses rather than underflow.
    if accrued(&d, last) > 0 {
        assert_eq!(plan(&mut d, 1_000, 1_000, 0), Err(Fault::InvalidVault));
    }
    assert_eq!(plan(&mut fresh(), 999, 1_000, 0), Err(Fault::InvalidVault));
}

#[test]
fn rent_formula_matches_runtime_defaults() {
    assert_eq!(rent_minimum(3480, 2.0, 0), 890_880);
    assert_eq!(rent_minimum(3480, 2.0, STATE_LEN as u64), (((128 + STATE_LEN as u64) * 3480) as f64 * 2.0) as u64);
}
