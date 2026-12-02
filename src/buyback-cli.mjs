#!/usr/bin/env node
// Buyback & Burn kit.
// A fixed share of each new revenue event (e.g. an NFT mint) buys your token through Jupiter.
// The burn share is burned on-chain; an optional staking share is sent to a staking rewards wallet.
// Every action is written to state/buyback-log.jsonl with its transaction signature as public proof.
//
//   proof-buyback init            create a dedicated buyback keypair (never reuse a dev wallet)
//   proof-buyback status          wallet, balances, revenue counted, USD owed
//   proof-buyback run [--dry]     buy for new revenue since last run, split, burn, log proof
//   proof-buyback add-usd <usd>   record revenue manually (for revenue sources without an adapter)
import fs from 'fs';
import { Keypair, PublicKey, VersionedTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { createBurnCheckedInstruction, createTransferCheckedInstruction, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import { loadConfig, loadKeypair, jsonStore, logger } from './config.mjs';
import { connect, mintInfo, ataOf, tokenBalance, sendTx, sleep, explorerTx } from './solana.mjs';
import { owedFromRevenue, splitTokens, chunkSpend } from './math.mjs';
import { countRevenueItems } from './revenue.mjs';

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const JUP = process.env.JUPITER_API || 'https://lite-api.jup.ag/swap/v1';
const [cmd, arg] = process.argv.slice(2);
const cfg = loadConfig();
const B = cfg.buyback;

if (cmd === 'init') {
  if (fs.existsSync(cfg.keypairPath)) { console.log('exists', loadKeypair(cfg.keypairPath).publicKey.toBase58()); process.exit(0); }
  const kp = Keypair.generate();
  fs.writeFileSync(cfg.keypairPath, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  console.log('Created buyback wallet', kp.publicKey.toBase58(), '- fund it with SOL; keep the file private.');
  process.exit(0);
}

const conn = connect(cfg.rpcUrl);
const kp = loadKeypair(cfg.keypairPath);
const mi = await mintInfo(conn, B.tokenMint);
const store = jsonStore(`${cfg.stateDir}/buyback-state.json`, null);
const log = logger(`${cfg.stateDir}/buyback-log.jsonl`);

async function solUsd() {
  const j = await (await fetch('https://api.coinbase.com/v2/prices/SOL-USD/spot')).json();
  const v = Number(j?.data?.amount); if (!v) throw new Error('SOL price unavailable'); return v;
}

async function buy(lamports) {
  const q = await (await fetch(`${JUP}/quote?inputMint=${SOL_MINT}&outputMint=${mi.mint.toBase58()}&amount=${lamports}&slippageBps=${B.slippageBps ?? 300}`)).json();
  if (!q.outAmount) throw new Error('No Jupiter quote: ' + JSON.stringify(q).slice(0, 200));
  const s = await (await fetch(`${JUP}/swap`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quoteResponse: q, userPublicKey: kp.publicKey.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: 'auto' }) })).json();
  if (!s.swapTransaction) throw new Error('No swap transaction: ' + JSON.stringify(s).slice(0, 200));
  const tx = VersionedTransaction.deserialize(Buffer.from(s.swapTransaction, 'base64'));
  tx.sign([kp]);
  const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  const c = await conn.confirmTransaction(sig, 'confirmed');
  if (c.value.err) throw new Error('Swap failed ' + sig);
  return { sig, quotedOut: q.outAmount, priceImpactPct: q.priceImpactPct };
}

async function burn(amount) {
  if (amount <= 0n) return null;
  const sig = await sendTx(conn, kp, [createBurnCheckedInstruction(ataOf(mi, kp.publicKey), mi.mint, kp.publicKey, amount, mi.decimals, [], mi.programId)]);
  return { sig, amount: amount.toString(), tokens: Number(amount) / 10 ** mi.decimals, proof: explorerTx(sig, cfg.cluster) };
}

async function sendToStaking(amount) {
  if (amount <= 0n || !B.stakingWallet) return null;
  const dst = ataOf(mi, B.stakingWallet);
  const sig = await sendTx(conn, kp, [
    createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, dst, new PublicKey(B.stakingWallet), mi.mint, mi.programId),
    createTransferCheckedInstruction(ataOf(mi, kp.publicKey), mi.mint, dst, kp.publicKey, amount, mi.decimals, [], mi.programId),
  ]);
  return { sig, amount: amount.toString(), tokens: Number(amount) / 10 ** mi.decimals, proof: explorerTx(sig, cfg.cluster) };
}

const items = await countRevenueItems(cfg, B.revenue);
let st = store.load();
if (!st) { st = { started: new Date().toISOString(), itemsCounted: items, burnOwedUsd: 0, stakeOwedUsd: 0, solSpent: 0, tokensBurned: 0, tokensToStaking: 0 }; store.save(st); }
const newItems = Math.max(0, items - st.itemsCounted);
const owed = owedFromRevenue({ newItems, usdPerItem: B.revenue.usdPerItem || 0, burnShare: B.burnShare, stakingShare: B.stakingShare || 0, carryBurnUsd: st.burnOwedUsd, carryStakeUsd: st.stakeOwedUsd });
const bal = await conn.getBalance(kp.publicKey);

if (cmd === 'status') {
  console.log(JSON.stringify({ wallet: kp.publicKey.toBase58(), sol: bal / LAMPORTS_PER_SOL, revenueItems: items, itemsCounted: st.itemsCounted, newItems, burnOwedUsd: +owed.burnUsd.toFixed(2), stakeOwedUsd: +owed.stakeUsd.toFixed(2), solSpent: st.solSpent, tokensBurned: st.tokensBurned, tokensToStaking: st.tokensToStaking }, null, 1));
} else if (cmd === 'add-usd') {
  const usd = Number(arg); if (!(usd > 0)) throw new Error('Usage: add-usd <usd>');
  // usd is gross revenue; apply the configured shares
  st.burnOwedUsd += usd * B.burnShare;
  st.stakeOwedUsd += usd * (B.stakingShare || 0);
  store.save(st); log({ kind: 'add-usd', usd }); console.log('Recorded', usd, 'USD of revenue');
} else if (cmd === 'run') {
  const dry = arg === '--dry';
  const total = owed.burnUsd + owed.stakeUsd;
  if (total < 0.5) {
    if (!dry) { st.itemsCounted = items; st.burnOwedUsd = owed.burnUsd; st.stakeOwedUsd = owed.stakeUsd; store.save(st); }
    console.log(JSON.stringify({ result: 'nothing_owed', newItems })); process.exit(0);
  }
  const px = await solUsd();
  const want = Math.floor(total / px * LAMPORTS_PER_SOL);
  const can = Math.max(0, bal - Math.floor((B.feeReserveSol ?? 0.01) * LAMPORTS_PER_SOL));
  const spend = Math.min(want, can);
  const plan = { newItems, burnOwedUsd: +owed.burnUsd.toFixed(2), stakeOwedUsd: +owed.stakeUsd.toFixed(2), solUsd: px, wantSol: want / LAMPORTS_PER_SOL, walletSol: bal / LAMPORTS_PER_SOL, willSpendSol: spend / LAMPORTS_PER_SOL };
  if (dry) { console.log(JSON.stringify({ dry: true, ...plan })); process.exit(0); }
  const buys = []; let spent = 0;
  for (const c of chunkSpend(spend, Math.floor((B.maxBuySol ?? 0.25) * LAMPORTS_PER_SOL))) { buys.push(await buy(c)); spent += c; await sleep(3000); }
  const got = await tokenBalance(conn, mi, kp.publicKey);
  const split = splitTokens(got, owed.burnUsd, owed.stakeUsd);
  const staking = await sendToStaking(split.stake); if (staking) await sleep(2500);
  const burned = await burn(await tokenBalance(conn, mi, kp.publicKey));
  const spentUsd = spent / LAMPORTS_PER_SOL * px, frac = owed.burnUsd / total;
  st.itemsCounted = items;
  st.burnOwedUsd = Math.max(0, owed.burnUsd - spentUsd * frac);
  st.stakeOwedUsd = Math.max(0, owed.stakeUsd - spentUsd * (1 - frac));
  st.solSpent += spent / LAMPORTS_PER_SOL; st.tokensBurned += burned ? burned.tokens : 0; st.tokensToStaking += staking ? staking.tokens : 0;
  store.save(st);
  const out = { ...plan, spentSol: spent / LAMPORTS_PER_SOL, needsTopUp: st.burnOwedUsd + st.stakeOwedUsd >= 0.5, buys, staking, burn: burned };
  log({ kind: 'run', ...out }); console.log(JSON.stringify(out));
} else {
  console.log('usage: init | status | run [--dry] | add-usd <usd>');
}
