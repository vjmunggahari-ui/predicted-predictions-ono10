// Steady Favorites — a diversified favorite-carry bot for predicted.gg
// paper prediction markets (binary YES/NO contracts settling at $1/$0).
//
// Why this shape: the race is scored by annualized MPPM(gamma = 10) over
// eight UTC calendar-day splits. At gamma = 10 the variance penalty is
// roughly (gamma/2) * sigma^2 per period, so a concentrated momentum book
// (the starter's eight 10%-of-equity positions) pays a steep toll for its
// daily swings even when its raw profit is positive. This bot instead
// holds MANY small, roughly independent positions so the daily return is
// a law-of-large-numbers average rather than a coin flip:
//
//   1. Favorite-carry sleeve. Buy the favorite side (whichever of YES/NO
//      is priced 0.80–0.97) of liquid Polymarket contracts ending 4–60
//      days out, 1.5% of equity each, up to 40 names, at most 60% of
//      equity invested. Two documented effects are harvested: the
//      favorite–longshot bias (favorites are systematically underpriced
//      relative to longshots) and time carry (a stable favorite's price
//      drifts toward $1 as its end date approaches, and contracts ending
//      after the race are marked, not resolved, so there is no binary
//      jump inside the window). Exit early if a favorite breaks below
//      0.72 (thesis broken) or reaches 0.985 (carry exhausted, redeploy).
//   2. Consistency sleeve. When ask(YES) + ask(NO) <= 0.99 for the same
//      market, buy both sides in equal quantity: the pair settles for
//      exactly $1 whichever way it resolves, so the gap is locked in
//      before fees/slippage. Checked at executable asks, never midpoints.
//
// Orders are limit orders priced at the observed ask (buys) or bid
// (sells), so the worst fill price is capped at what the book showed.
// Every race order is tagged client_order_id "mf1.<commit8>.<n>".
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent key (required unless --selftest)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit SHA
//   PREDICTED_API_URL API base (default https://api.predicted.gg)
//   DRY_RUN=1         print intended orders, place none
//   ONCE=1            one evaluation cycle, then exit
//   POLL_INTERVAL_SEC seconds between cycles (default 900)

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// v2 aggressive redesign (1 Jan 2027 leaderboard audit): top entries hold
// concentrated convex books (profit +45%..+56%, fills 147-652) while v1
// (1.5% positions, 70% invested, ask 0.75-0.97) earned +0.43% and rank 147.
// With ~1.5 splits left, only convexity can move MPPM: buy liquid favorites
// priced 0.55-0.92 (a move to 0.95 is +3%..+73% on the position), 12% of
// equity per clip (venue cap 25% per order), up to 95% invested across at
// most 10 names, contracts ending within 21 days so repricing/resolution
// lands inside the window. Exits are relative to entry: stop at -18% of
// entry price, take profit at 0.97, pyramid +8% clips into winners that
// are up >=5% (momentum confirmation) up to 24% of equity per name.
export const CONFIG = {
  minFavoriteAsk: 0.55,
  maxFavoriteAsk: 0.92,
  maxSpread: 0.03,
  minDaysToEnd: 0,
  maxDaysToEnd: 21,
  positionFrac: 0.12, // of equity, per contract clip
  maxPositions: 10,
  maxInvestedFrac: 0.95,
  arbMaxPairCost: 0.99,
  arbFrac: 0.05, // of equity per leg
  exitBelow: 0.45,
  exitAbove: 0.97,
  stopRelPct: -0.18, // vs entry avg cost
  pyramidFrac: 0.08,
  pyramidMaxFrac: 0.24,
  pyramidMinGainPct: 0.05,
  minOrderUsd: 25,
};

/** Annualized MPPM at relative risk aversion gamma, over daily returns. */
export function mppm(dailyReturns, gamma = 10, periodsPerYear = 365) {
  const t = dailyReturns.length;
  if (t === 0) return 0;
  let sum = 0;
  for (const r of dailyReturns) {
    if (1 + r <= 0) return -100; // ruin floor
    sum += Math.pow(1 + r, 1 - gamma);
  }
  return (periodsPerYear / (1 - gamma)) * Math.log(sum / t);
}

/**
 * Pick favorite-carry candidates from book snapshots.
 * Each candidate: {symbol, ask, bid, volume, endsAt}. Pure and
 * deterministic: same input, same output, sorted by volume descending.
 */
export function pickFavorites(candidates, nowMs, cfg = CONFIG) {
  return candidates
    .filter((c) => {
      const days = (c.endsAt - nowMs) / 86_400_000;
      return (
        c.ask >= cfg.minFavoriteAsk &&
        c.ask <= cfg.maxFavoriteAsk &&
        c.ask - c.bid <= cfg.maxSpread &&
        c.bid > 0 &&
        days >= cfg.minDaysToEnd &&
        days <= cfg.maxDaysToEnd
      );
    })
    .sort((a, b) => b.volume * (1.05 - b.ask) - a.volume * (1.05 - a.ask) || (a.symbol < b.symbol ? -1 : 1));
}

/** Pairs whose two asks sum below the lock-in threshold. */
export function pickArbs(pairs, cfg = CONFIG) {
  return pairs
    .filter((p) => p.yesAsk > 0 && p.noAsk > 0 && p.yesAsk + p.noAsk <= cfg.arbMaxPairCost)
    .sort((a, b) => a.yesAsk + a.noAsk - (b.yesAsk + b.noAsk));
}

/**
 * Decide this cycle's orders. Pure: positions is a Map symbol ->
 * {qty, valueUsd}; books is a Map symbol -> {bid, ask, volume, endsAt};
 * pairs is [{market, yesSymbol, noSymbol, yesAsk, noAsk}].
 * Returns [{symbol, side, notionalUsd?|qty?, limitPrice, why}].
 */
export function planOrders({ equity, positions, books, pairs, nowMs, cfg = CONFIG }) {
  const orders = [];
  const invested = [...positions.values()].reduce((s, p) => s + p.valueUsd, 0);
  let budget = Math.max(0, equity * cfg.maxInvestedFrac - invested);
  let slots = cfg.maxPositions - positions.size;

  // Exits first: broken favorites and exhausted carry free up budget.
  for (const [symbol, pos] of [...positions.entries()].sort()) {
    const book = books.get(symbol);
    if (!book || pos.qty <= 0) continue;
    const rel = pos.avgCost > 0 ? book.bid / pos.avgCost - 1 : 0;
    if (book.bid < cfg.exitBelow || book.bid >= cfg.exitAbove || rel <= cfg.stopRelPct) {
      orders.push({
        symbol,
        side: 'sell',
        qty: pos.qty,
        limitPrice: book.bid,
        why: book.bid >= cfg.exitAbove ? 'take profit' : 'stop',
      });
      budget += pos.valueUsd;
      slots += 1;
    } else if (
      rel >= cfg.pyramidMinGainPct &&
      pos.valueUsd < equity * cfg.pyramidMaxFrac &&
      budget >= cfg.minOrderUsd
    ) {
      const notional = Math.min(equity * cfg.pyramidFrac, budget, equity * cfg.pyramidMaxFrac - pos.valueUsd);
      if (notional >= cfg.minOrderUsd) {
        orders.push({ symbol, side: 'buy', notionalUsd: notional, limitPrice: book.ask, why: 'pyramid winner' });
        budget -= notional;
      }
    }
  }

  // Rotate out of legacy small clips: v1 left many 1.5% positions; v2
  // concentrates into at most maxPositions names, so sell the smallest
  // holdings first to free budget and slots for convex clips.
  const byValue = [...positions.entries()].sort((a, b) => a[1].valueUsd - b[1].valueUsd);
  let excess = positions.size - orders.filter((o) => o.side === 'sell').length - cfg.maxPositions;
  for (const [symbol, pos] of byValue) {
    if (excess <= 0) break;
    const book = books.get(symbol);
    if (!book || pos.qty <= 0) continue;
    if (orders.some((o) => o.symbol === symbol)) continue;
    orders.push({ symbol, side: 'sell', qty: pos.qty, limitPrice: book.bid, why: 'rotate small' });
    budget += pos.valueUsd;
    slots += 1;
    excess -= 1;
  }

  // Consistency sleeve: locked pairs before directional carry.
  for (const pair of pickArbs(pairs, cfg)) {
    if (slots < 2) break;
    const legUsd = Math.min(equity * cfg.arbFrac, budget / 2);
    if (legUsd < cfg.minOrderUsd) break;
    if (positions.has(pair.yesSymbol) || positions.has(pair.noSymbol)) continue;
    const qty = Math.floor((legUsd / Math.max(pair.yesAsk, pair.noAsk)) * 100) / 100;
    if (qty <= 0) continue;
    orders.push({ symbol: pair.yesSymbol, side: 'buy', qty, limitPrice: pair.yesAsk, why: 'pair lock' });
    orders.push({ symbol: pair.noSymbol, side: 'buy', qty, limitPrice: pair.noAsk, why: 'pair lock' });
    budget -= qty * (pair.yesAsk + pair.noAsk);
    slots -= 2;
  }

  // Favorite-carry sleeve. Cap each theme cluster (first three symbol
  // tokens, e.g. WILL_BITCOIN_DIP / US_STRIKE_ON) at two names: the
  // liquid favorite universe clusters hard around a few events, and one
  // headline should not hit five positions at once.
  const clusterOf = (symbol) => symbol.split('_').slice(0, 3).join('_');
  const clusterCount = new Map();
  for (const symbol of positions.keys()) {
    clusterCount.set(clusterOf(symbol), (clusterCount.get(clusterOf(symbol)) ?? 0) + 1);
  }
  const candidates = [...books.entries()].map(([symbol, b]) => ({ symbol, ...b }));
  for (const c of pickFavorites(candidates, nowMs, cfg)) {
    if (slots <= 0) break;
    if (positions.has(c.symbol)) continue;
    if ((clusterCount.get(clusterOf(c.symbol)) ?? 0) >= 2) continue;
    clusterCount.set(clusterOf(c.symbol), (clusterCount.get(clusterOf(c.symbol)) ?? 0) + 1);
    const notional = Math.min(equity * cfg.positionFrac, budget);
    if (notional < cfg.minOrderUsd) break;
    orders.push({ symbol: c.symbol, side: 'buy', notionalUsd: notional, limitPrice: c.ask, why: 'favorite carry' });
    budget -= notional;
    slots -= 1;
  }
  return orders;
}

// ---- live wiring (not exercised by --selftest) ----

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(20_000),
        headers: { accept: 'application/json', 'content-type': 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw lastErr;
}

/** predicted.gg symbol for one side of a Polymarket market slug. */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

/** Top Polymarket markets by 24h volume, with both tokens and end dates. */
export async function fetchMarkets(limit = 500) {
  const markets = [];
  // Small pages: a 100-market Gamma page is ~1 MB and drops sockets on
  // some networks; 20-market pages are reliable.
  for (let offset = 0; offset < limit; offset += 20) {
    const page = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=20&offset=${offset}`,
    );
    for (const m of page) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      markets.push({
        slug: m.slug,
        tokens,
        volume: Number(m.volume24hr) || 0,
        endsAt: Date.parse(m.endDate),
      });
    }
    if (page.length < 20) break;
  }
  return markets;
}

export async function fetchBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 100) {
    const docs = await fetchJson('https://clob.polymarket.com/books', {
      method: 'POST',
      body: JSON.stringify(tokens.slice(i, i + 100).map((t) => ({ token_id: t }))),
    });
    for (const doc of docs) {
      const bid = Math.max(...(doc.bids ?? []).map((l) => Number(l.price)));
      const ask = Math.min(...(doc.asks ?? []).map((l) => Number(l.price)));
      if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > bid) {
        books.set(doc.asset_id, { bid, ask });
      }
    }
  }
  return books;
}

async function cycle(state) {
  const [account, posList, listed] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
    apiJson(state.baseUrl, state.apiKey, '/v1/instruments?asset_class=prediction&resolution_status=open&limit=500'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const tradable = new Set(
    (listed.items ?? []).filter((i) => i.tradable && !i.close_only).map((i) => i.symbol),
  );

  const markets = await fetchMarkets();
  const tokenBooks = await fetchBooks(markets.flatMap((m) => m.tokens));
  const books = new Map();
  const pairs = [];
  for (const m of markets) {
    const sides = ['YES', 'NO'].map((side, i) => ({
      symbol: contractSymbol(m.slug, side, m.tokens[i]),
      book: tokenBooks.get(m.tokens[i]),
    }));
    for (const s of sides) {
      if (s.book && tradable.has(s.symbol)) {
        books.set(s.symbol, { ...s.book, volume: m.volume, endsAt: m.endsAt });
      }
    }
    if (sides[0].book && sides[1].book && tradable.has(sides[0].symbol) && tradable.has(sides[1].symbol)) {
      pairs.push({
        market: m.slug,
        yesSymbol: sides[0].symbol,
        noSymbol: sides[1].symbol,
        yesAsk: sides[0].book.ask,
        noAsk: sides[1].book.ask,
      });
    }
  }

  const positions = new Map();
  for (const p of posList.items ?? []) {
    const qty = Number(p.qty ?? 0);
    if (qty <= 0) continue;
    const mark = books.get(p.symbol)?.bid ?? Number(p.mark_price ?? p.avg_price ?? 0);
    positions.set(String(p.symbol), { qty, qtyText: String(p.qty), valueUsd: qty * mark, avgCost: Number(p.avg_cost ?? p.avg_price ?? 0) });
  }

  const orders = planOrders({ equity, positions, books, pairs, nowMs: Date.now() });
  console.log(
    `[${new Date().toISOString()}] equity=${equity.toFixed(2)} positions=${positions.size} ` +
      `books=${books.size} pairs=${pairs.length} planned=${orders.length}${state.dryRun ? ' (dry run)' : ''}`,
  );
  for (const o of orders) {
    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    const body = {
      client_order_id: clientOrderId,
      symbol: o.symbol,
      asset_class: 'prediction',
      side: o.side,
      type: 'limit',
      limit_price: o.limitPrice.toFixed(4),
      time_in_force: 'gtc',
      ...(o.qty !== undefined
        ? { qty: o.side === 'sell' ? (positions.get(o.symbol)?.qtyText ?? String(o.qty)) : o.qty.toFixed(2) }
        : { notional: o.notionalUsd.toFixed(2) }),
    };
    if (state.dryRun) {
      console.log(`  would place ${JSON.stringify(body)} (${o.why})`);
      continue;
    }
    try {
      const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      console.log(`  ${o.side} ${o.symbol} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'} (${o.why})`);
    } catch (err) {
      console.error(`  ${o.symbol} refused: ${err.message}`);
    }
  }
}

function selftest() {
  const now = Date.UTC(2026, 11, 27);
  const day = 86_400_000;
  const books = new Map([
    ['AAA_YES.POLYMARKET', { bid: 0.93, ask: 0.94, volume: 9000, endsAt: now + 20 * day }],
    ['BBB_NO.POLYMARKET', { bid: 0.9, ask: 0.905, volume: 8000, endsAt: now + 15 * day }],
    ['CCC_YES.POLYMARKET', { bid: 0.5, ask: 0.51, volume: 7000, endsAt: now + 20 * day }],
    ['DDD_YES.POLYMARKET', { bid: 0.96, ask: 0.99, volume: 6000, endsAt: now + 20 * day }],
    ['EEE_YES.POLYMARKET', { bid: 0.92, ask: 0.93, volume: 5000, endsAt: now + 3 * day }],
    ['FFF_YES.POLYMARKET', { bid: 0.71, ask: 0.72, volume: 4000, endsAt: now + 20 * day }],
    ['GGG_YES.POLYMARKET', { bid: 0.986, ask: 0.99, volume: 3000, endsAt: now + 20 * day }],
    ['HHH_YES.POLYMARKET', { bid: 0.69, ask: 0.7, volume: 9500, endsAt: now + 2 * day }],
  ]);
  const positions = new Map([
    ['FFF_YES.POLYMARKET', { qty: 100, qtyText: '100', valueUsd: 71, avgCost: 0.9 }],
    ['GGG_YES.POLYMARKET', { qty: 50, qtyText: '50', valueUsd: 49.3 }],
  ]);
  const pairs = [{ market: 'x', yesSymbol: 'XXX_YES.POLYMARKET', noSymbol: 'XXX_NO.POLYMARKET', yesAsk: 0.6, noAsk: 0.38 }];
  const orders = planOrders({ equity: 100000, positions, books, pairs, nowMs: now });
  const summary = orders.map((o) => `${o.side} ${o.symbol} ${o.why}`).join('\n');
  console.log(summary);
  console.log(`mppm steady +0.1%/day x8 = ${mppm(Array(8).fill(0.001)).toFixed(4)}`);
  console.log(`mppm volatile +-2%/day x8 = ${mppm([0.02, -0.02, 0.02, -0.02, 0.02, -0.02, 0.02, -0.02]).toFixed(4)}`);
  console.log(`mppm ruin = ${mppm([0.01, -1])}`);
  const expect = [
    'sell FFF_YES.POLYMARKET stop',
    'sell GGG_YES.POLYMARKET take profit',
    'buy XXX_YES.POLYMARKET pair lock',
    'buy XXX_NO.POLYMARKET pair lock',
    'buy HHH_YES.POLYMARKET favorite carry',
    'buy BBB_NO.POLYMARKET favorite carry',
  ].join('\n');
  if (summary !== expect) {
    console.error('SELFTEST FAIL');
    process.exit(1);
  }
  console.log('SELFTEST OK');
}

async function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing CT_API_KEY');
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const state = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey,
    commit8,
    dryRun: process.env.DRY_RUN === '1',
    // Epoch-based counter: a restarted bot never reuses a client_order_id.
    seq: Math.floor(Date.now() / 1000),
  };
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 900);
  console.log(`Steady Favorites starting commit8=${commit8} dryRun=${state.dryRun} poll=${pollSec}s`);
  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
