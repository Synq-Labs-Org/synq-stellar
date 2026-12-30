//! Random payments through the router: money only goes where the signed call says, a fee never passes its cap, an
//! intent is paid once, and the router keeps nothing.

use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{Address, BytesN, Env, Map};
use sync_payment_router::{Fee, PaymentRouter, PaymentRouterClient};

const CAP: i128 = 1_000;

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

#[test]
fn random_payments_move_exactly_what_was_signed() {
    let (mut paid, mut refused) = (0_u32, 0_u32);
    for seed in 1..=20_u64 {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(100);
        let issue = || {
            env.register_stellar_asset_contract_v2(Address::generate(&env))
                .address()
        };
        let (token, other) = (issue(), issue());
        let fee_to = Address::generate(&env);
        let mut caps = Map::new(&env);
        caps.set(token.clone(), CAP);
        let code = BytesN::from_array(&env, &[1; 32]);
        let router = env.register(
            PaymentRouter,
            (
                fee_to.clone(),
                caps,
                code.clone(),
                code.clone(),
                code,
                Address::generate(&env),
            ),
        );
        let client = PaymentRouterClient::new(&env, &router);
        let people: [Address; 4] = core::array::from_fn(|_| Address::generate(&env));
        let mut held = [10_000_i128; 4];
        for p in &people {
            StellarAssetClient::new(&env, &token).mint(p, &10_000);
            StellarAssetClient::new(&env, &other).mint(p, &10_000);
        }
        let mut fees = 0_i128;
        let mut used: std::vec::Vec<(usize, u8)> = std::vec::Vec::new();
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15 ^ (seed * 6_151));
        for _ in 0..150 {
            let from = rng.below(4) as usize;
            let to = rng.below(4) as usize;
            let amount = rng.below(3_000) as i128 - 100;
            let take = rng.below(1_300) as i128 - 100;
            let intent = rng.below(40) as u8;
            let now = env.ledger().sequence();
            let expires = now + rng.below(20) as u32 - 3;
            let wrong_token = rng.below(10) == 0;
            let moved = if wrong_token { &other } else { &token };
            let fee = Fee {
                token: moved.clone(),
                amount: take,
                expires_ledger: expires,
                id: BytesN::from_array(&env, &[intent; 32]),
            };
            let done = client
                .try_pay(&people[from], moved, &people[to], &amount, &fee)
                .is_ok();
            if done {
                paid += 1;
                assert!(!wrong_token, "a token with no cap was moved");
                assert!(amount > 0 && (0..=CAP).contains(&take), "{amount} {take}");
                assert!(expires >= now, "an expired payment was taken");
                assert!(!used.contains(&(from, intent)), "an intent was paid twice");
                used.push((from, intent));
                held[from] -= amount + take;
                held[to] += amount;
                fees += take;
            } else {
                refused += 1;
            }
            let of = |who: &Address| TokenClient::new(&env, &token).balance(who);
            for (p, expected) in people.iter().zip(held) {
                assert_eq!(of(p), expected);
                assert_eq!(TokenClient::new(&env, &other).balance(p), 10_000);
            }
            assert_eq!(of(&fee_to), fees);
            assert_eq!(of(&router), 0);
            if rng.below(8) == 0 {
                env.ledger().set_sequence_number(now + rng.below(5) as u32);
            }
        }
    }
    std::println!("paid {paid}, refused {refused}");
    assert!(paid > 200 && refused > 200);
}
