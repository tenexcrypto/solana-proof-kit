#!/usr/bin/env node
// Staking rewards for non-custodial Metaplex Core NFT staking.
// "Staked" = Core FreezeDelegate plugin with Owner authority and frozen=true (see src/core-staking.mjs).
// The NFT never leaves the holder's wallet. Rewards are time-weighted from periodic snapshots.
//
//   proof-staking snapshot        record which NFTs are staked now (run every few hours, e.g. cron)
//   proof-staking status          pool balance and current period credits
//   proof-staking payout [--dry]  pay payoutFraction of the pool, weighted by hours staked
import fs from 'fs';
import { LAMPORTS_PER_SOL } from '@solana/web3.js';
import { createTransferCheckedInstruction, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import { PublicKey } from '@solana/web3.js';
import { loadConfig, loadKeypair, jsonStore, logger } from './config.mjs';
import { connect, mintInfo, ataOf, tokenBalance, sendTx, sleep, explorerTx } from './solana.mjs';
import { creditSnapshot, payoutPlan } from './math.mjs';

const cfg = loadConfig();
const S = cfg.staking;
if (!cfg.dasUrl) throw new Error('Set dasUrl (an RPC with the DAS API) in config or DAS_URL env.');
const conn = connect(cfg.rpcUrl);
const kp = loadKeypair(S.keypairPath);
const mi = await mintInfo(conn, S.tokenMint);
const EXCLUDE = new Set(S.excludeWallets || []);
const store = jsonStore(`${cfg.stateDir}/staking-state.json`, { periodStart: new Date().toISOString(), lastSnapshot: null, prevStaked: {}, credits: {}, excludedCredits: {}, totalPaid: 0, payouts: 0 });
const log = logger(`${cfg.stateDir}/staking-log.jsonl`);

async function das(method, params) {
  const res = await fetch(cfg.dasUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...(cfg.dasHeaders || {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!res.ok) throw new Error(`DAS request failed (${res.status}). Check dasUrl and any API key restrictions (dasHeaders).`);
  const j = await res.json();
  if (j.error) throw new Error(JSON.stringify(j.error)); return j.result;
}
async function stakedNow() {
  const out = {};
  for (let page = 1; ; page++) {
    const r = await das('getAssetsByGroup', { groupKey: 'collection', groupValue: S.collection, page, limit: 1000 });
    for (const a of r.items) {
      const fd = a.plugins && a.plugins.freeze_delegate;
      if (fd && fd.authority?.type === 'Owner' && fd.data?.frozen && !a.burnt) out[a.id] = a.ownership.owner;
    }
    if (r.items.length < 1000) break;
  }
  return out;
}

const [cmd, arg] = process.argv.slice(2);
const st = store.load();

if (cmd === 'snapshot') {
  const now = Date.now(), staked = await stakedNow();
  const gapHours = st.lastSnapshot ? (now - Date.parse(st.lastSnapshot)) / 3.6e6 : 0;
  const r = creditSnapshot({ prevStaked: st.prevStaked, nowStaked: staked, gapHours, maxGapHours: S.maxGapHours ?? 8, exclude: EXCLUDE, credits: st.credits, excludedCredits: st.excludedCredits });
  Object.assign(st, { credits: r.credits, excludedCredits: r.excludedCredits, prevStaked: staked, lastSnapshot: new Date(now).toISOString() });
  store.save(st);
  const out = { stakedNfts: Object.keys(staked).length, wallets: new Set(Object.values(staked)).size, creditedHours: +r.gap.toFixed(2) };
  log({ kind: 'snapshot', ...out }); console.log(JSON.stringify(out));
} else if (cmd === 'status') {
  const pool = await tokenBalance(conn, mi, kp.publicKey);
  console.log(JSON.stringify({ wallet: kp.publicKey.toBase58(), sol: (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL, pool: Number(pool) / 10 ** mi.decimals, periodStart: st.periodStart, lastSnapshot: st.lastSnapshot, stakedNow: Object.keys(st.prevStaked).length, walletsWithCredit: Object.keys(st.credits).length, totalPaid: st.totalPaid, payouts: st.payouts }, null, 1));
} else if (cmd === 'payout') {
  const dry = arg === '--dry';
  const pool = await tokenBalance(conn, mi, kp.publicKey);
  const budget = BigInt(Math.floor(Number(pool) * (S.payoutFraction ?? 1 / 26)));
  const sol = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  const owners = new Set(Object.values(await stakedNow()));
  const eligible = [];
  for (const [w, h] of Object.entries(st.credits)) {
    if (!owners.has(w) || h <= 0 || EXCLUDE.has(w)) continue;
    if (S.requireHolderBalance && (await tokenBalance(conn, mi, w)) === 0n) continue;
    eligible.push([w, h]); await sleep(150);
  }
  const excludedHours = Object.values(st.excludedCredits).reduce((s, h) => s + h, 0);
  const plan = payoutPlan({ budget, eligible, excludedHours });
  const summary = { pool: Number(pool) / 10 ** mi.decimals, budget: Number(budget) / 10 ** mi.decimals, eligibleWallets: plan.length, excludedHours: +excludedHours.toFixed(2), sol };
  const reset = () => { st.credits = {}; st.excludedCredits = {}; st.periodStart = new Date().toISOString(); };
  if (dry || !plan.length) {
    if (!dry) { reset(); store.save(st); log({ kind: 'payout', ...summary, total: 0 }); }
    console.log(JSON.stringify({ dry, ...summary, plan: plan.map(p => ({ ...p, amount: Number(p.amount) / 10 ** mi.decimals })) }, null, 1)); process.exit(0);
  }
  if (sol < (S.minFeeSol ?? 0.005)) { console.log(JSON.stringify({ error: 'Staking wallet needs SOL for fees', ...summary })); process.exit(1); }
  const paid = [], src = ataOf(mi, kp.publicKey);
  for (let i = 0; i < plan.length; i += 6) {
    const ixs = [];
    for (const p of plan.slice(i, i + 6)) {
      const dst = ataOf(mi, p.wallet);
      ixs.push(createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, dst, new PublicKey(p.wallet), mi.mint, mi.programId));
      ixs.push(createTransferCheckedInstruction(src, mi.mint, dst, kp.publicKey, p.amount, mi.decimals, [], mi.programId));
    }
    const sig = await sendTx(conn, kp, ixs);
    for (const p of plan.slice(i, i + 6)) paid.push({ wallet: p.wallet, amount: Number(p.amount) / 10 ** mi.decimals, proof: explorerTx(sig, cfg.cluster) });
    await sleep(1500);
  }
  const total = paid.reduce((s, p) => s + p.amount, 0);
  st.totalPaid += total; st.payouts += 1; reset(); store.save(st);
  log({ kind: 'payout', ...summary, total, paid }); console.log(JSON.stringify({ ...summary, total, paid }));
} else {
  console.log('usage: snapshot | status | payout [--dry]');
}
