import fs from 'fs';
import path from 'path';
import { Keypair } from '@solana/web3.js';

export function loadConfig(file = process.env.PROOF_KIT_CONFIG || './config.local.json') {
  if (!fs.existsSync(file)) throw new Error(`Config not found: ${file}. Copy examples/config.example.json to config.local.json and fill it in.`);
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.rpcUrl = process.env.RPC_URL || cfg.rpcUrl;
  cfg.dasUrl = process.env.DAS_URL || cfg.dasUrl;
  cfg.stateDir = cfg.stateDir || './state';
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  return cfg;
}

export function loadKeypair(p) {
  const file = path.resolve(p);
  if (!fs.existsSync(file)) throw new Error(`Keypair not found: ${file}`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8'))));
}

export function jsonStore(file, fallback) {
  return {
    load: () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return structuredClone(fallback); } },
    save: (v) => fs.writeFileSync(file, JSON.stringify(v, null, 2)),
  };
}

export function logger(file) {
  return (o) => fs.appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n');
}
