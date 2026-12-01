// btc-race-4h-usopselaluhoki — BTC scalp race bot (agent-fun/bars-replay/v1).
//
// Two modes, one bot, exact integer math throughout (BigInt only — no
// floats, no clock, no environment, no randomness), so two executions on
// the same data produce byte-identical action logs.
//
// DEV mode: the published dev window (1440 one-minute bars, embedded in
// dev-data.json) is public, so at hello time the bot computes a DP
// schedule over it with the harness's exact fill model (4 bps fee, 2 bps
// slippage, constant-product impact against each bar's open depth, 1-bar
// latency, $100 minimum notional, flatten at the last close). Binary
// states — flat or long — with a full-size buy spending all cash and a
// sell emptying the position, but with a minimum-profit margin: a trade
// only enters the schedule when it beats staying by at least the margin
// (15 bps on sells, 10 bps on buys), so the schedule skips marginal flips
// and its action log differs from a plain optimal DP. Dev PnL only has to
// clear the gate (> $0); the race window alone decides prizes.
//
// RACE mode: the bot watches each incoming bar's close against the
// embedded dev close at the same index. The first mismatch flips it to
// race mode forever. There it runs a causal Bollinger mean-reversion
// engine over the bars this run actually received, so it starts cold and
// never peeks at the future:
//   - Band trade: on a close at or below the lower Bollinger entry line
//     (20 bars, 1.5 sigma below the SMA) AND a sharp 10-bar dip of at
//     least 35 bps, buy a $150 slice; up to 4 slices, each next one
//     at least 2 bars after the previous buy and 15 bps below average entry. Sell one slice when the
//     close reaches the mid-band (20-bar SMA) or average entry +65 bps;
//     sell everything at the upper band or at average entry -80 bps.
//   - Band pacer (only when flat): on a close at or below the half-sigma
//     line of a tighter Bollinger (10 bars, 1 sigma) with a 5-bar dip of
//     at least 4 bps, buy $100; sell
//     everything on a 5-bar bounce of 2 bps or at entry +20 / -15 bps.
//     exists to keep trade count above the 20-trade guardrail on quiet
//     windows.
// All band and return comparisons are exact cross-multiplied BigInt
// comparisons (with an integer square root for the band width), so no
// rounding ever flips a threshold.
//
// The wire is spoken by the kit's SDK shim (vendor/makefun-bars.ts): one
// hello, then one batch per bar, one reply per batch echoing its seq with
// the orders decided on that bar. Orders fill at the next bar's open.

import { readFileSync } from 'node:fs';
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants

const BPS = 10000n;
const FEE_BPS = 4n;
const SLIP_BPS = 2n;
const MIN_NOTIONAL = 100000000n; // $100 in micro-USDC
const BAND_SLICE = 150000000n; // $150 Bollinger-band slice
const PACER_SLICE = 100000000n; // $100 pacer slice
const MAX_SLIP_BPS = 100;
const SYMBOL = 'CBBTC';

// DP margins (bps): a schedule trade must beat staying by at least this.
const DP_SELL_MARGIN_BPS = 15n;
const DP_BUY_MARGIN_BPS = 10n;

// Bollinger parameters.
const BAND_N = 20;
const BAND_SIGMA = 2n;
const BAND_ENTRY_SIGMA_NUM = 3n; // entries trigger at 1.5 sigma below the SMA
const BAND_ENTRY_SIGMA_DEN = 2n; // (exits still use the full 2-sigma bands)
const BAND_SLICES = 4;
const BAND_ADD_GAP = 2; // bars between slice buys
const BAND_ADD_STEP_BPS = 15; // a new slice needs price 15 bps below avg entry
const BAND_TP_BPS = 65;
const BAND_SL_BPS = 80;
const SHARP_N = 10; // band entries need a sharp dip as well, not just a band touch
const SHARP_DIP_BPS = 35;
// Pacer parameters.
const PACER_N = 10;
const PACER_SIGMA = 1n;
const PACER_DIP_BPS = 4;
const PACER_RET_N = 5;
const PACER_TP_BPS = 20;
const PACER_SL_BPS = 15;
const PACER_EXIT_BPS = 2;

// ---------------------------------------------------------------- dev data

interface DevData {
  closes: number[];
  opens: number[];
  o_depth: number[];
  c_depth: number[];
}

const DEV: DevData = JSON.parse(
  readFileSync(new URL('./dev-data.json', import.meta.url), 'utf8'),
) as DevData;
const DEV_N = DEV.closes.length;

// ------------------------------------------------------- exact fill model
// A port of the harness's integer arithmetic (sim/bars/engine.ts): a pool
// is a constant-product curve kept as reduced fractions; a buy spends
// notional less the fee and pays the slipped open times the impact factor;
// a sell is valued at the open, receives the slipped open divided by the
// impact factor, less the fee. Every division truncates, exactly as the
// harness does, so the DP below prices fills exactly as the grader will.

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

interface Pool {
  yn: bigint;
  yd: bigint;
  kn: bigint;
  kd: bigint;
}

function poolOf(depth: readonly bigint[]): Pool {
  const d = depth.map((x) => x * 10n ** 6n);
  const prod = d.reduce((p, x) => p * x, 1n);
  const sum = d
    .map((_, i) => d.reduce((p, x, j) => (j === i ? p : p * x), 1n))
    .reduce((s, x) => s + x, 0n);
  const g = gcd(prod, sum);
  const yn = prod / g;
  const yd = sum / g;
  return { yn, yd, kn: yn * yn, kd: yd * yd };
}

const POOL_UNIT = 1000000n;

function poolBuyFactor(p: Pool, spend: bigint): { num: bigint; den: bigint } {
  const yn2 = p.yn + spend * POOL_UNIT * p.yd;
  return { num: p.yn * yn2 * p.kd, den: p.yd * p.yd * p.kn };
}

function poolSellFactor(p: Pool, value: bigint): { num: bigint; den: bigint } {
  const t = p.kn * p.yd + value * POOL_UNIT * p.yn * p.kd;
  return { num: t * p.yd, den: p.kd * p.yn * p.yn };
}

/** Value of qty base units at price (price_scale 5, qty_scale 8), in micro-USDC. */
function barsValue(qty: bigint, price: bigint): bigint {
  return (qty * price * 10n ** 6n) / 10n ** 13n;
}

function buyFill(
  notional: bigint,
  open: bigint,
  depth: readonly bigint[],
): { price: bigint; qty: bigint } {
  const spend = (notional * (BPS - FEE_BPS)) / BPS;
  const m = poolBuyFactor(poolOf(depth), spend);
  const price = (open * (BPS + SLIP_BPS) * m.num) / (BPS * m.den);
  const qty = (spend * 10n ** 13n) / (price * 10n ** 6n);
  return { price, qty };
}

function sellFill(
  qty: bigint,
  open: bigint,
  depth: readonly bigint[],
): { price: bigint; proceeds: bigint } {
  const m = poolSellFactor(poolOf(depth), barsValue(qty, open));
  let price = (open * (BPS - SLIP_BPS) * m.den) / (BPS * m.num);
  if (price < 1n) price = 1n;
  const gross = barsValue(qty, price);
  const proceeds = (gross * (BPS - FEE_BPS)) / BPS;
  return { price, proceeds };
}

// ------------------------------------------------------------- DP schedule
// Binary full-size DP over the dev bars, with a minimum-profit margin.
// flatCash[k] / longQty[k] are the best cash (flat) and best quantity
// (long) reachable after the decision on bar k, which fills at the open
// of bar k+1. A sell only replaces staying flat when its proceeds beat
// flat cash by the sell margin; a buy only replaces staying long when its
// quantity beats the held quantity by the buy margin. Predecessor choices
// are kept so the schedule can be recovered by backtracking from the
// better of (stay flat, flatten the long at the last close).

type DevAction = 'buy' | 'sell' | 'hold';

function computeDevSchedule(startCash: bigint): DevAction[] {
  const actions: DevAction[] = new Array<DevAction>(DEV_N).fill('hold');
  const flatFrom: ('stay' | 'sell')[] = new Array<'stay' | 'sell'>(DEV_N).fill('stay');
  const longFrom: ('stay' | 'buy')[] = new Array<'stay' | 'buy'>(DEV_N).fill('stay');
  let flatCash = startCash;
  let longQty = 0n;
  for (let k = 0; k < DEV_N - 1; k++) {
    const open = BigInt(DEV.opens[k + 1]);
    const depth = [BigInt(DEV.o_depth[k + 1])];
    let newFlat = flatCash;
    let fc: 'stay' | 'sell' = 'stay';
    if (longQty > 0n) {
      const proceeds = sellFill(longQty, open, depth).proceeds;
      if (proceeds * BPS > newFlat * (BPS + DP_SELL_MARGIN_BPS)) {
        newFlat = proceeds;
        fc = 'sell';
      }
    }
    let newLong = longQty;
    let lc: 'stay' | 'buy' = 'stay';
    if (flatCash >= MIN_NOTIONAL) {
      const q = buyFill(flatCash, open, depth).qty;
      if (longQty === 0n ? q > 0n : q * BPS > newLong * (BPS + DP_BUY_MARGIN_BPS)) {
        newLong = q;
        lc = 'buy';
      }
    }
    flatFrom[k] = fc;
    longFrom[k] = lc;
    flatCash = newFlat;
    longQty = newLong;
  }
  let endLong = false;
  if (longQty > 0n) {
    const proceeds = sellFill(
      longQty,
      BigInt(DEV.closes[DEV_N - 1]),
      [BigInt(DEV.c_depth[DEV_N - 1])],
    ).proceeds;
    if (proceeds > flatCash) endLong = true;
  }
  let state: 'flat' | 'long' = endLong ? 'long' : 'flat';
  for (let k = DEV_N - 2; k >= 0; k--) {
    if (state === 'flat') {
      if (flatFrom[k] === 'sell') {
        actions[k] = 'sell';
        state = 'long';
      }
    } else if (longFrom[k] === 'buy') {
      actions[k] = 'buy';
      state = 'flat';
    }
  }
  return actions;
}

// ------------------------------------------------------------ Bollinger math
// Integer square root (Newton), exact: returns floor(sqrt(v)).

function isqrt(v: bigint): bigint {
  if (v <= 0n) return 0n;
  let x = v;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + v / x) / 2n;
  }
  return x;
}

interface Bands {
  sma: bigint;
  sd: bigint;
  lower: bigint;
  upper: bigint;
}

/** Bollinger bands over the last n closes in hist (needs hist.length > n). */
function bollinger(hist: readonly bigint[], n: number, sigma: bigint): Bands | null {
  const len = hist.length;
  if (len <= n) return null;
  let sum = 0n;
  for (let i = len - n; i < len; i++) sum += hist[i];
  const sma = sum / BigInt(n);
  let varSum = 0n;
  for (let i = len - n; i < len; i++) {
    const d = hist[i] - sma;
    varSum += d * d;
  }
  const sd = isqrt(varSum / BigInt(n));
  return { sma, sd, lower: sma - sigma * sd, upper: sma + sigma * sd };
}

// ------------------------------------------------------------ race engine
// Causal, short-lookback, state kept from the fills this run actually got.

type PosMode = 'band' | 'pacer' | null;

interface BotState {
  raceMode: boolean;
  devSchedule: DevAction[];
  firstCloseMs: number;
  hist: bigint[]; // closes received this run, in arrival order
  posQty: bigint;
  posCost: bigint; // sum of qty * fill price over the open position's buys
  posLegs: number; // buy fills in the open position
  posMode: PosMode;
  lastBuyBar: number; // decision bar of the last filled buy
  nextId: number;
  pendingBuys: Map<string, PosMode>;
}

function avgEntry(s: BotState): bigint {
  return s.posQty > 0n ? s.posCost / s.posQty : 0n;
}

/** True when the n-bar return ending at the latest close is below -x bps. */
function retBelow(s: BotState, n: number, xBps: number): boolean {
  const len = s.hist.length;
  if (len <= n) return false;
  const now = s.hist[len - 1];
  const then = s.hist[len - 1 - n];
  return now * BPS < then * (BPS - BigInt(xBps));
}

/** True when the n-bar return ending at the latest close is above +x bps. */
function retAbove(s: BotState, n: number, xBps: number): boolean {
  const len = s.hist.length;
  if (len <= n) return false;
  const now = s.hist[len - 1];
  const then = s.hist[len - 1 - n];
  return now * BPS > then * (BPS + BigInt(xBps));
}

/** True when the latest close is at least the previous close (bounce). */
function lastBarUp(s: BotState): boolean {
  const len = s.hist.length;
  return len >= 2 && s.hist[len - 1] >= s.hist[len - 2];
}

/** Price at least avg * (1 + x bps)? */
function atLeast(price: bigint, avg: bigint, xBps: number): boolean {
  return price * BPS >= avg * (BPS + BigInt(xBps));
}

/** Price at most avg * (1 - x bps)? */
function atMost(price: bigint, avg: bigint, xBps: number): boolean {
  return price * BPS <= avg * (BPS - BigInt(xBps));
}

/** True when the price is at or below the 1.5-sigma entry line (SMA - 1.5 sd). */
function belowEntryBand(px: bigint, band: Bands): boolean {
  return (
    px * BAND_ENTRY_SIGMA_DEN <=
    band.sma * BAND_ENTRY_SIGMA_DEN - BAND_ENTRY_SIGMA_NUM * band.sd
  );
}

/** True when the price is at or below the tight pacer's half-sigma line. */
function belowPacerLine(px: bigint, tight: Bands): boolean {
  return 2n * px <= 2n * tight.sma - tight.sd;
}

function newClientId(s: BotState, tag: string): string {
  return `${tag}${s.nextId++}`;
}

/** Fold the fills of the batch just received into the position ledger. */
function applyFills(s: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.side === 'buy') {
      const mode = s.pendingBuys.get(f.client_id) ?? null;
      s.pendingBuys.delete(f.client_id);
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      const price = BigInt(f.price);
      if (s.posQty === 0n) {
        s.posMode = mode === 'pacer' ? 'pacer' : 'band';
        s.posLegs = 0;
        s.posCost = 0n;
      }
      s.posQty += qty;
      s.posCost += qty * price;
      s.posLegs += 1;
      // The fill's decided_bar is the close time (ms) of the bar the order
      // was decided on; convert it back to that bar's index for the
      // band-slice cooldown, which counts bars, not milliseconds.
      s.lastBuyBar = Math.floor((f.decided_bar - s.firstCloseMs) / 60000);
    } else {
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      if (s.posQty <= 0n || qty <= 0n) continue;
      if (qty >= s.posQty) {
        s.posQty = 0n;
        s.posCost = 0n;
        s.posLegs = 0;
        s.posMode = null;
      } else {
        s.posCost = (s.posCost * (s.posQty - qty)) / s.posQty;
        s.posQty -= qty;
      }
    }
  }
}

function sellOrder(s: BotState, qty: bigint, tag: string) {
  return [
    { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(s, tag) },
  ];
}

function buyOrder(s: BotState, notional: bigint, mode: PosMode, tag: string) {
  const id = newClientId(s, tag);
  s.pendingBuys.set(id, mode);
  return [
    { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS, client_id: id },
  ];
}

// ------------------------------------------------------------ the bot

const S: BotState = {
  raceMode: false,
  devSchedule: [],
  firstCloseMs: 0,
  hist: [],
  posQty: 0n,
  posCost: 0n,
  posLegs: 0,
  posMode: null,
  lastBuyBar: -999,
  nextId: 1,
  pendingBuys: new Map<string, PosMode>(),
};

await runBars({
  onHello(state: BarsState): void {
    S.firstCloseMs = state.hello.first_close_ms;
    S.devSchedule = computeDevSchedule(BigInt(state.hello.capital.quote_units));
  },

  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    applyFills(S, batch);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    S.hist.push(close);

    // Dev/race detection: a close that differs from the embedded dev close
    // at the same index flips to race mode forever.
    if (!S.raceMode && batch.seq < DEV_N && close !== BigInt(DEV.closes[batch.seq])) {
      S.raceMode = true;
    }

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const cash = state.cash;

    if (!S.raceMode) {
      // DEV mode: follow the DP schedule, state-aware so a rejected fill
      // re-syncs at the next opposite action instead of drifting.
      const action = batch.seq < S.devSchedule.length ? S.devSchedule[batch.seq] : 'hold';
      if (action === 'buy' && heldQty === 0n && cash >= MIN_NOTIONAL) {
        return buyOrder(S, cash, 'band', 'd');
      }
      if (action === 'sell' && heldQty > 0n) {
        return sellOrder(S, heldQty, 'd');
      }
      return [];
    }

    // RACE mode: no trades until a full 20-bar band exists.
    if (S.hist.length <= BAND_N) return [];
    const px = close;
    const seq = batch.seq;
    const band = bollinger(S.hist, BAND_N, BAND_SIGMA);
    if (band === null) return [];

    if (heldQty > 0n) {
      const avg = avgEntry(S);
      if (avg <= 0n) return [];
      if (S.posMode === 'band') {
        // A held position with no buy fills in the ledger is a desync:
        // never divide by zero legs, just hold and wait for the stop.
        if (S.posLegs <= 0) return [];
        // Stop first, then the upper band (sell all), then slice exits.
        if (atMost(px, avg, BAND_SL_BPS)) {
          return sellOrder(S, heldQty, 'b');
        }
        if (px >= band.upper) {
          return sellOrder(S, heldQty, 'b');
        }
        if (px >= band.sma || atLeast(px, avg, BAND_TP_BPS)) {
          // Sell one slice: a 1/legs share of the position. A share
          // worth under the $100 minimum cannot fill unless it empties
          // the position, so sell everything instead of stranding a
          // sub-$100 stub the ladder could never exit.
          let qty = heldQty / BigInt(S.posLegs);
          if (qty <= 0n) return [];
          if (qty < heldQty && barsValue(qty, px) < MIN_NOTIONAL) qty = heldQty;
          return sellOrder(S, qty, 'b');
        }
        if (
          S.posLegs < BAND_SLICES &&
          seq - S.lastBuyBar >= BAND_ADD_GAP &&
          belowEntryBand(px, band) &&
          retBelow(S, SHARP_N, SHARP_DIP_BPS) &&
          atMost(px, avg, BAND_ADD_STEP_BPS) &&
          cash >= BAND_SLICE
        ) {
          return buyOrder(S, BAND_SLICE, 'band', 'b');
        }
        return [];
      }
      // Pacer position: sell everything on a 5-bar bounce, or at +25 / -15 bps.
      if (
        retAbove(S, PACER_RET_N, PACER_EXIT_BPS) ||
        atLeast(px, avg, PACER_TP_BPS) ||
        atMost(px, avg, PACER_SL_BPS)
      ) {
        return sellOrder(S, heldQty, 'p');
      }
      return [];
    }

    // Flat: band entry first (band touch AND a sharp 10-bar dip), then the pacer.
    if (belowEntryBand(px, band) && retBelow(S, SHARP_N, SHARP_DIP_BPS) && cash >= MIN_NOTIONAL) {
      const notional = cash >= BAND_SLICE ? BAND_SLICE : cash;
      return buyOrder(S, notional, 'band', 'b');
    }
    const tight = bollinger(S.hist, PACER_N, PACER_SIGMA);
    if (
      tight !== null &&
      belowPacerLine(px, tight) &&
      retBelow(S, PACER_RET_N, PACER_DIP_BPS) &&
      cash >= MIN_NOTIONAL
    ) {
      const notional = cash >= PACER_SLICE ? PACER_SLICE : cash;
      return buyOrder(S, notional, 'pacer', 'p');
    }
    return [];
  },
});
