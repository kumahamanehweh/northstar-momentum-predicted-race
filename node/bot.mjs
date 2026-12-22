#!/usr/bin/env node
// Northstar Momentum — live bot for make.fun predicted-crypto-race-01.
// Long-only BTC/ETH/SOL basket, small tranches, cash once ahead.
// Node stdlib only (global fetch). Every race order is tagged
// mf1.<commit8>.<n> so fills are attributable to this entry.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD"];
const DRY_RUN = process.env.DRY_RUN === "1";
const ONCE = process.env.ONCE === "1";
const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const API_KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.RACE_COMMIT8 || (DRY_RUN ? "abcdef12" : "")).toLowerCase();
const POLL_MS = Math.max(15, Number(process.env.POLL_INTERVAL_SEC || 90)) * 1000;
const STATE_FILE = process.env.BOT_STATE_FILE || join(HERE, "..", ".bot-state.json");
const RACE_END = Date.parse(process.env.RACE_END_ISO || "2026-12-23T12:00:00Z");
const SPLIT_AT = Date.parse(process.env.SPLIT_ISO || "2026-12-23T00:00:00Z");
const COINBASE = "https://api.exchange.coinbase.com";

if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
  console.error("RACE_COMMIT8 must be 8 hex chars");
  process.exit(1);
}
if (!DRY_RUN && !API_KEY) {
  console.error("CT_API_KEY is required (or set DRY_RUN=1)");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const pct = (x) => `${(x * 100).toFixed(3)}%`;

function defaultState() {
  return {
    seq: 0,
    fillsEst: 0,
    startEquity: null,
    splitStartEquity: null,
    peakEquity: null,
    lockedUntilSplit: false,
    splitRolled: false,
    deRisked: false,
    entryPrice: {},
    peakUnrealized: {},
    lastExitAt: {},
    addedTranche: {},
    tookProfit: {},
    firstSeenAt: null,
    lastFallbackAt: null,
    fallbackStage: null,
  };
}

function loadState() {
  try {
    if (existsSync(STATE_FILE)) {
      return { ...defaultState(), ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
    }
  } catch (err) {
    console.error(`${nowIso()} state load failed, starting fresh: ${err.message}`);
  }
  return defaultState();
}

function saveState(state) {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
  } catch (err) {
    console.error(`${nowIso()} state save failed: ${err.message}`);
  }
}

async function api(path, options = {}) {
  // predicted.gg closes keep-alive sockets aggressively; a reused socket
  // surfaces as "fetch failed" (UND_ERR_SOCKET). Force a fresh connection
  // per call and retry transient socket failures. Order POSTs are safe to
  // retry: client_order_id is idempotent on the venue.
  let res = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3 && !res; attempt++) {
    try {
      res = await fetch(`${API_BASE}${path}`, {
        ...options,
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
          Connection: "close",
          ...(options.headers || {}),
        },
      });
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await sleep(1500 * attempt);
    }
  }
  if (!res) throw lastErr || new Error(`${path} fetch failed`);
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("retry-after") || 30);
    const waitSec = Math.min(120, Math.max(1, Number.isFinite(retryAfter) ? retryAfter : 30));
    console.error(`${nowIso()} rate limited (429), waiting ${waitSec}s`);
    await sleep(waitSec * 1000);
    throw new Error("rate limited (429)");
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${String(text).slice(0, 200)}`);
  return body;
}

const KRAKEN_PAIRS = { "BTC-USD": "XBTUSD", "ETH-USD": "ETHUSD", "SOL-USD": "SOLUSD" };

async function fetchCandles(symbol) {
  // predicted.gg marks/fills crypto spot on Kraken (position.venue), and the
  // Coinbase-Kraken basis (~0.26% observed live) is wider than our stop, so
  // signals must read Kraken first; Coinbase is only a fallback.
  const pair = KRAKEN_PAIRS[symbol];
  if (pair) {
    try {
      const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=5`;
      const res = await fetch(url, { headers: { "User-Agent": "northstar-momentum/1.0", Connection: "close" } });
      if (!res.ok) throw new Error(`kraken ${symbol} HTTP ${res.status}`);
      const body = await res.json();
      if (body.error?.length) throw new Error(`kraken ${symbol}: ${body.error.join(",")}`);
      const key = Object.keys(body.result).find((k) => k !== "last");
      // Kraken rows ascending [time, open, high, low, close, vwap, volume, count], strings.
      return body.result[key].map((r) => ({
        time: r[0], open: Number(r[1]), high: Number(r[2]), low: Number(r[3]),
        close: Number(r[4]), volume: Number(r[6]),
      }));
    } catch (err) {
      console.error(`${nowIso()} kraken feed failed for ${symbol} (${err.message}); coinbase fallback`);
    }
  }
  const url = `${COINBASE}/products/${symbol}/candles?granularity=300`;
  const res = await fetch(url, { headers: { "User-Agent": "northstar-momentum/1.0", Connection: "close" } });
  if (!res.ok) throw new Error(`coinbase ${symbol} HTTP ${res.status}`);
  const rows = await res.json();
  // Coinbase returns descending [time, low, high, open, close, volume].
  const candles = rows
    .map((r) => ({ time: r[0], low: r[1], high: r[2], open: r[3], close: r[4], volume: r[5] }))
    .sort((a, b) => a.time - b.time);
  return candles;
}

function signalFromCandles(candles) {
  const closes = candles.map((c) => c.close);
  const n = closes.length;
  const last = closes[n - 1];
  const ret = (bars) => (n > bars ? last / closes[n - 1 - bars] - 1 : 0);
  const ret15m = ret(3);   // 3 x 5m bars back from latest close
  const ret1h = ret(12);   // 12 x 5m
  const ret4h = ret(48);   // 48 x 5m
  let ema = closes[0];
  const k = 2 / (20 + 1);
  for (let i = 1; i < n; i++) ema = closes[i] * k + ema * (1 - k);
  const score = 0.5 * ret1h + 0.3 * ret15m + 0.2 * ret4h;
  const strong = ret1h > 0.0005 && ret15m > 0 && last > ema;
  const veryStrong = ret1h > 0.002 && ret15m > 0.0005 && last > ema;
  return { price: last, ret15m, ret1h, ret4h, ema20: ema, score, strong, veryStrong };
}

function fmtQty(qty) {
  // 8 decimals, trimmed; never round up beyond the position.
  const floored = Math.floor(qty * 1e8) / 1e8;
  return floored.toFixed(8).replace(/\.?0+$/, "") || "0";
}

async function sendOrder(state, decisions, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState(state); // persist seq before sending so ids never repeat
  const body = {
    client_order_id: clientOrderId,
    symbol: order.symbol,
    asset_class: "crypto",
    side: order.side,
    type: "market",
    time_in_force: "gtc",
    ...(order.side === "buy"
      ? { notional: order.notional.toFixed(2) }
      : { qty: order.qty }),
  };
  const label = order.side === "buy"
    ? `BUY ${order.symbol} $${body.notional}`
    : `SELL ${order.symbol} qty ${body.qty}`;
  if (DRY_RUN) {
    decisions.push(`${label} [dry ${clientOrderId}] ${order.reason}`);
    state.fillsEst += 1;
    return true;
  }
  try {
    await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
    state.fillsEst += 1;
    decisions.push(`${label} [${clientOrderId}] ${order.reason}`);
    return true;
  } catch (err) {
    decisions.push(`${label} FAILED ${err.message}`);
    return false;
  }
}

async function getAccountAndPositions() {
  if (DRY_RUN) return { equity: 100000, positions: [] };
  const account = await api("/v1/account");
  const equity = Number(account.equity);
  const posBody = await api("/v1/positions");
  const items = Array.isArray(posBody?.items) ? posBody.items : [];
  const positions = items
    .filter((p) => SYMBOLS.includes(p.symbol) && Number(p.qty) > 0)
    .map((p) => ({
      symbol: p.symbol,
      qty: Number(p.qty),
      qtyStr: String(p.qty),
      mark: Number(p.mark_price || 0),
      avgCost: Number(p.avg_cost || 0),
    }));
  return { equity, positions };
}

async function runCycle(state) {
  const now = Date.now();
  const decisions = [];
  const { equity, positions } = await getAccountAndPositions();
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity: ${equity}`);

  const signals = {};
  for (const symbol of SYMBOLS) {
    try {
      signals[symbol] = signalFromCandles(await fetchCandles(symbol));
    } catch (err) {
      decisions.push(`${symbol} candle error: ${err.message}`);
    }
  }
  if (Object.keys(signals).length === 0) throw new Error("no candle data for any symbol");

  if (!state.firstSeenAt) state.firstSeenAt = now;
  if (state.startEquity == null) {
    state.startEquity = equity;
    state.splitStartEquity = equity;
    state.peakEquity = equity;
  }
  // Split rollover: second 12h split starts fresh for cash-once-ahead.
  if (!state.splitRolled && now >= SPLIT_AT) {
    state.splitRolled = true;
    state.splitStartEquity = equity;
    state.peakEquity = equity;
    state.lockedUntilSplit = false;
    state.deRisked = false;
    decisions.push("split boundary crossed: profit baseline reset, lock cleared");
  }
  if (state.peakEquity == null || equity > state.peakEquity) state.peakEquity = equity;
  const profitSplit = equity - state.splitStartEquity;

  const posBySymbol = Object.fromEntries(positions.map((p) => [p.symbol, p]));
  const priceOf = (symbol) => signals[symbol]?.price || posBySymbol[symbol]?.mark || 0;
  const exposureOf = (symbol) => {
    const p = posBySymbol[symbol];
    return p ? p.qty * priceOf(symbol) : 0;
  };
  let totalExposure = SYMBOLS.reduce((sum, s) => sum + exposureOf(s), 0);

  // Reset per-position flags for symbols that are flat.
  for (const symbol of SYMBOLS) {
    if (!posBySymbol[symbol]) {
      delete state.entryPrice[symbol];
      delete state.peakUnrealized[symbol];
      delete state.addedTranche[symbol];
      delete state.tookProfit[symbol];
    } else if (!state.entryPrice[symbol] && priceOf(symbol) > 0) {
      state.entryPrice[symbol] = priceOf(symbol);
    }
  }

  const ordered = new Set();
  const sellFull = async (symbol, reason) => {
    const p = posBySymbol[symbol];
    if (!p || ordered.has(symbol)) return false;
    ordered.add(symbol);
    const ok = await sendOrder(state, decisions, { symbol, side: "sell", qty: p.qtyStr, reason });
    if (ok) {
      totalExposure -= exposureOf(symbol);
      state.lastExitAt[symbol] = now;
      delete posBySymbol[symbol];
    }
    return ok;
  };
  const sellFraction = async (symbol, fraction, reason) => {
    const p = posBySymbol[symbol];
    if (!p || ordered.has(symbol)) return false;
    const qty = fmtQty(p.qty * fraction);
    if (Number(qty) <= 0) return false;
    ordered.add(symbol);
    const ok = await sendOrder(state, decisions, { symbol, side: "sell", qty, reason });
    if (ok) totalExposure -= exposureOf(symbol) * fraction;
    return ok;
  };
  const buy = async (symbol, targetNotional, reason) => {
    if (ordered.has(symbol) || !signals[symbol]) return false;
    const roomPerCoin = 0.14 * equity - exposureOf(symbol);
    const roomTotal = 0.36 * equity - totalExposure;
    const notional = Math.min(targetNotional, roomPerCoin, roomTotal);
    if (notional < 500) {
      decisions.push(`skip BUY ${symbol}: capped notional $${notional.toFixed(2)} < $500`);
      return false;
    }
    ordered.add(symbol);
    const price = signals[symbol].price;
    const existing = posBySymbol[symbol];
    const ok = await sendOrder(state, decisions, { symbol, side: "buy", notional, reason });
    if (ok) {
      totalExposure += notional;
      if (existing && state.entryPrice[symbol]) {
        const oldValue = existing.qty * state.entryPrice[symbol];
        state.entryPrice[symbol] = (oldValue + notional) / (existing.qty + notional / price);
      } else {
        state.entryPrice[symbol] = price;
      }
    }
    return ok;
  };
  const sellAll = async (reason) => {
    for (const symbol of SYMBOLS) await sellFull(symbol, reason);
  };

  const msToSplit = SPLIT_AT - now;
  const msToEnd = RACE_END - now;
  const preSplitWindow = !state.splitRolled && msToSplit > 0 && msToSplit <= 30 * 60 * 1000;
  const noNewEntries = msToEnd <= 90 * 60 * 1000 || preSplitWindow;
  const flattenNow = msToEnd <= 30 * 60 * 1000;

  // --- Cash-once-ahead and end-of-window exits take priority. ---
  if (flattenNow) {
    await sellAll("race end: flatten");
    state.lockedUntilSplit = true;
  } else if (profitSplit >= 160) {
    await sellAll(`cash once ahead: split profit $${profitSplit.toFixed(2)} >= $160`);
    state.lockedUntilSplit = true;
  } else if (state.peakEquity - equity >= 35 && profitSplit > 40) {
    await sellAll(`equity trailing lock: drawdown $${(state.peakEquity - equity).toFixed(2)} from peak`);
    state.lockedUntilSplit = true;
  } else if (preSplitWindow && profitSplit > 15) {
    await sellAll(`pre-split lock: split profit $${profitSplit.toFixed(2)} > $15`);
    state.lockedUntilSplit = true;
  } else if (profitSplit >= 80 && !state.deRisked) {
    state.deRisked = true;
    for (const symbol of SYMBOLS) {
      await sellFraction(symbol, 0.5, `de-risk: split profit $${profitSplit.toFixed(2)} >= $80, sell half`);
    }
  }

  // --- Per-position exits: stop, trailing, partial take-profit. ---
  for (const symbol of SYMBOLS) {
    const p = posBySymbol[symbol];
    const sig = signals[symbol];
    if (!p || !sig || ordered.has(symbol)) continue;
    const entry = p.avgCost || state.entryPrice[symbol];
    if (!entry) continue;
    // Venue mark vs venue avg cost: the same basis equity is scored on.
    const unrealized = (p.mark || sig.price) / entry - 1;
    const peak = Math.max(state.peakUnrealized[symbol] ?? unrealized, unrealized);
    state.peakUnrealized[symbol] = peak;
    if (unrealized <= -0.0022) {
      await sellFull(symbol, `stop ${pct(unrealized)} <= -0.220%`);
    } else if (peak > 0.0045 && peak - unrealized >= 0.0018) {
      await sellFull(symbol, `trailing exit: peak ${pct(peak)}, now ${pct(unrealized)}`);
    } else if (unrealized >= 0.007 && !state.tookProfit[symbol]) {
      state.tookProfit[symbol] = true;
      await sellFraction(symbol, 0.5, `take profit half at ${pct(unrealized)}`);
    }
  }

  // --- Fallback round-trip to reach the >=10 fills floor. ---
  if (state.fallbackStage === "hold" && posBySymbol["BTC-USD"] && !ordered.has("BTC-USD")) {
    if (await sellFull("BTC-USD", "fallback round-trip: sell leg")) state.fallbackStage = null;
  }

  const hasPosition = SYMBOLS.some((s) => posBySymbol[s]);
  const anyStrong = SYMBOLS.some((s) => signals[s]?.strong);

  // --- Entries and pyramid adds. ---
  if (!state.lockedUntilSplit && !noNewEntries) {
    for (const symbol of SYMBOLS) {
      const sig = signals[symbol];
      if (!sig || ordered.has(symbol)) continue;
      const cooldownUntil = (state.lastExitAt[symbol] || 0) + 20 * 60 * 1000;
      if (now < cooldownUntil) continue;
      const p = posBySymbol[symbol];
      if (!p && sig.strong) {
        const frac = sig.veryStrong ? 0.09 : 0.06;
        await buy(symbol, frac * equity,
          `momentum entry ${(frac * 100).toFixed(0)}% ret1h ${pct(sig.ret1h)} ret15m ${pct(sig.ret15m)} score ${pct(sig.score)}`);
      } else if (p && sig.strong && !state.addedTranche[symbol]) {
        const entry = p.avgCost || state.entryPrice[symbol];
        const unrealized = entry ? (p.mark || sig.price) / entry - 1 : 0;
        if (unrealized > 0.0015) {
          if (await buy(symbol, 0.04 * equity, `pyramid winner +4% at ${pct(unrealized)}`)) {
            state.addedTranche[symbol] = true;
          }
        }
      }
    }
  }

  // --- Fallbacks when the basket is flat. ---
  const flatNow = !SYMBOLS.some((s) => posBySymbol[s]);
  // Target 16 fills, not the bare 10: the bind order and any orders tagged
  // with an earlier commit count as untagged, and >=80% must carry this
  // commit's tag, so a margin above the floor protects the tagging gate.
  if (flatNow && !noNewEntries && msToEnd < 8 * 3600 * 1000 && state.fillsEst < 16 && !state.fallbackStage) {
    if (await buy("BTC-USD", 1000, `fallback fills ${state.fillsEst}/16: round-trip buy leg`)) {
      state.fallbackStage = "hold";
    }
  } else if (
    flatNow && !hasPosition && !state.lockedUntilSplit && !noNewEntries && !anyStrong &&
    now - state.firstSeenAt > 2 * 3600 * 1000 &&
    (!state.lastFallbackAt || now - state.lastFallbackAt >= 3600 * 1000)
  ) {
    const ranked = SYMBOLS.filter((s) => signals[s]).sort((a, b) => signals[b].score - signals[a].score);
    const best = ranked[0];
    if (best && signals[best].ret15m > 0) {
      state.lastFallbackAt = now;
      await buy(best, 0.05 * equity,
        `fallback relative-strength entry 5% score ${pct(signals[best].score)} ret15m ${pct(signals[best].ret15m)}`);
    }
  }

  saveState(state);
  const posSummary = positions.length
    ? positions.map((p) => `${p.symbol} qty ${p.qtyStr}`).join(", ")
    : "flat";
  const sigSummary = SYMBOLS
    .filter((s) => signals[s])
    .map((s) => `${s} $${signals[s].price} score ${pct(signals[s].score)}${signals[s].strong ? " STRONG" : ""}`)
    .join(" | ");
  console.log(
    `${nowIso()} equity $${equity.toFixed(2)} profitSplit $${profitSplit.toFixed(2)} ` +
    `fillsEst ${state.fillsEst} locked ${state.lockedUntilSplit} positions [${posSummary}] ` +
    `signals [${sigSummary}] decisions: ${decisions.length ? decisions.join("; ") : "hold"}`,
  );
  return { equity, flat: positions.length === 0 || flatNow };
}

async function main() {
  const state = loadState();
  console.log(
    `${nowIso()} northstar-momentum starting dryRun=${DRY_RUN} once=${ONCE} ` +
    `commit8=${COMMIT8} pollSec=${POLL_MS / 1000} raceEnd=${new Date(RACE_END).toISOString()} ` +
    `split=${new Date(SPLIT_AT).toISOString()}`,
  );
  for (;;) {
    let result = null;
    try {
      result = await runCycle(state);
    } catch (err) {
      console.error(`${nowIso()} cycle error: ${err.message}`);
      saveState(state);
      if (ONCE) process.exit(1);
    }
    if (ONCE) process.exit(0);
    if (Date.now() > RACE_END + 5 * 60 * 1000 && result?.flat) {
      console.log(`${nowIso()} race over and flat, exiting`);
      process.exit(0);
    }
    await sleep(POLL_MS);
  }
}

main();
