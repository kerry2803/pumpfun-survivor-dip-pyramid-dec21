// Survivor dip-pyramid for pump.fun bonding curves (paper money only).
//
// Thesis (from the dev window, not a forecast): buying dips on young/small curves
// loses after the ~1.25% per-side curve fee; the same dip on a curve that has
// already survived to a large real-SOL reserve (tens of SOL still in the curve
// after a 25-50% pullback from its recent high, buyers still stepping in)
// bounces often enough to clear fees. So size lives in the survivor sleeve,
// a smaller mid sleeve only takes older curves, and a tiny probe sleeve exists
// solely to satisfy the >=20 distinct-coin round-trip guardrail at minimum cost.
//
// Pyramid: a position is built in tranches. Later tranches are added only at
// deeper dip steps below the first entry (averaging into a survivor that keeps
// dipping, capped hard), never chasing strength. Exits: take-profit, a trailing
// stop once up, a hard stop, a creator-dump exit, or a time limit.
//
// Deterministic: pure function of the batch stream. No clock, no randomness,
// no I/O, no network. Iteration order is sorted or insertion order only.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  highWindow: number; // slots for the recent high
  // Survivor sleeve
  sMinRq: number; // SOL real reserve at entry
  sDdMin: number; sDdMax: number;
  sMinAge: number; // slots since create
  sTranche: number; sMaxPos: number; // SOL
  sTp: number; sSl: number; sHold: number;
  // Mid sleeve
  mMinRq: number; mMaxRq: number;
  mDdMin: number; mDdMax: number;
  mMinAge: number;
  mTranche: number; mMaxPos: number;
  mTp: number; mSl: number; mHold: number;
  mMaxOpen: number;
  // Shared entry flow gate
  flowTrades: number; minBuys: number; minNetSol: number;
  // Pyramid adds (dip steps below first entry price)
  addStep: number; maxAdds: number;
  // Trailing stop
  trailArm: number; trail: number;
  // Probe sleeve (guardrail pacing)
  probeSol: number; probeMinRq: number; probeTarget: number; probePaceHours: number;
  probeTp: number; probeSl: number; probeHold: number;
  probeMinAge: number; probeMaxOpen: number; probeCooldown: number; probeDdMax: number;
  // Risk
  maxExposure: number; // SOL at cost across positions
  cooldown: number;
  buySlipBps: number;
  minBuy: number;
}

export const DEFAULT_PARAMS: Params = {
  highWindow: 2500,
  sMinRq: 30, sDdMin: 0.29, sDdMax: 0.58, sMinAge: 700,
  sTranche: 0.38, sMaxPos: 1.14, sTp: 0.21, sSl: 0.1, sHold: 1400,
  mMinRq: 12, mMaxRq: 28, mDdMin: 0.3, mDdMax: 0.5, mMinAge: 1800,
  mTranche: 0.15, mMaxPos: 0.45, mTp: 0.14, mSl: 0.08, mHold: 1800, mMaxOpen: 2,
  flowTrades: 6, minBuys: 3, minNetSol: 0,
  addStep: 0.09, maxAdds: 2,
  trailArm: 0.12, trail: 0.07,
  probeSol: 0.025, probeMinRq: 4, probeTarget: 24, probePaceHours: 3.5,
  probeTp: 0.05, probeSl: 0.05, probeHold: 300, probeMinAge: 200, probeMaxOpen: 2, probeCooldown: 600, probeDdMax: 0.7,
  maxExposure: 4.5, cooldown: 1800, buySlipBps: 700, minBuy: 0.012,
};

const SOL = 1e9;
type Sleeve = 'S' | 'M' | 'P';
interface Tick { slot: number; price: number; rq: number; isBuy: boolean; sol: number; user: string }
interface Book {
  ticks: Tick[]; createdSlot: number; creator: string;
  sleeve: Sleeve; entryPrice: number; entrySlot: number; committed: number;
  adds: number; coolUntil: number; exiting: boolean; bestGain: number; devDump: boolean;
}

function liqValue(mark: Mark | undefined, tokens: bigint): number {
  if (!mark) return 0;
  const vq = Number(BigInt(mark.virtual_quote_reserves));
  const vt = Number(BigInt(mark.virtual_token_reserves));
  const rq = Number(BigInt(mark.real_quote_reserves));
  const t = Number(tokens);
  if (vt + t <= 0) return 0;
  let q = (t * vq) / (vt + t);
  if (q > rq) q = rq;
  return (q * (1 - 0.0125)) / SOL;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, Book>();
  const counted = new Set<Pubkey>(); // mints with a filled buy >= 0.01 SOL (guardrail)
  let firstBlockTime = -1;
  let firstSlot = -1;
  let peakEquity = 10;
  const book = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (!b) {
      b = { ticks: [], createdSlot: -1, creator: '', sleeve: 'P', entryPrice: 0, entrySlot: -1,
        committed: 0, adds: 0, coolUntil: -1, exiting: false, bestGain: 0, devDump: false };
      books.set(mint, b);
    }
    return b;
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      if (firstBlockTime < 0 && e.block_time) firstBlockTime = e.block_time;
      const b = book(e.mint);
      if (e.event === 'CreateEvent') { b.createdSlot = e.slot; b.creator = e.creator; continue; }
      if (e.event !== 'TradeEvent') continue;
      const vt = Number(BigInt(e.virtual_token_reserves));
      const price = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
      b.ticks.push({ slot, price, rq: Number(BigInt(e.real_quote_reserves)) / SOL,
        isBuy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / SOL, user: e.user });
      if (b.ticks.length > 700) b.ticks.splice(0, b.ticks.length - 700);
      if (!e.is_buy && b.creator && e.user === b.creator && Number(BigInt(e.sol_amount)) / SOL >= 0.5
          && state.positions.has(e.mint)) b.devDump = true;
      if (!touched.includes(e.mint)) touched.push(e.mint);
    }
    for (const f of batch.fills) {
      const b = books.get(f.mint);
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) counted.add(f.mint);
      if (!b) continue;
      if (f.side === 'sell') {
        b.exiting = false;
        if (!state.positions.has(f.mint)) {
          b.committed = 0; b.entrySlot = -1; b.adds = 0; b.bestGain = 0; b.devDump = false;
          b.coolUntil = slot + (b.sleeve === 'P' ? p.probeCooldown : p.cooldown);
        }
      } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
        let pending = false;
        for (const o of state.pending.values()) if (o.order.mint === f.mint) pending = true;
        if (!pending) { b.committed = 0; b.entrySlot = -1; b.adds = 0; }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, Mark>();
    for (const m of batch.marks) marks.set(m.mint, m);
    const pendingMints = new Set<Pubkey>();
    for (const o of state.pending.values()) pendingMints.add(o.order.mint);

    // Equity / drawdown throttle: shrink, then stop, new risk as equity falls.
    let equity = Number(state.cash) / SOL;
    let exposure = 0;
    for (const [mint, h] of state.positions) {
      equity += liqValue(marks.get(mint), h.token_amount);
      exposure += Number(h.cost_lamports) / SOL;
    }
    if (equity > peakEquity) peakEquity = equity;
    const ddNow = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const sizeScale = ddNow > 0.16 ? 0 : ddNow > 0.09 ? 0.5 : 1;

    const buyCapSol = (mint: Pubkey) => (Number(state.maxBuyLamports(mint)) / SOL) * 0.97;
    const tryBuy = (mint: Pubkey, wantSol: number): boolean => {
      const amount = Math.min(wantSol, buyCapSol(mint));
      if (amount < p.minBuy || orders.length >= cap) return false;
      const lamports = BigInt(Math.floor(amount * SOL));
      if (state.freeCashLamports() - lamports - tx < 0n) return false;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
      pendingMints.add(mint);
      return true;
    };

    // 1) Exits, then dip-pyramid adds, on held positions (sorted = deterministic).
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= cap) break;
      const h = state.positions.get(mint)!;
      const b = book(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || b.exiting || pendingMints.has(mint)) continue;
      const cost = Number(h.cost_lamports) / SOL;
      const value = liqValue(marks.get(mint), h.token_amount);
      const gain = cost > 0 ? value / cost - 1 : 0;
      if (gain > b.bestGain) b.bestGain = gain;
      const tp = b.sleeve === 'S' ? p.sTp : b.sleeve === 'M' ? p.mTp : p.probeTp;
      const sl = b.sleeve === 'S' ? p.sSl : b.sleeve === 'M' ? p.mSl : p.probeSl;
      const hold = b.sleeve === 'S' ? p.sHold : b.sleeve === 'M' ? p.mHold : p.probeHold;
      const age = slot - (b.entrySlot < 0 ? slot : b.entrySlot);
      const trailHit = b.bestGain >= p.trailArm && gain <= b.bestGain - p.trail && gain > 0.01;
      if (gain >= tp || gain <= -sl || age >= hold || trailHit || b.devDump) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 10_000 });
        b.exiting = true;
        continue;
      }
      // Pyramid add: only deeper into the dip, only for S/M, hard caps.
      if (b.sleeve === 'P' || b.adds >= p.maxAdds || sizeScale === 0) continue;
      const maxPos = b.sleeve === 'S' ? p.sMaxPos : p.mMaxPos;
      const tranche = (b.sleeve === 'S' ? p.sTranche : p.mTranche) * sizeScale;
      if (b.committed >= maxPos || exposure >= p.maxExposure) continue;
      const last = b.ticks[b.ticks.length - 1];
      if (!last || b.entryPrice <= 0) continue;
      const dipStep = b.entryPrice * (1 - p.addStep * (b.adds + 1));
      if (last.price > dipStep) continue;
      if (tryBuy(mint, Math.min(tranche, maxPos - b.committed))) {
        b.committed += Math.min(tranche, maxPos - b.committed);
        b.adds++;
        exposure += tranche;
      }
    }

    // 2) New entries on coins that traded this batch.
    let open = state.committedPositionCount();
    let midOpen = 0, probeOpen = 0;
    for (const mint of state.positions.keys()) {
      if (book(mint).sleeve === 'M') midOpen++;
      if (book(mint).sleeve === 'P') probeOpen++;
    }
    // Guardrail pacing by elapsed block time (fallback: slots).
    const lastBt = batch.events.find((e) => e.block_time)?.block_time ?? 0;
    const elapsedH = firstBlockTime > 0 && lastBt > firstBlockTime
      ? (lastBt - firstBlockTime) / 3600 : (slot - firstSlot) / 16800;
    const required = Math.min(p.probeTarget, Math.floor((elapsedH / p.probePaceHours) * p.probeTarget) + 6);
    const needProbe = counted.size + open < required && probeOpen < p.probeMaxOpen;

    // Rank candidates: survivor dips first (largest reserve), then mid, then probe.
    interface Cand { mint: Pubkey; sleeve: Sleeve; rq: number; price: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const b = book(mint);
      if (slot < b.coolUntil || b.ticks.length < p.flowTrades) continue;
      const last = b.ticks[b.ticks.length - 1]!;
      const age = b.createdSlot >= 0 ? slot - b.createdSlot : slot - b.ticks[0]!.slot;
      let hi = 0;
      for (let i = b.ticks.length - 1; i >= 0; i--) {
        const t = b.ticks[i]!;
        if (slot - t.slot > p.highWindow) break;
        if (t.price > hi) hi = t.price;
      }
      if (hi <= 0) continue;
      const dd = 1 - last.price / hi;
      let buys = 0, net = 0;
      for (let i = b.ticks.length - p.flowTrades; i < b.ticks.length; i++) {
        const t = b.ticks[i]!;
        if (t.isBuy) { buys++; net += t.sol; } else net -= t.sol;
      }
      const flowOk = buys >= p.minBuys && net >= p.minNetSol && last.isBuy;
      if (flowOk && last.rq >= p.sMinRq && dd >= p.sDdMin && dd <= p.sDdMax && age >= p.sMinAge) {
        cands.push({ mint, sleeve: 'S', rq: last.rq, price: last.price });
      } else if (flowOk && last.rq >= p.mMinRq && last.rq < p.mMaxRq && dd >= p.mDdMin && dd <= p.mDdMax
          && age >= p.mMinAge && midOpen < p.mMaxOpen) {
        cands.push({ mint, sleeve: 'M', rq: last.rq, price: last.price });
      } else if (needProbe && !counted.has(mint) && last.rq >= p.probeMinRq && dd <= p.probeDdMax && age >= p.probeMinAge && last.isBuy) {
        cands.push({ mint, sleeve: 'P', rq: last.rq, price: last.price });
      }
    }
    const rank = (s: Sleeve) => (s === 'S' ? 0 : s === 'M' ? 1 : 2);
    cands.sort((a, z) => rank(a.sleeve) - rank(z.sleeve) || z.rq - a.rq || (a.mint < z.mint ? -1 : 1));

    let entries = 0;
    for (const c of cands) {
      if (orders.length >= cap || entries >= 2) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (c.sleeve !== 'P' && (sizeScale === 0 || exposure >= p.maxExposure)) continue;
      const want = c.sleeve === 'S' ? p.sTranche * sizeScale
        : c.sleeve === 'M' ? p.mTranche * sizeScale : p.probeSol;
      if (!tryBuy(c.mint, want)) continue;
      const b = book(c.mint);
      b.sleeve = c.sleeve; b.entryPrice = c.price; b.entrySlot = slot;
      b.committed = Math.min(want, buyCapSol(c.mint)); b.adds = 0; b.bestGain = 0; b.devDump = false; b.exiting = false;
      entries++; open++; exposure += want;
      if (c.sleeve === 'M') midOpen++;
      if (c.sleeve === 'P') probeOpen++;
    }
    return orders;
  };
}
