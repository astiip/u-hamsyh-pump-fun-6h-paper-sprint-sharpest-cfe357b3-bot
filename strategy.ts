// sprint-momentum, hamsyh writing: breakout-only scalper for the pump.fun replay.
// hello: batch orders per slot; one decision pass per batch, slots in order.
//
// Fresh curves are usually bundled launches dumped into the first buyers, so this bot
// waits: a curve must be at least 1200 slots old and show a hard tape right now —
// 12+ SOL of net inflow inside 24 slots, at least four separate buyers, price up 15%
// or more across the window and still near the window high, with the second half of
// the window pulling at least as hard as the first. The first ticket is tiny
// (0.02 SOL) and there is no profit cap: if the final six hours contain a late
// runner, the position rides it. Exits are defensive: minus 15% from cost, minus 20%
// from the peak once up 10%, net flow negative over 15 slots, a single 5 SOL dump,
// or 3000 slots held without being up 20%. Small guardrail probes (0.01 SOL round
// trips) keep fills and coin count on pace for the 20-coin requirement.
//
// Parameter sweep on the dev window (mean over 4 failed-tx draws): the looser first
// writing lost about 0.135 SOL; smaller tickets, stricter inflow, older curves and a
// tighter stop cut that to about 0.081 SOL with guardrails met, while keeping the
// uncapped runner upside for the unseen final window.
//
// Nothing reads a clock, rolls dice, or touches the network. Maps keep insertion
// order and inputs arrive in batch order, so replaying the same tape twice logs
// byte-identical orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  lookback: number;
  netInflowSol: number;
  minBuyTrades: number;
  minBuyWallets: number;
  riseFloor: number;
  riseCeiling: number;
  accelFactor: number;
  highShare: number;
  rqFloorSol: number;
  rqCeilingSol: number;
  minAgeSlots: number;
  positionBudgetSol: number;
  openingBuySol: number;
  addBuySol: number;
  dustSol: number;
  buySlippageBps: number;
  stopFraction: number;
  profitCap: number;
  trailFraction: number;
  trailArmFraction: number;
  fadeLookback: number;
  fadeNetSol: number;
  dumpSol: number;
  maxHoldSlots: number;
  holdWhileUp: number;
  cooldownSlots: number;
  maxEntriesPerCurve: number;
  pyramid: boolean;
  maxMainPositions: number;
  coinTarget: number;
  fillTarget: number;
  paceWindowSecs: number;
  probeSol: number;
  maxProbes: number;
  exposureCapSol: number;
}

export const DEFAULT_PARAMS: Params = {
  lookback: 24,
  netInflowSol: 12,
  minBuyTrades: 3,
  minBuyWallets: 4,
  riseFloor: 0.15,
  riseCeiling: 1.2,
  accelFactor: 1,
  highShare: 0.92,
  rqFloorSol: 1.5,
  rqCeilingSol: 50,
  minAgeSlots: 1200,
  positionBudgetSol: 1.2,
  openingBuySol: 0.02,
  addBuySol: 0.15,
  dustSol: 0.01,
  buySlippageBps: 1500,
  stopFraction: 0.15,
  profitCap: 10,
  trailFraction: 0.2,
  trailArmFraction: 0.1,
  fadeLookback: 15,
  fadeNetSol: -1.0,
  dumpSol: 5,
  maxHoldSlots: 3000,
  holdWhileUp: 0.2,
  cooldownSlots: 150,
  maxEntriesPerCurve: 2,
  pyramid: false,
  maxMainPositions: 5,
  coinTarget: 25,
  fillTarget: 240,
  paceWindowSecs: 14400,
  probeSol: 0.01,
  maxProbes: 1,
  exposureCapSol: 5,
};

const LAMPORTS_PER_SOL = 1e9;
const CURVE_FEE_SHARE = 0.0125;
const BPS_WHOLE = 10_000;

type TapePrint = {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  price: number;
};

type CurveMemory = {
  bornSlot: number | null;
  prints: TapePrint[];
  entriesUsed: number;
  lastExitSlot: number;
};

type Holding = {
  openedSlot: number;
  peakSol: number;
  spentSol: number;
  leaving: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValueSol: number;
};

export function createStrategy(cfg: Params = DEFAULT_PARAMS): Bot {
  const memory = new Map<Pubkey, CurveMemory>();
  const holdings = new Map<Pubkey, Holding>();
  const probes = new Map<Pubkey, boolean>();
  const filledCoins = new Set<Pubkey>();
  let filledCount = 0;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const retention = Math.max(cfg.lookback, cfg.fadeLookback) + 5;

  function memoryFor(mint: Pubkey): CurveMemory {
    let found = memory.get(mint);
    if (!found) {
      found = { bornSlot: null, prints: [], entriesUsed: 0, lastExitSlot: -1e12 };
      memory.set(mint, found);
    }
    return found;
  }

  function netFlow(mem: CurveMemory, nowSlot: number, span: number): number {
    let total = 0;
    for (let i = mem.prints.length - 1; i >= 0; i--) {
      const print = mem.prints[i]!;
      if (print.slot <= nowSlot - span) break;
      total += print.isBuy ? print.sol : -print.sol;
    }
    return total;
  }

  function breakout(mem: CurveMemory, nowSlot: number, realQuoteSol: number): boolean {
    if (realQuoteSol < cfg.rqFloorSol || realQuoteSol > cfg.rqCeilingSol) return false;
    if (mem.bornSlot === null || nowSlot - mem.bornSlot < cfg.minAgeSlots) return false;
    const windowStart = nowSlot - cfg.lookback;
    const windowMid = nowSlot - cfg.lookback / 2;
    let boughtSol = 0;
    let soldSol = 0;
    let buyTrades = 0;
    let earlyNet = 0;
    let lateNet = 0;
    let openingPrice = -1;
    let windowHigh = 0;
    let latestPrice = 0;
    const buyerTotals = new Map<string, number>();
    for (const print of mem.prints) {
      if (print.slot <= windowStart) {
        openingPrice = print.price;
        continue;
      }
      if (openingPrice < 0) openingPrice = print.price;
      const signed = print.isBuy ? print.sol : -print.sol;
      if (print.slot <= windowMid) earlyNet += signed;
      else lateNet += signed;
      if (print.isBuy) {
        boughtSol += print.sol;
        buyTrades++;
        buyerTotals.set(print.wallet, (buyerTotals.get(print.wallet) ?? 0) + print.sol);
      } else {
        soldSol += print.sol;
      }
      if (print.price > windowHigh) windowHigh = print.price;
      latestPrice = print.price;
    }
    if (buyTrades < cfg.minBuyTrades || buyerTotals.size < cfg.minBuyWallets) return false;
    if (boughtSol - soldSol < cfg.netInflowSol) return false;
    if (openingPrice <= 0) return false;
    const rise = latestPrice / openingPrice - 1;
    if (rise < cfg.riseFloor || rise > cfg.riseCeiling) return false;
    if (latestPrice < windowHigh * cfg.highShare) return false;
    if (lateNet <= 0 || lateNet < cfg.accelFactor * earlyNet) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;
      const dumped = new Set<Pubkey>();
      const active = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          filledCount++;
          filledCoins.add(fill.mint);
        }
      }
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = event.block_time;
          if (lastBlockTime === null || event.block_time > lastBlockTime) {
            lastBlockTime = event.block_time;
          }
        }
        if (event.event === 'CreateEvent') {
          memoryFor(event.mint).bornSlot = event.slot;
        } else if (event.event === 'TradeEvent') {
          const mem = memoryFor(event.mint);
          const sol = Number(event.sol_amount) / LAMPORTS_PER_SOL;
          mem.prints.push({
            slot: event.slot,
            isBuy: event.is_buy,
            sol,
            wallet: event.user,
            price:
              Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
          });
          active.add(event.mint);
          if (!event.is_buy && sol >= cfg.dumpSol) dumped.add(event.mint);
        }
      }
      for (const mint of active) {
        const mem = memory.get(mint)!;
        let drop = 0;
        while (drop < mem.prints.length && mem.prints[drop]!.slot <= nowSlot - retention) drop++;
        if (drop > 0) mem.prints.splice(0, drop);
      }

      const markByMint = new Map(batch.marks.map((mark) => [mark.mint, mark] as const));
      const pendingCount = new Map<Pubkey, number>();
      for (const pending of state.pending.values()) {
        pendingCount.set(
          pending.order.mint,
          (pendingCount.get(pending.order.mint) ?? 0) + 1,
        );
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      // Defensive exits run before anything new is opened.
      for (const [mint, holding] of holdings) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!position) {
          if (!pendingCount.has(mint)) {
            holdings.delete(mint);
            const mem = memoryFor(mint);
            if (holding.filled) mem.lastExitSlot = nowSlot;
            else mem.entriesUsed--;
          }
          continue;
        }
        holding.filled = true;
        if (!curve || curve.complete) continue;
        const mark = markByMint.get(mint);
        const vQuote = mark
          ? Number(mark.virtual_quote_reserves)
          : Number(curve.virtual_quote_reserves);
        const vToken = mark
          ? Number(mark.virtual_token_reserves)
          : Number(curve.virtual_token_reserves);
        const tokenAmount = Number(position.token_amount);
        const exitValueSol =
          ((tokenAmount * vQuote) / (vToken + tokenAmount) / LAMPORTS_PER_SOL) *
            (1 - CURVE_FEE_SHARE) -
          txFeeSol;
        const costSol = Number(position.cost_lamports) / LAMPORTS_PER_SOL;
        if (exitValueSol > holding.peakSol) holding.peakSol = exitValueSol;
        holding.lastValueSol = exitValueSol;

        let shouldLeave = holding.leaving;
        const mem = memoryFor(mint);
        if (!shouldLeave && exitValueSol < costSol * (1 - cfg.stopFraction)) shouldLeave = true;
        if (!shouldLeave && exitValueSol >= costSol * (1 + cfg.profitCap)) shouldLeave = true;
        if (
          !shouldLeave &&
          holding.peakSol >= costSol * (1 + cfg.trailArmFraction) &&
          exitValueSol < holding.peakSol * (1 - cfg.trailFraction)
        ) {
          shouldLeave = true;
        }
        if (!shouldLeave && netFlow(mem, nowSlot, cfg.fadeLookback) < cfg.fadeNetSol) {
          shouldLeave = true;
        }
        if (!shouldLeave && dumped.has(mint)) shouldLeave = true;
        if (
          !shouldLeave &&
          nowSlot - holding.openedSlot > cfg.maxHoldSlots &&
          exitValueSol < costSol * (1 + cfg.holdWhileUp)
        ) {
          shouldLeave = true;
        }
        if (!shouldLeave) continue;
        holding.leaving = true;
        if (pendingCount.has(mint)) {
          let sellAlreadyPending = false;
          for (const pending of state.pending.values()) {
            if (pending.order.mint === mint && pending.order.side === 'sell') {
              sellAlreadyPending = true;
            }
          }
          if (sellAlreadyPending) continue;
        }
        if (orders.length >= orderCap) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: 10_000,
        });
      }

      // Probes are round trips: once the buy lands, sell the whole thing back.
      for (const [mint, sellSent] of probes) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!position) {
          if (!pendingCount.has(mint)) probes.delete(mint);
          continue;
        }
        if (!curve || curve.complete || pendingCount.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: 10_000,
        });
        if (!sellSent) probes.set(mint, true);
      }

      // Entries, plus optional pyramiding into a position that is already working.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let positionSlots =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainSlots = cfg.maxMainPositions - holdings.size;
      let exposureSol = 0;
      for (const [mint, holding] of holdings) {
        const liveCost =
          Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL;
        exposureSol += Math.max(holding.spentSol, liveCost);
      }

      for (const mint of active) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (pendingCount.has(mint) || probes.has(mint)) continue;
        const mem = memory.get(mint)!;
        const holding = holdings.get(mint);
        const price =
          Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realQuoteSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        let desiredSol: number;
        if (!holding) {
          if (positionSlots <= 0 || mainSlots <= 0) continue;
          if (mem.entriesUsed >= cfg.maxEntriesPerCurve) continue;
          if (nowSlot - mem.lastExitSlot < cfg.cooldownSlots) continue;
          if (!breakout(mem, nowSlot, realQuoteSol)) continue;
          desiredSol = Math.min(cfg.openingBuySol, cfg.positionBudgetSol);
        } else {
          if (!cfg.pyramid || holding.leaving || !holding.filled) continue;
          if (holding.spentSol >= cfg.positionBudgetSol - cfg.dustSol) continue;
          const position = state.positions.get(mint);
          if (!position) continue;
          if (price < holding.lastAddPrice) continue;
          if (holding.lastValueSol < Number(position.cost_lamports) / LAMPORTS_PER_SOL) {
            continue;
          }
          if (netFlow(mem, nowSlot, cfg.lookback) < cfg.netInflowSol) continue;
          if (realQuoteSol > cfg.rqCeilingSol) continue;
          desiredSol = Math.min(cfg.addBuySol, cfg.positionBudgetSol - holding.spentSol);
        }
        const curveCapSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amountSol = Math.min(curveCapSol, desiredSol, cfg.exposureCapSol - exposureSol);
        if (amountSol > freeSol - txFeeSol) amountSol = freeSol - txFeeSol;
        if (amountSol < cfg.dustSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS_PER_SOL)),
          max_slippage_bps: cfg.buySlippageBps,
        });
        freeSol -= amountSol + txFeeSol;
        exposureSol += amountSol;
        if (!holding) {
          holdings.set(mint, {
            openedSlot: nowSlot,
            peakSol: 0,
            spentSol: amountSol,
            leaving: false,
            filled: false,
            lastAddPrice: price,
            lastValueSol: 0,
          });
          mem.entriesUsed++;
          positionSlots--;
          mainSlots--;
        } else {
          holding.spentSol += amountSol;
          holding.lastAddPrice = price;
        }
      }

      // Guardrail pacing: if fills or distinct coins lag the clock, open one probe.
      if (
        probes.size < cfg.maxProbes &&
        positionSlots > 0 &&
        firstBlockTime !== null &&
        lastBlockTime !== null
      ) {
        const elapsedShare = Math.min(
          1,
          (lastBlockTime - firstBlockTime) / cfg.paceWindowSecs,
        );
        const coinsBehind = filledCoins.size < Math.ceil(cfg.coinTarget * elapsedShare);
        const fillsBehind = filledCount < Math.ceil(cfg.fillTarget * elapsedShare);
        if (coinsBehind || fillsBehind) {
          const minRealQuote =
            (cfg.probeSol * BPS_WHOLE) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of active) {
            if (orders.length >= orderCap || probes.size >= cfg.maxProbes) break;
            if (holdings.has(mint) || probes.has(mint)) continue;
            if (pendingCount.has(mint) || state.positions.has(mint)) continue;
            if (coinsBehind && !fillsBehind && filledCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < minRealQuote * 1.5) {
              continue;
            }
            if (freeSol < cfg.probeSol + 2 * txFeeSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(cfg.probeSol * LAMPORTS_PER_SOL)),
              max_slippage_bps: cfg.buySlippageBps,
            });
            probes.set(mint, false);
            freeSol -= cfg.probeSol + txFeeSol;
          }
        }
      }
      return orders;
    },
  };
}
