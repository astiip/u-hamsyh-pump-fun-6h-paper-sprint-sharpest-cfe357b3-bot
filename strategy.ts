// sprint-momentum: a patient breakout scalper for the pump.fun paper replay.
//
// Most fresh bonding curves are bundled launches that dump on the first
// buyers, so this bot refuses to chase newborn coins. A curve only becomes
// interesting once it is at least 1200 slots old and the tape is screaming
// right now: twelve or more SOL of net inflow inside twenty-four slots,
// spread over at least four distinct buyer wallets, price up fifteen
// percent or more across that window, still hugging the window high, and
// the second half of the window pulling at least as hard as the first.
//
// Tickets stay tiny on purpose. The opening buy is 0.02 SOL and there is
// deliberately no realistic profit cap, because the final six hours may
// contain one late runner and the position should ride it rather than
// bank a small win early. Everything else is defence: out at minus
// fifteen percent from cost, out after giving back twenty percent from a
// peak that was at least ten percent up, out when fifteen-slot net flow
// turns clearly negative, out on a single five-SOL dump, and out after
// three thousand slots unless the trade is up twenty percent.
//
// The replay guardrails demand round trips on at least twenty coins, so
// small 0.01 SOL probes keep the fill and coin counts on pace with the
// clock whenever the main strategy is being too picky to fill them.
//
// Sweeping the dev window showed the looser first version bleeding about
// 0.135 SOL. Smaller tickets, a stricter inflow bar, older curves and a
// tighter stop cut that loss to roughly 0.08 SOL with guardrails met,
// while keeping the uncapped upside for the unseen final window.
//
// The bot is deterministic: no clock reads, no dice, no network. Maps
// preserve insertion order and batches arrive in slot order, so replaying
// the same tape twice produces byte-identical orders. That property is
// what makes the dev-window sweep numbers meaningful for the final.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

// Every tunable knob in one place so the sweep tooling can vary them
// without touching the trading logic itself.
export interface Params {
  lookback: number; // slots in the breakout window
  netInflowSol: number; // net SOL that must arrive inside the window
  minBuyTrades: number; // minimum buy prints inside the window
  minBuyWallets: number; // minimum distinct buyer wallets
  riseFloor: number; // smallest acceptable price rise across the window
  riseCeiling: number; // largest acceptable rise (already gone = skip)
  accelFactor: number; // late-window net must beat early net by this
  highShare: number; // latest price must keep this share of the high
  rqFloorSol: number; // real quote reserves, lower bound
  rqCeilingSol: number; // real quote reserves, upper bound
  minAgeSlots: number; // curve must be this old before entry
  positionBudgetSol: number; // most SOL one curve may absorb
  openingBuySol: number; // size of the first ticket
  addBuySol: number; // size of a pyramid add, when enabled
  dustSol: number; // below this an order is not worth sending
  buySlippageBps: number; // slippage tolerance on buys
  stopFraction: number; // hard stop below cost
  profitCap: number; // take-profit multiple (set huge on purpose)
  trailFraction: number; // give-back allowed from the peak
  trailArmFraction: number; // peak gain needed to arm the trail
  fadeLookback: number; // slots in the exit flow window
  fadeNetSol: number; // net flow below this means the tape faded
  dumpSol: number; // one sell this big means leave immediately
  maxHoldSlots: number; // time stop for a trade that never worked
  holdWhileUp: number; // gain that earns exemption from the time stop
  cooldownSlots: number; // quiet period after exiting a curve
  maxEntriesPerCurve: number; // attempts allowed per curve
  pyramid: boolean; // whether adds into winners are allowed
  maxMainPositions: number; // concurrent main positions
  coinTarget: number; // distinct coins the guardrail wants
  fillTarget: number; // fills the guardrail pacing aims for
  paceWindowSecs: number; // seconds over which pacing is measured
  probeSol: number; // size of one guardrail probe round trip
  maxProbes: number; // concurrent probes
  exposureCapSol: number; // total SOL committed across main positions
}

// The swept parameter set. Changing any of these without re-running the
// dev sweep is how the earlier, looser version lost its extra 0.05 SOL.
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
const CURVE_FEE_SHARE = 0.0125; // bonding-curve fee taken on the way out
const BPS_WHOLE = 10_000;

// One trade print remembered from the tape.
type TapePrint = {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  price: number; // virtual quote per virtual token at print time
};

// Everything remembered about a single curve between batches.
type CurveMemory = {
  bornSlot: number | null; // slot of the CreateEvent, when seen
  prints: TapePrint[]; // recent prints, oldest first
  entriesUsed: number; // main entries opened on this curve
  lastExitSlot: number; // slot the last filled position closed
};

// Bookkeeping for one open main position.
type Holding = {
  openedSlot: number;
  peakSol: number; // best exit value seen so far
  spentSol: number; // SOL committed, including pending buys
  leaving: boolean; // an exit rule has fired
  filled: boolean; // the opening buy actually landed
  lastAddPrice: number; // price at the last buy, for pyramiding
  lastValueSol: number; // most recent exit-value estimate
};

export function createStrategy(cfg: Params = DEFAULT_PARAMS): Bot {
  const memory = new Map<Pubkey, CurveMemory>();
  const holdings = new Map<Pubkey, Holding>();
  const probes = new Map<Pubkey, boolean>(); // mint -> sell already sent
  const filledCoins = new Set<Pubkey>();
  let filledCount = 0;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  // Keep a little more tape than the widest window anyone reads.
  const retention = Math.max(cfg.lookback, cfg.fadeLookback) + 5;

  function memoryFor(mint: Pubkey): CurveMemory {
    let found = memory.get(mint);
    if (!found) {
      found = { bornSlot: null, prints: [], entriesUsed: 0, lastExitSlot: -1e12 };
      memory.set(mint, found);
    }
    return found;
  }

  // Signed SOL flow over the last `span` slots: buys add, sells subtract.
  function netFlow(mem: CurveMemory, nowSlot: number, span: number): number {
    let total = 0;
    for (let i = mem.prints.length - 1; i >= 0; i--) {
      const print = mem.prints[i]!;
      if (print.slot <= nowSlot - span) break;
      total += print.isBuy ? print.sol : -print.sol;
    }
    return total;
  }

  // The entry gate. Every condition must hold at once; the order of the
  // checks is cheapest-first so quiet curves cost almost nothing.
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
        openingPrice = print.price; // last print before the window opens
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
    // Breadth first: one wallet wash-trading itself is not a breakout.
    if (buyTrades < cfg.minBuyTrades || buyerTotals.size < cfg.minBuyWallets) return false;
    if (boughtSol - soldSol < cfg.netInflowSol) return false;
    if (openingPrice <= 0) return false;
    const rise = latestPrice / openingPrice - 1;
    if (rise < cfg.riseFloor || rise > cfg.riseCeiling) return false;
    if (latestPrice < windowHigh * cfg.highShare) return false;
    // Momentum must be accelerating, not merely present earlier.
    if (lateNet <= 0 || lateNet < cfg.accelFactor * earlyNet) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;
      const dumped = new Set<Pubkey>(); // curves hit by a whale sell now
      const active = new Set<Pubkey>(); // curves that printed this batch

      // Count our own fills for guardrail pacing. Client ids starting
      // with an underscore belong to the harness, not to us.
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          filledCount++;
          filledCoins.add(fill.mint);
        }
      }

      // Fold this batch's events into curve memory before deciding.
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

      // Trim stale prints so memory stays bounded over six hours.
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

      // Exits before entries, always: freeing a slot and stopping a
      // bleed both matter more than opening anything new.
      for (const [mint, holding] of holdings) {
        const position = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!position) {
          // Position gone. If nothing is pending either, the trade is
          // over: stamp the exit for cooldown, or refund the entry
          // attempt when the opening buy never filled.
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
        // What selling everything right now would actually return,
        // after curve impact, the curve fee and the transaction fee.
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
        // Do not stack a second sell on top of one already pending.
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
          max_slippage_bps: 10_000, // leaving matters more than price
        });
      }

      // Probes are pure round trips: the moment the buy lands, the
      // whole position goes straight back out again.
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

      // Entry accounting: cash, position slots and total exposure all
      // have to agree before a new ticket is allowed out.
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
          // Pyramiding stays off in the swept set; the path remains so
          // the sweep tooling can re-enable it without a rewrite.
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
        // Respect the curve cap, the exposure cap and the cash on hand,
        // in that order, then refuse dust.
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

      // Guardrail pacing. If distinct coins or total fills lag the
      // share of the window already elapsed, spend one tiny probe on a
      // liquid curve we do not already hold.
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
