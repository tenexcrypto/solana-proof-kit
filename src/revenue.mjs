// Revenue adapters: return a running count of revenue events. Add your own here.
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { publicKey } from '@metaplex-foundation/umi';
import { mplCandyMachine, fetchCandyMachine } from '@metaplex-foundation/mpl-core-candy-machine';

export async function countRevenueItems(cfg, rev) {
  if (!rev || rev.type === 'manual') return 0; // use `add-usd` instead
  if (rev.type === 'core-candy-machine') {
    const umi = createUmi(cfg.rpcUrl).use(mplCandyMachine());
    return Number((await fetchCandyMachine(umi, publicKey(rev.candyMachine))).itemsRedeemed);
  }
  throw new Error('Unknown revenue type: ' + rev.type);
}
