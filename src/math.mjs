// Pure functions, no network. Covered by test/math.test.mjs.

/** USD owed for new revenue events, split into a burn part and a staking part. */
export function owedFromRevenue({ newItems, usdPerItem, burnShare, stakingShare, carryBurnUsd = 0, carryStakeUsd = 0 }) {
  if (newItems < 0) throw new Error('newItems cannot be negative');
  return {
    burnUsd: carryBurnUsd + newItems * usdPerItem * burnShare,
    stakeUsd: carryStakeUsd + newItems * usdPerItem * stakingShare,
  };
}

/** Split bought tokens (bigint base units) between burn and staking in proportion to what was owed. */
export function splitTokens(total, burnUsd, stakeUsd) {
  const owed = burnUsd + stakeUsd;
  if (owed <= 0 || total <= 0n) return { burn: 0n, stake: 0n };
  const burn = BigInt(Math.floor(Number(total) * (burnUsd / owed)));
  return { burn, stake: total - burn };
}

/** Break a spend into chunks so a single swap never exceeds maxChunk. */
export function chunkSpend(totalLamports, maxChunkLamports, dustLamports = 20000) {
  const out = []; let left = totalLamports;
  while (left > dustLamports) { const c = Math.min(maxChunkLamports, left); out.push(c); left -= c; }
  return out;
}

/**
 * Credit staking hours between two snapshots. An asset earns the gap only if it was staked at both.
 * Gaps are capped so missed runs never over-credit. Excluded owners are credited separately so their
 * share stays in the denominator (and therefore stays in the pool) instead of being redistributed.
 */
export function creditSnapshot({ prevStaked, nowStaked, gapHours, maxGapHours, exclude, credits = {}, excludedCredits = {} }) {
  const gap = Math.max(0, Math.min(maxGapHours, gapHours));
  const c = { ...credits }, ex = { ...excludedCredits };
  for (const [asset, owner] of Object.entries(nowStaked)) {
    if (!prevStaked[asset]) continue;
    const bucket = exclude.has(owner) ? ex : c;
    bucket[owner] = (bucket[owner] || 0) + gap;
  }
  return { credits: c, excludedCredits: ex, gap };
}

/** Time-weighted payout plan. budget is bigint base units. */
export function payoutPlan({ budget, eligible, excludedHours = 0 }) {
  const totalH = eligible.reduce((s, [, h]) => s + h, 0) + excludedHours;
  if (!totalH) return [];
  return eligible
    .map(([wallet, hours]) => ({ wallet, hours, amount: BigInt(Math.floor(Number(budget) * hours / totalH)) }))
    .filter(p => p.amount > 0n);
}

// Fee-share burn: how much SOL to spend this run.
// owed = SOL received from fee distributions not yet spent. Never dips into the wallet's fee reserve; skips dust.
export function feeShareSpend({ owedLamports, balanceLamports, feeReserveLamports, minBuyLamports }) {
  for (const v of [owedLamports, balanceLamports, feeReserveLamports, minBuyLamports]) if (!Number.isFinite(v) || v < 0) throw new Error('bad input');
  const spend = Math.min(owedLamports, Math.max(0, balanceLamports - feeReserveLamports));
  return spend >= minBuyLamports ? spend : 0;
}

// Lamports a wallet gained in a transaction, adding back the fee if it was the fee payer.
export function lamportsReceived({ pre, post, isFeePayer, fee }) {
  return post - pre + (isFeePayer ? fee : 0);
}
