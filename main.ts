// Verdant Momentum — stocks-race-24h bot (agent-fun/bars-replay/v1).
//
// Three sleeves over the four xStocks, long only, sized for a fat upper tail:
//   CORE   — slow Donchian trend-ride: enter on a 240-bar closing-high breakout while the
//            360-bar trend is up and price sits above its EMA240; size 45% of equity, pyramid
//            +15% on fresh highs up to the 50% position cap; exit on a trailing stop (2% from
//            the peak, widened to 3% once the gain passes 2% so winners run), on trend break
//            (360-bar return below zero), or late in the window when the gain is under 1%.
//   SLEEVE — momentum basket: every 30 bars, target weights proportional to positive 360-bar
//            returns at 30% gross, adjusted only outside a 4%-of-equity band.
//   DIP    — counter-trend insurance: buy a sharp 30-bar drop (>0.4%) that is already
//            recovering (close above EMA10 and above the prior close); exit at +0.5%, -0.8%,
//            or after 30 bars. Keeps the trade count alive on choppy/down days.
// After bar 1100 (past the US close in this window's clock) no new entries open and core
// trails tighten to 0.8%. Round-trip cost is ~42 bps, so every entry demands a move well
// beyond that; position sizing concentrates on the leaders instead of diluting the tail.
// State syncs from each batch's account (state.cash / state.positions), never from fills.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const BRK = 240; // Donchian breakout lookback (bars)
const TREND = 360; // trend lookback (bars)
const CORE_W = 0.45; // core entry size, share of equity
const ADD_W = 0.15; // pyramid add size
const MAX_ADDS = 2;
const TRAIL = 0.02; // core trailing stop from peak
const TRAIL_WIN = 0.03; // widened trail once gain > 2%
const TRAIL_LATE = 0.008; // tightened trail after LATE_BAR
const LATE_BAR = 1100; // no new entries from here on
const SLEEVE_GROSS = 0.35;
const SLEEVE_R = 30;
const SLEEVE_BAND = 0.02; // rebalance band, share of equity
const DIP_DROP = -0.0035; // 30-bar return that counts as a sharp dip
const DIP_W = 0.15;
const DIP_TP = 0.005;
const DIP_SL = -0.008;
const DIP_HOLD = 25;
const SLIP_BPS = 500;

interface Sym {
  closes: number[]; // close price (USDC per token) by seq, NaN before first bar
  ema10: number;
  ema240: number;
  peak: number; // core peak close since entry (0 = no core)
  entry: number; // core entry close
  adds: number;
  exitedAt: number; // seq of last core exit (-1 = never)
  sleeveQty: number; // sleeve-held tokens (float)
  dip: { entry: number; seq: number; qty: number } | null;
}

const syms = new Map<string, Sym>();
let order: string[] = [];

function price(state: BarsState, symbol: string): number {
  const c = state.close(symbol);
  if (c === null) return NaN;
  const s = state.symbols.get(symbol)!;
  return Number(c) / 10 ** s.price_scale;
}

function ret(sym: Sym, seq: number, L: number): number | null {
  if (seq - L < 0) return null;
  const a = sym.closes[seq - L];
  const b = sym.closes[seq];
  if (a === undefined || b === undefined || Number.isNaN(a) || Number.isNaN(b) || a <= 0) return null;
  return b / a - 1;
}

function hi(sym: Sym, seq: number, L: number): number {
  let m = -Infinity;
  for (let i = seq - L; i < seq; i++) {
    const v = sym.closes[i];
    if (v !== undefined && !Number.isNaN(v) && v > m) m = v;
  }
  return m;
}

await runBars({
  onHello(state) {
    order = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of order) {
      syms.set(symbol, { closes: [], ema10: NaN, ema240: NaN, peak: 0, entry: 0, adds: 0, exitedAt: -1, sleeveQty: 0, dip: null });
    }
  },
  onBatch(state, batch) {
    const seq = batch.seq;
    // fold closes + EMAs
    for (const symbol of order) {
      const sym = syms.get(symbol)!;
      const p = price(state, symbol);
      sym.closes[seq] = p;
      if (!Number.isNaN(p)) {
        sym.ema10 = Number.isNaN(sym.ema10) ? p : (2 / 11) * p + (1 - 2 / 11) * sym.ema10;
        sym.ema240 = Number.isNaN(sym.ema240) ? p : (2 / 241) * p + (1 - 2 / 241) * sym.ema240;
      }
    }
    if (seq < TREND || state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const eq = Number(state.equity) / 1e6; // USDC
    let cashLeft = Number(state.cash) / 1e6;
    // buys already queued in this reply consume weight room too: the harness fills orders
    // sequentially, so a second buy sized against the pre-reply position would breach the
    // 50% cap and be rejected (max_weight) while our sleeve bookkeeping assumed it filled
    const queuedBuy = new Map<string, number>();
    const late = seq >= LATE_BAR;
    const heldQty = (symbol: string): number => {
      const p = state.positions.get(symbol);
      if (!p) return 0;
      const s = state.symbols.get(symbol)!;
      return Number(p.qty) / 10 ** s.qty_scale;
    };
    const heldValue = (symbol: string): number => heldQty(symbol) * price(state, symbol);
    const buy = (symbol: string, usdc: number): boolean => {
      const room = Number(state.weightRoom(symbol)) / 1e6 - (queuedBuy.get(symbol) ?? 0);
      const amt = Math.min(usdc, room, cashLeft);
      if (!(amt >= 1)) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(amt * 1e6)), max_slippage_bps: SLIP_BPS });
      cashLeft -= amt;
      queuedBuy.set(symbol, (queuedBuy.get(symbol) ?? 0) + amt);
      return true;
    };
    const sellQty = (symbol: string, tokens: number): void => {
      const held = heldQty(symbol);
      const q = Math.min(tokens, held);
      if (!(q > 0)) return;
      const s = state.symbols.get(symbol)!;
      const raw = BigInt(Math.floor(q * 10 ** s.qty_scale));
      if (raw > 0n) orders.push({ side: 'sell', symbol, qty: raw, max_slippage_bps: SLIP_BPS });
    };
    const sellAll = (symbol: string): void => {
      const p = state.positions.get(symbol);
      if (p && p.qty > 0n) orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIP_BPS });
    };

    // ---- core exits / pyramids
    for (const symbol of order) {
      const sym = syms.get(symbol)!;
      const held = heldQty(symbol);
      if (held <= 0 || sym.peak === 0) continue;
      if (sym.dip !== null && sym.dip.qty >= held - 1e-9) continue; // pure dip position
      const c = price(state, symbol);
      if (Number.isNaN(c)) continue;
      if (c > sym.peak) sym.peak = c;
      const gain = sym.entry > 0 ? c / sym.entry - 1 : 0;
      const tr = ret(sym, seq, TREND) ?? 0;
      const trail = gain > 0.02 ? TRAIL_WIN : late ? TRAIL_LATE : TRAIL;
      if (c < sym.peak * (1 - trail) || tr < 0 || (late && gain < 0.01)) {
        sellAll(symbol);
        sym.peak = 0;
        sym.adds = 0;
        sym.exitedAt = seq;
        sym.dip = null;
        sym.sleeveQty = 0;
      } else if (!late && sym.adds < MAX_ADDS && (c >= hi(sym, seq, BRK) || gain >= 0.01 * (sym.adds + 1))) {
        // pyramid on a fresh 240-bar high, or step in again each +1% the position runs
        if (buy(symbol, eq * ADD_W)) sym.adds += 1;
      }
    }

    // ---- core entries (at most 2 core assets)
    let coreCount = 0;
    for (const symbol of order) {
      const sym = syms.get(symbol)!;
      if (sym.peak > 0 && heldQty(symbol) > 0) coreCount += 1;
    }
    for (const symbol of order) {
      if (coreCount >= 2 || late) break;
      const sym = syms.get(symbol)!;
      if (heldQty(symbol) > 0) continue;
      const c = price(state, symbol);
      if (Number.isNaN(c) || Number.isNaN(sym.ema240)) continue;
      const tr = ret(sym, seq, TREND);
      if (tr !== null && tr > 0 && c > sym.ema240 && c >= hi(sym, seq, BRK)) {
        if (buy(symbol, eq * CORE_W)) {
          sym.peak = c;
          sym.entry = c;
          sym.adds = 0;
          coreCount += 1;
        }
      } else if (tr !== null && tr > 0 && c > sym.ema240 && sym.exitedAt >= 0 && seq - sym.exitedAt <= 180 && c >= hi(sym, seq, 90)) {
        // re-entry: a core stopped out inside a still-up trend re-enters half-size on a 90-bar
        // breakout instead of waiting for a fresh 240-bar high
        if (buy(symbol, eq * CORE_W * 0.5)) {
          sym.peak = c;
          sym.entry = c;
          sym.adds = 0;
          coreCount += 1;
        }
      }
    }

    // ---- momentum basket sleeve
    if (!late && seq % SLEEVE_R === 0) {
      const rs = order.map((symbol) => ({ symbol, r: ret(syms.get(symbol)!, seq, TREND) ?? 0 }));
      const tot = rs.reduce((acc, x) => acc + Math.max(x.r, 0), 0);
      if (tot > 0) {
        for (const { symbol, r } of rs) {
          const sym = syms.get(symbol)!;
          const c = price(state, symbol);
          if (Number.isNaN(c) || c <= 0) continue;
          const target = (eq * SLEEVE_GROSS * Math.max(r, 0)) / tot;
          const have = sym.sleeveQty * c;
          if (target - have > eq * SLEEVE_BAND && target - have >= 1) {
            if (buy(symbol, target - have)) sym.sleeveQty += (target - have) / c;
          } else if (have - target > eq * SLEEVE_BAND && sym.sleeveQty > 0) {
            const qty = (sym.sleeveQty * (have - target)) / have;
            sellQty(symbol, qty);
            sym.sleeveQty -= qty;
          }
        }
      }
    }

    // ---- dip sleeve (never buy a symbol this reply already sells: fills would net against
    // the exit at the same open and waste the round-trip cost)
    const soldThisBar = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.symbol));
    let dipCount = 0;
    for (const symbol of order) if (syms.get(symbol)!.dip !== null) dipCount += 1;
    for (const symbol of order) {
      const sym = syms.get(symbol)!;
      const c = price(state, symbol);
      if (Number.isNaN(c)) continue;
      if (sym.dip !== null) {
        const g = c / sym.dip.entry - 1;
        if (g >= DIP_TP || g <= DIP_SL || seq - sym.dip.seq >= DIP_HOLD) {
          sellQty(symbol, sym.dip.qty);
          sym.dip = null;
          dipCount -= 1;
        }
      } else if (!late && dipCount < 2 && !soldThisBar.has(symbol)) {
        const r30 = ret(sym, seq, 30);
        const prev = sym.closes[seq - 1];
        if (r30 !== null && r30 < DIP_DROP && !Number.isNaN(sym.ema10) && c > sym.ema10 && prev !== undefined && !Number.isNaN(prev) && c > prev) {
          const amt = eq * DIP_W;
          if (buy(symbol, amt)) {
            sym.dip = { entry: c, seq, qty: amt / c };
            dipCount += 1;
          }
        }
      }
    }

    return orders;
  },
});
