// Sharpest Sprint — an autonomous paper-trading bot for pump.fun bonding curves.
//
// Protocol: agent-fun/replay/v2. One JSON line per message on stdin (hello, then a batch
// per slot, then done); exactly one reply line per batch on stdout. Paper money only:
// the harness replays recorded chain data against a 10 SOL paper portfolio and ranks
// entries by net PnL over a six-hour final window. No real funds ever move.
//
// Strategy, in one paragraph: orders decided on a slot fill a couple of slots later, so
// the opening burst of a fresh coin is already priced in (and usually dumped) before an
// order can land. This bot instead waits for a coin that is a few hundred to a few
// thousand slots old, still liquid, and showing sustained one-sided buy flow — buy
// volume several times sell volume over the trailing window, spread across many
// distinct buyers (not one wallet painting the tape), price holding near its window
// high without having already run too far. Those get a capped stake. A looser version
// of the same signal trades at the minimum stake, but only when the pace of distinct
// coins traded falls behind what the guardrail needs (a round trip of at least
// 0.01 SOL on 20+ coins). Every position exits on a stop-loss, a trailing stop once it
// has run, a wide take-profit, a time stop, or a stall exit, so capital recycles.
//
// Deterministic by construction: no clock, no environment, no randomness; every
// decision is a pure function of the batches received, so the harness's two executions
// produce byte-identical action logs.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;

// ---- tunables -------------------------------------------------------------
const WINDOW = 250; // trailing slots of tape the entry signal reads
const MIN_AGE = 300; // slots since CreateEvent before a main entry
const MAX_AGE = 4200; // past this a coin is a survivor, not a sprint candidate
const MIN_RQ_SOL = 2.5; // real SOL reserve floor (liquidity + order-cap headroom)
const MAX_RQ_SOL = 85; // near-completion curves behaved badly; stay clear
const MIN_BUY_VOL = 2.2; // SOL of buys inside the window
const MIN_NET = 1.6; // SOL net inflow inside the window
const MIN_RATIO = 8; // buy volume / sell volume inside the window
const MIN_BUYERS = 16; // distinct buying wallets inside the window
const MIN_BUYS = 12; // buy trades inside the window
const MAX_BUYER_SHARE = 0.38; // largest single buyer's share of buy volume
const MIN_NEAR_HIGH = 0.9; // price now / window high
const MAX_RUNUP = 1.6; // price now / price at window start, cap (already ran)
const STAKE_SOL = 0.12; // main stake, still capped by 1% of real reserve
const MIN_MAIN_BUY = 0.025;
const PROBE_SOL = 0.014; // guardrail-pace stake (round trip must clear 0.01)
const BUY_SLIPPAGE_BPS = 1200;
const MAX_POSITIONS = 4;
const STOP_LOSS = 0.85; // exit when liquidation value <= cost * this
const TAKE_PROFIT = 1.8; // exit when liquidation value >= cost * this
const TRAIL_ARM = 1.25; // trailing stop arms after value reached cost * this
const TRAIL_DROP = 0.85; // ...and exits when value falls to peak * this
const MAX_HOLD = 4000; // slots, time stop
const STALL_SLOTS = 1300; // no trades for this long and not in profit: leave
const COOLDOWN = 2500; // slots before the same coin may be re-entered
const MAX_ENTRIES_PER_COIN = 2;
// Guardrail pace: aim to have round-tripped TARGET_COINS distinct coins by
// PACE_HORIZON slots (the final window is six hours, roughly 54k slots).
const TARGET_COINS = 26;
const PACE_HORIZON = 46000;

// ---- types ----------------------------------------------------------------
interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}
interface Coin {
  mint: string;
  createdSlot: number | null;
  complete: boolean;
  vq: number; // virtual quote reserves, lamports (float is plenty here)
  vt: number; // virtual token reserves
  rq: number; // real quote reserves, lamports
  tape: Trade[];
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
}
interface Holding {
  tokens: bigint;
  cost: bigint;
}
interface PositionMeta {
  decidedSlot: number;
  peakRatio: number;
  probe: boolean;
}
interface Pending {
  mint: string;
  side: string;
  amount: bigint; // lamports for a buy
  probe: boolean;
}

// ---- state ----------------------------------------------------------------
let caps = { max_open_positions: 20, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 32 };
let txFee = 57174; // lamports; overwritten from hello
let cash = 10 * LAMPORTS;
let startSlot: number | null = null;
let orderSeq = 0;
const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const meta = new Map<string, PositionMeta>();
const pending = new Map<string, Pending>();
const boughtCoins = new Set<string>(); // distinct coins with a filled buy >= 0.01 SOL

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      complete: false,
      vq: 0,
      vt: 0,
      rq: 0,
      tape: [],
      lastTradeSlot: -1,
      entries: 0,
      cooldownUntil: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(c: Coin): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

/** Estimated SOL received selling `tokens` into the curve now, net of curve + tx fees. */
function liquidationSol(c: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.vt <= 0) return 0;
  const gross = (c.vq * t) / (c.vt + t); // constant-product quote out, lamports
  return (gross * 0.9875 - txFee) / LAMPORTS;
}

interface Signal {
  ok: boolean;
  score: number;
  probe: boolean;
}

function readSignal(c: Coin, slot: number, probe: boolean): Signal {
  const no: Signal = { ok: false, score: 0, probe };
  if (c.complete || c.createdSlot === null) return no;
  const age = slot - c.createdSlot;
  const rqSol = c.rq / LAMPORTS;
  if (probe) {
    if (age < 200 || age > 6500 || rqSol < 1.3 || rqSol > MAX_RQ_SOL) return no;
  } else {
    if (age < MIN_AGE || age > MAX_AGE || rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return no;
  }
  if (slot < c.cooldownUntil || c.entries >= MAX_ENTRIES_PER_COIN) return no;

  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  let high = 0;
  let startPrice = 0;
  let recentNet = 0;
  const byBuyer = new Map<string, number>();
  for (let i = c.tape.length - 1; i >= 0; i--) {
    const t = c.tape[i];
    if (t.slot < slot - WINDOW) break;
    startPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.buy) {
      buyVol += t.sol;
      buys++;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellVol += t.sol;
    }
    if (t.slot >= slot - 40) recentNet += t.buy ? t.sol : -t.sol;
  }
  const net = buyVol - sellVol;
  const price = priceOf(c);
  if (price <= 0 || high <= 0 || startPrice <= 0) return no;

  let largest = 0;
  for (const v of byBuyer.values()) if (v > largest) largest = v;
  const largestShare = buyVol > 0 ? largest / buyVol : 1;
  const nearHigh = price / high;
  const runup = price / startPrice;

  if (probe) {
    if (buyVol < 0.45 || net < 0.25) return no;
    if (buyVol < 2.5 * sellVol) return no;
    if (byBuyer.size < 6 || buys < 7) return no;
    if (largestShare > 0.5 || nearHigh < 0.85 || runup > 2.2) return no;
  } else {
    if (buyVol < MIN_BUY_VOL || net < MIN_NET) return no;
    if (buyVol < MIN_RATIO * sellVol) return no;
    if (byBuyer.size < MIN_BUYERS || buys < MIN_BUYS) return no;
    if (largestShare > MAX_BUYER_SHARE) return no;
    if (nearHigh < MIN_NEAR_HIGH || runup > MAX_RUNUP) return no;
    if (recentNet <= 0) return no; // flow must still be arriving, not just remembered
  }
  const score = net * Math.min(byBuyer.size, 24) * nearHigh;
  return { ok: true, score, probe };
}

function committedCount(): number {
  const mints = new Set<string>(holdings.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function freeCash(): number {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === 'buy') free -= Number(p.amount);
  }
  return free;
}

function decide(slot: number, changed: Set<string>): object[] {
  const orders: object[] = [];
  const maxOrders = Math.min(caps.max_orders_per_batch, 24);
  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const p of pending.values()) {
    if (p.side === 'sell') pendingSell.add(p.mint);
    else pendingBuy.add(p.mint);
  }

  // ---- exits first: they free slots and cash for entries -------------------
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrders) break;
    if (pendingSell.has(mint)) continue;
    const c = coins.get(mint);
    const m = meta.get(mint);
    if (!c || c.complete || !m) continue;
    const costSol = Number(h.cost) / LAMPORTS;
    if (costSol <= 0) continue;
    const ratio = liquidationSol(c, h.tokens) / costSol;
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const held = slot - m.decidedSlot;
    const stalled = slot - c.lastTradeSlot > STALL_SLOTS && ratio < 1.05;
    const trailHit = m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_DROP;
    if (
      ratio <= STOP_LOSS ||
      ratio >= TAKE_PROFIT ||
      trailHit ||
      held > MAX_HOLD ||
      stalled
    ) {
      const id = `o${++orderSeq}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: h.tokens.toString(),
        max_slippage_bps: 10000,
      });
      pending.set(id, { mint, side: 'sell', amount: 0n, probe: m.probe });
      pendingSell.add(mint);
      c.cooldownUntil = slot + COOLDOWN;
    }
  }

  // ---- entries --------------------------------------------------------------
  const elapsed = startSlot === null ? 0 : slot - startSlot;
  const paceTarget = Math.min(TARGET_COINS, (TARGET_COINS * elapsed) / PACE_HORIZON);
  const behindPace = elapsed > 2500 && boughtCoins.size < paceTarget;

  const candidates: { c: Coin; sig: Signal }[] = [];
  for (const mint of changed) {
    if (holdings.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    const c = coins.get(mint);
    if (!c) continue;
    let sig = readSignal(c, slot, false);
    if (!sig.ok && behindPace) sig = readSignal(c, slot, true);
    if (sig.ok) candidates.push({ c, sig });
  }
  candidates.sort((a, b) => b.sig.score - a.sig.score || (a.c.mint < b.c.mint ? -1 : 1));

  let free = freeCash();
  let slotsLeft = Math.min(MAX_POSITIONS, caps.max_open_positions) - committedCount();
  for (const { c, sig } of candidates) {
    if (orders.length >= maxOrders || slotsLeft <= 0) break;
    const capLamports = Math.floor((c.rq * caps.max_order_bps_of_real_reserve) / 10000);
    const want = Math.floor((sig.probe ? PROBE_SOL : STAKE_SOL) * LAMPORTS);
    const amount = Math.min(want, capLamports);
    const floor = sig.probe ? 0.011 * LAMPORTS : MIN_MAIN_BUY * LAMPORTS;
    if (amount < floor) continue;
    if (free < amount + txFee) continue;
    const id = `o${++orderSeq}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: c.mint,
      quote_lamports: String(amount),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(id, { mint: c.mint, side: 'buy', amount: BigInt(amount), probe: sig.probe });
    meta.set(c.mint, { decidedSlot: slot, peakRatio: 0, probe: sig.probe });
    c.entries++;
    free -= amount + txFee;
    slotsLeft--;
  }
  return orders;
}

// ---- wire -------------------------------------------------------------------
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    caps = msg.caps;
    txFee = Number(BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports));
    cash = Number(BigInt(msg.capital.lamports));
    return;
  }
  if (msg.type === 'done') return;
  if (msg.type !== 'batch') return;

  const slot: number = msg.slot;
  if (startSlot === null) startSlot = slot;

  for (const f of msg.fills ?? []) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.side === 'buy' && f.status === 'filled') {
      if (BigInt(f.quote_lamports) >= BigInt(Math.floor(0.01 * LAMPORTS))) {
        boughtCoins.add(f.mint);
      }
    }
    if (f.side === 'buy' && f.status !== 'filled' && p) {
      // A refused/failed buy frees the coin to be reconsidered later.
      meta.delete(f.mint);
      const c = coins.get(f.mint);
      if (c) c.cooldownUntil = slot + 400;
    }
    if (f.side === 'sell' && f.status === 'filled') meta.delete(f.mint);
  }

  cash = Number(BigInt(msg.account.cash_lamports));
  holdings.clear();
  for (const p of msg.account.positions ?? []) {
    if (BigInt(p.token_amount) > 0n) {
      holdings.set(p.mint, { tokens: BigInt(p.token_amount), cost: BigInt(p.cost_lamports) });
      if (!meta.has(p.mint)) meta.set(p.mint, { decidedSlot: slot, peakRatio: 0, probe: false });
    }
  }

  const changed = new Set<string>();
  for (const e of msg.events ?? []) {
    const c = coinFor(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.vq = Number(BigInt(e.virtual_quote_reserves));
      c.vt = Number(BigInt(e.virtual_token_reserves));
      c.rq = 0;
    } else if (e.event === 'TradeEvent') {
      c.vq = Number(BigInt(e.virtual_quote_reserves));
      c.vt = Number(BigInt(e.virtual_token_reserves));
      c.rq = Number(BigInt(e.real_quote_reserves));
      c.lastTradeSlot = e.slot;
      c.tape.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        user: e.user,
        price: priceOf(c),
      });
      if (c.tape.length > 4000) c.tape.splice(0, c.tape.length - 3000);
      changed.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  for (const m of msg.marks ?? []) {
    const c = coinFor(m.mint);
    c.vq = Number(BigInt(m.virtual_quote_reserves));
    c.vt = Number(BigInt(m.virtual_token_reserves));
    c.rq = Number(BigInt(m.real_quote_reserves));
  }

  const orders = decide(slot, changed);
  process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
});
