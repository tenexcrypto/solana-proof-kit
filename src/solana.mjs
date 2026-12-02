// Small Solana helpers shared by both kits. Works with SPL Token and Token-2022 mints (auto-detected).
import { Connection, PublicKey, Transaction } from '@solana/web3.js';
import { getMint, getAccount, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export async function mintInfo(conn, mint) {
  const acc = await conn.getAccountInfo(new PublicKey(mint));
  if (!acc) throw new Error('Mint not found: ' + mint);
  const programId = acc.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const m = await getMint(conn, new PublicKey(mint), 'confirmed', programId);
  return { mint: new PublicKey(mint), programId, decimals: m.decimals };
}

export function ataOf(mi, owner) {
  return getAssociatedTokenAddressSync(mi.mint, new PublicKey(owner), true, mi.programId);
}

export async function tokenBalance(conn, mi, owner) {
  try { return (await getAccount(conn, ataOf(mi, owner), 'confirmed', mi.programId)).amount; } catch { return 0n; }
}

export async function sendTx(conn, signer, ixs) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.sign(signer);
  const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  const c = await conn.confirmTransaction(sig, 'confirmed');
  if (c.value.err) throw new Error(`Transaction failed ${sig}: ${JSON.stringify(c.value.err)}`);
  return sig;
}

export function explorerTx(sig, cluster) {
  return `https://solscan.io/tx/${sig}${cluster && cluster !== 'mainnet-beta' && cluster !== 'mainnet' ? `?cluster=${cluster}` : ''}`;
}

export const connect = (rpcUrl) => new Connection(rpcUrl, 'confirmed');
