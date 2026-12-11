// Selective launch sniper for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// Lesson from the house pilot baseline: it trades 350+ coins at 0.1 SOL and bleeds 0.33 SOL in
// fees. Curve fees alone are 1.25% each way, so a round trip starts ~2.5% underwater before price
// impact and tx fees. This bot trades far less: small stakes, only launches whose opening tape
// shows real outside demand (several distinct buyers, net inflow, price already moving up but not
// vertical), no creator dump, no bundled-wallet pile-in. Exits are quick: partial take-profit,
// hard stop, trailing stop once well up, max hold, instant exit on creator sell. A pacing probe
// keeps the 20-distinct-mints guardrail satisfied if the filter is too strict to reach it.
// Pure function of the batches fed in: no clock, no randomness, no I/O.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry age window in slots since create. */
  minAge: number;
  maxAge: number;
  /** Lamports per coin. */
  stakeLamports: number;
  /** Real SOL reserve window at entry (lamports). */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's create-slot buy window (lamports): some skin in the game, not a whale. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Distinct non-creator buyers required / allowed before entry. */
  minBuyers: number;
  maxBuyers: number;
  /** Price run-up vs create price, bps window (10000 = unchanged). */
  minRunupBps: number;
  maxRunupBps: number;
  /** Recent net flow window (slots) and minimum net inflow (lamports). */
  flowWindow: number;
  minFlowLamports: number;
  /** Others' sells as bps of others' buys, ceiling. */
  maxSellRatioBps: number;
  /** Max concurrent positions the bot will open (below the harness cap). */
  maxOpen: number;
  /** Partial take-profit: sell tp1PartBps of position at +tp1Bps over cost. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Full exit at +tpBps, stop at -slBps (bps over/under cost). */
  tpBps: number;
  slBps: number;
  /** Trailing stop: arm at +trailArmBps, exit on trailBps fall from best value. */
  trailArmBps: number;
  trailBps: number;
  /** Max hold in slots; stale exit after this many slots without a trade. */
  maxHold: number;
  staleSlots: number;
  /** Guardrail pacing: distinct mints with a >=0.01 SOL round trip needed by window end. */
  mintTarget: number;
  windowSeconds: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 1,
  maxAge: 4,
  stakeLamports: 50_000_000,
  minRealSol: 1_000_000_000,
  maxRealSol: 20_000_000_000,
  minDevBuy: 500_000_000,
  maxDevBuy: 1_500_000_000,
  minBuyers: 6,
  maxBuyers: 20,
  minRunupBps: 11_500,
  maxRunupBps: 18_000,
  flowWindow: 8,
  minFlowLamports: 1_000_000_000,
  maxSellRatioBps: 2_000,
  maxOpen: 8,
  tp1Bps: 2_500,
  tp1PartBps: 5_000,
  tpBps: 10_000,
  slBps: 1_200,
  trailArmBps: 3_000,
  trailBps: 1_200,
  maxHold: 20,
  staleSlots: 25,
  mintTarget: 24,
  windowSeconds: 21_600,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  boughtByOthers: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  entered: boolean;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

const CURVE_FEE_BPS = 125n;

/** Lamports selling `tokens` against (vq, vt) would return after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const tradedMints = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  let firstTime: number | null = null;
  let nowTime = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          buyers: new Set(),
          boughtByOthers: 0n,
          soldByOthers: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          entered: false,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) {
            c.buyers.add(e.user);
            c.boughtByOthers += sol;
          }
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net inflow over the last flowWindow slots. */
  function recentFlow(c: Coin, slot: number): bigint {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  /** Entry filter: outside demand present, no dump signatures, price moving but not vertical. */
  function qualifies(state: BotState, c: Coin): boolean {
    const age = state.slot - c.createSlot;
    if (age < P.minAge || age > P.maxAge) return false;
    if (c.devSold) return false;
    if (c.devBuy < BigInt(P.minDevBuy) || c.devBuy > BigInt(P.maxDevBuy)) return false;
    if (c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) return false;
    if (c.boughtByOthers > 0n && c.soldByOthers * BPS > c.boughtByOthers * BigInt(P.maxSellRatioBps)) return false;
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) return false;
    const rq = curve.real_quote_reserves;
    if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) return false;
    const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
    if (runup < BigInt(P.minRunupBps) || runup > BigInt(P.maxRunupBps)) return false;
    if (recentFlow(c, state.slot) < BigInt(P.minFlowLamports)) return false;
    return true;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') tradedMints.add(f.mint);
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
            tookTp1: false,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false, tookTp1: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
          if (
            h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) &&
            value * BPS <= h.best * (BPS - BigInt(P.trailBps))
          ) {
            exit = true;
          }
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined) {
          if (c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      // Guardrail pacing: if distinct traded mints lag the prorated target, relax to probe entries
      // (small buys on any live young coin) so the 20-mint minimum is met by window end.
      const elapsed = firstTime === null ? 0 : Math.max(0, Math.min(P.windowSeconds, nowTime - firstTime));
      const mintDue = (P.mintTarget * elapsed) / P.windowSeconds;
      const probing = tradedMints.size < mintDue - 2;

      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete || c.entered) continue;
        const age = state.slot - c.createSlot;
        if (age > P.maxAge && !probing) {
          c.done = true;
          continue;
        }
        if (open >= Math.min(P.maxOpen, state.hello.caps.max_open_positions)) break;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        let amount = stake;
        if (qualifies(state, c)) {
          // full-size entry
        } else if (probing && age >= 1 && age <= 30 && !c.devSold && curve.real_quote_reserves >= 300_000_000n) {
          amount = 12_000_000n; // probe: just above the 0.01 SOL round-trip floor
        } else {
          continue;
        }
        const maxBuy = state.maxBuyLamports(c.mint);
        if (amount > maxBuy) amount = maxBuy;
        if (amount < 11_000_000n) continue;
        if (free < amount + tx * 4n) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 3_000 });
        free -= amount + tx;
        c.entered = true;
        open += 1;
      }
      return orders;
    },
  };
}
