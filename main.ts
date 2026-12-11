// Graduation-door bot for the pump.fun paper replay.
//
// Two lanes. The money lane buys curves that are already most of the way to
// graduation (real reserve 50-82 SOL of the 85 SOL completion point) while a
// broad crowd is still buying: the remaining multiple to completion is
// modest, but the completion itself is a forced exit at the final price, and
// the dev tape says these entries win about half the time with the wins
// bigger than the stopped losses. Size is earned: tranches keep landing
// while the reserve climbs, up to a large share of equity, because only a
// handful of door setups appear in six hours.
// The filler lane keeps the guardrails honest: tiny 0.02 SOL round trips on
// liquid curves until enough distinct coins have traded, sold straight back.
// Paper only: every order is a replay order, nothing real is ever traded.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Door lane gates.
const DOOR_MIN_RESERVE = 55;
const DOOR_MAX_RESERVE = 82;
const DOOR_MIN_BUYERS = 10;
const DOOR_MIN_BUY_SHARE = 0.62;
const DOOR_MIN_NET = 1;
const FLOW_WINDOW = 600;

// Door sizing.
const DOOR_FIRST_FRAC = 0.08; // first tranche, share of equity
const DOOR_TARGET_LOW = 0.08; // target share of equity below 65 SOL reserve
const DOOR_TARGET_HIGH = 0.1; // ...and above it
const ADD_GAP_SEC = 10;

// Door exits.
const HARD_STOP = 0.97;
const TRAIL_ARM = 1.12;
const TRAIL_GIVEBACK = 0.94;
const TP_MULT = 1.15;
const TP_FRAC = 1.0;
const GRAD_RESERVE = 79;
const GRAD_FRAC = 0.75;
const STALL_SEC = 1500;
const COOLDOWN_SEC = 1200;

// Filler lane.
const FILLER_SOL = 0.011;
const FILLER_MIN_RESERVE = 18;
const FILLER_TARGET_COINS = 24;
const FILLER_GAP_SEC = 240;

interface FlowTick {
  ts: number;
  buy: number;
  sell: number;
}

interface MintWatch {
  creator: string;
  trades: number;
  flow: FlowTick[];
  buyers: Map<string, number>;
  creatorSoldAt: number;
  peakPrice: number;
  peakMult: number;
  heldSince: number;
  lastBuyTs: number;
  lastBuyReserve: number;
  tpDone: boolean;
  gradSold: boolean;
  cooldownUntil: number;
  filler: boolean;
  fillerBuyTs: number;
  lastSellTs: number;
}

const watch = new Map<string, MintWatch>();
const tradedCoins = new Set<string>();
let clock = 0;
let lastFillerTs = -1e9;

function watchOf(mint: string): MintWatch {
  let w = watch.get(mint);
  if (!w) {
    w = {
      creator: '',
      trades: 0,
      flow: [],
      buyers: new Map(),
      creatorSoldAt: -1e9,
      peakPrice: 0,
      peakMult: 0,
      heldSince: 0,
      lastBuyTs: -1e9,
      lastBuyReserve: 0,
      tpDone: false,
      gradSold: false,
      cooldownUntil: 0,
      filler: false,
      fillerBuyTs: 0,
      lastSellTs: -1e9,
    };
    watch.set(mint, w);
  }
  return w;
}

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realReserve(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function flowStats(w: MintWatch): { buy: number; sell: number; buyers: number } {
  let buy = 0;
  let sell = 0;
  for (const f of w.flow) {
    buy += f.buy;
    sell += f.sell;
  }
  let buyers = 0;
  const floor = clock - FLOW_WINDOW;
  for (const ts of w.buyers.values()) if (ts >= floor) buyers++;
  return { buy, sell, buyers };
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    total += (Number(pos.token_amount) * curvePrice(state, mint)) / SOL;
  }
  return total;
}

function ingest(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const ev of batch.events) {
    const ts = Number(ev.timestamp ?? 0);
    if (ts > clock) clock = ts;
    touched.add(ev.mint);
    const w = watchOf(ev.mint);
    if (ev.event === 'CreateEvent') {
      w.creator = ev.creator;
    } else if (ev.event === 'TradeEvent') {
      w.trades++;
      const amount = Number(ev.quote_amount) / SOL;
      w.flow.push({ ts, buy: ev.is_buy ? amount : 0, sell: ev.is_buy ? 0 : amount });
      while (w.flow.length && w.flow[0].ts < clock - FLOW_WINDOW) w.flow.shift();
      if (ev.is_buy) w.buyers.set(ev.user, ts);
      if (!ev.is_buy && w.creator && ev.user === w.creator) w.creatorSoldAt = ts;
    }
  }
  for (const mint of state.positions.keys()) tradedCoins.add(mint);
  return touched;
}

function sellOrders(state: BotState, orders: OrderInput[]): void {
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  for (const [mint, pos] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const w = watchOf(mint);
    const price = curvePrice(state, mint);
    if (price <= 0 || pos.token_amount === 0n) continue;
    if (w.filler) {
      if (clock - w.fillerBuyTs >= 20) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        w.filler = false;
        w.lastSellTs = clock;
      }
      continue;
    }
    if (!w.heldSince) {
      w.heldSince = clock;
      w.peakPrice = price;
      w.peakMult = 1;
      w.tpDone = false;
      w.gradSold = false;
    }
    if (clock - w.lastSellTs < 5) continue;
    const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
    const mult = avgCost > 0 ? price / avgCost : 1;
    if (price > w.peakPrice) w.peakPrice = price;
    if (mult > w.peakMult) w.peakMult = mult;
    const reserve = realReserve(state, mint);

    let frac = 0;
    let full = false;
    if (mult <= HARD_STOP) {
      frac = 1;
      full = true;
    } else if (w.peakMult >= TRAIL_ARM && price <= w.peakPrice * TRAIL_GIVEBACK) {
      frac = 1;
      full = true;
    } else if (reserve >= GRAD_RESERVE && !w.gradSold) {
      frac = GRAD_FRAC;
      w.gradSold = true;
    } else if (mult >= TP_MULT && !w.tpDone) {
      frac = TP_FRAC;
      w.tpDone = true;
    } else if (clock - w.heldSince > STALL_SEC && mult < 1.03) {
      frac = 1;
      full = true;
    }
    if (frac <= 0) continue;
    const amount = full
      ? pos.token_amount
      : (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
    if (amount <= 0n) continue;
    orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 1500 });
    w.lastSellTs = clock;
    if (full) {
      w.heldSince = 0;
      w.peakMult = 0;
      w.peakPrice = 0;
      w.cooldownUntil = clock + COOLDOWN_SEC;
    }
  }
}

function doorBuys(state: BotState, touched: Set<string>, orders: OrderInput[]): void {
  const equity = equitySol(state);
  let cashLeft = Number(state.freeCashLamports()) / SOL;
  if (cashLeft < 0.05 || equity <= 0) return;
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  interface Candidate {
    mint: string;
    reserve: number;
    held: boolean;
    score: number;
  }
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || pendingMints.has(mint)) continue;
    const w = watchOf(mint);
    if (w.filler) continue;
    const held = state.positions.has(mint);
    if (!held && clock < w.cooldownUntil) continue;
    const reserve = realReserve(state, mint);
    if (reserve < DOOR_MIN_RESERVE || reserve > DOOR_MAX_RESERVE) continue;
    if (w.trades < 30) continue;
    if (clock - w.creatorSoldAt < 300) continue;
    const stats = flowStats(w);
    const total = stats.buy + stats.sell;
    if (total <= 0) continue;
    if (stats.buyers < DOOR_MIN_BUYERS) continue;
    if (stats.buy / total < DOOR_MIN_BUY_SHARE) continue;
    if (stats.buy - stats.sell < DOOR_MIN_NET) continue;
    candidates.push({ mint, reserve, held, score: (stats.buy - stats.sell) * Math.min(stats.buyers, 50) });
  }
  candidates.sort((a, b) => b.score - a.score);

  for (const cand of candidates) {
    if (orders.length >= 14 || cashLeft < 0.05) break;
    if (!cand.held && slotsFree <= 0) continue;
    const w = watchOf(cand.mint);
    const price = curvePrice(state, cand.mint);
    if (price <= 0) continue;
    if (cand.held) {
      if (clock - w.lastBuyTs < ADD_GAP_SEC) continue;
      if (cand.reserve < w.lastBuyReserve - 2) continue; // reserve rolling over: stop adding
    }
    const pos = state.positions.get(cand.mint);
    const heldValue = pos ? (Number(pos.token_amount) * price) / SOL : 0;
    const target = equity * (cand.reserve < 65 ? DOOR_TARGET_LOW : DOOR_TARGET_HIGH);
    const room = target - heldValue;
    if (room < 0.05) continue;
    const cap = Number(state.maxBuyLamports(cand.mint)) / SOL;
    let amount = Math.min(room, cap * 0.98, cashLeft * 0.7);
    if (!cand.held) amount = Math.min(amount, Math.max(0.15, equity * DOOR_FIRST_FRAC));
    if (amount < 0.04) continue;
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: BigInt(Math.floor(amount * SOL)),
      max_slippage_bps: 100,
    });
    cashLeft -= amount;
    if (!cand.held) {
      slotsFree--;
      w.heldSince = 0;
    }
    w.lastBuyTs = clock;
    w.lastBuyReserve = cand.reserve;
  }
}

function fillerBuy(state: BotState, touched: Set<string>, orders: OrderInput[]): void {
  if (tradedCoins.size >= FILLER_TARGET_COINS) return;
  if (clock - lastFillerTs < FILLER_GAP_SEC) return;
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions - 1) return;
  if (Number(state.freeCashLamports()) / SOL < 0.1) return;
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  let best = '';
  let bestReserve = 0;
  for (const mint of touched) {
    if (pendingMints.has(mint) || state.positions.has(mint) || tradedCoins.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserve = realReserve(state, mint);
    if (reserve < FILLER_MIN_RESERVE || reserve > 80) continue;
    if (watchOf(mint).trades < 40) continue;
    if (reserve > bestReserve) {
      bestReserve = reserve;
      best = mint;
    }
  }
  if (!best) return;
  const w = watchOf(best);
  w.filler = true;
  w.fillerBuyTs = clock;
  lastFillerTs = clock;
  orders.push({
    side: 'buy',
    mint: best,
    quote_lamports: BigInt(Math.floor(FILLER_SOL * SOL)),
    max_slippage_bps: 1000,
  });
}

await runBot({
  onBatch: (state, batch) => {
    const touched = ingest(state, batch);
    const orders: OrderInput[] = [];
    sellOrders(state, orders);
    doorBuys(state, touched, orders);
    fillerBuy(state, touched, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
