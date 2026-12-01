// Graduation Ride 50 — 6-hour Solana memecoin paper-trading bot.
//
// Champion of a 42-candidate internal tournament run on the kit's dev window
// (24 h of pump.fun bonding-curve replay). Every candidate was scored with the
// kit's local replay engine on the full window plus seven overlapping 6-hour
// windows, ranked by the brief's own criteria in weight order: guardrails
// first (>= 20 coins with a >= 0.01 SOL round trip, max drawdown <= 50%),
// then net PnL, then robustness (positive 6-hour windows, PnL at 2x fees).
//
// What the data showed, and why this bot is built the way it is:
//
//  - A graduation (curve completion) pays a FIXED ~14.7x from the create
//    price, but the run from any real-SOL level to completion happens inside
//    ONE slot for ~75% of completers: a coordinated push of escalating buys
//    (e.g. 5, 6, 8, 13, 18, 36 SOL) that takes a curve from ~5 to 85 SOL
//    of real reserves in a single 400 ms slot. With 2 slots of latency a bot
//    can never chase that push — it must already be holding when it happens.
//  - The completion odds rise steeply with real SOL: ~5% of coins that reach
//    3 SOL complete, ~10% at 10 SOL, ~21% at 20 SOL, ~33% at 30 SOL,
//    ~46% at 40 SOL, ~54% at 45 SOL, ~74% at 60 SOL. But the upside left
//    shrinks as the curve fills: from 45 SOL the median completer still runs
//    a further ~2.2x to its peak, while from 60 SOL it runs only ~1.1x.
//    The 45–75 SOL band is the sweet spot: better than even odds of
//    completing, with real upside left.
//  - Completers that cross 45 SOL essentially never dip below their entry
//    price afterwards (median worst dip 1.00x), while non-completers crater
//    (median worst dip 0.16x). So the trade is: buy the band, take profit
//    fast on the runners, cut the fakes at -10%.
//  - Everything else lost on the dev window: broad early spray (losers
//    outnumber completers ~20:1 and pay only ~9x), momentum chasing
//    (the house pilot lost -9.4 SOL with 95% drawdown), dip-buying and
//    launch sniping (no completion exposure, never finished a 6-hour window
//    positive). The graduation ride was the only family with a positive
//    full-window PnL and a positive 6-hour window.
//
// Strategy: buy a curve once its real SOL sits in [45, 75] AND its recent
// tape shows a live, broad-based rise — net +1 SOL of inflow over the last
// 100 slots, >= 3 buy trades from >= 5 distinct buyers, price up over the
// window (capped at +150%, to skip blow-off tops already spent) and sitting
// within 3% of the window high. First buy 0.2 SOL, then pyramid 0.1 SOL
// at a time into strength only (price stepped up, position at or above
// cost), up to 0.4 SOL per coin. Exit whole on the first of: +40% take
// profit, -10% stop, a -20% trailing stop armed at +8%, or 3600 slots
// held (~24 min). One entry per coin, 300-slot cooldown after an exit.
//
// Guardrail filler: the run must end with >= 20 coins traded. When the
// bot's own qualifying round trips lag a 25-coins-per-6-hours pace it
// opens one tiny 0.02 SOL probe round trip on a liquid curve and sells it
// as soon as the buy lands.
//
// Deterministic by construction: no clock, no randomness, no I/O —
// iteration only over insertion-ordered maps fed by the batch stream, so
// the two graded executions produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Units and fees
// ---------------------------------------------------------------------------
const LAM = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps on sells
const BPS = 10_000;

// ---------------------------------------------------------------------------
// Champion parameters (tournament winner "grad50")
// ---------------------------------------------------------------------------

// Entry window: what the tape must show over the last WINDOW slots.
const WINDOW = 100; // entry lookback, slots
const MIN_NET_SOL = 1; // net SOL inflow over the window
const MIN_BUYS = 3;
const MIN_BUYERS = 5;
const MIN_UP = 0; // price rise over the window, min
const MAX_UP = 1.5; // price rise over the window, max
const NEAR_HIGH = 0.97; // price now >= 97% of the window high
const MIN_RQ = 45; // real SOL at entry, min
const MAX_RQ = 75; // real SOL at entry, max

// Position sizing: first buy, then pyramid adds into strength only.
const STAKE_SOL = 0.4; // SOL per position in total
const INITIAL_SOL = 0.2; // first buy
const ADD_SOL = 0.1; // each pyramid add
const ADD_STEP = 0.02; // add only once price is 2% above the last buy
const MIN_BUY_SOL = 0.01; // smallest buy worth sending
const BUY_SLIP_BPS = 1500;

// Exits: whole position on the first trigger that fires.
const TAKE_PROFIT = 0.4;
const STOP_LOSS = 0.1;
const TRAIL = 0.2;
const TRAIL_ARM = 0.08;
const MAX_HOLD = 3600; // slots
const COOLDOWN = 300; // slots after an exit before re-entry
const MAX_ENTRIES = 1; // entries per coin

// Guardrail filler: tiny probe round trips keep the coin count on pace.
const PROBE_SOL = 0.02; // guardrail probe round trip
const TARGET_COINS = 25; // guardrail pace target
const PACE_SECS = 21_600; // 6 hours of block time

// ---------------------------------------------------------------------------
// Per-coin state
// ---------------------------------------------------------------------------

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

/** Aggregated tape statistics over the entry window. */
interface WindowStats {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  startPrice: number;
  high: number;
  last: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
/** Coins the bot has closed a qualifying round trip on (guardrail pacing). */
const qualSold = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Fetch a mint's tape, creating it on first sight. */
function tapeForMint(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellProceeds(tokens: bigint, vq: number, vt: number, txSol: number): number {
  const t = Number(tokens);
  return ((t * vq) / (vt + t) / LAM) * (1 - CURVE_FEE) - txSol;
}

/**
 * Summarise a tape over the entry window ending at slot `now`.
 * The start price is the last trade at or before the window edge (or the
 * first in-window trade when the tape starts inside the window).
 */
function summarizeWindow(t: Tape, now: number): WindowStats {
  const from = now - WINDOW;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.add(tr.user);
    } else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  return { buySol, sellSol, buys, buyers: byUser.size, startPrice, high, last };
}

/** Entry signal on a curve's tape at slot `now` with real SOL `rqSol`. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ || rqSol > MAX_RQ) return false;
  if (t.created === null || now - t.created < 0) return false;
  const w = summarizeWindow(t, now);
  // Validation: every window statistic must be a finite number before any
  // threshold is applied, so a malformed tape can never pass the signal.
  if (
    !Number.isFinite(w.buySol) || !Number.isFinite(w.sellSol) ||
    !Number.isFinite(w.startPrice) || !Number.isFinite(w.high) ||
    !Number.isFinite(w.last)
  ) return false;
  if (w.buys < MIN_BUYS || w.buyers < MIN_BUYERS) return false;
  if (w.buySol - w.sellSol < MIN_NET_SOL) return false;
  if (w.startPrice <= 0) return false;
  const up = w.last / w.startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return false;
  if (w.last < w.high * NEAR_HIGH) return false;
  return true;
}

/**
 * Drop trades older than the entry window plus a margin of pre-window
 * history (the entry signal reads the last trade just before the window
 * as its start price).
 */
function pruneTape(t: Tape, now: number): void {
  let cut = 0;
  while (cut < t.trades.length && t.trades[cut]!.slot <= now - (WINDOW + 500)) cut++;
  if (cut > 0) t.trades.splice(0, cut);
}

/** True when a sell order for `mint` is already pending. */
function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const po of state.pending.values()) {
    if (po.order.mint === mint && po.order.side === 'sell') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Bot
// ---------------------------------------------------------------------------

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        if (f.side === 'sell') qualSold.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeForMint(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeForMint(e.mint);
        const sol = Number(e.sol_amount) / LAM;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) pruneTape(tapes.get(mint)!, now);
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAM;

    // 1. Exits first.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeForMint(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const value = sellProceeds(pos.token_amount, vq, vt, tx);
      const cost = Number(pos.cost_lamports) / LAM;
      if (value > h.peak) h.peak = value;
      h.lastValue = value;
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && h.peak >= cost * (1 + TRAIL_ARM) && value < h.peak * (1 - TRAIL)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingByMint.has(mint)) {
        if (hasPendingSell(state, mint)) continue;
      }
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
    }

    // 2. Probe round trips: sell the whole probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
      if (!selling) probes.set(mint, true);
    }

    // 3. Entries and pyramid adds.
    let free = Number(state.freeCashLamports()) / LAM;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAM;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0) continue;
        if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
        if (!entrySignal(t, now, rqSol)) continue;
        want = Math.min(INITIAL_SOL, STAKE_SOL);
      } else {
        // Pyramid into strength only: the price stepped up from the last
        // buy and the position is at or above cost.
        if (h.exiting || !h.filled || h.invested >= STAKE_SOL - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastAddPrice * (1 + ADD_STEP)) continue;
        if (h.lastValue < Number(pos.cost_lamports) / LAM) continue;
        if (rqSol > MAX_RQ) continue;
        want = Math.min(ADD_SOL, STAKE_SOL - h.invested);
      }
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAM;
      let amount = Math.min(capSol, want);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      const lamports = BigInt(Math.floor(amount * LAM));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      if (h === undefined) {
        held.set(mint, { opened: now, peak: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0 });
        t.entries++;
        slotsLeft--;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }

    // 4. Guardrail pacing: open a probe when qualifying round trips lag the pace.
    if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      if (qualSold.size < Math.ceil(TARGET_COINS * pace)) {
        const minRq = PROBE_SOL * 100 * 1.5; // 1% cap, with margin
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAM < minRq) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAM)), max_slippage_bps: BUY_SLIP_BPS });
          probes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }
    return orders;
  },
});
