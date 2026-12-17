// Pump Paper Sprint bot.
//
// Idea, in one paragraph: on pump.fun bonding curves, short bursts of
// one-sided buying tend to keep going for a few minutes because the same
// attention that produced the burst keeps arriving, while the curve makes
// every later buyer pay a higher price. So this bot watches the trade flow
// of every coin it can see, and only steps in when a coin shows a fresh,
// buy-dominated burst with real SOL behind it (a healthy real reserve, a
// price that has started moving but has not gone parabolic, several
// distinct trades rather than one whale print). It sizes each entry close
// to the harness size cap for that coin, holds at most a handful of coins,
// and leaves quickly: a take-profit, a hard stop, a trailing stop once a
// trade is working, a flow-reversal exit when sellers take over, and a
// time stop so capital keeps recycling into new bursts. A pacing rule
// relaxes the entry bar when the count of distinct coins traded is behind
// the pace needed to clear the competition's distinct-mints guardrail, so
// selectivity never costs the round-trip minimum. Everything is a pure
// function of the hello/batch stream: no clock, no randomness, no network,
// so both verification replays produce identical orders for every slot.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry bar (normal mode) ----
const MIN_REAL_RESERVE_SOL = 6; // coin must have real SOL depth
const MAX_REAL_RESERVE_SOL = 76; // stay away from near-complete curves
const FLOW_WINDOW_SLOTS = 160; // ~64 seconds of flow
const MIN_BUY_VOLUME_SOL = 1.6;
const MIN_BUY_SHARE = 0.72;
const MIN_FLOW_TRADES = 6;
const MIN_PRICE_RISE = 0.04; // burst already moving
const MAX_PRICE_RISE = 0.38; // but not parabolic
const MAX_SINGLE_SELL_SHARE = 0.35; // no big dump inside the window

// ---- sizing / portfolio ----
const MAX_ORDER_SOL = 0.6;
const MIN_ORDER_SOL = 0.02; // comfortably above the 0.01 round-trip floor
const CASH_FLOOR_SOL = 0.5; // always keep a little cash back
const MAX_BUYS_PER_BATCH = 2;

// ---- exits ----
const TAKE_PROFIT = 0.13;
const STOP_LOSS = -0.07;
const TRAIL_ARM = 0.06; // trailing stop arms once up this much
const TRAIL_GIVEBACK = 0.04; // ...and exits after giving this back
const STALE_SLOTS = 650; // exit a trade that is not working by here
const STALE_MIN_RETURN = 0.02;
const MAX_HOLD_SLOTS = 1600;
const REVERSAL_WINDOW_SLOTS = 110;
const REVERSAL_MIN_SELL_SOL = 0.9;
const REVERSAL_SELL_SHARE = 0.68;
const MIN_HOLD_BEFORE_REVERSAL = 70;

// ---- pacing toward the distinct-mints guardrail ----
// The final window is 6 hours, roughly 54k slots; aim to have traded 24
// distinct coins well inside that, easing the bar if entries lag.
const PACE_TARGET_COINS = 24;
const PACE_HORIZON_SLOTS = 42000;

interface FlowPrint {
  slot: number;
  price: number; // SOL per token (virtual reserves ratio)
  buySol: number;
  sellSol: number;
  isBuy: boolean;
}

interface CoinWatch {
  prints: FlowPrint[];
  lastTradeSlot: number;
  lastWasBuy: boolean;
  biggestRecentSell: number;
}

interface OpenTrade {
  entrySlot: number;
  peakReturn: number;
  sellSent: boolean;
}

const watch = new Map<string, CoinWatch>();
const openTrades = new Map<string, OpenTrade>();
const buyPending = new Set<string>();
const everBought = new Set<string>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let ordersSent = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale down before dividing so the ratio stays in float range.
  return Number(virtualQuote / 1000n) / Number(virtualToken / 1000n);
}

function observeBatch(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      buyPending.delete(fill.mint);
      if (fill.status === 'filled') {
        everBought.add(fill.mint);
        if (!openTrades.has(fill.mint)) {
          openTrades.set(fill.mint, {
            entrySlot: fill.decided_slot,
            peakReturn: 0,
            sellSent: false,
          });
        }
      }
    } else if (fill.status === 'filled') {
      roundTripped.add(fill.mint);
      openTrades.delete(fill.mint);
    } else {
      // A rejected/failed sell leaves the position open: allow a retry.
      const trade = openTrades.get(fill.mint);
      if (trade) trade.sellSent = false;
    }
  }
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    let coin = watch.get(event.mint);
    if (!coin) {
      coin = { prints: [], lastTradeSlot: -1, lastWasBuy: false, biggestRecentSell: 0 };
      watch.set(event.mint, coin);
    }
    const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
    coin.prints.push({
      slot: event.slot,
      price: priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
      buySol: event.is_buy ? sol : 0,
      sellSol: event.is_buy ? 0 : sol,
      isBuy: event.is_buy,
    });
    coin.lastTradeSlot = event.slot;
    coin.lastWasBuy = event.is_buy;
    // Keep a little more than the longest window we read.
    const cutoff = event.slot - 400;
    while (coin.prints.length > 0 && coin.prints[0].slot < cutoff) coin.prints.shift();
  }
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  trades: number;
  priceRise: number;
  biggestSell: number;
}

function flowStats(coin: CoinWatch, nowSlot: number, windowSlots: number): FlowStats {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let biggestSell = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  for (const print of coin.prints) {
    if (print.slot < nowSlot - windowSlots) continue;
    if (firstPrice === 0) firstPrice = print.price;
    lastPrice = print.price;
    buySol += print.buySol;
    sellSol += print.sellSol;
    if (print.sellSol > biggestSell) biggestSell = print.sellSol;
    trades += 1;
  }
  return {
    buySol,
    sellSol,
    trades,
    biggestSell,
    priceRise: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
  };
}

// How far behind the distinct-coin pace we are: 0 = on pace, 1 = desperate.
function pacePressure(nowSlot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = nowSlot - firstSlot;
  const expected = (elapsed / PACE_HORIZON_SLOTS) * PACE_TARGET_COINS;
  const have = new Set([...roundTripped, ...openTrades.keys(), ...buyPending]).size;
  if (expected <= have + 1) return 0;
  return Math.min(1, (expected - have) / 8);
}

function estimatedReturn(state: BotState, mint: string): number | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || holding.cost_lamports === 0n) return null;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;
  const grossSol = (Number(holding.token_amount / 1000n) * price) / 1e6;
  // Curve fee on the way out plus a haircut for our own price impact.
  const netSol = grossSol * 0.982;
  const costSol = Number(holding.cost_lamports) / LAMPORTS;
  return netSol / costSol - 1;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, trade] of openTrades) {
    const holding = state.positions.get(mint);
    if (!holding || holding.token_amount === 0n) continue;
    if (trade.sellSent) continue;
    const curve = state.curves.get(mint);
    if (curve?.complete) continue; // harness closes completed curves itself
    const heldSlots = batch.slot - trade.entrySlot;
    const ret = estimatedReturn(state, mint);
    if (ret !== null && ret > trade.peakReturn) trade.peakReturn = ret;

    let shouldSell = false;
    if (ret !== null) {
      if (ret >= TAKE_PROFIT) shouldSell = true;
      else if (ret <= STOP_LOSS) shouldSell = true;
      else if (trade.peakReturn >= TRAIL_ARM && ret <= trade.peakReturn - TRAIL_GIVEBACK) {
        shouldSell = true;
      } else if (heldSlots >= STALE_SLOTS && ret < STALE_MIN_RETURN) shouldSell = true;
    }
    if (heldSlots >= MAX_HOLD_SLOTS) shouldSell = true;
    if (!shouldSell && heldSlots >= MIN_HOLD_BEFORE_REVERSAL) {
      const coin = watch.get(mint);
      if (coin) {
        const flow = flowStats(coin, batch.slot, REVERSAL_WINDOW_SLOTS);
        const total = flow.buySol + flow.sellSol;
        if (
          flow.sellSol >= REVERSAL_MIN_SELL_SOL &&
          total > 0 &&
          flow.sellSol / total >= REVERSAL_SELL_SHARE
        ) {
          shouldSell = true;
        }
      }
    }
    if (shouldSell) {
      trade.sellSent = true;
      ordersSent += 1;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1800,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  orderSol: number;
}

function entryCandidates(state: BotState, batch: Batch): Candidate[] {
  const pressure = pacePressure(batch.slot);
  // Ease the bar only as far as pacing demands.
  const minBuyVolume = MIN_BUY_VOLUME_SOL * (1 - 0.55 * pressure);
  const minBuyShare = MIN_BUY_SHARE - 0.14 * pressure;
  const minTrades = Math.max(3, Math.round(MIN_FLOW_TRADES * (1 - 0.5 * pressure)));
  const minRise = MIN_PRICE_RISE * (1 - 0.75 * pressure);
  const minReserve = MIN_REAL_RESERVE_SOL * (1 - 0.5 * pressure);

  const tradedThisBatch = new Set<string>();
  for (const event of batch.events) {
    if (event.event === 'TradeEvent') tradedThisBatch.add(event.mint);
  }

  const candidates: Candidate[] = [];
  for (const mint of tradedThisBatch) {
    if (everBought.has(mint) || buyPending.has(mint) || openTrades.has(mint)) continue;
    const curve = state.curves.get(mint);
    const coin = watch.get(mint);
    if (!curve || !coin || curve.complete) continue;
    if (!coin.lastWasBuy) continue;
    const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realReserveSol < minReserve || realReserveSol > MAX_REAL_RESERVE_SOL) continue;
    const flow = flowStats(coin, batch.slot, FLOW_WINDOW_SLOTS);
    const total = flow.buySol + flow.sellSol;
    if (flow.trades < minTrades) continue;
    if (flow.buySol < minBuyVolume) continue;
    if (total <= 0 || flow.buySol / total < minBuyShare) continue;
    if (flow.priceRise < minRise || flow.priceRise > MAX_PRICE_RISE) continue;
    if (flow.biggestSell > MAX_SINGLE_SELL_SHARE * flow.buySol) continue;

    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const orderSol = Math.min(capSol * 0.97, MAX_ORDER_SOL);
    if (orderSol < MIN_ORDER_SOL) continue;
    // Rank bursts by buy pressure, tempered so a vertical chart scores less.
    const score =
      flow.buySol * (flow.buySol / total) * (1 + Math.min(flow.priceRise, 0.2));
    candidates.push({ mint, score, orderSol });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return candidates;
}

function entryOrders(state: BotState, batch: Batch, room: number): OrderInput[] {
  if (room <= 0) return [];
  const orders: OrderInput[] = [];
  let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  for (const candidate of entryCandidates(state, batch)) {
    if (orders.length >= Math.min(room, MAX_BUYS_PER_BATCH)) break;
    if (freeSol - candidate.orderSol < CASH_FLOOR_SOL) continue;
    freeSol -= candidate.orderSol;
    buyPending.add(candidate.mint);
    ordersSent += 1;
    orders.push({
      side: 'buy',
      mint: candidate.mint,
      quote_lamports: BigInt(Math.floor(candidate.orderSol * LAMPORTS)),
      max_slippage_bps: 900,
    });
  }
  return orders;
}

await runBot({
  onHello(state: BotState) {
    // hello carries the caps and fees; nothing to precompute beyond noting
    // that orders are decided per batch slot from here on.
    void state;
  },
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    observeBatch(batch);
    const sells = exitOrders(state, batch);
    const committed = state.committedPositionCount();
    const room = state.hello.caps.max_open_positions - committed;
    const buys = entryOrders(state, batch, room);
    const cap = state.hello.caps.max_orders_per_batch;
    return [...sells, ...buys].slice(0, cap);
  },
  onDone() {
    // The harness flattens anything still open; nothing left to decide.
    void ordersSent;
  },
});
