//! Fixed-point discounting. `factor` returns a lower bound of `(1 + rate)^(secs / year)` from two truncated
//! series with only positive terms; callers add [`slack`] in the direction that protects them.

use soroban_sdk::Env;
use sync_common::mul_div_floor;

/// 1e18 fixed point.
pub const ONE: i128 = 1_000_000_000_000_000_000;
pub const YEAR: i128 = 31_536_000;

/// Far above the series truncation error, far below anything economically visible.
pub fn slack(x: i128) -> i128 {
    x / 1_000_000_000 + 2
}

/// `rate` and the result are 1e18 fixed point. `rate` in [0, ONE] and `secs` at most five years.
pub fn factor(env: &Env, rate: i128, secs: u64) -> Option<i128> {
    // ln(1 + r) = 2 * atanh(r / (2 + r))
    let z = mul_div_floor(env, rate, ONE, 2 * ONE + rate)?;
    let z2 = mul_div_floor(env, z, z, ONE)?;
    let (mut term, mut ln, mut k) = (z, 0i128, 1i128);
    while term > 0 {
        ln += term / k;
        term = mul_div_floor(env, term, z2, ONE)?;
        k += 2;
    }
    let x = mul_div_floor(env, 2 * ln, secs as i128, YEAR)?;
    let (mut term, mut sum, mut n) = (ONE, ONE, 1i128);
    while term > 0 {
        term = mul_div_floor(env, term, x, ONE)? / n;
        sum = sum.checked_add(term)?;
        n += 1;
    }
    Some(sum)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn factor_matches_reference_values_from_below() {
        let env = Env::default();
        // (rate, seconds, floor((1 + r)^(secs / year) * 1e18) from exact decimal arithmetic)
        for (rate, secs, exact) in [
            (ONE / 10, YEAR as u64, 1_100_000_000_000_000_000i128),
            (ONE / 10, 2 * YEAR as u64, 1_210_000_000_000_000_000),
            (ONE, 5 * YEAR as u64, 32 * ONE),
            (21 * ONE / 100, YEAR as u64 / 2, 1_100_000_000_000_000_000),
            (ONE / 10, 0, ONE),
        ] {
            let got = factor(&env, rate, secs).unwrap();
            assert!(
                got <= exact && exact - got <= slack(exact),
                "{rate} {secs}: {got}"
            );
        }
    }
}
