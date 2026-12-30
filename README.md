# Sync

Save, pay and invest together on Stellar. Friends chat, agree one set of rules with their passkeys, pool USDC and XLM in contracts deployed for their group, and let an agent lend only inside those rules. Every member can stop the agent and leave with their share at any time. Members can also pay each other from a private balance.

**Stellar test network only. Test tokens have no value, and nothing here has had an outside audit. Do not use it with real money.**

## How to run

You need macOS or Linux (on Windows, WSL2), Node 22.18 or later 22, Docker with Compose 2.24 or later, about 3 GB of free disk, and Chrome with a passkey (Touch ID, Windows Hello, a phone). No keys and no accounts.

```sh
corepack enable && pnpm install && pnpm demo
```

Then open **http://localhost:5350** (this address exactly). Choose **Continue with email**: no email is sent, the sign-in code is at http://127.0.0.1:8871. Pick a username and create a wallet; test XLM arrives by itself.

Alone? In a second terminal, `pnpm demo:friends <your username>` adds three made-up friends. Accept them under **Contacts**, make a group that holds XLM, agree the rules, add money, take it out. Private money is under **Wallet**, then **Private**.

`pnpm demo:stop` stops it and keeps the data; `pnpm demo:reset` removes what it made.

| Setting | What it does |
| --- | --- |
| `ANTHROPIC_API_KEY` | Switches Sync's AI on. It can answer and fill in forms; it cannot sign or send |
| `SYNC_WEB_PORT`, `SYNC_API_PORT`, `SYNC_MAILBOX_PORT`, `FRIENDS_PORT`, `SYNC_PG_PORT`, `SYNC_TEMPORAL_PORT` | Other ports, if one is taken |

## What is where

| Folder | What it holds |
| --- | --- |
| `apps/web`, `apps/api` | The web app and the server |
| `contracts` | Soroban contracts: vaults, rules, authority, payments, swaps, accounts |
| `privacy` | The private money pool: circuit, prover and contract |
| `packages` | Shared parts: identity, ledger, payments, groups, the AI assistant, and more |
| `plugins` | Other protocols: Blend, CCTP, Soroswap, Aquarius, DeFindex, Spectra, price feeds, x402, MPP |
| `workers` | Background work: sending, watching, withdrawals, the AI's separate process |
| `infra`, `config` | Database, workflows, network settings |
| `scripts`, `tests`, `services` | Starting it, tests, small demo services |

## Checks

```sh
pnpm typecheck && pnpm lint && pnpm test
cd contracts && stellar contract build --locked && cargo test   # Rust 1.100.0, Stellar CLI 30.1.0
```
