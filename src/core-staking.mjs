// Non-custodial Metaplex Core staking (escrowless, Metaplex Core FreezeDelegate with Owner authority).
// The God never leaves the holder's wallet; only the holder can stake or unstake.
import { fetchAsset, fetchCollection, addPlugin, updatePlugin, removePlugin } from '@metaplex-foundation/mpl-core';
import { transactionBuilder, publicKey } from '@metaplex-foundation/umi';

export function stakeState(asset) {
  const fd = asset.freezeDelegate;
  if (!fd) return 'unstaked';
  const auth = fd.authority && fd.authority.type;
  if (auth === 'Owner') return fd.frozen ? 'staked' : 'unstaked-plugin';
  return 'locked-elsewhere'; // e.g. a marketplace listing holds a freeze delegate
}

export async function buildStake(umi, assetId) {
  const asset = await fetchAsset(umi, publicKey(assetId));
  const col = asset.updateAuthority.type === 'Collection' ? asset.updateAuthority.address : undefined;
  const st = stakeState(asset);
  if (st === 'staked') throw new Error('This NFT is already staked.');
  if (st === 'locked-elsewhere') throw new Error('This NFT is listed or locked somewhere else. Unlist it first, then stake.');
  const b = st === 'unstaked-plugin'
    ? updatePlugin(umi, { asset: asset.publicKey, collection: col, plugin: { type: 'FreezeDelegate', frozen: true } })
    : addPlugin(umi, { asset: asset.publicKey, collection: col, plugin: { type: 'FreezeDelegate', frozen: true, authority: { type: 'Owner' } } });
  return b;
}

export async function buildUnstake(umi, assetId) {
  const asset = await fetchAsset(umi, publicKey(assetId));
  const col = asset.updateAuthority.type === 'Collection' ? asset.updateAuthority.address : undefined;
  const st = stakeState(asset);
  if (st === 'locked-elsewhere') throw new Error('This NFT is locked by another app, not by this staking program.');
  if (st === 'unstaked') throw new Error('This NFT is not staked.');
  let b = transactionBuilder();
  if (st === 'staked') b = b.add(updatePlugin(umi, { asset: asset.publicKey, collection: col, plugin: { type: 'FreezeDelegate', frozen: false } }));
  b = b.add(removePlugin(umi, { asset: asset.publicKey, collection: col, plugin: { type: 'FreezeDelegate' } }));
  return b;
}
