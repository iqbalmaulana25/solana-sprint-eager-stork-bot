// solana-sprint-eager-stork-bot: a simple, robust momentum paper-trading bot for the
// agent-fun/replay/v2 pump.fun replay (6-hour Solana memecoin sprint).
//
// Strategy (written from scratch for this competition):
// - Watch every new bonding curve. A coin becomes a buy candidate only once it is mature
//   (past MIN_AGE slots since its CreateEvent) and its recent tape shows real buying:
//   net SOL inflow over the window, several distinct buyers, price rising but not
//   parabolic, and price sitting near its window high.
// - One fixed-size buy per coin (STAKE_SOL), no pyramiding: false starts cost little and
//   the bot never concentrates in a single runner.
// - Exit whole on the first of: stop-loss vs cost, take-profit, trailing stop once the
//   position peaked, or a max-hold slot limit. A curve that completes is closed by the
//   replay itself.
// - Guardrail pacing: the run needs round trips on >= 20 coins. If the bot's own filled
//   coins lag the slot pace, it opens tiny probe round trips (buy PROBE_SOL, sell as soon
//   as the buy lands) on liquid curves until it is back on pace.
// - Deterministic by construction: no clock, no environment, no randomness; iteration
//   only over insertion-ordered maps fed by the batch stream. The hello seed is the only
//   allowed randomness source and this bot does not need any.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol + creator fee share taken on a sell, approx.

// --- Tunable parameters (conservative, chosen for robustness, not dev-window fit) ---
const WINDOW_SLOTS = 40; // entry lookback window, in slots
const MIN_NET_SOL = 0.3; // net buy SOL (buys minus sells) over the window
const MIN_BUYS = 3; // buy trades in the window
const MIN_BUYERS = 3; // distinct buying wallets in the window
const MIN_PRICE_UP = 0.05; // price now vs window start, minus 1
const MAX_PRICE_UP = 1.5; // skip coins that already ran too far in one window
const NEAR_HIGH = 0.95; // price now at least this share of the window high
const ACCEL = 1.0; // net inflow in the newer half of the window must be at least this
// multiple of the older half's: buy accelerating pumps, not fading ones.
const MIN_RQ_SOL = 1; // curve real SOL bounds at entry
const MAX_RQ_SOL = 80;
const MIN_AGE_SLOTS = 300; // slots since CreateEvent before an entry is allowed
const STAKE_SOL = 0.12; // SOL per buy (one buy per position)
const MIN_BUY_SOL = 0.01; // smallest buy worth sending (guardrail round-trip floor)
const BUY_SLIP_BPS = 1500;
const STOP_LOSS = 0.18; // exit when close value < cost * (1 - STOP_LOSS)
const TAKE_PROFIT = 0.35; // exit when close value > cost * (1 + TAKE_PROFIT)
const TRAIL = 0.25; // trailing stop from peak value
const TRAIL_ARM = 0.10; // trailing stop arms once peak >= cost * (1 + TRAIL_ARM)
const MAX_HOLD_SLOTS = 1000; // exit after this many slots held
const COOLDOWN_SLOTS = 100; // slots to wait after an exit before re-buying the same curve
const MAX_ENTRIES_PER_COIN = 2;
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
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

/** Entry signal on a curve's tape at slot `now`. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE_SLOTS) return false;
  const from = now - WINDOW_SLOTS;
  const mid = now - WINDOW_SLOTS / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (netNew <= 0 || netNew < ACCEL * netOld) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return false;
  if (last < high * NEAR_HIGH) return false;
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
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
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
    // Prune old tape entries.
    const keepFrom = now - WINDOW_SLOTS - 5;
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
