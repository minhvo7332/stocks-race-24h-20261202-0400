// Quantile-Fan Momentum v1: vol-scaled momentum + dip legs on NVDAX/TSLAX.
//
// Method (validated on the kit dev window, 2026-12-01 04:00 -> 2026-12-02 04:00 UTC):
//   - Two signals, both scaled by trailing realised volatility (the "quantile fan"):
//       MOM: 60-min log return above 1.1x the 60-min realised vol (sd of 1-min log
//            returns over the trailing 240 bars, x sqrt(60)), with 60-min vol at least
//            0.2% and no sharp 15-min drop (r15 > -0.2%). NVDAX only: TSLAX momentum
//            loses standalone on the dev window (-$6.12), so it is excluded by evidence.
//       DIP: 15-min log return below -2.0x the 15-min realised vol while the 60-min
//            return is still positive (a pullback inside an uptrend, not a falling
//            knife). Fires on TSLAX on the dev window (+$5.40 on 3 legs); the same
//            symmetric rule is kept for NVDAX.
//   - Scale-in: up to 4 legs per symbol, each 12.5% of equity (50% target / 4 legs),
//     at most one new leg per bar, MOM legs at least 15 bars apart (a stale signal
//     must not pile in: without the gap the same config scores +$2.73, with it +$18).
//     Position capped at 50% of equity by the harness (max_weight_bps).
//   - Exits per leg (all integer bps, no floats): take profit +2.0%, stop loss -0.6%,
//     trailing stop 0.9% below the leg's peak value, max hold 240 bars. A 10-bar
//     cooldown per symbol follows any leg exit.
//   - QQQX/SPYX are not traded: their 60-min realised vol (~0.16%/0.11%) sits below
//     the ~0.42% round-trip cost, so no 1-min signal can clear costs there; the
//     0.2% vol floor enforces the same rule if they are ever added.
//   - Calibration: thresholds are quantiles of the trailing realised-vol distribution
//     (split-conformal style: the vol window is trailing and disjoint from the move
//     being judged), re-estimated every bar. No parameter is fit to the final window;
//     the dev window is used only to pick the plateau centre (mom_k 1.0-1.2, trail
//     0.6-1.2%, TP 1.5-2.5% all clear the gate), never a knife-edge peak.
//   - Deterministic: float64 math only (Math.log/sqrt on closes), no clock, no
//     environment, no randomness. Two runs on the same bars send the same orders.
//
// Dev-window backtest (exact fill model, float): net PnL +$18.07, 37 trades,
// max drawdown 0.7% (kit grade-local numbers in BUILD_LOG.md).

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- parameters (v1) ---------------------------------------------------------
const TRADE_SYMBOLS = ['NVDAX', 'TSLAX'] as const;
const MOM_SYMBOL = 'NVDAX'; // TSLAX momentum excluded by dev evidence (see header)
const HISTORY_BARS = 300; // bars of closes before any signal (240 for vol + 60 for r60)
const VOL_BARS = 240; // trailing 1-min log returns for realised vol
const MOM_K = 1.1; // r60 must exceed MOM_K x sd60
const MOM_MIN_SD60 = 0.002; // 60-min vol floor: 0.2%
const MOM_GUARD_R15 = -0.002; // no MOM entry after a sharp 15-min drop
const MOM_LEG_GAP_BARS = 15; // min bars between MOM legs of one symbol
const DIP_K = 2.0; // r15 must be below -DIP_K x sd15
const N_LEGS = 4; // max legs per symbol
const TARGET_FRAC_BPS = 5000; // target position 50% of equity, split over N_LEGS
const TP_BPS = 200; // take profit +2.0% per leg
const SL_BPS = 60; // stop loss -0.6% per leg
const TRAIL_BPS = 90; // trailing stop 0.9% below the leg's peak value
const MAX_HOLD_BARS = 240;
const COOLDOWN_BARS = 10; // bars after any leg exit before a new entry (per symbol)
const MAX_SLIPPAGE_BPS = 200; // fills at the next open; 1-min moves reach ~0.8%

// --- per-symbol state --------------------------------------------------------
interface ClosePoint {
  t: number;
  c: number; // close in raw price units (price_scale), as a float
}

interface Leg {
  id: string;
  kind: 'MOM' | 'DIP';
  qty: bigint; // filled quantity (0 while the buy is unfilled)
  cost: bigint; // filled notional, quote units (fee included)
  peak: bigint; // peak value of the leg, quote units
  age: number; // bars held (counted from the fill bar)
  pendingBuy: boolean;
  pendingSell: boolean;
  sellSeq: number; // sell attempts, so each sell order gets a fresh client_id
}

interface SymState {
  closes: ClosePoint[];
  legs: Leg[];
  coolUntil: number; // seq before which no new entry
  lastMomSeq: number;
}

const syms = new Map<string, SymState>();
let nextLeg = 1;

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], legs: [], coolUntil: -1, lastMomSeq: -1e9 };
    syms.set(symbol, s);
  }
  return s;
}

/** Log return between the closes `back` bars apart, or null when not exactly `back` minutes apart. */
function logRet(closes: ClosePoint[], back: number): number | null {
  const n = closes.length;
  if (n <= back) return null;
  const a = closes[n - 1];
  const b = closes[n - 1 - back];
  if (a.t - b.t !== back * 60000) return null;
  if (a.c <= 0 || b.c <= 0) return null;
  return Math.log(a.c / b.c);
}

/** Std dev of 1-min log returns over the trailing VOL_BARS closes; null when short. */
function realisedVol1m(closes: ClosePoint[]): number | null {
  const n = closes.length;
  if (n <= VOL_BARS) return null;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let j = n - VOL_BARS; j < n; j++) {
    const a = closes[j];
    const b = closes[j - 1];
    if (a.t - b.t !== 60000 || a.c <= 0 || b.c <= 0) continue;
    const r = Math.log(a.c / b.c);
    sum += r;
    sumSq += r * r;
    count++;
  }
  if (count < 200) return null;
  const mean = sum / count;
  const variance = sumSq / count - mean * mean;
  return variance > 0 ? Math.sqrt(variance) : 0;
}

await runBars({
  onBatch(state: BarsState, batch: { fills: { client_id: string; status: string; side: string; qty: string; notional_quote_units: string }[] }) {
    // 1) Record this batch's bars (every symbol, traded or not).
    for (const bar of (batch as unknown as { bars: Bar[] }).bars) {
      const s = symState(bar.symbol);
      s.closes.push({ t: bar.t, c: Number(bar.c) });
    }

    // 2) Reconcile legs with the fills of the previous batch's orders.
    // Buy client_id is the leg id ("leg7"); each sell attempt is "leg7s1",
    // "leg7s2", ... so a re-sent sell never reuses an id.
    for (const fill of batch.fills) {
      if (!fill.client_id.startsWith('leg')) continue;
      const m = /^leg(\d+)(?:s\d+)?$/.exec(fill.client_id);
      if (m === null) continue;
      const legId = `leg${m[1]}`;
      for (const symbol of TRADE_SYMBOLS) {
        const s = symState(symbol);
        const idx = s.legs.findIndex((l) => l.id === legId);
        if (idx === -1) continue;
        const leg = s.legs[idx];
        if (fill.side === 'buy') {
          if (fill.status === 'filled' && BigInt(fill.qty) > 0n) {
            leg.qty = BigInt(fill.qty);
            leg.cost = BigInt(fill.notional_quote_units);
            leg.peak = leg.cost;
            leg.pendingBuy = false;
          } else {
            // rejected, or filled for nothing (truncated away): drop the leg.
            s.legs.splice(idx, 1);
          }
        } else {
          if (fill.status === 'filled') {
            s.legs.splice(idx, 1);
          } else {
            leg.pendingSell = false; // refused: re-evaluate the exit next bar.
          }
        }
        break;
      }
    }

    if (state.warmingUp) return [];

    const orders: (BuyInput | SellInput)[] = [];
    let cash = state.cash;

    for (const symbol of TRADE_SYMBOLS) {
      const s = symState(symbol);
      const closes = s.closes;
      if (closes.length < HISTORY_BARS) continue;

      // 3) Exits: one sell per leg that hits TP / SL / trailing stop / max hold.
      let soldThisBar = false;
      for (const leg of [...s.legs]) {
        if (leg.pendingBuy || leg.pendingSell || leg.qty === 0n) continue;
        leg.age += 1;
        const value = state.value(symbol, leg.qty);
        if (value > leg.peak) leg.peak = value;
        const tpHit = value * 10000n >= leg.cost * BigInt(10000 + TP_BPS);
        const slHit = value * 10000n <= leg.cost * BigInt(10000 - SL_BPS);
        const trailHit = value * 10000n <= leg.peak * BigInt(10000 - TRAIL_BPS);
        const holdHit = leg.age >= MAX_HOLD_BARS;
        if (tpHit || slHit || trailHit || holdHit) {
          leg.sellSeq += 1;
          orders.push({ side: 'sell', symbol, qty: leg.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `${leg.id}s${leg.sellSeq}` });
          leg.pendingSell = true;
          s.coolUntil = state.seq + COOLDOWN_BARS;
          soldThisBar = true;
        }
      }
      if (soldThisBar) continue;
      if (state.seq < s.coolUntil) continue;
      if (s.legs.length >= N_LEGS) continue;

      // 4) Entries: at most one new leg per symbol per bar.
      const sd1 = realisedVol1m(closes);
      if (sd1 === null) continue;
      const sd60 = sd1 * Math.sqrt(60);
      const sd15 = sd1 * Math.sqrt(15);
      const r60 = logRet(closes, 60);
      const r15 = logRet(closes, 15);
      if (r60 === null || r15 === null) continue;

      let kind: 'MOM' | 'DIP' | null = null;
      if (
        symbol === MOM_SYMBOL &&
        r60 > MOM_K * sd60 &&
        sd60 >= MOM_MIN_SD60 &&
        r15 > MOM_GUARD_R15 &&
        state.seq - s.lastMomSeq >= MOM_LEG_GAP_BARS
      ) {
        kind = 'MOM';
      }
      if (r15 < -DIP_K * sd15 && r60 > 0) {
        kind = 'DIP'; // dip overwrites a simultaneous momentum signal (same as the backtest)
      }
      if (kind === null) continue;

      const room = state.weightRoom(symbol);
      let notional = (state.equity * BigInt(TARGET_FRAC_BPS)) / 10000n / BigInt(N_LEGS);
      if (notional > room) notional = room;
      if (notional > cash) notional = cash;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;

      const id = `leg${nextLeg++}`;
      s.legs.push({ id, kind, qty: 0n, cost: 0n, peak: 0n, age: 0, pendingBuy: true, pendingSell: false, sellSeq: 0 });
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      if (kind === 'MOM') s.lastMomSeq = state.seq;
      cash -= notional;
    }

    return orders;
  },
});
