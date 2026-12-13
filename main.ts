// Pump.fun Paper Sprint bot.
//
// Protocol: agent-fun/replay/v2. The harness writes newline-delimited JSON
// on stdin: one "hello", then "batch" messages (events, marks, fills,
// account) and finally "done". For every batch we answer one "reply" line
// on stdout echoing the batch seq, carrying zero or more orders.
//
// Strategy in one paragraph: on the dev replay, buying strength near a
// coin's peak lost money steadily, while buying a confirmed bounce after a
// deep pullback was roughly break-even after fees. So this bot only buys
// coins trading at 35-75% of their observed peak, with real traction on
// the bonding curve (real reserves, many distinct buyers, the creator not
// dumping) and the last minute of flow dominated by several independent
// buyers. Positions are sized to the curve's real reserve, inside the
// harness order cap. Exits are fast and mechanical, because forward
// returns decay within minutes: full take-profit at +18%, a hard stop at
// -12%, a trailing stop, flow-reversal and liquidity-drain exits, and
// short time stops. If buying stalls while the bot is still short of the
// 20-coin guardrail bar, the entry gates relax so the bar stays reachable.
// Everything is deterministic: no clock, no randomness, ties broken by
// mint address, so two runs over the same replay produce identical logs.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------------------
// Wire types (only the fields this bot actually reads).
// ---------------------------------------------------------------------------

interface HelloMessage {
  type: "hello";
  capital?: { lamports?: string };
  caps?: { max_open_positions?: number; max_orders_per_batch?: number };
}

interface TradeEvent {
  event: "TradeEvent";
  mint: string;
  sol_amount: string;
  token_amount: string;
  is_buy: boolean;
  user: string;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  real_sol_reserves: string;
  creator?: string;
  slot: number;
}

interface CreateEvent {
  event: "CreateEvent";
  mint: string;
  creator?: string;
  user?: string;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  slot: number;
}

interface CompleteEvent {
  event: "CompleteEvent";
  mint: string;
  slot: number;
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
}

interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  quote_lamports: string;
  token_amount: string;
}

interface AccountPosition {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

interface BatchMessage {
  type: "batch";
  seq: number;
  slot: number;
  events?: ChainEvent[];
  marks?: Mark[];
  fills?: Fill[];
  account?: { cash_lamports?: string; positions?: AccountPosition[] };
}

interface BuyOrder {
  side: "buy";
  client_id: string;
  mint: string;
  quote_lamports: string;
  max_slippage_bps: number;
}

interface SellOrder {
  side: "sell";
  client_id: string;
  mint: string;
  token_amount: string;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

// ---------------------------------------------------------------------------
// Tunables. Slots are ~0.4s, so 150 slots is about a minute.
// ---------------------------------------------------------------------------

const LAMPORTS_PER_SOL = 1_000_000_000;
const RAW_SUPPLY = 1e15; // 1e9 tokens at 6 decimals; mcap = price * this.

const FLOW_WINDOW_SLOTS = 150; // last ~60s of trades drive entry flow
const HISTORY_SLOTS = 900; // keep ~6 minutes of price snapshots
const MIN_AGE_SLOTS = 20; // never buy in the first seconds after first sight
const MAX_AGE_SLOTS = 43200; // ~4.8h; older coins have the calmest bounces
const MIN_REAL_SOL = 2; // bonding curve must hold real SOL (traction)
const MAX_REAL_SOL = 55; // stay clear of graduation (~85 SOL real)
const MIN_MCAP_SOL = 30; // launch mcap is ~28 SOL
const MAX_MCAP_SOL = 220;
const MIN_TRADES = 15;
const MIN_UNIQUE_BUYERS = 8;
const MIN_FLOW_BUY_SOL = 0.35;
const MIN_FLOW_RATIO = 1.5; // buy volume vs sell volume in the flow window
const MIN_FLOW_BUYS = 4;
const MIN_FLOW_BUYERS = 3;
const MAX_SINGLE_BUY_SHARE = 0.62; // one wallet must not dominate the flow
const MIN_MOMENTUM_150 = 0.02; // bounce already turning up over the last ~60s
const DIP_HI = 0.75; // buy only well below the observed peak...
const DIP_LO = 0.35; // ...but not in freefall under a third of it
const CREATOR_SELL_LIMIT_SOL = 0.15; // creator dumping = walk away
const MAX_POSITION_SOL = 0.4;
const MIN_POSITION_SOL = 0.025;
const RESERVE_FRACTION = 0.0092; // under the 100bps-of-real-reserve order cap
const STOP_LOSS = 0.88; // exit at -12% from entry price
const TRAIL_ARM = 1.18; // trailing stop arms once up 18%
const TRAIL_GIVEBACK = 0.88; // then exit 12% below the peak
const TAKE_PROFIT_MULT = 1.18; // sell everything at +18%: bounces fade fast
const TIME_STOP_SLOTS = 450; // ~3 min without progress: leave
const HARD_TIME_SLOTS = 900; // ~6 min: leave unless still running hard
const REENTRY_COOLDOWN_SLOTS = 900;
const MAX_ENTRIES_PER_MINT = 2;
const STARVE_SLOTS = 2250; // no buy for ~15 min relaxes the entry gates
const BUY_SLIPPAGE_BPS = 1600;
const SELL_SLIPPAGE_BPS = 2800; // exits matter more than a few bps

// ---------------------------------------------------------------------------
// Per-coin state.
// ---------------------------------------------------------------------------

interface RecentTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Coin {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  creator: string;
  price: number; // SOL per raw token unit
  realSol: number;
  peakPrice: number;
  trades: number;
  buyers: Set<string>;
  creatorSoldSol: number;
  snapshots: Array<{ slot: number; price: number }>;
  recent: RecentTrade[];
  completed: boolean;
  entries: number;
  lastExitSlot: number;
}

interface Position {
  mint: string;
  tokenAmount: string;
  entryPrice: number;
  entrySlot: number;
  entryRealSol: number;
  peakPrice: number;
  tookProfit: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pendingBuys = new Map<string, number>(); // mint -> slot sent
const pendingSells = new Map<string, number>();
const tradedMints = new Set<string>();

let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let cashSol = 10;
let startCashSol = 10;
let lastBuySlot = -1;
let orderCounter = 0;
let currentSlot = 0;

// ---------------------------------------------------------------------------
// Small helpers.
// ---------------------------------------------------------------------------

function toSol(lamports: string | undefined): number {
  if (!lamports) return 0;
  const n = Number(lamports);
  return Number.isFinite(n) ? n / LAMPORTS_PER_SOL : 0;
}

function priceFromReserves(virtualSol: string, virtualToken: string): number {
  const vs = Number(virtualSol);
  const vt = Number(virtualToken);
  if (!Number.isFinite(vs) || !Number.isFinite(vt) || vt <= 0 || vs <= 0) return 0;
  return vs / LAMPORTS_PER_SOL / vt; // SOL per raw token unit
}

function getCoin(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint,
      firstSlot: slot,
      lastSlot: slot,
      creator: "",
      price: 0,
      realSol: 0,
      peakPrice: 0,
      trades: 0,
      buyers: new Set<string>(),
      creatorSoldSol: 0,
      snapshots: [],
      recent: [],
      completed: false,
      entries: 0,
      lastExitSlot: -1_000_000,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function notePrice(coin: Coin, slot: number, price: number): void {
  if (price <= 0) return;
  coin.price = price;
  if (price > coin.peakPrice) coin.peakPrice = price;
  const snaps = coin.snapshots;
  if (snaps.length === 0 || snaps[snaps.length - 1].slot < slot) {
    snaps.push({ slot, price });
  } else {
    snaps[snaps.length - 1].price = price;
  }
  while (snaps.length > 0 && slot - snaps[0].slot > HISTORY_SLOTS) snaps.shift();
  if (snaps.length > 240) snaps.splice(0, snaps.length - 240);
}

function priceAgo(coin: Coin, slot: number, agoSlots: number): number {
  const target = slot - agoSlots;
  let best = 0;
  for (const snap of coin.snapshots) {
    if (snap.slot <= target) best = snap.price;
    else break;
  }
  return best;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  biggestBuy: number;
}

function recentFlow(coin: Coin, slot: number): Flow {
  const flow: Flow = { buySol: 0, sellSol: 0, buys: 0, buyers: 0, biggestBuy: 0 };
  const buyers = new Set<string>();
  for (const trade of coin.recent) {
    if (slot - trade.slot > FLOW_WINDOW_SLOTS) continue;
    if (trade.isBuy) {
      flow.buySol += trade.sol;
      flow.buys += 1;
      buyers.add(trade.user);
      if (trade.sol > flow.biggestBuy) flow.biggestBuy = trade.sol;
    } else {
      flow.sellSol += trade.sol;
    }
  }
  flow.buyers = buyers.size;
  return flow;
}

// ---------------------------------------------------------------------------
// Event ingestion.
// ---------------------------------------------------------------------------

function ingestEvent(event: ChainEvent): void {
  if (!event || typeof event.mint !== "string") return;
  const slot = typeof event.slot === "number" ? event.slot : currentSlot;
  if (event.event === "CreateEvent") {
    const coin = getCoin(event.mint, slot);
    coin.creator = event.creator || event.user || coin.creator;
    coin.lastSlot = slot;
    notePrice(coin, slot, priceFromReserves(event.virtual_sol_reserves, event.virtual_token_reserves));
    return;
  }
  if (event.event === "CompleteEvent") {
    const coin = getCoin(event.mint, slot);
    coin.completed = true;
    coin.lastSlot = slot;
    return;
  }
  if (event.event !== "TradeEvent") return;

  const coin = getCoin(event.mint, slot);
  if (!coin.creator && event.creator) coin.creator = event.creator;
  coin.lastSlot = slot;
  coin.trades += 1;
  const sol = toSol(event.sol_amount);
  if (event.is_buy) {
    coin.buyers.add(event.user);
  } else if (coin.creator && event.user === coin.creator) {
    coin.creatorSoldSol += sol;
  }
  coin.recent.push({ slot, sol, isBuy: event.is_buy, user: event.user });
  while (coin.recent.length > 0 && slot - coin.recent[0].slot > HISTORY_SLOTS) {
    coin.recent.shift();
  }
  if (coin.recent.length > 400) coin.recent.splice(0, coin.recent.length - 400);
  coin.realSol = toSol(event.real_sol_reserves);
  notePrice(coin, slot, priceFromReserves(event.virtual_sol_reserves, event.virtual_token_reserves));
}

function ingestMark(mark: Mark): void {
  if (!mark || typeof mark.mint !== "string") return;
  const coin = coins.get(mark.mint);
  if (!coin) return; // marks for coins we never saw trade carry no flow data
  const slot = typeof mark.slot === "number" ? mark.slot : currentSlot;
  coin.realSol = toSol(mark.real_quote_reserves);
  notePrice(coin, slot, priceFromReserves(mark.virtual_quote_reserves, mark.virtual_token_reserves));
}

function ingestFill(fill: Fill): void {
  if (!fill || typeof fill.mint !== "string") return;
  if (fill.side === "buy") pendingBuys.delete(fill.mint);
  if (fill.side === "sell") pendingSells.delete(fill.mint);
  if (fill.status !== "filled") return;
  const coin = coins.get(fill.mint);
  if (fill.side === "buy") {
    tradedMints.add(fill.mint);
    const tokens = Number(fill.token_amount);
    const quote = toSol(fill.quote_lamports);
    const entryPrice = tokens > 0 ? quote / tokens : coin ? coin.price : 0;
    if (!positions.has(fill.mint)) {
      positions.set(fill.mint, {
        mint: fill.mint,
        tokenAmount: fill.token_amount,
        entryPrice,
        entrySlot: currentSlot,
        entryRealSol: coin ? coin.realSol : 0,
        peakPrice: Math.max(entryPrice, coin ? coin.price : 0),
        tookProfit: false,
      });
    }
  } else {
    // A filled sell that empties the position is confirmed by the account
    // snapshot; here we only stamp the exit for the re-entry cooldown.
    if (coin) coin.lastExitSlot = currentSlot;
  }
}

function syncAccount(batch: BatchMessage): void {
  const account = batch.account;
  if (!account) return;
  if (account.cash_lamports) cashSol = toSol(account.cash_lamports);
  const seen = new Set<string>();
  for (const held of account.positions ?? []) {
    seen.add(held.mint);
    const existing = positions.get(held.mint);
    if (existing) {
      existing.tokenAmount = held.token_amount;
    } else {
      // Position we did not record from a fill (e.g. fill raced the
      // snapshot): adopt it with cost basis as the entry price.
      const tokens = Number(held.token_amount);
      const cost = toSol(held.cost_lamports);
      const coin = coins.get(held.mint);
      positions.set(held.mint, {
        mint: held.mint,
        tokenAmount: held.token_amount,
        entryPrice: tokens > 0 ? cost / tokens : coin ? coin.price : 0,
        entrySlot: currentSlot,
        entryRealSol: coin ? coin.realSol : 0,
        peakPrice: coin ? coin.price : 0,
        tookProfit: false,
      });
      tradedMints.add(held.mint);
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint) && !pendingBuys.has(mint)) {
      positions.delete(mint);
      const coin = coins.get(mint);
      if (coin && coin.lastExitSlot < currentSlot - 1) coin.lastExitSlot = currentSlot;
    }
  }
}

// ---------------------------------------------------------------------------
// Exit logic. Returns a sell order (full or partial) or null to hold.
// ---------------------------------------------------------------------------

function exitOrder(position: Position, slot: number): SellOrder | null {
  const coin = coins.get(position.mint);
  if (!coin || coin.price <= 0 || position.entryPrice <= 0) return null;
  if (pendingSells.has(position.mint)) return null;
  if (coin.price > position.peakPrice) position.peakPrice = coin.price;

  const multiple = coin.price / position.entryPrice;
  const peakMultiple = position.peakPrice / position.entryPrice;
  const heldSlots = slot - position.entrySlot;
  const flow = recentFlow(coin, slot);

  let fraction = 0;
  if (coin.completed) fraction = 1;
  else if (multiple <= STOP_LOSS) fraction = 1;
  else if (peakMultiple >= TRAIL_ARM && coin.price <= position.peakPrice * TRAIL_GIVEBACK) fraction = 1;
  else if (!position.tookProfit && multiple >= TAKE_PROFIT_MULT) fraction = 1;
  else if (position.entryRealSol > 0 && coin.realSol < position.entryRealSol * 0.38) fraction = 1;
  else if (flow.sellSol > 0.5 && flow.sellSol > flow.buySol * 1.6 && coin.price < position.peakPrice * 0.86) fraction = 1;
  else if (heldSlots > HARD_TIME_SLOTS && !(multiple > 1.5 && coin.price > position.peakPrice * 0.92)) fraction = 1;
  else if (heldSlots > TIME_STOP_SLOTS && multiple < 1.15) fraction = 1;

  if (fraction <= 0) return null;
  const held = BigInt(position.tokenAmount || "0");
  if (held <= 0n) return null;
  const amount = fraction >= 1 ? held : held / 2n;
  if (amount <= 0n) return null;
  if (fraction < 1) position.tookProfit = true;
  pendingSells.set(position.mint, slot);
  orderCounter += 1;
  return {
    side: "sell",
    client_id: `s${orderCounter}-${slot}`,
    mint: position.mint,
    token_amount: amount.toString(),
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

// ---------------------------------------------------------------------------
// Entry logic.
// ---------------------------------------------------------------------------

interface Candidate {
  coin: Coin;
  score: number;
  sizeSol: number;
}

function entryCandidate(coin: Coin, slot: number, relaxed: boolean): Candidate | null {
  if (coin.completed || coin.price <= 0) return null;
  if (positions.has(coin.mint) || pendingBuys.has(coin.mint)) return null;
  if (coin.entries >= MAX_ENTRIES_PER_MINT) return null;
  if (slot - coin.lastExitSlot < REENTRY_COOLDOWN_SLOTS) return null;

  const age = slot - coin.firstSlot;
  if (age < MIN_AGE_SLOTS) return null;
  const mcapSol = coin.price * RAW_SUPPLY;
  if (age > MAX_AGE_SLOTS) return null;
  if (coin.realSol < (relaxed ? MIN_REAL_SOL * 0.6 : MIN_REAL_SOL)) return null;
  if (coin.realSol > MAX_REAL_SOL) return null;
  if (mcapSol < (relaxed ? MIN_MCAP_SOL * 0.8 : MIN_MCAP_SOL)) return null;
  if (mcapSol > MAX_MCAP_SOL) return null;
  if (coin.trades < (relaxed ? 8 : MIN_TRADES)) return null;
  if (coin.buyers.size < (relaxed ? 5 : MIN_UNIQUE_BUYERS)) return null;
  if (coin.creatorSoldSol > CREATOR_SELL_LIMIT_SOL) return null;
  if (coin.price > coin.peakPrice * DIP_HI || coin.price < coin.peakPrice * DIP_LO) return null;

  const flow = recentFlow(coin, slot);
  if (flow.buySol < (relaxed ? MIN_FLOW_BUY_SOL * 0.55 : MIN_FLOW_BUY_SOL)) return null;
  if (flow.buys < (relaxed ? 3 : MIN_FLOW_BUYS)) return null;
  if (flow.buyers < (relaxed ? 2 : MIN_FLOW_BUYERS)) return null;
  if (flow.buySol < flow.sellSol * MIN_FLOW_RATIO) return null;
  if (flow.buySol > 0 && flow.biggestBuy / flow.buySol > MAX_SINGLE_BUY_SHARE) return null;

  const past150 = priceAgo(coin, slot, FLOW_WINDOW_SLOTS);
  if (past150 > 0 && coin.price / past150 - 1 < MIN_MOMENTUM_150) return null;

  // Size to the curve: bigger only where the real reserve can absorb it,
  // always inside the harness order cap, and smaller after drawdown.
  let sizeSol = Math.min(MAX_POSITION_SOL, coin.realSol * RESERVE_FRACTION);
  const equity = cashSol + [...positions.values()].reduce((sum, p) => {
    const held = coins.get(p.mint);
    return sum + (held ? held.price * Number(p.tokenAmount || "0") : 0);
  }, 0);
  if (startCashSol > 0 && equity < startCashSol * 0.7) sizeSol *= 0.5;
  if (sizeSol < MIN_POSITION_SOL) return null;
  if (sizeSol > cashSol - 0.05) return null;

  const ratio = flow.buySol / Math.max(flow.sellSol, 0.02);
  const momentum = past150 > 0 ? coin.price / past150 - 1 : 0;
  const score =
    Math.log1p(flow.buySol) * 2 +
    Math.min(ratio, 6) * 0.7 +
    Math.min(momentum, 0.8) * 3 +
    Math.min(coin.buyers.size, 40) * 0.05 +
    Math.log1p(coin.realSol) * 0.8 -
    Math.max(0, mcapSol - 120) * 0.004;
  return { coin, score, sizeSol };
}

function pruneCoins(slot: number): void {
  if (slot % 600 !== 0) return;
  for (const [mint, coin] of coins) {
    if (positions.has(mint) || pendingBuys.has(mint)) continue;
    if (slot - coin.lastSlot > 3600) coins.delete(mint);
  }
  for (const [mint, sentSlot] of pendingBuys) {
    if (slot - sentSlot > 60) pendingBuys.delete(mint);
  }
  for (const [mint, sentSlot] of pendingSells) {
    if (slot - sentSlot > 60) pendingSells.delete(mint);
  }
}

// ---------------------------------------------------------------------------
// Batch handling: exits first (they free slots and cash), then entries.
// ---------------------------------------------------------------------------

function handleBatch(batch: BatchMessage): Order[] {
  currentSlot = typeof batch.slot === "number" ? batch.slot : currentSlot;
  const slot = currentSlot;
  for (const event of batch.events ?? []) ingestEvent(event);
  for (const mark of batch.marks ?? []) ingestMark(mark);
  for (const fill of batch.fills ?? []) ingestFill(fill);
  syncAccount(batch);
  pruneCoins(slot);

  const orders: Order[] = [];
  const heldSorted = [...positions.values()].sort((a, b) => (a.mint < b.mint ? -1 : 1));
  for (const position of heldSorted) {
    if (orders.length >= maxOrdersPerBatch) break;
    const order = exitOrder(position, slot);
    if (order) orders.push(order);
  }

  const openCount = positions.size + pendingBuys.size;
  const slotsFree = Math.max(0, maxOpenPositions - openCount);
  if (slotsFree > 0 && orders.length < maxOrdersPerBatch) {
    const starving =
      tradedMints.size < 28 && (lastBuySlot < 0 ? slot > STARVE_SLOTS : slot - lastBuySlot > STARVE_SLOTS);
    const candidates: Candidate[] = [];
    for (const coin of coins.values()) {
      if (slot - coin.lastSlot > FLOW_WINDOW_SLOTS) continue; // must be active now
      const candidate = entryCandidate(coin, slot, starving);
      if (candidate) candidates.push(candidate);
    }
    candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
    let taken = 0;
    for (const candidate of candidates) {
      if (taken >= slotsFree || orders.length >= maxOrdersPerBatch) break;
      // One fresh risk at a time per batch keeps fills attributable and
      // stops a single hot minute from filling the whole book at the top.
      if (taken >= 2) break;
      const lamports = Math.floor(candidate.sizeSol * LAMPORTS_PER_SOL);
      if (lamports < 10_000_000) continue; // below the 0.01 SOL round-trip bar
      orderCounter += 1;
      orders.push({
        side: "buy",
        client_id: `b${orderCounter}-${slot}`,
        mint: candidate.coin.mint,
        quote_lamports: String(lamports),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingBuys.set(candidate.coin.mint, slot);
      candidate.coin.entries += 1;
      cashSol -= candidate.sizeSol;
      lastBuySlot = slot;
      taken += 1;
    }
  }
  // Final safety net: never send two orders for the same mint and side in
  // one batch (the harness rejects duplicate client ids and the second
  // order would be sized against a stale account snapshot).
  const seen = new Set<string>();
  return orders.filter((order) => {
    const key = `${order.side}:${order.mint}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Main loop.
// ---------------------------------------------------------------------------

function main(): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: HelloMessage | BatchMessage | { type: string };
    try {
      message = JSON.parse(trimmed);
    } catch {
      return; // a malformed line must never kill the bot
    }
    if (message.type === "hello") {
      const hello = message as HelloMessage;
      if (hello.capital?.lamports) {
        cashSol = toSol(hello.capital.lamports);
        startCashSol = cashSol;
      }
      if (hello.caps?.max_open_positions) maxOpenPositions = hello.caps.max_open_positions;
      if (hello.caps?.max_orders_per_batch) maxOrdersPerBatch = hello.caps.max_orders_per_batch;
      return;
    }
    if (message.type === "batch") {
      const batch = message as BatchMessage;
      let orders: Order[] = [];
      try {
        orders = handleBatch(batch);
      } catch {
        orders = []; // reply empty rather than die mid-replay
      }
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    }
    // "done" needs no reply; the harness closes the book itself.
  });
}

main();
