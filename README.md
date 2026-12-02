# Solana Proof Kit

Open-source **buyback-and-burn**, **Pump.fun fee-share burns** and **non-custodial NFT staking** for Solana projects — with on-chain proof for every action.

Many projects promise buybacks, burns and staking rewards. Few let holders check. Solana Proof Kit makes those promises verifiable by default: every buy, burn and payout is a public transaction, logged with its Solscan link.

Built and run in production by [TENEX](https://tenexcrypto.com) on Solana mainnet.

## What's inside

| Kit | What it does |
| --- | --- |
| **Buyback & Burn** (`src/buyback-cli.mjs`) | Takes a fixed share of each revenue event (e.g. an NFT mint), buys your token through Jupiter, burns it, and optionally routes a second share to a staking rewards wallet. |
| **Core NFT Staking** (`src/core-staking.mjs`, `src/staking-cli.mjs`) | Stakes Metaplex Core NFTs using the built-in FreezeDelegate plugin with Owner authority. The NFT **never leaves the holder's wallet**. Rewards are time-weighted from periodic snapshots and paid in your token. |
| **Fee-Share Burn** (`src/feeshare-burn-cli.mjs`) | Turns a share of one Pump.fun coin's creator fees into burned tokens of another. Claims the fees with the permissionless distribute instruction, counts only the SOL the burn wallet received, buys the target token through Jupiter and burns exactly what it bought. |

Works with **SPL Token and Token-2022** mints (detected automatically).

## Why Solana

- **Metaplex Core FreezeDelegate** makes escrow-free staking possible: no vault, no custody risk.
- **Jupiter** routes each buyback to the best on-chain price in one call.
- **Low fees** make frequent small burns and weekly payouts practical.

## Quick start

```bash
git clone https://github.com/tenexcrypto/solana-proof-kit
cd solana-proof-kit && npm install
cp examples/config.example.json config.local.json   # fill in your mint, wallets, collection
npx proof-buyback init        # creates a dedicated buyback wallet; fund it with SOL
npx proof-buyback status
npx proof-buyback run --dry   # see exactly what would be bought, burned and sent
npx proof-buyback run
```

Staking rewards (run `snapshot` on a schedule, e.g. every 4 hours):

```bash
npx proof-staking snapshot
npx proof-staking payout --dry
npx proof-staking payout
```

Fee-share burns (set a dedicated burn wallet as a shareholder in the coin's Pump.fun creator-fee split, then run on a schedule):

```bash
npx proof-feeshare status
npx proof-feeshare run --dry
npx proof-feeshare run
```

To build stake / unstake transactions in your own front end:

```js
import { buildStake, buildUnstake, stakeState } from './src/core-staking.mjs';
const tx = await buildStake(umi, assetId);   // signed by the NFT owner's wallet
await tx.sendAndConfirm(umi);
```

## How it works

**Buyback & Burn**
1. Counts revenue events since the last run (Core Candy Machine adapter included; or record revenue with `add-usd`).
2. Converts the configured shares to SOL at the current price and buys through Jupiter, in chunks (`maxBuySol`) to limit price impact.
3. Sends the staking share to the staking wallet, burns the rest with `burnChecked`.
4. Logs every signature to `state/buyback-log.jsonl`, ready to post as proof.

**Core NFT Staking**
1. An NFT is "staked" when it has a FreezeDelegate plugin with **Owner** authority and `frozen: true`. Only the owner can freeze or unfreeze it.
2. `snapshot` credits hours to each owner whose NFT was staked at both this and the previous snapshot (gaps are capped so missed runs never over-credit).
3. `payout` distributes `payoutFraction` of the pool, weighted by hours. Excluded wallets (e.g. team wallets) keep their share **in the pool** rather than redistributing it.

**Fee-Share Burn**
1. Pump.fun lets a coin's creator fees be split between shareholder wallets. Anyone can trigger the distribution, and it pays each shareholder directly, so the burn wallet never holds anyone else's share.
2. The script claims only when enough fees have built up (`minDistributeSol`), then reads the claim transaction to record exactly how much SOL the burn wallet received.
3. Once that owed SOL reaches `minBuySol`, it buys the target token through Jupiter, never touching the wallet's own `feeReserveSol`.
4. It burns exactly the amount bought and logs the claim, buy and burn signatures to `state/feeshare-log.jsonl`.

Live example: TENEX's sister coin TXC splits its creator fees 50/50, and the burn half buys and burns $TENEX. First run: [claim](https://solscan.io/tx/5wLP5dUXSmeW31evk9axxWfiw1zFgvP5BWHTj5dFu8gDaJJoNGw5zPXMbrrXNV9ao5hwWm6DcUuCLHeqb8EZgNcs) → [buy](https://solscan.io/tx/5mSiaep9wtbvqfdmr58qu25KJBEPV2NbS27NPkQZcwyU14pfjvHUajcfcJE8cL2yGJsKwDKpQg9mDW4QMF8jh2En) → [burn](https://solscan.io/tx/4SRUm26HNAQxXYBkSPKx7gzczwVzp4rzM86soNVhubYrhp4apQMCiGno2ajnicBXnD6dNZ2kFuoPdWuQe4ktQL7J).

## Safety

- Use **dedicated** buyback and staking wallets. Never reuse a developer or treasury wallet.
- Keypair files and `config.local.json` are git-ignored. Never commit them.
- Always run with `--dry` first.
- This software is provided as-is under the MIT license, without warranty. Review the code before using it with real funds.

## Tests

```bash
npm test
```

Covers the revenue split, token split, swap chunking, fee-share spend limits, snapshot crediting and payout math.

## License

MIT
