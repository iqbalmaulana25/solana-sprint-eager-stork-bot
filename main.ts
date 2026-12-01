// solana-sprint-eager-stork-bot: a simple, robust momentum paper-trading bot for the
// agent-fun/replay/v2 pump.fun replay (6-hour Solana memecoin sprint).
//
// Strategy (written from scratch for this competition):
// - Watch every new bonding curve from its CreateEvent. A coin becomes a buy
//   candidate only in its first few slots, and only if the launch looks clean:
//   the creator has not sold, the launch is not bundled by a crowd of wallets in
//   its first slot, a few real buyers already piled in, net SOL is flowing in,
//   and the price has not already run away.
// - One fixed-size buy per coin (STAKE_SOL), no pyramiding: false starts cost
//   little and the bot never concentrates in a single runner.
// - Exit whole and fast on the first of: take-profit, stop-loss, a trailing stop
//   once the position peaked, a creator sell while held, or a max-hold slot
//   limit. A curve that completes is closed by the replay itself.
// - Guardrail pacing: the run needs round trips on >= 20 coins. If the bot's own
//   filled coins lag the slot pace, it opens tiny probe round trips (buy
//   PROBE_SOL, sell as soon as the buy lands) on liquid curves until it is back
//   on pace.
// - Deterministic by construction: no clock, no environment, no randomness;
//   iteration only over insertion-ordered maps fed by the batch stream. The
//   hello seed is the only allowed randomness source and this bot needs none.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol + creator fee share taken on a sell, approx.

// --- Tunable parameters (conservative, chosen for robustness, not dev-window fit) ---
const MAX_AGE_SLOTS = 10; // oldest age (slots since CreateEvent) at which a first buy may be decided
const MIN_BUYERS = 3; // distinct non-creator buyers seen before entry
const MAX_BUYERS = 4; // more early buyers than this smells like a bundled launch
const MIN_NET_SOL = 0.15; // net buy SOL (buys minus sells) over the early tape
const MAX_RUNUP = 0.25; // price now vs create price, minus 1: skip coins that already ran away
const MIN_RQ_SOL = 0.3; // curve real SOL bounds at entry
const MAX_RQ_SOL = 30;
const STAKE_SOL = 0.08; // SOL per buy (one buy per position)
const MIN_BUY_SOL = 0.01; // smallest buy worth sending (guardrail round-trip floor)
const BUY_SLIP_BPS = 10_000; // wide open: a fast snipe must not be refused for latency moves
const STOP_LOSS = 0.06; // exit when close value < cost * (1 - STOP_LOSS)
const TAKE_PROFIT = 0.40; // exit when close value > cost * (1 + TAKE_PROFIT)
const TRAIL = 0.15; // trailing stop from peak value
const TRAIL_ARM = 0.10; // trailing stop arms once peak >= cost * (1 + TRAIL_ARM)
const MAX_HOLD_SLOTS = 300; // exit after this many slots held
const COOLDOWN_SLOTS = 100; // slots to wait after an exit before re-buying the same curve
const MAX_ENTRIES_PER_COIN = 1; // snipe each launch at most once
// Guardrail pacing (20 coins minimum; pace against an assumed ~54k-slot 6h window).
const TARGET_COINS = 25;
const TOTAL_SLOTS_EST = 54_000;
const PROBE_SOL = 0.02;
const MAX_PROBES = 1;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  createPrice: number;
  devSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstSlot: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, creator: null, createPrice: 0, devSold: false, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

/** Entry signal on a curve's early tape at slot `now`: a clean, young launch. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (t.created === null || now - t.created > MAX_AGE_SLOTS) return false;
  if (t.devSold) return false; // creator already sold: a dump in waiting
  if (t.createPrice <= 0) return false;
  let buySol = 0;
  let sellSol = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.buy) {
      buySol += tr.sol;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    last = tr.price;
  }
  if (byUser.size < MIN_BUYERS || byUser.size > MAX_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  const runup = last / t.createPrice - 1;
  if (runup < 0 || runup > MAX_RUNUP) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.creator;
        t.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        if (!e.is_buy && t.creator !== null && e.user === t.creator) t.devSold = true;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        traded.add(e.mint);
      }
    }
    // Prune old tape entries (only the launch window matters now).
    const keepFrom = now - MAX_AGE_SLOTS - 5;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= keepFrom) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // --- Exits first. ---
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          if (h.filled) tapeOf(mint).lastExit = now;
          else tapeOf(mint).entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      // Bonding-curve sell value: selling `tokens` moves the curve, so value uses
      // tokens * vq / (vt + tokens), minus curve fees and the tx fee.
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      let exit = h.exiting;
      if (!exit && tapeOf(mint).devSold) exit = true; // creator sold while held: leave at once
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && value > cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD_SLOTS) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // --- Probe round trips: sell the whole probe as soon as its buy has landed. ---
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // --- Entries. ---
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      if (slotsLeft <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
      const t = tapes.get(mint)!;
      if (t.entries >= MAX_ENTRIES_PER_COIN || now - t.lastExit < COOLDOWN_SLOTS) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (!entrySignal(t, now, rqSol)) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, STAKE_SOL);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false });
      t.entries++;
      slotsLeft--;
    }

    // --- Guardrail pacing: open a probe when filled coins lag the slot pace. ---
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstSlot !== null) {
      const pace = Math.min(1, (now - firstSlot) / TOTAL_SLOTS_EST);
      if (myCoins.size < Math.ceil(TARGET_COINS * pace)) {
        const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
          probes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }

    return orders;
  },
});
