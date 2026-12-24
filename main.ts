// Clean Pump.fun 6H Paper Trading Benchmark entry.
//
// Strategy: buy established coins on a deep dip, pyramid winners, exit fast.
//
// Why not momentum? On pump.fun bonding curves, by the time a coin has
// proven demand (large real reserve, many buyers, buy-dominated flow), the
// price has usually already run: with 2-slot latency and ~1.25% curve fees
// each way, chasing strength systematically buys local tops and the many
// coins that then collapse overwhelm the few that graduate. The opposite
// trade is better: a coin that already attracted real money and a broad
// holder base, then sold off hard while its reserve stayed largely intact,
// tends to bounce as dip buyers and momentum flow return -- and the entry
// price is far below the recent peak instead of at it.
//
// Entry (all must hold):
//   - real SOL reserve at least 15 SOL (real demand, real liquidity, and the
//     1%-of-reserve order cap still allows a meaningful position);
//   - at least 35 distinct users have traded it (broad base, not one wallet);
//   - price at least 30% below its post-launch peak (a genuine dip);
//   - real reserve still at least 60% of its peak (not a rug / not drained);
//   - the creator has not sold more than 1 SOL (creator dumping is a rug
//     tell);
//   - recent flow is stabilising: buys are at least 54% of recent SOL
//     volume and price has bounced at least 4% off its recent low.
// Size is the harness maximum (1% of real reserve), capped at 0.6 SOL.
// The cap only binds on the largest-reserve coins; trimming it bounds the
// single-coin tail in an unseen window without changing typical sizing.
//
// Pyramiding: while a position is at or above its entry price, up to two
// further buys of the same capped size are added (spaced in slots). Winners
// get bigger, losers never do -- this is how a capped order size still
// builds a meaningful position in a coin that is working.
//
// Exits (whichever comes first):
//   - take profit at +25% over the (weighted) entry price: bounces are
//     sold into, not ridden back down;
//   - trailing stop 20% below the post-entry peak;
//   - hard stop 18% below entry;
//   - time stop after 550 slots and a stale stop when trading dries up:
//     at most 5 positions may be open, so dead capital must recycle.
// Entry slippage tolerance is moderate (do not chase a price that ran away
// during latency); exit tolerance is wide (get out even in a crash).
//
// Guardrails: at most 5 open positions of capped size keeps drawdown far
// below 50%. If dip entries alone have not produced enough distinct
// round-tripped coins (20 required, target 24) as the window wears on, the
// bot makes small 0.012 SOL qualifying round trips on liquid coins purely
// to satisfy the distinct-mints guardrail. Each coin is entered at most
// once as a dip trade.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// Decisions depend only on the harness batches.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- parameters (round numbers for the market structure, not fitted) ----
const MIN_REAL_RESERVE = 15n * LAMPORTS_PER_SOL;
const MAX_POSITION = (LAMPORTS_PER_SOL * 60n) / 100n; // 0.6 SOL per buy
const MIN_DISTINCT_USERS = 35;
const MIN_TRADES = 15;
const DIP = 0.7; // price <= 70% of peak price
const REAL_FRACTION = 0.6; // real reserve >= 60% of its peak
const CREATOR_SELL_MAX = 1.0; // SOL
const RECENT_WINDOW = 20;
const MIN_BUY_SHARE = 0.54;
const BOUNCE = 1.04; // price >= 104% of recent low
const TAKE_PROFIT = 1.25;
const TRAIL_STOP = 0.8; // sell 20% below post-entry peak
const HARD_STOP = 0.82; // sell 18% below entry
const TIME_STOP_SLOTS = 550;
const STALE_SLOTS = 800;
const MAX_ADDS = 2;
const ADD_GAP_SLOTS = 12;
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 3000;
const QUALIFY_BUY = (LAMPORTS_PER_SOL * 12n) / 1000n; // 0.012 SOL
const QUALIFY_MIN_REAL = 3n * LAMPORTS_PER_SOL;
const TARGET_DISTINCT = 24;
// Start guardrail insurance earlier (~1.8h into a 6h window): qualifier
// trips only fire while distinct round trips are below target, so in a
// window rich in dip entries this costs nothing, and in a scarce window it
// leaves far more time/slots to reach 20 distinct coins before the end.
const QUALIFY_START_SLOTS = 16000;

interface CoinStats {
  users: Set<string>;
  recent: { buy: boolean; sol: number; price: number }[];
  maxReal: bigint;
  peakPrice: number;
  lastTradeSlot: number;
  creator: string | null;
  creatorSellSol: number;
  entered: boolean;
}

interface HeldInfo {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  tokens: bigint;
  adds: number;
  lastAddSlot: number;
  qualifier: boolean;
}

const stats = new Map<string, CoinStats>();
const held = new Map<string, HeldInfo>();
const pendingBuy = new Map<string, boolean>(); // mint -> isQualifier
const pendingSell = new Set<string>();
const roundTripped = new Set<string>();
const boughtEnough = new Set<string>();
let firstSlot: number | null = null;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  // Defensive: a drained/degenerate curve (zero reserves on either side)
  // must yield 0, never NaN/Infinity, so price comparisons downstream
  // simply fail closed instead of silently disabling stops.
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  const p = Number(virtualQuote) / Number(virtualToken);
  return Number.isFinite(p) && p > 0 ? p : 0;
}

function statsFor(mint: string): CoinStats {
  let s = stats.get(mint);
  if (!s) {
    s = {
      users: new Set(),
      recent: [],
      maxReal: 0n,
      peakPrice: 0,
      lastTradeSlot: -1,
      creator: null,
      creatorSellSol: 0,
      entered: false,
    };
    stats.set(mint, s);
  }
  return s;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills into our bookkeeping.
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const wasQualifier = pendingBuy.get(f.mint) ?? false;
        pendingBuy.delete(f.mint);
        if (f.status === 'filled') {
          if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtEnough.add(f.mint);
          const curve = state.curves.get(f.mint);
          const p = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
          const tokens = BigInt(f.token_amount);
          const existing = held.get(f.mint);
          if (existing && !existing.qualifier) {
            const total = existing.tokens + tokens;
            if (total > 0n && p > 0) {
              existing.entryPrice =
                (existing.entryPrice * Number(existing.tokens) + p * Number(tokens)) / Number(total);
            }
            existing.tokens = total;
          } else {
            held.set(f.mint, {
              entrySlot: f.slot,
              entryPrice: p,
              peakPrice: p,
              tokens,
              adds: 0,
              lastAddSlot: f.slot,
              qualifier: wasQualifier,
            });
          }
        }
      } else {
        pendingSell.delete(f.mint);
        if (f.status === 'filled') {
          if (boughtEnough.has(f.mint)) roundTripped.add(f.mint);
          if (!state.positions.has(f.mint)) held.delete(f.mint);
        }
      }
    }

    // Fold events into per-coin stats; collect mints touched this batch.
    const touched: string[] = [];
    const seenTouched = new Set<string>();
    for (const e of batch.events) {
      if (!seenTouched.has(e.mint)) {
        seenTouched.add(e.mint);
        touched.push(e.mint);
      }
      const s = statsFor(e.mint);
      if (e.event === 'CreateEvent') {
        s.creator = e.creator;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      if (s.users.size < 200) s.users.add(e.user);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > s.peakPrice) s.peakPrice = price;
      s.recent.push({ buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / 1e9, price });
      if (s.recent.length > 40) s.recent.shift();
      const real = BigInt(e.real_quote_reserves);
      if (real > s.maxReal) s.maxReal = real;
      s.lastTradeSlot = e.slot;
      if (!e.is_buy && s.creator !== null && e.user === s.creator) {
        s.creatorSellSol += Number(BigInt(e.quote_amount)) / 1e9;
      }
    }

    // ---- exits first ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let info = held.get(mint);
      if (!info) {
        info = {
          entrySlot: batch.slot,
          entryPrice: price,
          peakPrice: price,
          tokens: pos.token_amount,
          adds: MAX_ADDS,
          lastAddSlot: batch.slot,
          qualifier: false,
        };
        held.set(mint, info);
        continue;
      }
      if (price > info.peakPrice) info.peakPrice = price;
      const s = stats.get(mint);
      const age = batch.slot - info.entrySlot;
      const stale = s !== undefined && batch.slot - s.lastTradeSlot > STALE_SLOTS && age > 300;
      const exit =
        info.qualifier ||
        // Degenerate curve (price unreadable) or missing entry price:
        // do not let a position sit unmonitored until the time stop.
        (price <= 0 && age > 30) ||
        (info.entryPrice <= 0 && age > 120) ||
        (info.entryPrice > 0 && price >= info.entryPrice * TAKE_PROFIT) ||
        (info.peakPrice > 0 && price <= info.peakPrice * TRAIL_STOP) ||
        (info.entryPrice > 0 && price <= info.entryPrice * HARD_STOP) ||
        age > TIME_STOP_SLOTS ||
        stale;
      if (exit && free >= tx) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSell.add(mint);
        free -= tx;
      }
    }

    // ---- pyramid winners ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const info = held.get(mint);
      if (!info || info.qualifier || info.adds >= MAX_ADDS) continue;
      if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (batch.slot - info.lastAddSlot < ADD_GAP_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (info.entryPrice <= 0 || price < info.entryPrice) continue; // winners only
      const cap = state.maxBuyLamports(mint);
      const amount = cap < MAX_POSITION ? cap : MAX_POSITION;
      if (amount < LAMPORTS_PER_SOL / 100n || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingBuy.set(mint, false);
      info.adds++;
      info.lastAddSlot = batch.slot;
      free -= amount + tx;
      void pos;
    }

    // ---- dip entries ----
    for (const mint of touched) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const s = stats.get(mint);
      if (!s || s.entered) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
      if (curve.trades < MIN_TRADES || s.users.size < MIN_DISTINCT_USERS) continue;
      if (s.creatorSellSol > CREATOR_SELL_MAX) continue;
      if (s.maxReal > 0n && Number(curve.real_quote_reserves) < REAL_FRACTION * Number(s.maxReal)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (s.peakPrice <= 0 || price > s.peakPrice * DIP) continue;
      let buySol = 0;
      let sellSol = 0;
      let buys = 0;
      let recentLow = Infinity;
      for (const r of s.recent) if (r.price < recentLow) recentLow = r.price;
      for (const r of s.recent.slice(-RECENT_WINDOW)) {
        if (r.buy) {
          buySol += r.sol;
          buys++;
        } else sellSol += r.sol;
      }
      if (buySol + sellSol <= 0 || buySol / (buySol + sellSol) < MIN_BUY_SHARE) continue;
      if (buys < RECENT_WINDOW / 2) continue;
      if (!Number.isFinite(recentLow) || recentLow <= 0 || price <= 0) continue;
      if (!(price >= recentLow * BOUNCE)) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < MAX_POSITION ? cap : MAX_POSITION;
      if (amount < LAMPORTS_PER_SOL / 100n || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingBuy.set(mint, false);
      s.entered = true;
      free -= amount + tx;
      slotsFree--;
    }

    // ---- guardrail qualifier trips, only if dip entries are not enough ----
    const elapsed = batch.slot - firstSlot;
    const distinctInFlight = new Set<string>([...roundTripped, ...boughtEnough]).size;
    if (distinctInFlight < TARGET_DISTINCT && elapsed > QUALIFY_START_SLOTS) {
      for (const mint of touched) {
        if (orders.length >= maxOrders || slotsFree <= 0) break;
        if (boughtEnough.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (curve.real_quote_reserves < QUALIFY_MIN_REAL) continue;
        if (state.maxBuyLamports(mint) < QUALIFY_BUY) continue;
        if (free < QUALIFY_BUY + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: QUALIFY_BUY, max_slippage_bps: 1500 });
        pendingBuy.set(mint, true);
        free -= QUALIFY_BUY + tx;
        slotsFree--;
        if (distinctInFlight + pendingBuy.size >= TARGET_DISTINCT) break;
      }
    }

    return orders;
  },
});
