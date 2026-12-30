# Sync contracts

Build with `stellar contract build --locked` (Rust 1.100.0, Stellar CLI 30.1.0), test with `cargo test`. The released code:

| Contract | Bytes | SHA-256 |
|---|---|---|
| sync_mandate.wasm | 14534 | `fedb4b1e9c741d5fc2e4bd22f44a98f21e63cb057e4b068e64c4fa26b6bfb537` |
| sync_authority.wasm | 15394 | `1598aa8a59657d47ff31c56c3bff93b7013a3691a60a3070db07c33f28833245` |
| sync_group_vault.wasm | 49769 | `2a61566d83b45f449fa01ac349ae0fd9bbf2d4fa12819423be9d9dc5de23484d` |
| sync_deposit_receiver.wasm | 5226 | `babfcdd4ff21b052bb7502c3538b6b69ba92881c46cb83560b299cd8212f04bf` |
| sync_account_factory.wasm | 3243 | `24a3dd6436cbc92c53b36788831ab43ff42c9c9b67a27b2bbc1abd0f1a612081` |
| sync_payment_router.wasm | 13944 | `734fb6461c98d83e88a72aae0bd7ee5fc9bac6adb2441bd71d92c5a673417b23` |
| sync_asset_swap.wasm | 9540 | `27f154218240a9c155848d91a65724bcf2085dd37e0921c099ce5b60dd1b79bf` |
| sync_goal_vault.wasm | 12369 | `43112008a1ff9a742ce2f518bb3c36902d9b5f44ce3e23ac2e6c0074b5dba0ae` |
| sync_venue_defindex.wasm | 8971 | `5792d49ae48831a794ea6832be22ff8862785b798fb64bd892baa0f063b148b1` |
| sync_venue_soroswap.wasm | 14074 | `2b7e0c703f09d37ea4560891ac126298fc8c9de67fde3e4c409a2e2294474aa0` |
| sync_venue_spectra.wasm | 23983 | `0d8ad32f30a4d835804f8fcf51bcc7e4bf65130b9fc0e517f95f17290ba0ea90` |

`sync_asset_swap.wasm` is on the test network at `CDHBFDHLJOSQ74ZWM6FM7UVNJG3RTIL44WZVGZOLB54FOQYQW37AXF2E`.
