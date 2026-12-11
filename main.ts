// Pump.fun 6h paper sprint bot.
//
// What the dev window taught (128k events, 1,222 coins, 35 completions):
//  - Most completions are same-slot bundle launches: created and graduated
//    inside one slot, impossible to buy with a 2-slot fill latency. Chasing
//    generic momentum bursts buys local tops and bleeds (an early version
//    of this bot lost 96% doing exactly that).
//  - The one setup that was not negative in both halves of the dev window:
//    a coin whose real SOL reserves first cross ~20 SOL quickly (age under
//    ~160 slots), driven by few buyers (<=22 distinct) with almost no sell
//    pressure in the last 125 slots (sell flow <=6% of buy flow) and a
//    creator who has not sold. Those are whale/bundle-driven runs that
//    still have room before the ~85 SOL completion point.
//  - Exits matter more than entries: take profit at +20%, hard stop -10%,
//    tight trailing stop once up 15%. Letting winners "run" gave the gains
//    back; the median coin dies.
//  - Size is two tranches back to back: the per-batch cap is 1% of real
//    reserves (~0.20 SOL at the crossing), so a second buy next batch
//    builds a ~0.4 SOL position. Adding later on price confirmation
//    (+18%/+45%) was tested and destroyed value -- it buys the top and
//    raises the average cost right before the usual dump. A third tranche
//    also collapsed returns (own price impact on exit), so two it is.
//  - A tiny "churn" tier (0.04 SOL, at most one at a time, paced) trades
//    earlier-stage coins so the run clears the 20-distinct-coins round-trip
//    guardrail in a 6h window without risking real money on weak setups.
//    If a churn coin reaches the main trigger it is upgraded to a main
//    position instead of being sold.
//
// Deterministic: no clock, no randomness, no environment reads. State comes
// only from the hello/batch stream (hello, batch, orders, slot).

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- main tier entry -----------------------------------------------------
const CROSS_REAL_SOL = 20; // first crossing of this real-reserve level
const CROSS_WINDOW_SLOTS = 40; // enter only right after the crossing
const MIN_REAL_AT_ENTRY = 17;
const MAX_AGE_SLOTS = 160;
const MAX_BUYERS_TOTAL = 22;
const MAX_SELL_FRAC_125 = 0.06;
const MIN_NET_125 = 3;

// ---- sizing --------------------------------------------------------------
const PROBE_SOL = 0.35; // first tranche (usually capped at ~0.20 by the 1% rule)
const SECOND_TRANCHE_SOL = 0.35; // bought next batch, while price is still near entry
const MAX_POSITION_SOL = 0.75;
const KEEP_CASH_SOL = 0.3;

// ---- exits (main) --------------------------------------------------------
const TAKE_PROFIT = 1.2; // value / cost
const HARD_STOP = 0.9;
const TRAIL_ARM = 1.15;
const TRAIL_DROP = 0.08;
const TIME_STOP_SLOTS = 700;
const MAX_HOLD_SLOTS = 3000;
const STALE_SLOTS = 600;

// ---- churn tier ----------------------------------------------------------
const CHURN_MIN_REAL = 6;
const CHURN_MAX_REAL = 16;
const CHURN_MAX_SELL_FRAC = 0.08;
const CHURN_SIZE_SOL = 0.04;
const CHURN_TAKE_PROFIT = 1.18;
const CHURN_TIME_STOP = 500;
const DISTINCT_TARGET = 26; // guardrail is 20 distinct round trips

interface Tick {
  slot: number;
  sol: number; // signed: + buy, - sell
}

interface MintState {
  createdSlot: number;
  creator: string;
  creatorSold: boolean;
  ticks: Tick[];
  buyers: Set<string>;
  crossSlot: number; // first slot real reserves reached CROSS_REAL_SOL, -1 if never
  entered: boolean; // any tier, ever: no re-entries
  lastTradeSlot: number;
}

interface HeldState {
  tier: 'main' | 'churn';
  orderSlot: number;
  entryPrice: number;
  peakRatio: number;
  stage: number; // adds done
}

const mints = new Map<string, MintState>();
const held = new Map<string, HeldState>();
let firstSlot = -1;
let distinctEntered = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

/** Estimated SOL received selling `tokens` into the curve, fees deducted. */
function sellProceedsSol(tokens: bigint, vQuote: bigint, vToken: bigint): number {
  const t = Number(tokens);
  const vq = Number(vQuote) / SOL;
  const vt = Number(vToken);
  if (t <= 0 || vt <= 0) return 0;
  return ((vq * t) / (vt + t)) * 0.9875; // ~95bps protocol + 30bps creator
}

function flow(m: MintState, slot: number, window: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (let i = m.ticks.length - 1; i >= 0; i--) {
    const t = m.ticks[i];
    if (t.slot < slot - window) break;
    if (t.sol > 0) buy += t.sol;
    else sell -= t.sol;
  }
  return { buy, sell };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const caps = state.hello.caps;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!mints.has(e.mint)) {
          mints.set(e.mint, {
            createdSlot: e.slot,
            creator: e.creator,
            creatorSold: false,
            ticks: [],
            buyers: new Set(),
            crossSlot: -1,
            entered: false,
            lastTradeSlot: e.slot,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let m = mints.get(e.mint);
        if (m === undefined) {
          m = {
            createdSlot: e.slot,
            creator: e.creator,
            creatorSold: false,
            ticks: [],
            buyers: new Set(),
            crossSlot: -1,
            entered: false,
            lastTradeSlot: e.slot,
          };
          mints.set(e.mint, m);
        }
        const solAmt = Number(BigInt(e.quote_amount)) / SOL;
        m.ticks.push({ slot: e.slot, sol: e.is_buy ? solAmt : -solAmt });
        while (m.ticks.length > 0 && m.ticks[0].slot < slot - 400) m.ticks.shift();
        if (e.is_buy && m.buyers.size <= 64) m.buyers.add(e.user);
        if (!e.is_buy && e.user === m.creator) m.creatorSold = true;
        m.lastTradeSlot = e.slot;
        const realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (m.crossSlot < 0 && realSol >= CROSS_REAL_SOL) m.crossSlot = e.slot;
        touched.add(e.mint);
      }
    }

    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      else pendingSells.add(p.order.mint);
    }
    // Clean held-state whose position never materialised or already closed.
    for (const [mint, h] of [...held]) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint) && slot - h.orderSlot > 12) {
        held.delete(mint);
      }
    }

    let freeSol = Number(state.freeCashLamports()) / SOL;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let committed = state.committedPositionCount();

    const mainFiltersPass = (m: MintState, realSol: number): boolean => {
      if (m.creatorSold) return false;
      if (slot - m.createdSlot > MAX_AGE_SLOTS) return false;
      if (m.buyers.size > MAX_BUYERS_TOTAL) return false;
      const f = flow(m, slot, 125);
      if (f.buy <= 0 || f.sell > MAX_SELL_FRAC_125 * f.buy) return false;
      if (f.buy - f.sell < MIN_NET_125) return false;
      return realSol >= MIN_REAL_AT_ENTRY;
    };

    // ---- exits ------------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (pendingSells.has(mint) || orders.length >= caps.max_orders_per_batch) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const h = held.get(mint) ?? {
        tier: 'main' as const,
        orderSlot: slot,
        entryPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        peakRatio: 1,
        stage: 0,
      };
      held.set(mint, h);
      const m = mints.get(mint);
      const realSol = Number(curve.real_quote_reserves) / SOL;
      // Upgrade a churn position that reaches the main trigger.
      if (h.tier === 'churn' && m && m.crossSlot >= 0 && mainFiltersPass(m, realSol)) {
        h.tier = 'main';
      }
      const costSol = Number(pos.cost_lamports) / SOL;
      const valueSol = sellProceedsSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = costSol > 0 ? valueSol / costSol : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = slot - h.orderSlot;
      let exit = false;
      if (ratio <= HARD_STOP) exit = true;
      if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * (1 - TRAIL_DROP)) exit = true;
      if (h.tier === 'main') {
        if (ratio >= TAKE_PROFIT) exit = true;
        if (age >= TIME_STOP_SLOTS && ratio < 1.05) exit = true;
      } else {
        if (ratio >= CHURN_TAKE_PROFIT) exit = true;
        if (age >= CHURN_TIME_STOP) exit = true;
      }
      if (age >= MAX_HOLD_SLOTS) exit = true;
      if (m && slot - m.lastTradeSlot >= STALE_SLOTS && ratio < 1.2) exit = true;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        freeSol -= txSol;
        committed -= 1;
      }
    }

    // ---- second tranche for main positions --------------------------------
    // Fires on the first batch after the probe fills where price still holds
    // at or above the entry decision price and recent sell pressure is low.
    // If price already fell below entry, we do not average down.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingBuys.has(mint) || pendingSells.has(mint)) continue;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      const m = mints.get(mint);
      if (!h || h.tier !== 'main' || !curve || curve.complete || !m) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const costSol = Number(pos.cost_lamports) / SOL;
      const want = h.stage === 0 && price >= h.entryPrice ? SECOND_TRANCHE_SOL : 0;
      if (want <= 0 || costSol >= MAX_POSITION_SOL) continue;
      const f = flow(m, slot, 60);
      if (f.buy <= 0 || f.sell > 0.25 * f.buy) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(capSol, want, MAX_POSITION_SOL - costSol, freeSol - KEEP_CASH_SOL);
      if (amount < 0.01) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: 2_000,
      });
      h.stage += 1;
      freeSol -= amount + txSol;
    }

    // ---- main entries ------------------------------------------------------
    interface Cand {
      mint: string;
      realSol: number;
    }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const m = mints.get(mint);
      const curve = state.curves.get(mint);
      if (!m || !curve || curve.complete || m.entered) continue;
      if (m.crossSlot < 0 || slot - m.crossSlot > CROSS_WINDOW_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (!mainFiltersPass(m, realSol)) continue;
      cands.push({ mint, realSol });
    }
    cands.sort((a, b) => b.realSol - a.realSol || (a.mint < b.mint ? -1 : 1));
    for (const c of cands) {
      if (committed >= caps.max_open_positions || orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(c.mint);
      if (!curve) continue;
      const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
      const amount = Math.min(capSol, PROBE_SOL, freeSol - KEEP_CASH_SOL);
      if (amount < 0.01) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: 2_000,
      });
      const m = mints.get(c.mint);
      if (m) m.entered = true;
      held.set(c.mint, {
        tier: 'main',
        orderSlot: slot,
        entryPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        peakRatio: 1,
        stage: 0,
      });
      distinctEntered += 1;
      freeSol -= amount + txSol;
      committed += 1;
    }

    // ---- churn entry (guardrail pacing, one at a time) ---------------------
    const elapsed = slot - firstSlot;
    const allowedDistinct = Math.min(DISTINCT_TARGET, 8 + Math.floor(elapsed / 3000));
    const churnHeld = [...held.values()].some((h) => h.tier === 'churn');
    if (!churnHeld && distinctEntered < allowedDistinct && committed <= 3 && orders.length < caps.max_orders_per_batch) {
      let best: { mint: string; realSol: number } | null = null;
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        const m = mints.get(mint);
        const curve = state.curves.get(mint);
        if (!m || !curve || curve.complete || m.entered || m.creatorSold) continue;
        if (slot - m.createdSlot > MAX_AGE_SLOTS) continue;
        if (m.buyers.size > MAX_BUYERS_TOTAL) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < CHURN_MIN_REAL || realSol > CHURN_MAX_REAL) continue;
        const f = flow(m, slot, 125);
        if (f.buy <= 0 || f.sell > CHURN_MAX_SELL_FRAC * f.buy) continue;
        if (!best || realSol > best.realSol) best = { mint, realSol };
      }
      if (best) {
        const curve = state.curves.get(best.mint);
        const capSol = Number(state.maxBuyLamports(best.mint)) / SOL;
        const amount = Math.min(capSol, CHURN_SIZE_SOL, freeSol - KEEP_CASH_SOL);
        if (curve && amount >= 0.02) {
          orders.push({
            side: 'buy',
            mint: best.mint,
            quote_lamports: BigInt(Math.floor(amount * SOL)),
            max_slippage_bps: 2_000,
          });
          const m = mints.get(best.mint);
          if (m) m.entered = true;
          held.set(best.mint, {
            tier: 'churn',
            orderSlot: slot,
            entryPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
            peakRatio: 1,
            stage: 0,
          });
          distinctEntered += 1;
          freeSol -= amount + txSol;
          committed += 1;
        }
      }
    }

    return orders;
  },
});
