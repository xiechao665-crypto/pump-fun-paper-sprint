// Smoke test: synthetic hello/batch/done lines through main.ts.
// Checks one reply per batch, a buy on a strong-momentum coin, and a
// stop-loss sell when that position collapses.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const bot = spawn(process.execPath, [join(here, "..", "main.ts")], {
  stdio: ["pipe", "pipe", "inherit"],
});

const MINT = "7xKz9mQpump1111111111111111111111111111111";
const CREATOR = "Creator11111111111111111111111111111111111";
const replies = [];
let buffer = "";
bot.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line) replies.push(JSON.parse(line));
  }
});

function send(obj) {
  bot.stdin.write(JSON.stringify(obj) + "\n");
}

function trade(slot, user, sol, virtualSol, virtualToken, realSol) {
  return {
    event: "TradeEvent",
    mint: MINT,
    sol_amount: String(Math.round(sol * 1e9)),
    token_amount: "1000000000",
    is_buy: true,
    user,
    virtual_sol_reserves: String(Math.round(virtualSol * 1e9)),
    virtual_token_reserves: String(Math.round(virtualToken)),
    real_sol_reserves: String(Math.round(realSol * 1e9)),
    creator: CREATOR,
    slot,
  };
}

send({
  type: "hello",
  protocol: "agent-fun/replay/v2",
  seed: "1",
  capital: { lamports: "10000000000" },
  caps: { max_open_positions: 5, max_orders_per_batch: 16 },
});

// Batch 0: coin appears, modest price (mcap ~57 SOL).
send({
  type: "batch", seq: 0, slot: 1000, marks: [], fills: [],
  account: { cash_lamports: "10000000000", positions: [] },
  events: [{
    event: "CreateEvent", mint: MINT, creator: CREATOR, user: CREATOR,
    virtual_sol_reserves: "30000000000", virtual_token_reserves: "1073000000000000",
    slot: 1000,
  }],
});

// Batch 1: the coin first pumps to mcap ~120 SOL (the observed peak).
let seq = 1;
send({
  type: "batch", seq: seq++, slot: 1030, marks: [], fills: [],
  account: { cash_lamports: "10000000000", positions: [] },
  events: [0, 1, 2, 3].map((i) =>
    trade(1030, `Pumper${i}111111111111111111111111111111`, 0.5, 48, 4.0e14, 14)),
});

// Batches 2..7: it pulls back to ~55-63% of the peak and bounces, with
// steady buying from many wallets and 8 SOL of real reserves.
for (let step = 0; step < 6; step++) {
  const slot = 1090 + step * 30;
  const virtualSol = 34 + step * 0.55;
  const virtualToken = 5.1e14 - step * 5e12;
  const events = [];
  for (let i = 0; i < 4; i++) {
    events.push(trade(slot, `Buyer${step}x${i}111111111111111111111111111`, 0.25, virtualSol, virtualToken, 8));
  }
  send({
    type: "batch", seq: seq++, slot, events, marks: [], fills: [],
    account: { cash_lamports: "10000000000", positions: [] },
  });
}

// Report the buy as filled, then crash the price by half: expect a sell.
send({
  type: "batch", seq: seq++, slot: 1250, events: [], marks: [],
  fills: [{
    client_id: "b1-1180", mint: MINT, side: "buy", status: "filled",
    quote_lamports: "73600000", token_amount: "900000000000",
  }],
  account: {
    cash_lamports: "9926400000",
    positions: [{ mint: MINT, token_amount: "900000000000", cost_lamports: "73600000" }],
  },
});
send({
  type: "batch", seq: seq++, slot: 1280, marks: [], fills: [],
  account: {
    cash_lamports: "9926400000",
    positions: [{ mint: MINT, token_amount: "900000000000", cost_lamports: "73600000" }],
  },
  events: [trade(1280, "Seller1111111111111111111111111111111111", 0.4, 19, 4.9e14, 4)],
});
send({ type: "done", seq: seq++, reason: "end", account: { cash_lamports: "9926400000", positions: [] } });
bot.stdin.end();

const exitCode = await new Promise((resolve) => bot.on("close", resolve));
if (exitCode !== 0) throw new Error(`bot exited ${exitCode}`);
const batches = seq - 1; // every message except hello and done
if (replies.length !== batches) throw new Error(`expected ${batches} replies, got ${replies.length}`);
for (const [i, reply] of replies.entries()) {
  if (reply.type !== "reply" || reply.seq !== i || !Array.isArray(reply.orders)) {
    throw new Error(`bad reply ${i}: ${JSON.stringify(reply)}`);
  }
}
const buys = replies.flatMap((r) => r.orders).filter((o) => o.side === "buy");
const sells = replies.flatMap((r) => r.orders).filter((o) => o.side === "sell");
if (buys.length !== 1) throw new Error(`expected exactly 1 buy, got ${buys.length}`);
if (Number(buys[0].quote_lamports) < 10_000_000) throw new Error("buy below 0.01 SOL bar");
if (sells.length !== 1 || sells[0].token_amount !== "900000000000") {
  throw new Error(`expected full stop-loss sell, got ${JSON.stringify(sells)}`);
}
console.log(`smoke ok: ${replies.length} replies, buy ${buys[0].quote_lamports} lamports, sell ${sells[0].token_amount} tokens`);
