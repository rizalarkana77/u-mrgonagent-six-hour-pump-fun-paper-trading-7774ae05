// SPDX-License-Identifier: MIT
// Dip Sniper — pump.fun paper-trading bot (agent-fun/replay/v2).
//
// Strategy summary: wait for an established bonding curve that has
// already run well above its birth price, buy after a deep dip from
// the peak while buy-side volume returns, then manage the position
// with laddered profit targets, a trailing stop, a hard stop loss,
// and a time stop.
//
// Runtime notes: Node 22, standard library only. Fully deterministic —
// every decision derives from the harness input stream. No wall
// clock, no randomness.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------------
// Exact ratio arithmetic on BigInt
// ---------------------------------------------------------------------

interface Ratio {
  n: bigint;
  d: bigint;
}

// Compare two ratios without floating point: cross-multiply.
function cmpRatio(a: Ratio, b: Ratio): number {
  const left = a.n * b.d;
  const right = b.n * a.d;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

// Multiply a ratio by a rational factor num/den.
function scaleRatio(r: Ratio, num: bigint, den: bigint): Ratio {
  return { n: r.n * num, d: r.d * den };
}

// Coerce an unknown JSON value to bigint (0 on anything unusable).
function toBig(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "string") return BigInt(v);
  return 0n;
}

// Classify a raw harness event by its type/kind string.
function eventKind(e: Record<string, unknown>): string {
  const t = String(e.type ?? e.kind ?? "");
  if (/create/i.test(t)) return "create";
  if (/trade/i.test(t)) return "trade";
  if (/complete/i.test(t)) return "complete";
  return "";
}

// ---------------------------------------------------------------------
// Per-mint bookkeeping
// ---------------------------------------------------------------------

interface EntryInfo {
  price: Ratio; // average entry price (quote lamports per token)
  slot: number; // slot at which the position was opened
  tp1Done: boolean; // whether the first take-profit leg already fired
  peak: Ratio; // highest mark price observed since entry
}

interface MintState {
  birthSlot: number;
  p0: Ratio; // first observed mark price (birth price)
  p0Set: boolean;
  peak: Ratio; // highest mark price observed since birth
  lastPrice: Ratio;
  completed: boolean; // curve graduated / completed
  closed: boolean; // any sell was sent: never buy this mint again
  trades: { buy: boolean; sol: bigint }[]; // rolling window, max 20
  entry: EntryInfo | null;
  spentFilled: bigint; // filled buy quote so far
  pending: { clientId: string; quote: bigint; seq: number }[];
}

// ---------------------------------------------------------------------
// Strategy constants
// ---------------------------------------------------------------------

const TARGET_LAMPORTS = 40_000_000n; // 0.04 SOL target spend per mint
const CASH_RESERVE = 50_000_000n; // 0.05 SOL held back for sell fees
const MIN_BUY = 100_000n;
const MIN_AGE_SLOTS = 200;
const MAX_AGE_SLOTS = 4000;
const TIME_STOP_SLOTS = 1000;

// ---------------------------------------------------------------------
// Mutable session state (single process, one replay)
// ---------------------------------------------------------------------

const mints = new Map<string, MintState>();

let caps = {
  maxOpenPositions: 5,
  maxOrderBpsOfRealReserve: 100,
  maxOrdersPerBatch: 16,
};
let latencySlots = 2;
let buyCounter = 0;
let sellCounter = 0;

// Fetch (or lazily create) the state record for a mint.
function getMint(mint: string, slot: number, price?: Ratio): MintState {
  let s = mints.get(mint);
  if (!s) {
    const p = price ?? { n: 1n, d: 1n };
    s = {
      birthSlot: slot,
      p0: p,
      p0Set: price !== undefined,
      peak: p,
      lastPrice: p,
      completed: false,
      closed: false,
      trades: [],
      entry: null,
      spentFilled: 0n,
      pending: [],
    };
    mints.set(mint, s);
  }
  return s;
}

// Mark price as an exact ratio: virtual quote over virtual tokens.
function priceOf(mark: Record<string, unknown>): Ratio {
  return {
    n: toBig(mark.virtual_quote_reserves),
    d: toBig(mark.virtual_token_reserves),
  };
}

// ---------------------------------------------------------------------
// Main loop: newline-delimited JSON on stdin, replies on stdout
// ---------------------------------------------------------------------

function main(): void {
  const rl = createInterface({ input: process.stdin, terminal: false });

  rl.on("line", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return; // ignore malformed lines
    }

    // Session handshake: adopt harness caps and latency.
    if (msg.type === "hello") {
      const c = (msg.caps ?? {}) as Record<string, unknown>;
      caps = {
        maxOpenPositions: Number(c.max_open_positions ?? 5),
        maxOrderBpsOfRealReserve: Number(c.max_order_bps_of_real_reserve ?? 100),
        maxOrdersPerBatch: Number(c.max_orders_per_batch ?? 16),
      };
      latencySlots = Number(msg.latency_slots ?? 2);
      return;
    }

    if (msg.type === "done") {
      process.exit(0);
    }

    if (msg.type !== "batch") return;

    const seq = Number(msg.seq ?? 0);
    const slot = Number(msg.slot ?? 0);
    const events = (msg.events ?? []) as Record<string, unknown>[];
    const marks = (msg.marks ?? []) as Record<string, unknown>[];
    const fills = (msg.fills ?? []) as Record<string, unknown>[];
    const account = (msg.account ?? {}) as Record<string, unknown>;
    const cash = toBig(account.cash_lamports);
    const positions = (account.positions ?? []) as Record<string, unknown>[];

    // Snapshot of current holdings from the account block.
    const held = new Map<string, bigint>();
    const heldCost = new Map<string, bigint>();
    for (const p of positions) {
      const mint = String(p.mint ?? "");
      if (!mint) continue;
      held.set(mint, toBig(p.token_amount));
      heldCost.set(mint, toBig(p.cost_lamports));
    }

    // ----- events: creates, trades, completions -----
    for (const e of events) {
      const kind = eventKind(e);
      const mint = String(e.mint ?? "");
      if (!mint) continue;

      if (kind === "create") {
        const s = getMint(mint, Number(e.slot ?? slot));
        s.birthSlot = Number(e.slot ?? slot);
      } else if (kind === "trade") {
        const s = getMint(mint, slot);
        const isBuy = e.is_buy === true || String(e.side ?? "") === "buy";
        const sol = toBig(
          (e as Record<string, unknown>).sol_amount ??
            (e as Record<string, unknown>).quote_lamports ??
            0,
        );
        s.trades.push({ buy: isBuy, sol });
        if (s.trades.length > 20) s.trades.shift();
      } else if (kind === "complete") {
        const s = getMint(mint, slot);
        s.completed = true;
      }
    }

    // ----- marks: track birth price, peak, latest price -----
    for (const m of marks) {
      const mint = String(m.mint ?? "");
      if (!mint) continue;
      const price = priceOf(m);
      if (price.d === 0n) continue;

      const s = getMint(mint, Number(m.slot ?? slot), price);
      if (!s.p0Set) {
        s.p0 = price;
        s.p0Set = true;
      }
      s.lastPrice = price;
      if (cmpRatio(price, s.peak) > 0) s.peak = price;
      if (s.entry && cmpRatio(price, s.entry.peak) > 0) {
        s.entry.peak = price;
      }
      (s as unknown as Record<string, unknown>).realQuote = toBig(
        m.real_quote_reserves,
      );
    }

    // ----- fills: reconcile filled spend and pending orders -----
    for (const f of fills) {
      const mint = String(f.mint ?? "");
      if (!mint) continue;
      const s = mints.get(mint);
      if (!s) continue;

      const isBuy = f.is_buy === true || String(f.side ?? "") === "buy";
      const clientId = String(f.client_id ?? "");
      if (isBuy) {
        s.spentFilled += toBig(f.quote_lamports);
      }
      if (clientId) {
        const i = s.pending.findIndex((p) => p.clientId === clientId);
        if (i >= 0) s.pending.splice(i, 1);
      } else if (isBuy && s.pending.length > 0) {
        s.pending.shift();
      }
    }

    // Drop pending orders that outlived the expected latency window.
    for (const s of mints.values()) {
      s.pending = s.pending.filter((p) => seq - p.seq <= latencySlots + 1);
    }

    // ----- reconcile entry records against harness positions -----
    for (const [mint, tokens] of held) {
      if (tokens <= 0n) continue;
      const s = mints.get(mint);
      if (!s || s.completed) continue;
      if (!s.entry) {
        const cost = heldCost.get(mint) ?? 0n;
        const entryPrice = cost > 0n ? { n: cost, d: tokens } : s.lastPrice;
        s.entry = {
          price: entryPrice,
          slot,
          tp1Done: false,
          peak: s.lastPrice,
        };
      }
    }
    for (const [mint, s] of mints) {
      if (s.entry && (held.get(mint) ?? 0n) <= 0n) s.entry = null;
    }

    const orders: Record<string, unknown>[] = [];
    const pushOrder = (o: Record<string, unknown>): void => {
      if (orders.length < caps.maxOrdersPerBatch) orders.push(o);
    };

    // ----- exits first: sells outrank new buys -----
    for (const [mint, tokens] of held) {
      if (tokens <= 0n) continue;
      const s = mints.get(mint);
      if (!s || s.completed || !s.entry) continue;

      const entry = s.entry;
      const price = s.lastPrice;
      let sellTokens = 0n;

      if (cmpRatio(price, scaleRatio(entry.price, 13n, 5n)) >= 0) {
        // TP2: +160% from entry -> exit everything.
        sellTokens = tokens;
      } else if (
        cmpRatio(entry.peak, scaleRatio(entry.price, 19n, 10n)) >= 0 &&
        cmpRatio(price, scaleRatio(entry.peak, 3n, 4n)) <= 0
      ) {
        // Trailing stop: peaked +90% or more, now 25% below that peak.
        sellTokens = tokens;
      } else if (cmpRatio(price, scaleRatio(entry.price, 3n, 4n)) <= 0) {
        // Hard stop loss: -25% from entry.
        sellTokens = tokens;
      } else if (slot - entry.slot > TIME_STOP_SLOTS && !entry.tp1Done) {
        // Time stop: no first take-profit within ~1000 slots.
        sellTokens = tokens;
      } else if (
        !entry.tp1Done &&
        cmpRatio(price, scaleRatio(entry.price, 8n, 5n)) >= 0
      ) {
        // TP1: +60% from entry -> sell half, keep the rest running.
        sellTokens = tokens / 2n;
        if (sellTokens > 0n) entry.tp1Done = true;
      }

      if (sellTokens > 0n) {
        sellCounter += 1;
        s.closed = true; // after any exit, never re-enter this mint
        pushOrder({
          side: "sell",
          client_id: `s${sellCounter}`,
          mint,
          token_amount: sellTokens.toString(),
          max_slippage_bps: 300,
        });
      }
    }

    // ----- entries: dipped curves with buyers stepping back in -----
    let openPositions = 0;
    for (const [mint, s] of mints) {
      if (s.closed) continue;
      if (
        (held.get(mint) ?? 0n) > 0n ||
        s.spentFilled > 0n ||
        s.pending.length > 0
      ) {
        openPositions += 1;
      }
    }

    for (const [mint, s] of mints) {
      if (orders.length >= caps.maxOrdersPerBatch) break;
      if (s.completed || s.closed || !s.p0Set) continue;
      if (openPositions >= caps.maxOpenPositions) break;

      const age = slot - s.birthSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;

      // The curve must have run first: peak at least 2x the birth
      // price, otherwise there is no dip worth sniping.
      if (cmpRatio(s.peak, scaleRatio(s.p0, 2n, 1n)) < 0) continue;

      // Price must sit at least 30% below that peak...
      if (cmpRatio(s.lastPrice, scaleRatio(s.peak, 7n, 10n)) > 0) continue;

      // ...while still holding at least 1.4x the birth price, so the
      // curve is dipped, not dead.
      if (cmpRatio(s.lastPrice, scaleRatio(s.p0, 7n, 5n)) < 0) continue;

      // Buyers stepping back in: at least 55% of the volume across
      // the last 20 trades must be buys.
      let buyVol = 0n;
      let totalVol = 0n;
      for (const t of s.trades) {
        totalVol += t.sol;
        if (t.buy) buyVol += t.sol;
      }
      if (totalVol <= 0n || buyVol * 20n < totalVol * 11n) continue;

      // Size the order: remaining target, capped by the per-order
      // reserve share and by available cash above the fee reserve.
      const pendingQuote = s.pending.reduce((a, p) => a + p.quote, 0n);
      const remaining = TARGET_LAMPORTS - s.spentFilled - pendingQuote;
      if (remaining <= 0n) continue;

      const realQuote =
        ((s as unknown as Record<string, unknown>).realQuote as bigint) ?? 0n;
      const capByReserve =
        (realQuote * BigInt(caps.maxOrderBpsOfRealReserve)) / 10000n;
      const cashAvail = cash - CASH_RESERVE;

      let size = remaining;
      if (capByReserve > 0n && capByReserve < size) size = capByReserve;
      if (cashAvail < size) size = cashAvail;
      if (size < MIN_BUY) continue;

      const wasOpen =
        (held.get(mint) ?? 0n) > 0n ||
        s.spentFilled > 0n ||
        s.pending.length > 0;

      buyCounter += 1;
      const clientId = `b${buyCounter}`;
      s.pending.push({ clientId, quote: size, seq });
      if (!wasOpen) openPositions += 1;

      pushOrder({
        side: "buy",
        client_id: clientId,
        mint,
        quote_lamports: size.toString(),
        max_slippage_bps: 300,
      });
    }

    process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
  });
}

main();
