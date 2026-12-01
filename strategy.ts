// Six-Hour Pump.fun Paper Trading Sprint — strategy.
//
// A two-tier launch bot for the agent-fun/replay/v2 harness (program/v1, no
// network, deterministic: a pure function of the hello message and the batch
// stream — no clock, no randomness, no environment reads).
//
// Tier 1 — breadth: every fresh coin that shows real early demand gets a
// small 0.03 SOL stake. This is what clears the guardrail (a round trip of
// at least 0.01 SOL on each of at least 20 coins) with tiny fee drag.
// Tier 2 — concentration: the rare coin whose tape shows strong, broad
// buying (several distinct buyers, net inflow, price running up and holding
// near its window high) gets a 0.15 SOL stake and is pyramided while it
// keeps rising. One runner pays for dozens of small losers.
//
// Exits are mechanical: take half at +20%, trail the rest once it is +20%
// (sell all on a 10% fall from the high), stop out at -12%, exit at once on
// a creator sell or a single large dump, and never hold longer than 600
// slots. Positions are small and short-lived, so maximum drawdown stays
// far under the 50% guardrail.
//
// The strategy only reads the state the harness hands it on each batch:
// the hello caps and fees, the curves' latest reserves, the account's cash
// and positions, and the batch's events, marks and fills. It keeps its own
// per-coin tape from the TradeEvents it has seen. All iteration follows
// batch order and insertion order, so two executions produce byte-identical
// orders.

export type Pubkey = string;

export interface Params {
  /** Youngest/oldest age (slots since create) at which a first buy may be decided. */
  minAgeSlots: number;
  maxAgeSlots: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot, at most (SOL). */
  maxDevBuySol: number;
  /** Trades and distinct non-creator buyers seen before entry. */
  minTrades: number;
  minBuyers: number;
  maxBuyers: number;
  /** Net SOL bought by others minus sold by others, at least (SOL). */
  minNetFlowSol: number;
  /** Price run-up vs the create price, in bps (200 = +2%). */
  minRunupBps: number;
  maxRunupBps: number;
  /** Price must sit at least this close (bps) to its window high. */
  minNearHighBps: number;
  /** Tier-1 stake per coin (lamports). */
  baseStakeLamports: bigint;
  /** Tier-2 stake: needs strong flow, many buyers and a bigger run-up. */
  strongStakeLamports: bigint;
  strongNetFlowSol: number;
  strongBuyers: number;
  strongRunupBps: number;
  /** Pyramid adds after the first buy. */
  maxAdds: number;
  addLamports: bigint;
  addStepBps: number;
  addDelaySlots: number;
  /** Take half at +20%; trail once +30% (sell all on a 15% fall from high). */
  tpBps: number;
  trailArmBps: number;
  trailBps: number;
  /** Stop out at -12% from the entry price. */
  slBps: number;
  /** Never hold longer than this many slots. */
  maxHoldSlots: number;
  /** Exit at once when the creator sells, or a single sell of this size lands. */
  exitOnDevSell: boolean;
  bigSellSol: number;
  /** Slippage allowed on buys / sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Last-resort guardrail pacing: after this many elapsed slots, if fewer
      than probeMinCoins coins have been traded, open tiny 0.01 SOL probe
      round trips on any fresh coin so the 20-coin bar is still met. */
  probeAfterSlots: number;
  probeMinCoins: number;
  probeStakeLamports: bigint;
}

export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 0,
  maxAgeSlots: 120,
  minRealSol: 0.3,
  maxRealSol: 30,
  maxDevBuySol: 2.5,
  minTrades: 4,
  minBuyers: 3,
  maxBuyers: 12,
  minNetFlowSol: 0.2,
  minRunupBps: 200,
  maxRunupBps: 15000,
  minNearHighBps: 9000,
  baseStakeLamports: 30_000_000n,
  strongStakeLamports: 150_000_000n,
  strongNetFlowSol: 2,
  strongBuyers: 6,
  strongRunupBps: 1000,
  maxAdds: 2,
  addLamports: 75_000_000n,
  addStepBps: 500,
  addDelaySlots: 10,
  tpBps: 2000,
  trailArmBps: 2000,
  trailBps: 1000,
  slBps: 1200,
  maxHoldSlots: 600,
  exitOnDevSell: true,
  bigSellSol: 2,
  buySlippageBps: 1500,
  sellSlippageBps: 10000,
  probeAfterSlots: 80000,
  probeMinCoins: 20,
  probeStakeLamports: 10_000_000n,
};

const LAMPORTS = 1_000_000_000;
const BPS = 10_000;

// The state shape the strategy reads. It matches the harness BotState
// (curves, positions, cash, hello, pending) structurally, so the same
// strategy runs under the real harness and under the kit's local sim.
export interface CurveView {
  mint: Pubkey;
  virtual_token_reserves: bigint | string | number;
  virtual_quote_reserves: bigint | string | number;
  real_token_reserves: bigint | string | number;
  real_quote_reserves: bigint | string | number;
  complete: boolean;
}

export interface HoldingView {
  token_amount: bigint | string | number;
  cost_lamports: bigint | string | number;
}

export interface BotStateView {
  hello: any;
  slot: number;
  cash: number;
  positions: Map<Pubkey, HoldingView> | Record<string, HoldingView>;
  curves: Map<Pubkey, CurveView> | Record<string, CurveView>;
  pending: Map<string, { order: any }> | Record<string, { order: any }>;
  max_buy_lamports(mint: Pubkey): number;
  committed_position_count(): number;
  free_cash_lamports(): number;
  tx_fee_lamports(): number;
}

export interface BatchView {
  slot: number;
  events: any[];
}

export interface OrderInput {
  side: "buy" | "sell";
  mint: Pubkey;
  quote_lamports?: bigint | string | number;
  token_amount?: bigint | string | number;
  max_slippage_bps: number;
}

interface Trade {
  slot: number;
  price: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  createPrice: number;
  devBuySol: number;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  boughtSol: number;
  soldSol: number;
  bigSellSol: number;
  lastPrice: number;
  highPrice: number;
  tape: Trade[];
  decided: boolean;
  probe: boolean;
}

interface Held {
  mint: Pubkey;
  entryPrice: number;
  entrySlot: number;
  highPrice: number;
  adds: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  tookProfit: boolean;
  trailing: boolean;
  probe: boolean;
}

function toNum(v: bigint | string | number): number {
  return typeof v === "bigint" ? Number(v) : Number(v);
}

function priceOf(curve: CurveView): number {
  const vq = toNum(curve.virtual_quote_reserves);
  const vt = toNum(curve.virtual_token_reserves);
  if (vt <= 0) return 0;
  return vq / vt;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const tradedCoins = new Set<Pubkey>();
  let firstSlot = -1;
  let lastSlot = -1;

  const coinOf = (mint: Pubkey, slot: number): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createSlot: slot,
        creator: "",
        createPrice: 0,
        devBuySol: 0,
        devSold: false,
        trades: 0,
        buyers: new Set(),
        boughtSol: 0,
        soldSol: 0,
        bigSellSol: 0,
        lastPrice: 0,
        highPrice: 0,
        tape: [],
        decided: false,
        probe: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  const positionsOf = (state: BotStateView): Map<Pubkey, HoldingView> => {
    if (state.positions instanceof Map) return state.positions;
    return new Map(Object.entries(state.positions));
  };

  const pendingBuyMints = (state: BotStateView): Set<Pubkey> => {
    const out = new Set<Pubkey>();
    const pending = state.pending instanceof Map
      ? [...state.pending.values()]
      : Object.values(state.pending);
    for (const po of pending) {
      if (po.order && po.order.side === "buy") out.add(po.order.mint);
    }
    return out;
  };

  const pendingSellMints = (state: BotStateView): Set<Pubkey> => {
    const out = new Set<Pubkey>();
    const pending = state.pending instanceof Map
      ? [...state.pending.values()]
      : Object.values(state.pending);
    for (const po of pending) {
      if (po.order && po.order.side === "sell") out.add(po.order.mint);
    }
    return out;
  };

  return function onBatch(state: BotStateView, batch: BatchView): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    lastSlot = slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.tx_fee_lamports();
    let freeCash = state.free_cash_lamports();
    let openSlots = caps.max_open_positions - state.committed_position_count();
    const positions = positionsOf(state);
    const pendingBuys = pendingBuyMints(state);
    const pendingSells = pendingSellMints(state);

    // Fold this batch's events into the per-coin tapes first, so entry and
    // exit decisions both see the latest trades.
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        const c = coinOf(e.mint, e.slot);
        c.creator = e.creator;
        c.createSlot = e.slot;
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        c.createPrice = vt > 0 ? vq / vt : 0;
        c.lastPrice = c.createPrice;
        c.highPrice = c.createPrice;
      } else if (e.event === "TradeEvent") {
        const c = coinOf(e.mint, e.slot);
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        const price = vt > 0 ? vq / vt : 0;
        const sol = Number(e.sol_amount) / LAMPORTS;
        const isBuy = e.is_buy === true;
        c.trades += 1;
        c.lastPrice = price;
        if (price > c.highPrice) c.highPrice = price;
        if (isBuy) {
          c.boughtSol += sol;
          if (e.user !== c.creator) c.buyers.add(e.user);
          else c.devBuySol += sol;
        } else {
          c.soldSol += sol;
          if (e.user === c.creator) c.devSold = true;
          if (sol > c.bigSellSol) c.bigSellSol = sol;
        }
        c.tape.push({ slot: e.slot, price, sol, isBuy, user: e.user });
        if (c.tape.length > 400) c.tape.splice(0, c.tape.length - 400);
      } else if (e.event === "CompleteEvent") {
        const c = coins.get(e.mint);
        if (c !== undefined) c.highPrice = Math.max(c.highPrice, c.lastPrice);
      }
    }

    // --- Exits: walk held positions in insertion order (deterministic). ---
    for (const [mint, h] of [...held.entries()]) {
      const holding = positions.get(mint);
      const curve = state.curves instanceof Map
        ? state.curves.get(mint)
        : (state.curves as Record<string, CurveView>)[mint];
      const tokens = holding ? toNum(holding.token_amount) : 0;
      if (tokens <= 0) {
        // No tokens yet can mean the buy fill is still in flight (latency
        // is 2 slots): only forget the position when nothing is pending
        // for it, otherwise the position would be orphaned and never
        // exited while still counting against the open-position cap.
        if (pendingBuys.has(mint) || pendingSells.has(mint)) continue;
        held.delete(mint);
        continue;
      }
      if (pendingSells.has(mint)) continue; // a sell is already in flight
      if (!curve || curve.complete) {
        held.delete(mint);
        continue;
      }
      const price = priceOf(curve);
      if (price <= 0) continue;
      if (price > h.highPrice) h.highPrice = price;
      const coin = coins.get(mint);
      const age = slot - h.entrySlot;
      const gainBps = Math.floor(((price / h.entryPrice) - 1) * BPS);
      let sellTokens = 0;
      let why = "";
      if (h.probe) {
        // A probe round trip exists only to clear the 20-coin bar: sell
        // everything the moment the buy has landed.
        sellTokens = tokens;
        why = "probe-close";
      } else if (gainBps >= p.tpBps && !h.tookProfit && !h.probe) {
        sellTokens = Math.floor(tokens / 2);
        h.tookProfit = true;
        why = "take-profit-half";
      } else if (gainBps >= p.trailArmBps) {
        h.trailing = true;
      }
      if (sellTokens === 0 && h.trailing) {
        const dropBps = Math.floor((1 - price / h.highPrice) * BPS);
        if (dropBps >= p.trailBps) {
          sellTokens = tokens;
          why = "trailing-stop";
        }
      }
      if (sellTokens === 0 && gainBps <= -p.slBps) {
        sellTokens = tokens;
        why = "stop-loss";
      }
      if (sellTokens === 0 && age >= p.maxHoldSlots) {
        sellTokens = tokens;
        why = "max-hold";
      }
      if (sellTokens === 0 && coin !== undefined) {
        if (p.exitOnDevSell && coin.devSold) {
          sellTokens = tokens;
          why = "creator-sold";
        } else if (coin.bigSellSol >= p.bigSellSol) {
          sellTokens = tokens;
          why = "big-sell";
        }
      }
      if (sellTokens > 0) {
        if (orders.length >= caps.max_orders_per_batch) break;
        orders.push({
          side: "sell",
          mint,
          token_amount: sellTokens,
          max_slippage_bps: p.sellSlippageBps,
        });
        if (sellTokens >= tokens) held.delete(mint);
        else if (why === "take-profit-half") held.set(mint, h);
      }
    }

    // --- Pyramid adds: only into strength, on a later batch, while the
    // tape still shows net buying. ---
    for (const [mint, h] of [...held.entries()]) {
      if (h.probe || h.adds >= p.maxAdds) continue;
      if (pendingBuys.has(mint) || pendingSells.has(mint)) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      if (slot - h.lastBuySlot < p.addDelaySlots) continue;
      const curve = state.curves instanceof Map
        ? state.curves.get(mint)
        : (state.curves as Record<string, CurveView>)[mint];
      if (!curve || curve.complete) continue;
      const price = priceOf(curve);
      if (price <= 0) continue;
      const stepBps = Math.floor(((price / h.lastBuyPrice) - 1) * BPS);
      if (stepBps < p.addStepBps) continue;
      const coin = coins.get(mint);
      if (coin === undefined) continue;
      const netFlow = coin.boughtSol - coin.soldSol;
      if (netFlow < p.minNetFlowSol) continue;
      const cap = state.max_buy_lamports(mint);
      const amount = Math.min(Number(p.addLamports), cap);
      if (amount < 5_000_000 || freeCash < amount + txFee) continue;
      orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      freeCash -= amount + txFee;
      h.adds += 1;
      h.lastBuySlot = slot;
      h.lastBuyPrice = price;
    }

    // --- Entries: fresh coins, in batch event order. ---
    const elapsed = firstSlot < 0 ? 0 : slot - firstSlot;
    const pacingProbe = elapsed >= p.probeAfterSlots && tradedCoins.size < p.probeMinCoins;
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (openSlots <= 0) break;
      const mint: Pubkey = e.mint;
      if (mint === undefined) continue;
      if (held.has(mint) || pendingBuys.has(mint)) continue;
      const coin = coins.get(mint);
      if (coin === undefined || coin.decided) continue;
      const curve = state.curves instanceof Map
        ? state.curves.get(mint)
        : (state.curves as Record<string, CurveView>)[mint];
      if (!curve || curve.complete) {
        coin.decided = true;
        continue;
      }
      const age = slot - coin.createSlot;
      if (age < p.minAgeSlots || age > p.maxAgeSlots) {
        if (age > p.maxAgeSlots) coin.decided = true;
        continue;
      }
      const realSol = toNum(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
      if (coin.devBuySol > p.maxDevBuySol || coin.devSold) continue;
      if (coin.trades < p.minTrades || coin.buyers.size < p.minBuyers) continue;
      if (coin.buyers.size > p.maxBuyers) {
        coin.decided = true;
        continue;
      }
      const netFlow = coin.boughtSol - coin.soldSol;
      if (netFlow < p.minNetFlowSol) continue;
      const price = priceOf(curve);
      if (price <= 0 || coin.createPrice <= 0) continue;
      const runupBps = Math.floor(((price / coin.createPrice) - 1) * BPS);
      if (runupBps < p.minRunupBps || runupBps > p.maxRunupBps) continue;
      const nearHighBps = coin.highPrice > 0
        ? Math.floor((price / coin.highPrice) * BPS)
        : BPS;
      if (nearHighBps < p.minNearHighBps) continue;
      if (coin.bigSellSol >= p.bigSellSol) {
        coin.decided = true;
        continue;
      }
      const strong = netFlow >= p.strongNetFlowSol
        && coin.buyers.size >= p.strongBuyers
        && runupBps >= p.strongRunupBps;
      const stake = strong ? p.strongStakeLamports : p.baseStakeLamports;
      const cap = state.max_buy_lamports(mint);
      const amount = Math.min(Number(stake), cap);
      if (amount < 5_000_000 || freeCash < amount + txFee) continue;
      orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      freeCash -= amount + txFee;
      openSlots -= 1;
      coin.decided = true;
      tradedCoins.add(mint);
      held.set(mint, {
        mint,
        entryPrice: price,
        entrySlot: slot,
        highPrice: price,
        adds: 0,
        lastBuySlot: slot,
        lastBuyPrice: price,
        tookProfit: false,
        trailing: false,
        probe: false,
      });
    }

    // --- Pacing probes: only late in the window, only while the 20-coin
    // bar is still unmet. A 0.01 SOL buy, sold as soon as it lands. ---
    if (pacingProbe) {
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (openSlots <= 0) break;
        if (e.event !== "CreateEvent") continue;
        const mint: Pubkey = e.mint;
        const coin = coins.get(mint);
        if (coin === undefined || coin.decided || held.has(mint) || pendingBuys.has(mint)) continue;
        const curve = state.curves instanceof Map
          ? state.curves.get(mint)
          : (state.curves as Record<string, CurveView>)[mint];
        if (!curve || curve.complete) continue;
        const cap = state.max_buy_lamports(mint);
        const amount = Math.min(Number(p.probeStakeLamports), cap);
        if (amount < 10_000_000 || freeCash < amount + txFee) continue;
        const price = priceOf(curve);
        orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        freeCash -= amount + txFee;
        openSlots -= 1;
        coin.decided = true;
        coin.probe = true;
        tradedCoins.add(mint);
        held.set(mint, {
          mint,
          entryPrice: price > 0 ? price : 1,
          entrySlot: slot,
          highPrice: price > 0 ? price : 1,
          adds: 0,
          lastBuySlot: slot,
          lastBuyPrice: price > 0 ? price : 1,
          tookProfit: true,
          trailing: false,
          probe: true,
        });
      }
    }

    return orders;
  };
}
