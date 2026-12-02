import test from 'node:test';
import assert from 'node:assert/strict';
import { owedFromRevenue, splitTokens, chunkSpend, creditSnapshot, payoutPlan } from '../src/math.mjs';

test('owedFromRevenue applies shares and carries balances', () => {
  const r = owedFromRevenue({ newItems: 2, usdPerItem: 100, burnShare: 0.1, stakingShare: 0.02, carryBurnUsd: 1, carryStakeUsd: 0.5 });
  assert.equal(+r.burnUsd.toFixed(6), 21); assert.equal(+r.stakeUsd.toFixed(6), 4.5);
  assert.throws(() => owedFromRevenue({ newItems: -1, usdPerItem: 1, burnShare: 1, stakingShare: 0 }));
});

test('splitTokens is proportional and loses nothing', () => {
  const { burn, stake } = splitTokens(1000n, 3, 1);
  assert.equal(burn, 750n); assert.equal(stake, 250n); assert.equal(burn + stake, 1000n);
  assert.deepEqual(splitTokens(0n, 1, 1), { burn: 0n, stake: 0n });
});

test('chunkSpend caps each swap and drops dust', () => {
  assert.deepEqual(chunkSpend(550, 250, 20), [250, 250, 50]);
  assert.deepEqual(chunkSpend(15, 250, 20), []);
});

test('creditSnapshot only credits NFTs staked at both snapshots, caps gaps, separates excluded', () => {
  const r = creditSnapshot({ prevStaked: { a: 'w1', b: 'w2', d: 'dev' }, nowStaked: { a: 'w1', c: 'w3', d: 'dev' }, gapHours: 20, maxGapHours: 8, exclude: new Set(['dev']) });
  assert.deepEqual(r.credits, { w1: 8 }); assert.deepEqual(r.excludedCredits, { dev: 8 });
});

test('payoutPlan keeps excluded share in the pool', () => {
  const plan = payoutPlan({ budget: 1000n, eligible: [['w1', 10], ['w2', 30]], excludedHours: 10 });
  assert.deepEqual(plan.map(p => [p.wallet, p.amount]), [['w1', 200n], ['w2', 600n]]);
  const paid = plan.reduce((s, p) => s + p.amount, 0n); assert.equal(paid, 800n);
});

import { feeShareSpend, lamportsReceived } from '../src/math.mjs';

test('feeShareSpend spends only owed SOL above the reserve and skips dust', () => {
  const base = { feeReserveLamports: 10_000_000, minBuyLamports: 10_000_000 };
  assert.equal(feeShareSpend({ ...base, owedLamports: 18_987_022, balanceLamports: 50_000_000 }), 18_987_022);
  assert.equal(feeShareSpend({ ...base, owedLamports: 30_000_000, balanceLamports: 25_000_000 }), 15_000_000);
  assert.equal(feeShareSpend({ ...base, owedLamports: 5_000_000, balanceLamports: 50_000_000 }), 0);
  assert.equal(feeShareSpend({ ...base, owedLamports: 30_000_000, balanceLamports: 9_000_000 }), 0);
  assert.throws(() => feeShareSpend({ ...base, owedLamports: -1, balanceLamports: 1 }));
});

test('lamportsReceived adds back the fee only for the fee payer', () => {
  assert.equal(lamportsReceived({ pre: 100, post: 195, isFeePayer: true, fee: 5 }), 100);
  assert.equal(lamportsReceived({ pre: 100, post: 200, isFeePayer: false, fee: 5 }), 100);
});
