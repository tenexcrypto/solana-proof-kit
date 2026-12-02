#!/usr/bin/env node
// Fee-share burn kit.
// Turns a Pump.fun creator-fee share into burned tokens of ANOTHER project token.
// Example: coin A's creator fees are split, and one shareholder is a dedicated burn wallet.
// This script claims coin A's fees (the distribute instruction is permissionless and pays every
// shareholder directly), counts only the SOL the burn wallet actually received, buys token B through
// Jupiter with it, and burns exactly what it bought. Every step is logged with its transaction signature.
//
//   proof-feeshare status          distributable fees, owed SOL, totals
//   proof-feeshare run [--dry]     distribute fees, buy, burn, log proof
import { PublicKey, VersionedTransaction, TransactionMessage, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { createBurnCheckedInstruction } from '@solana/spl-token';
import { createRequire } from 'module';
import { loadConfig, loadKeypair, jsonStore, logger } from './config.mjs';
import { connect, mintInfo, ataOf, tokenBalance, sendTx, sleep, explorerTx } from './solana.mjs';
import { feeShareSpend, lamportsReceived } from './math.mjs';
const { OnlinePumpSdk } = createRequire(import.meta.url)('@pump-fun/pump-sdk'); // ESM build of the SDK does not load cleanly

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const JUP = process.env.JUPITER_API || 'https://lite-api.jup.ag/swap/v1';
const [cmd, flag] = process.argv.slice(2);
const dry = flag === '--dry';
const cfg = loadConfig();
const F = cfg.feeShare;
if (!F) throw new Error('Add a "feeShare" section to your config (see examples/config.example.json).');

const conn = connect(cfg.rpcUrl);
const kp = loadKeypair(F.keypairPath || cfg.keypairPath);
const me = kp.publicKey;
const feeMint = new PublicKey(F.feeMint);           // the Pump.fun coin whose creator fees are shared
const mi = await mintInfo(conn, F.burnMint);        // the token to buy and burn (SPL or Token-2022)
const MIN_BUY = Math.round((F.minBuySol ?? 0.01) * LAMPORTS_PER_SOL);
const RESERVE = Math.round((F.feeReserveSol ?? 0.01) * LAMPORTS_PER_SOL);
const MIN_DIST = Math.round((F.minDistributeSol ?? 0.002) * LAMPORTS_PER_SOL);
const store = jsonStore(`${cfg.stateDir}/feeshare-state.json`, { owed_lamports: 0, total_received_sol: 0, total_sol_spent: 0, total_burned: 0, distributions: 0 });
const log = logger(`${cfg.stateDir}/feeshare-log.jsonl`);
const sdk = new OnlinePumpSdk(conn);

async function confirm(sig) { // poll status: a slow confirmation must not be mistaken for a failure
  for (let i = 0; i < 40; i++) {
    const r = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
    if (r && (r.confirmationStatus === 'confirmed' || r.confirmationStatus === 'finalized')) {
      if (r.err) throw new Error(`Transaction failed ${sig}: ${JSON.stringify(r.err)}`); return sig;
    }
    await sleep(1500);
  }
  throw new Error('Not confirmed yet: ' + sig + ' (check it on an explorer before re-running)');
}

async function sendV0(ixs) {
  const { blockhash } = await conn.getLatestBlockhash();
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: me, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
  tx.sign([kp]);
  return confirm(await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 }));
}

async function receivedIn(sig) {
  for (let i = 0; i < 10; i++) {
    const t = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (t) {
      const keys = t.transaction.message.getAccountKeys({ accountKeysFromLookups: t.meta.loadedAddresses });
      let idx = -1; for (let k = 0; k < keys.length; k++) if (keys.get(k).equals(me)) idx = k;
      if (idx < 0) return 0;
      return lamportsReceived({ pre: t.meta.preBalances[idx], post: t.meta.postBalances[idx], isFeePayer: idx === 0, fee: t.meta.fee });
    }
    await sleep(1500);
  }
  throw new Error('Could not read transaction ' + sig);
}

async function buy(lamports) {
  const q = await (await fetch(`${JUP}/quote?inputMint=${SOL_MINT}&outputMint=${mi.mint.toBase58()}&amount=${lamports}&slippageBps=${F.slippageBps ?? 300}`)).json();
  if (!q.outAmount) throw new Error('No Jupiter quote: ' + JSON.stringify(q).slice(0, 200));
  const s = await (await fetch(`${JUP}/swap`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quoteResponse: q, userPublicKey: me.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: 'auto' }) })).json();
  if (!s.swapTransaction) throw new Error('No swap transaction: ' + JSON.stringify(s).slice(0, 200));
  const tx = VersionedTransaction.deserialize(Buffer.from(s.swapTransaction, 'base64')); tx.sign([kp]);
  const sig = await confirm(await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 }));
  return { sig, quotedOut: q.outAmount, priceImpactPct: q.priceImpactPct };
}

const st = store.load();
const m = await sdk.getMinimumDistributableFee(feeMint, me, { payer: me });
const out = { wallet: me.toBase58(), can_distribute: m.canDistribute, distributable_sol: Number(m.distributableFees) / 1e9, owed_sol: st.owed_lamports / 1e9 };
if (cmd === 'status' || dry) { console.log(JSON.stringify({ ...out, dry, totals: st }, null, 2)); process.exit(0); }
if (cmd !== 'run') { console.log('usage: proof-feeshare status | run [--dry]'); process.exit(1); }

// 1. Claim. Skipped while fees are tiny, so we don't pay network fees for nothing.
if (m.canDistribute && Number(m.distributableFees) >= Math.max(Number(m.minimumRequired), MIN_DIST)) {
  const r = await sdk.buildDistributeCreatorFeesInstructions(feeMint, { payer: me });
  const sig = await sendV0(r.instructions);
  log({ kind: 'distribute', sig });                 // log the signature first: the claim is already on-chain
  const got = Math.max(0, await receivedIn(sig));
  st.owed_lamports += got; st.total_received_sol += got / 1e9; st.distributions++; store.save(st);
  out.distribute = { sig, received_sol: got / 1e9, proof: explorerTx(sig, cfg.cluster) }; log({ kind: 'received', sig, lamports: got });
}

// 2. Buy and burn. Spends only SOL that came from fee claims, never the wallet's reserve.
const spend = feeShareSpend({ owedLamports: st.owed_lamports, balanceLamports: await conn.getBalance(me), feeReserveLamports: RESERVE, minBuyLamports: MIN_BUY });
if (spend > 0) {
  const before = await tokenBalance(conn, mi, me);
  const b = await buy(spend);
  st.owed_lamports -= spend; st.total_sol_spent += spend / 1e9; store.save(st);
  let bought = 0n; for (let i = 0; i < 10 && bought <= 0n; i++) { bought = (await tokenBalance(conn, mi, me)) - before; if (bought <= 0n) await sleep(1500); }
  let burn = null;
  if (bought > 0n) {
    const sig = await sendTx(conn, kp, [createBurnCheckedInstruction(ataOf(mi, me), mi.mint, me, bought, mi.decimals, [], mi.programId)]);
    burn = { sig, amount: bought.toString(), tokens: Number(bought) / 10 ** mi.decimals, proof: explorerTx(sig, cfg.cluster) };
    st.total_burned += burn.tokens; store.save(st);
  }
  out.buy = { ...b, proof: explorerTx(b.sig, cfg.cluster) }; out.spent_sol = spend / 1e9; out.burn = burn;
  log({ kind: 'buyburn', spend, buy: b, burn });
}
out.owed_sol_after = st.owed_lamports / 1e9; out.totals = st;
console.log(JSON.stringify(out, null, 2));
