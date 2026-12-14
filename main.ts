// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Wire protocol, implemented directly: the harness sends one JSON line per
// message on stdin -- a hello first (capital, caps, fees, latency), then one
// batch per slot carrying that slot's events, marks, fills and the account,
// and a done at the end. For every batch we answer exactly one reply line
// echoing the batch seq, holding the orders decided on that slot. Orders
// fill latency_slots later, so every decision is made on slightly stale
// reserves and carries a slippage bound.
//
// Strategy: small, mechanical dip trades on established curves only. In a
// local replay of the kit's dev dataset, chasing confirmed momentum bought
// local tops and bled fees in every 6h window, while buying a pullback on
// a curve with real reserve behind it -- price down over the recent slot
// window but buy flow already returning, several distinct buyers, no
// single whale -- lost far less per trade. So the primary entry is that
// dip; momentum entries (rising price, dominant buy flow) are allowed only
// when round trips fall behind schedule. Positions are tiny next to the
// 10 SOL paper stack (at most ~0.03 SOL each, five at most -- at 0.06 the
// round-trip fee bleed dominated the edge in replay), with a hard
// stop-loss, a take-profit, a trailing stop, a flow-reversal exit, and a
// time stop so capital keeps turning over -- the guardrail wants round
// trips of at least 0.01 SOL on at least 20 mints, so the bot must keep
// cycling rather than sit in a few names. If round trips are behind
// schedule as the window ages, entry thresholds relax in steps; exits
// never relax. Everything is deterministic: no clock, no environment, no
// randomness -- only hello, batch events and slot numbers.

type Json = Record<string, any>;

const LAMPORTS = 1_000_000_000;
const MIN_ROUND_TRIP = 0.01 * LAMPORTS; // guardrail floor per round trip
const TARGET_MINTS = 24; // guardrail is 20; aim a little past it
const MAX_POSITION_LAMPORTS = 0.03 * LAMPORTS;
const FLOW_WINDOW_SLOTS = 300; // ~2 minutes of slots
const TIME_STOP_SLOTS = 1200; // ~8 minutes
const COOLDOWN_SLOTS = 450;
const STOP_LOSS = -0.10;
const TAKE_PROFIT = 0.12;
const TRAIL_ARM = 0.08;
const TRAIL_GIVEBACK = 0.05;

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Curve {
  mint: string;
  createdSlot: number | null;
  complete: boolean;
  realQuote: number;
  price: number; // lamports per token unit, from virtual reserves
  ticks: TradeTick[];
  lastSlot: number;
}

interface Held {
  mint: string;
  tokens: number;
  cost: number; // lamports spent, fees included
  entrySlot: number;
  peakPnl: number;
}

let caps = { maxOpen: 5, maxOrderBps: 100, maxOrders: 16 };
let cash = 10 * LAMPORTS;
let firstSlot: number | null = null;
let orderSeq = 0;
let roundTrips = 0;
const curves = new Map<string, Curve>();
const held = new Map<string, Held>();
const pendingBuy = new Map<string, string>(); // client_id -> mint
const pendingSell = new Set<string>(); // mints with a sell in flight
const pendingBuyMints = new Set<string>();
const cooldownUntil = new Map<string, number>();
const tradedMints = new Set<string>();

function curveOf(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = { mint, createdSlot: null, complete: false, realQuote: 0, price: 0, ticks: [], lastSlot: 0 };
    curves.set(mint, c);
  }
  return c;
}

function setReserves(c: Curve, e: Json): void {
  const vq = Number(e.virtual_quote_reserves ?? 0);
  const vt = Number(e.virtual_token_reserves ?? 0);
  if (vt > 0 && vq > 0) c.price = vq / vt;
  if (e.real_quote_reserves !== undefined) c.realQuote = Number(e.real_quote_reserves);
}

function onHello(hello: Json): void {
  cash = Number(hello.capital?.lamports ?? cash);
  caps = {
    maxOpen: Number(hello.caps?.max_open_positions ?? 5),
    maxOrderBps: Number(hello.caps?.max_order_bps_of_real_reserve ?? 100),
    maxOrders: Number(hello.caps?.max_orders_per_batch ?? 16),
  };
}

function ingest(batch: Json): void {
  const slot = Number(batch.slot);
  if (firstSlot === null) firstSlot = slot;
  cash = Number(batch.account?.cash_lamports ?? cash);

  for (const fill of batch.fills ?? []) {
    if (fill.side === "buy") {
      const mint = pendingBuy.get(fill.client_id) ?? fill.mint;
      pendingBuy.delete(fill.client_id);
      pendingBuyMints.delete(mint);
      if (fill.status === "filled") {
        held.set(mint, {
          mint,
          tokens: Number(fill.token_amount),
          cost: Number(fill.quote_lamports),
          entrySlot: slot,
          peakPnl: 0,
        });
      } else {
        cooldownUntil.set(mint, slot + 150);
      }
    } else {
      pendingSell.delete(fill.mint);
      if (fill.status === "filled" && held.has(fill.mint)) {
        held.delete(fill.mint);
        roundTrips += 1;
        tradedMints.add(fill.mint);
        cooldownUntil.set(fill.mint, slot + COOLDOWN_SLOTS);
      }
    }
  }

  // The account is authoritative for what we hold; local entry bookkeeping
  // (entry slot, peak) survives while the position does.
  const seen = new Set<string>();
  for (const p of batch.account?.positions ?? []) {
    const tokens = Number(p.token_amount);
    if (tokens <= 0) continue;
    seen.add(p.mint);
    const h = held.get(p.mint);
    if (h) {
      h.tokens = tokens;
      h.cost = Number(p.cost_lamports);
    } else if (!pendingSell.has(p.mint)) {
      held.set(p.mint, { mint: p.mint, tokens, cost: Number(p.cost_lamports), entrySlot: slot, peakPnl: 0 });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!seen.has(mint) && !pendingSell.has(mint)) held.delete(mint);
  }

  for (const mark of batch.marks ?? []) setReserves(curveOf(mark.mint), mark);

  for (const e of batch.events ?? []) {
    const c = curveOf(e.mint);
    c.lastSlot = slot;
    if (e.event === "CreateEvent") {
      c.createdSlot = slot;
      c.realQuote = 0;
      setReserves(c, e);
    } else if (e.event === "TradeEvent") {
      setReserves(c, e);
      c.ticks.push({
        slot,
        buy: Boolean(e.is_buy),
        sol: Number(e.quote_amount ?? e.sol_amount ?? 0),
        user: String(e.user ?? ""),
        price: c.price,
      });
      if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    }
  }
}

interface Flow {
  trades: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  biggestBuyShare: number;
  priceChange: number;
  lastBuy: boolean;
}

function flowOf(c: Curve, slot: number): Flow {
  const from = slot - FLOW_WINDOW_SLOTS;
  let trades = 0, buySol = 0, sellSol = 0, biggest = 0, firstPrice = 0;
  const buyers = new Set<string>();
  let lastBuy = false;
  for (const t of c.ticks) {
    if (t.slot < from) continue;
    trades += 1;
    if (firstPrice === 0 && t.price > 0) firstPrice = t.price;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
      if (t.sol > biggest) biggest = t.sol;
    } else {
      sellSol += t.sol;
    }
    lastBuy = t.buy;
  }
  return {
    trades,
    buySol,
    sellSol,
    buyers: buyers.size,
    biggestBuyShare: buySol > 0 ? biggest / buySol : 1,
    priceChange: firstPrice > 0 && c.price > 0 ? c.price / firstPrice - 1 : 0,
    lastBuy,
  };
}

function pnlOf(h: Held): number | null {
  const c = curves.get(h.mint);
  if (!c || c.price <= 0 || h.cost <= 0) return null;
  // Mark value less a haircut for curve impact and the sell-side fee.
  const value = h.tokens * c.price * 0.975;
  return value / h.cost - 1;
}

function decide(batch: Json): Json[] {
  const slot = Number(batch.slot);
  const orders: Json[] = [];
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;

  // --- exits first: they free slots and lock in the round trip ---
  for (const h of [...held.values()]) {
    if (pendingSell.has(h.mint)) continue;
    const c = curves.get(h.mint);
    if (!c || c.complete) continue; // harness closes completed curves itself
    const pnl = pnlOf(h);
    if (pnl === null) continue;
    if (pnl > h.peakPnl) h.peakPnl = pnl;
    const flow = flowOf(c, slot);
    const flowReversed = flow.sellSol > 2 * Math.max(flow.buySol, 1) && flow.trades >= 4;
    const aged = slot - h.entrySlot >= TIME_STOP_SLOTS;
    const trailing = h.peakPnl >= TRAIL_ARM && pnl <= h.peakPnl - TRAIL_GIVEBACK;
    if (pnl <= STOP_LOSS || pnl >= TAKE_PROFIT || trailing || aged || (flowReversed && pnl < 0.02)) {
      orders.push({
        side: "sell",
        client_id: `s${++orderSeq}`,
        mint: h.mint,
        token_amount: String(Math.floor(h.tokens)),
        max_slippage_bps: 1500,
      });
      pendingSell.add(h.mint);
    }
  }

  // --- entries: confirmed flow on a curve with real reserve behind it ---
  const committed = new Set<string>([...held.keys(), ...pendingBuyMints]);
  let slotsFree = caps.maxOpen - committed.size;
  // Behind schedule on the 20-mint guardrail? Relax entry thresholds in
  // steps as the window ages (a 6h window is roughly 54k slots).
  const progress = roundTrips + held.size;
  const relax = progress >= TARGET_MINTS ? 0 : elapsed > 14000 ? 2 : elapsed > 6000 ? 1 : 0;
  const minTrades = [5, 4, 3][relax];
  const minBuyers = [3, 3, 2][relax];
  const minFlowRatio = [1.15, 1.05, 0.95][relax];

  if (slotsFree > 0 && orders.length < caps.maxOrders) {
    const candidates: { c: Curve; score: number; size: number }[] = [];
    for (const c of curves.values()) {
      if (c.complete || committed.has(c.mint)) continue;
      if ((cooldownUntil.get(c.mint) ?? 0) > slot) continue;
      if (slot - c.lastSlot > 120) continue; // must be trading right now
      // Veto thin curves: the 1%-of-reserve order cap must still allow a
      // position above the 0.01 SOL round-trip floor.
      const cap = (c.realQuote * caps.maxOrderBps) / 10000;
      const size = Math.min(MAX_POSITION_LAMPORTS, Math.floor(cap * 0.9));
      if (size < 1.3 * MIN_ROUND_TRIP) continue;
      if (c.realQuote < 1.2 * LAMPORTS || c.realQuote > 120 * LAMPORTS) continue;
      const f = flowOf(c, slot);
      if (f.trades < minTrades || f.buyers < minBuyers || !f.lastBuy) continue;
      if (f.biggestBuyShare > 0.7) continue; // one whale is not flow
      const flowRatio = f.buySol / Math.max(f.sellSol, 0.05 * LAMPORTS);
      // Primary entry: a pullback with buy flow returning. Momentum is a
      // fallback for when the mint count is behind schedule, and then only
      // on dominant flow and a rise that has not gone parabolic.
      const dip = f.priceChange <= -0.02 && f.priceChange >= -0.50 && flowRatio >= minFlowRatio;
      const momentum =
        relax >= 2 && f.priceChange >= 0.02 && f.priceChange <= 0.20 && flowRatio >= 3.0;
      if (!dip && !momentum) continue;
      const score =
        f.buyers * 2 + Math.min(f.buySol / LAMPORTS, 20) - Math.abs(f.priceChange) * 10 - f.sellSol / LAMPORTS;
      candidates.push({ c, score, size });
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    let newBuys = 0;
    for (const { c, size } of candidates) {
      if (slotsFree <= 0 || newBuys >= 2 || orders.length >= caps.maxOrders) break;
      if (size > cash * 0.5) continue;
      orders.push({
        side: "buy",
        client_id: `b${++orderSeq}`,
        mint: c.mint,
        quote_lamports: String(size),
        max_slippage_bps: 800,
      });
      pendingBuy.set(`b${orderSeq}`, c.mint);
      pendingBuyMints.add(c.mint);
      cash -= size;
      slotsFree -= 1;
      newBuys += 1;
    }
  }
  return orders;
}

async function main(): Promise<void> {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      const msg = JSON.parse(line) as Json;
      if (msg.type === "hello") {
        onHello(msg);
      } else if (msg.type === "batch") {
        ingest(msg);
        const orders = decide(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

await main();
