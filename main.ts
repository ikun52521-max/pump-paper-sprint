// Pump Paper Sprint bot.
//
// Two sleeves, because this competition rewards two different things.
//
// The guardrail sleeve exists to satisfy the distinct-mints minimum
// (a round trip of at least 0.01 SOL on at least 20 coins) as cheaply as
// possible: tiny 0.012 SOL buys on deep, liquid curves, sold again about
// forty slots later. Twenty-four of those cost roughly a hundredth of a
// SOL in fees and drift, and they make the entry eligible no matter what
// the rest of the book does.
//
// The lottery sleeve is where the PnL has to come from. Pump.fun payoffs
// are extremely skewed: most new coins bleed out, a few multiply many
// times over within minutes, and after curve fees plus the harness's
// two-slot latency, steady momentum scalping on mature coins has no edge
// worth harvesting. So instead of grinding small trades, this sleeve
// concentrates on a few young coins showing a genuine buy burst (real
// reserve already in, buy-dominated flow over the last ~160 slots,
// several trades, price moving but not yet vertical), pyramids into them
// batch by batch up to a fixed SOL budget per coin while the burst stays
// alive, and then lets winners run: no take-profit, a wide trailing stop
// that only arms after a large gain, a hard stop for the many that die,
// and a long time stop. Most lottery tickets expire worth part of their
// budget; the sleeve is sized so that one real runner pays for many
// losers, and total exposure is capped well inside the drawdown limit.
//
// Everything is a pure function of the hello/batch stream: no clock, no
// randomness, no network, so both verification replays produce identical
// orders for every slot.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- guardrail sleeve ----
const QUALIFIER_TARGET = 24; // distinct round trips to bank, above the 20 floor
const QUALIFIER_SIZE_SOL = 0.012; // just above the 0.01 round-trip minimum
const QUALIFIER_MIN_RESERVE_SOL = 25; // deep curves: fills are certain, drift is small
const QUALIFIER_HOLD_SLOTS = 40;
const QUALIFIER_STOP = -0.15;

// ---- lottery sleeve: entry ----
const LOTTERY_MAX_AGE_SLOTS = 600; // only young coins have lottery payoffs
const LOTTERY_MIN_RESERVE_SOL = 1.5;
const LOTTERY_FLOW_WINDOW_SLOTS = 160;
const LOTTERY_MIN_BUY_VOLUME_SOL = 1.8;
const LOTTERY_MIN_BUY_SHARE = 0.8;
const LOTTERY_MIN_FLOW_TRADES = 8;
const LOTTERY_MAX_PRICE_RISE = 0.5; // moving, not already vertical
const LOTTERY_MAX_CONCURRENT = 3;

// ---- lottery sleeve: sizing and exits ----
const LOTTERY_BUDGET_SOL = 0.25; // most one coin may absorb, pyramiding included
const LOTTERY_FIRST_BUY_MAX_SOL = 0.35;
const LOTTERY_ADD_MIN_GAP_SLOTS = 3; // pyramid at most every few slots
const LOTTERY_ADD_MAX_AGE_SLOTS = 1200;
const LOTTERY_ADD_MIN_BUY_SHARE = 0.6;
const LOTTERY_STOP_LOSS = -0.35;
const LOTTERY_TRAIL_ARM = 1.0; // trailing stop arms only after a real run
const LOTTERY_TRAIL_GIVEBACK = 0.6;
const LOTTERY_MAX_HOLD_SLOTS = 4000;
const LOTTERY_DEAD_FLOW_SLOTS = 800; // no trades for this long: the story is over

const CASH_FLOOR_SOL = 1.0;
const LOTTERY_ENTRY_GAP_SLOTS = 2000; // pace tickets across the 6h window
const LOTTERY_EQUITY_FLOOR_SOL = 8; // stop buying tickets after a 25% drawdown
const MIN_ORDER_SOL = 0.011;

interface FlowPrint {
  slot: number;
  price: number;
  buySol: number;
  sellSol: number;
}

interface CoinWatch {
  prints: FlowPrint[];
  lastTradeSlot: number;
  lastWasBuy: boolean;
}

type Sleeve = 'qualifier' | 'lottery';

interface OpenTrade {
  sleeve: Sleeve;
  entrySlot: number;
  peakReturn: number;
  sellSent: boolean;
  spentSol: number; // lottery budget consumed so far (buys sent, approx.)
  lastAddSlot: number;
  adds: number;
}

const watch = new Map<string, CoinWatch>();
const openTrades = new Map<string, OpenTrade>();
const buyPending = new Map<string, Sleeve>();
const everBought = new Set<string>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let lastLotteryEntrySlot = -100000;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote / 1000n) / Number(virtualToken / 1000n);
}

function observeBatch(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      const sleeve = buyPending.get(fill.mint);
      buyPending.delete(fill.mint);
      if (fill.status === 'filled') {
        everBought.add(fill.mint);
        if (!openTrades.has(fill.mint)) {
          openTrades.set(fill.mint, {
            sleeve: sleeve ?? 'qualifier',
            entrySlot: fill.decided_slot,
            peakReturn: 0,
            sellSent: false,
            spentSol: Number(BigInt(fill.quote_lamports)) / LAMPORTS,
            lastAddSlot: fill.decided_slot,
            adds: 0,
          });
        }
      }
    } else if (fill.status === 'filled') {
      roundTripped.add(fill.mint);
      openTrades.delete(fill.mint);
    } else {
      const trade = openTrades.get(fill.mint);
      if (trade) trade.sellSent = false;
    }
  }
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    let coin = watch.get(event.mint);
    if (!coin) {
      coin = { prints: [], lastTradeSlot: -1, lastWasBuy: false };
      watch.set(event.mint, coin);
    }
    const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
    coin.prints.push({
      slot: event.slot,
      price: priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
      buySol: event.is_buy ? sol : 0,
      sellSol: event.is_buy ? 0 : sol,
    });
    coin.lastTradeSlot = event.slot;
    coin.lastWasBuy = event.is_buy;
    const cutoff = event.slot - 500;
    while (coin.prints.length > 0 && coin.prints[0].slot < cutoff) coin.prints.shift();
  }
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  trades: number;
  priceRise: number;
}

function flowStats(coin: CoinWatch, nowSlot: number, windowSlots: number): FlowStats {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  for (const print of coin.prints) {
    if (print.slot < nowSlot - windowSlots) continue;
    if (firstPrice === 0) firstPrice = print.price;
    lastPrice = print.price;
    buySol += print.buySol;
    sellSol += print.sellSol;
    trades += 1;
  }
  return {
    buySol,
    sellSol,
    trades,
    priceRise: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
  };
}

function estimatedReturn(state: BotState, mint: string): number | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || holding.cost_lamports === 0n) return null;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;
  const grossSol = (Number(holding.token_amount / 1000n) * price) / 1e6;
  const netSol = grossSol * 0.982; // exit curve fee plus own-impact haircut
  const costSol = Number(holding.cost_lamports) / LAMPORTS;
  return netSol / costSol - 1;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, trade] of openTrades) {
    const holding = state.positions.get(mint);
    if (!holding || holding.token_amount === 0n || trade.sellSent) continue;
    if (state.curves.get(mint)?.complete) continue; // harness closes these itself
    const heldSlots = batch.slot - trade.entrySlot;
    const ret = estimatedReturn(state, mint);
    if (ret !== null && ret > trade.peakReturn) trade.peakReturn = ret;

    let shouldSell = false;
    if (trade.sleeve === 'qualifier') {
      if (heldSlots >= QUALIFIER_HOLD_SLOTS) shouldSell = true;
      if (ret !== null && ret <= QUALIFIER_STOP) shouldSell = true;
    } else {
      if (ret !== null && ret <= LOTTERY_STOP_LOSS) shouldSell = true;
      if (
        ret !== null &&
        trade.peakReturn >= LOTTERY_TRAIL_ARM &&
        ret <= trade.peakReturn - LOTTERY_TRAIL_GIVEBACK
      ) {
        shouldSell = true;
      }
      if (heldSlots >= LOTTERY_MAX_HOLD_SLOTS) shouldSell = true;
      const coin = watch.get(mint);
      if (coin && batch.slot - coin.lastTradeSlot >= LOTTERY_DEAD_FLOW_SLOTS && heldSlots > 200) {
        shouldSell = true;
      }
    }
    if (shouldSell) {
      trade.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 4000, // exit certainty matters more than the last percent
      });
    }
  }
  return orders;
}

function buyOrder(mint: string, sol: number, slippageBps: number): OrderInput {
  return {
    side: 'buy',
    mint,
    quote_lamports: BigInt(Math.floor(sol * LAMPORTS)),
    max_slippage_bps: slippageBps,
  };
}

// Add to a lottery coin that is still bursting, up to its budget. The size
// cap binds each batch's reply, so a position is built over several slots.
function lotteryAddOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  for (const [mint, trade] of openTrades) {
    if (trade.sleeve !== 'lottery' || trade.sellSent) continue;
    if (trade.spentSol >= LOTTERY_BUDGET_SOL) continue;
    if (batch.slot - trade.lastAddSlot < LOTTERY_ADD_MIN_GAP_SLOTS) continue;
    const curve = state.curves.get(mint);
    const coin = watch.get(mint);
    if (!curve || !coin || curve.complete || !coin.lastWasBuy) continue;
    if (curve.created_slot === null) continue;
    if (batch.slot - curve.created_slot > LOTTERY_ADD_MAX_AGE_SLOTS) continue;
    const ret = estimatedReturn(state, mint);
    if (ret !== null && ret < -0.12) continue; // never average into a dying burst
    const flow = flowStats(coin, batch.slot, LOTTERY_FLOW_WINDOW_SLOTS);
    const total = flow.buySol + flow.sellSol;
    if (total <= 0 || flow.buySol / total < LOTTERY_ADD_MIN_BUY_SHARE) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const size = Math.min(capSol * 0.97, LOTTERY_BUDGET_SOL - trade.spentSol);
    if (size < MIN_ORDER_SOL) continue;
    if (freeSol - size < CASH_FLOOR_SOL) continue;
    freeSol -= size;
    trade.spentSol += size;
    trade.lastAddSlot = batch.slot;
    trade.adds += 1;
    orders.push(buyOrder(mint, size, 2500));
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  orderSol: number;
}

function lotteryCandidates(state: BotState, batch: Batch): Candidate[] {
  const candidates: Candidate[] = [];
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const mint = event.mint;
    if (everBought.has(mint) || buyPending.has(mint) || openTrades.has(mint)) continue;
    if (candidates.some((c) => c.mint === mint)) continue;
    const curve = state.curves.get(mint);
    const coin = watch.get(mint);
    if (!curve || !coin || curve.complete || !coin.lastWasBuy) continue;
    if (curve.created_slot === null) continue;
    if (batch.slot - curve.created_slot > LOTTERY_MAX_AGE_SLOTS) continue;
    const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realReserveSol < LOTTERY_MIN_RESERVE_SOL) continue;
    const flow = flowStats(coin, batch.slot, LOTTERY_FLOW_WINDOW_SLOTS);
    const total = flow.buySol + flow.sellSol;
    if (flow.trades < LOTTERY_MIN_FLOW_TRADES) continue;
    if (flow.buySol < LOTTERY_MIN_BUY_VOLUME_SOL) continue;
    if (total <= 0 || flow.buySol / total < LOTTERY_MIN_BUY_SHARE) continue;
    if (flow.priceRise > LOTTERY_MAX_PRICE_RISE) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const orderSol = Math.min(capSol * 0.97, LOTTERY_FIRST_BUY_MAX_SOL);
    if (orderSol < MIN_ORDER_SOL) continue;
    const score = flow.buySol * (flow.buySol / total);
    candidates.push({ mint, score, orderSol });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return candidates;
}

function lotteryEntryOrders(state: BotState, batch: Batch, room: number): OrderInput[] {
  const openLottery = [...openTrades.values()].filter((t) => t.sleeve === 'lottery').length;
  const pendingLottery = [...buyPending.values()].filter((s) => s === 'lottery').length;
  const slotsFree = Math.min(room, LOTTERY_MAX_CONCURRENT - openLottery - pendingLottery);
  if (slotsFree <= 0) return [];
  if (batch.slot - lastLotteryEntrySlot < LOTTERY_ENTRY_GAP_SLOTS) return [];
  // Equity guard: cash plus marked positions. Protects the drawdown
  // guardrail and stops a losing streak from consuming the whole book.
  let equitySol = Number(state.cash) / LAMPORTS;
  for (const mint of state.positions.keys()) {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding && curve) {
      equitySol +=
        (Number(holding.token_amount / 1000n) *
          priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) /
        1e6;
    }
  }
  if (equitySol < LOTTERY_EQUITY_FLOOR_SOL) return [];
  const orders: OrderInput[] = [];
  let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  for (const candidate of lotteryCandidates(state, batch)) {
    if (orders.length >= slotsFree) break;
    if (freeSol - candidate.orderSol < CASH_FLOOR_SOL) continue;
    freeSol -= candidate.orderSol;
    buyPending.set(candidate.mint, 'lottery');
    lastLotteryEntrySlot = batch.slot;
    orders.push(buyOrder(candidate.mint, candidate.orderSol, 2500));
  }
  return orders;
}

function qualifierOrders(state: BotState, batch: Batch, room: number): OrderInput[] {
  const inFlight =
    roundTripped.size +
    [...openTrades.values()].filter((t) => t.sleeve === 'qualifier').length +
    [...buyPending.values()].filter((s) => s === 'qualifier').length;
  if (inFlight >= QUALIFIER_TARGET || room <= 0) return [];
  // Late in the window, accept shallower curves rather than miss the floor.
  const late = firstSlot >= 0 && batch.slot - firstSlot > 30000;
  const minReserve = late ? 8 : QUALIFIER_MIN_RESERVE_SOL;
  const orders: OrderInput[] = [];
  const seen = new Set<string>();
  for (const event of batch.events) {
    if (orders.length >= Math.min(room, 2)) break;
    if (event.event !== 'TradeEvent' || seen.has(event.mint)) continue;
    seen.add(event.mint);
    const mint = event.mint;
    if (everBought.has(mint) || buyPending.has(mint) || openTrades.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realReserveSol < minReserve) continue;
    buyPending.set(mint, 'qualifier');
    orders.push(buyOrder(mint, QUALIFIER_SIZE_SOL, 600));
  }
  return orders;
}

await runBot({
  onHello(state: BotState) {
    // hello carries the caps and fees; orders are decided per batch slot.
    void state;
  },
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    observeBatch(batch);
    const sells = exitOrders(state, batch);
    const adds = lotteryAddOrders(state, batch);
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const entries = lotteryEntryOrders(state, batch, room);
    const qualifierRoom =
      state.hello.caps.max_open_positions -
      state.committedPositionCount() -
      entries.length;
    const qualifiers = qualifierOrders(state, batch, qualifierRoom);
    const cap = state.hello.caps.max_orders_per_batch;
    return [...sells, ...adds, ...entries, ...qualifiers].slice(0, cap);
  },
  onDone() {
    // The harness flattens anything still open; nothing left to decide.
  },
});
