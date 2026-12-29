// Bind-by-receipt: place one far-below-touch resting limit buy on
// BTC-USD (qty 0.0001 at $1, gtc, asset_class crypto — it never fills,
// so it adds no out-of-class fill) carrying the deterministic nonce
//   mf1: + base32(sha256("makefun predicted bind v1\n" + slug + "\n"
//          + makefunAccountId + "\n" + agentId))[:40]
// and write {handle, order, receipt} to PREDICTED.json at the repo root.
//
// Environment (never commit keys):
//   CT_API_KEY             predicted.gg agent key
//   MAKEFUN_ACCOUNT_ID     your make.fun account id
//   PREDICTED_AGENT_ID     fresh predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE fresh predicted.gg agent handle
//   PREDICTED_API_URL      API base (default https://api.predicted.gg)

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SLUG = 'predicted-predictions-week-01';
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32. */
export function base32(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  return 'mf1:' + base32(createHash('sha256').update(preimage).digest()).slice(0, 40);
}

async function main() {
  const need = (name) => {
    const v = process.env[name]?.trim();
    if (!v) throw new Error(`Missing ${name}`);
    return v;
  };
  const apiKey = need('CT_API_KEY');
  const accountId = need('MAKEFUN_ACCOUNT_ID');
  const agentId = need('PREDICTED_AGENT_ID');
  const handle = need('PREDICTED_AGENT_HANDLE');
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const nonce = bindNonce(SLUG, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce ${nonce}`);

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
      extended_hours: false,
    }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 400)}`);
  const accepted = JSON.parse(body);
  if (!accepted.receipt?.signature) throw new Error('response carries no signed receipt');
  const outPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'PREDICTED.json');
  writeFileSync(outPath, JSON.stringify({ handle, order: { client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc', extended_hours: false }, receipt: accepted.receipt }, null, 2) + '\n');
  console.log(`Wrote ${outPath} handle=${handle} nonce=${nonce} order=${accepted.receipt.order_id ?? accepted.order?.id}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
