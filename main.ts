// Six-Hour Pump.fun Paper Trading Sprint — entrypoint (main.ts).
//
// Speaks agent-fun/replay/v2 on stdin/stdout, exactly as the harness
// expects: one JSON line in per hello / batch / done message, one reply
// line out per batch, echoing the batch seq. stdout carries replies only;
// diagnostics go to stderr.
//
// The trading logic lives in strategy.ts; this file owns the wire: it
// keeps the account, the positions, every curve's latest reserves and the
// orders still in flight current, validates the strategy's orders the way
// the harness would (bad mint, bad amount, bad slippage, duplicate
// client_id, more orders than the batch cap all fail loudly here, on this
// machine, instead of in grading), and writes exactly one reply per batch.
//
// Determinism: two executions must produce byte-identical action logs, so
// nothing here reads the clock, the environment, or an unseeded random.
// Iteration follows batch order and insertion order everywhere; the only
// seed is the hello message's own seed, which the strategy does not need
// because it takes no random decisions at all.

import { createStrategy, DEFAULT_PARAMS } from "./strategy.ts";
import type { BotStateView, CurveView, HoldingView } from "./strategy.ts";

const PROTOCOL = "agent-fun/replay/v2";
const BPS = 10_000;
const U64_MAX = 2n ** 64n - 1n;
const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;
const MAX_BOT_LINE_BYTES = 65_536;

class ProtocolError extends Error {}
class OrderError extends Error {}

interface CurveState extends CurveView {
  mint: string;
  created_slot: number | null;
  reserves_slot: number;
  trades: number;
}

interface PendingOrder {
  order: Record<string, string>;
  seq: number;
  decided_slot: number;
}

class State implements BotStateView {
  hello: any;
  seq = -1;
  slot = -1;
  account: any = { cash_lamports: "0", positions: [] };
  cash = 0;
  positions = new Map<string, HoldingView>();
  curves = new Map<string, CurveState>();
  pending = new Map<string, PendingOrder>();
  used = new Set<string>();
  nextId = 1;

  constructor(hello: any) {
    this.hello = hello;
    this.cash = Number(hello.capital.lamports);
    this.account = { cash_lamports: hello.capital.lamports, positions: [] };
  }

  clientId(): string {
    let id = "";
    do {
      id = `o${this.nextId}`;
      this.nextId += 1;
    } while (this.used.has(id));
    this.used.add(id);
    return id;
  }

  tx_fee_lamports(): number {
    const fees = this.hello.fees;
    return Number(fees.base_fee_lamports) + Number(fees.priority_fee_lamports);
  }

  max_buy_lamports(mint: string): number {
    const curve = this.curves.get(mint);
    if (curve === undefined || curve.complete) return 0;
    const realQuote = Number(curve.real_quote_reserves);
    return Math.floor((realQuote * this.hello.caps.max_order_bps_of_real_reserve) / BPS);
  }

  committed_position_count(): number {
    const mints = new Set(this.positions.keys());
    for (const p of this.pending.values()) {
      if (p.order.side === "buy") mints.add(p.order.mint);
    }
    return mints.size;
  }

  free_cash_lamports(): number {
    const tx = this.tx_fee_lamports();
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.order.side === "buy") free -= Number(p.order.quote_lamports);
    }
    return free;
  }

  applyBatch(batch: any): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.setAccount(batch.account);
    for (const m of batch.marks) {
      let curve = this.curves.get(m.mint);
      if (curve !== undefined && m.slot < curve.reserves_slot) continue;
      if (curve === undefined) curve = this.newCurve(m.mint, null, m.slot);
      curve.virtual_token_reserves = BigInt(m.virtual_token_reserves);
      curve.virtual_quote_reserves = BigInt(m.virtual_quote_reserves);
      curve.real_token_reserves = BigInt(m.real_token_reserves);
      curve.real_quote_reserves = BigInt(m.real_quote_reserves);
      curve.reserves_slot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        const curve = this.newCurve(e.mint, e.slot, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = 0n;
      } else if (e.event === "TradeEvent") {
        let curve = this.curves.get(e.mint);
        if (curve === undefined) curve = this.newCurve(e.mint, null, e.slot);
        curve.virtual_token_reserves = BigInt(e.virtual_token_reserves);
        curve.virtual_quote_reserves = BigInt(e.virtual_quote_reserves);
        curve.real_token_reserves = BigInt(e.real_token_reserves);
        curve.real_quote_reserves = BigInt(e.real_quote_reserves);
        curve.reserves_slot = e.slot;
        curve.trades += 1;
      } else {
        let curve = this.curves.get(e.mint);
        if (curve === undefined) curve = this.newCurve(e.mint, null, e.slot);
        curve.complete = true;
      }
    }
  }

  applyDone(done: any): void {
    this.seq = done.seq;
    this.setAccount(done.account);
  }

  newCurve(mint: string, createdSlot: number | null, slot: number): CurveState {
    const curve: CurveState = {
      mint,
      created_slot: createdSlot,
      virtual_token_reserves: 0n,
      virtual_quote_reserves: 0n,
      real_token_reserves: 0n,
      real_quote_reserves: 0n,
      reserves_slot: slot,
      trades: 0,
      complete: false,
    };
    this.curves.set(mint, curve);
    return curve;
  }

  setAccount(account: any): void {
    this.account = account;
    this.cash = Number(account.cash_lamports);
    this.positions = new Map();
    for (const p of account.positions) {
      if (Number(p.token_amount) > 0) {
        this.positions.set(p.mint, {
          token_amount: BigInt(p.token_amount),
          cost_lamports: BigInt(p.cost_lamports),
        });
      }
    }
  }

  toOrders(result: unknown): Record<string, string>[] {
    if (result === null || result === undefined) return [];
    if (!Array.isArray(result)) {
      throw new OrderError(`batch ${this.seq}: on_batch must return a list of orders`);
    }
    const cap = this.hello.caps.max_orders_per_batch;
    if (result.length > cap) {
      throw new OrderError(
        `batch ${this.seq}: ${result.length} orders, over max_orders_per_batch (${cap})`,
      );
    }
    const checked: Record<string, string>[] = [];
    const taken = new Set<string>();
    for (let i = 0; i < result.length; i++) {
      const o = result[i] as Record<string, unknown>;
      const where = `batch ${this.seq} order ${i}`;
      if (typeof o !== "object" || o === null) throw new OrderError(`${where}: expected an order`);
      const side = o.side;
      if (side !== "buy" && side !== "sell") {
        throw new OrderError(`${where}: side must be "buy" or "sell"`);
      }
      const allowed = side === "buy"
        ? ["side", "client_id", "mint", "quote_lamports", "max_slippage_bps"]
        : ["side", "client_id", "mint", "token_amount", "max_slippage_bps"];
      for (const k of Object.keys(o)) {
        if (!allowed.includes(k)) throw new OrderError(`${where}: unknown key ${k}`);
      }
      const mint = o.mint;
      if (typeof mint !== "string" || !PUBKEY_RE.test(mint)) {
        throw new OrderError(`${where}: mint must be a base58 address`);
      }
      const amountKey = side === "buy" ? "quote_lamports" : "token_amount";
      const amount = toU64(o[amountKey], `${where}: ${amountKey}`);
      const bps = o.max_slippage_bps;
      if (typeof bps !== "number" || !Number.isInteger(bps) || bps < 0 || bps > BPS) {
        throw new OrderError(`${where}: max_slippage_bps must be an int 0..10000`);
      }
      const cid = o.client_id;
      if (cid !== undefined && (typeof cid !== "string" || !CLIENT_ID_RE.test(cid))) {
        throw new OrderError(`${where}: bad client_id`);
      }
      if (cid !== undefined) {
        if (taken.has(cid as string) || this.used.has(cid as string)) {
          throw new OrderError(`${where}: duplicate client_id ${cid}`);
        }
        taken.add(cid as string);
      }
      const wire: Record<string, string> = {
        side: side as string,
        client_id: (cid as string | undefined) ?? "",
        mint: mint as string,
        [amountKey]: amount,
        max_slippage_bps: String(bps),
      };
      checked.push(wire);
    }
    for (const wire of checked) {
      if (wire.client_id === "") wire.client_id = this.clientId();
      else this.used.add(wire.client_id);
      taken.add(wire.client_id);
    }
    return checked;
  }

  recordOrders(orders: Record<string, string>[]): void {
    for (const order of orders) {
      this.used.add(order.client_id);
      this.pending.set(order.client_id, { order, seq: this.seq, decided_slot: this.slot });
    }
  }
}

function toU64(value: unknown, what: string): string {
  let n: bigint | null = null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) n = BigInt(value);
  else if (typeof value === "bigint" && value >= 0) n = value;
  else if (typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value)) n = BigInt(value);
  if (n === null || n > U64_MAX) throw new OrderError(`${what} must be a u64`);
  return n.toString();
}

async function main(): Promise<void> {
  const onBatch = createStrategy(DEFAULT_PARAMS);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const stdin = process.stdin;
  const stdout = process.stdout;
  let state: State | null = null;
  let batches = 0;
  let buffer = "";

  for await (const chunk of stdin) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (line.trim() === "") continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        throw new ProtocolError("input line is not JSON");
      }
      const kind = typeof msg === "object" && msg !== null ? msg.type : undefined;
      if (kind === "hello") {
        if (state !== null) throw new ProtocolError("a second hello");
        if (msg.protocol !== PROTOCOL) {
          throw new ProtocolError(`the harness speaks ${msg.protocol}; this bot speaks ${PROTOCOL}`);
        }
        state = new State(msg);
      } else if (kind === "batch") {
        if (state === null) throw new ProtocolError("a batch before hello");
        if (
          typeof msg.seq !== "number" ||
          typeof msg.slot !== "number" ||
          !Array.isArray(msg.events) ||
          !Array.isArray(msg.marks) ||
          !Array.isArray(msg.fills) ||
          typeof msg.account !== "object" ||
          !Array.isArray(msg.account.positions)
        ) {
          throw new ProtocolError(`malformed batch ${msg.seq}`);
        }
        state.applyBatch(msg);
        const orders = state.toOrders(onBatch(state as BotStateView, msg));
        const text = JSON.stringify({ type: "reply", seq: msg.seq, orders });
        if (encoder.encode(text).length > MAX_BOT_LINE_BYTES) {
          throw new OrderError(`batch ${msg.seq}: reply over ${MAX_BOT_LINE_BYTES} bytes`);
        }
        state.recordOrders(orders);
        stdout.write(text + "\n");
        batches += 1;
      } else if (kind === "done") {
        if (state === null) throw new ProtocolError("done before hello");
        state.applyDone(msg);
        console.error(`done after ${batches} batches; cash ${state.cash} lamports`);
        return;
      } else {
        throw new ProtocolError(`unknown message type ${JSON.stringify(kind)}`);
      }
    }
  }
  if (state === null) throw new ProtocolError("input ended before hello");
  throw new ProtocolError(`input ended before done (after ${batches} batches)`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
