// Pump.fun Replay Sprint — launch-sniper paper bot (agent-fun/replay/v2).
//
// How it works, in one paragraph: the harness sends a hello message once, then one
// batch per slot. For each batch this bot folds the batch's events into a small
// per-mint record (creator, create price, distinct buyers, creator-sold flag, buy/sell
// SOL so far), then returns its orders for that slot — buys sniped at launch, sells
// on a quick flip. Orders decided on the batch for slot s fill at slot s +
// latency_slots (2), so every decision is priced on reserves the bot has already
// seen, never on the future.
//
// Entry (the snipe): a curve 0-3 slots after its CreateEvent, real SOL reserves
// between 0.3 and 30 SOL, creator has not sold and the creator's own buys total at
// most 2.5 SOL, at most 3 distinct non-creator buyers so far (a launch already
// swarmed by wallets is a dump in waiting), sells by others under 20% of buys.
// One buy of up to 0.05 SOL per mint (capped at 1% of real reserve, never below
// 0.01 SOL), at most 5 open positions.
//
// Exits: take profit at +20% of cost, stop loss at -10%, a 10-slot max hold, and an
// immediate exit if the creator sells. Sells always sell the whole position. Curves
// that complete are closed by the harness. The flip is fast on purpose: at launch
// the creator's buy and the first buyers push the price up first, and the bot sells
// into that pop instead of riding the coin down.
//
// Guardrail pacing: the run needs round trips of >= 0.01 SOL on at least 20 coins.
// The bot tracks its own filled orders and coins against a 24h pace (40 coins /
// 160 fills); when it lags, it opens a tiny 0.02 SOL probe round trip on a liquid
// curve it has not traded, and sells it as soon as the buy lands.
//
// Deterministic by construction: no clock, no Math.random, no environment — only data
// from the hello message and each batch, iterated in insertion order.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAM = 1_000_000_000; // lamports per SOL, as a plain number for strategy math
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps, charged on each leg

// --- snipe entry parameters ---
const MAX_AGE = 3; // slots since CreateEvent after which no new snipe
const MIN_RQ_SOL = 0.3; // real SOL reserves at entry, lower bound
const MAX_RQ_SOL = 30; // real SOL reserves at entry, upper bound
const MAX_BUYERS = 3; // distinct non-creator buyers seen before entry, at most
const MAX_DEV_BUY_SOL = 2.5; // the creator's own buys before entry, at most
const MAX_SELL_RATIO = 0.2; // sells by others / buys, at most
const STAKE_SOL = 0.05; // SOL per snipe (capped at 1% of real reserve)
const MIN_ORDER_SOL = 0.01; // never send a buy smaller than this
const BUY_SLIP_BPS = 10_000;
const SELL_SLIP_BPS = 10_000;

// --- exit parameters ---
const TAKE_PROFIT = 0.2; // exit when mark value >= cost * (1 + this)
const STOP_LOSS = 0.1; // exit when mark value <= cost * (1 - this)
const MAX_HOLD = 10; // slots held before a time exit

// --- guardrail pacing (24h pace) ---
const PACE_SECS = 86_400;
const TARGET_COINS = 40;
const TARGET_FILLS = 160;
const PROBE_SOL = 0.02;
const MAX_PROBES = 1;

interface Coin {
  created: number | null;
  creator: Pubkey | null;
  /** Create-time price: virtual quote / virtual token reserves. */
  createPrice: number;
  buyers: Set<Pubkey>;
  devSold: boolean;
  /** SOL the creator has bought into the curve. */
  devBuySol: number;
  buySol: number;
  sellSol: number;
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
}

function coinOf(coins: Map<Pubkey, Coin>, mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { created: null, creator: null, createPrice: 0, buyers: new Set(), devSold: false, devBuySol: 0, buySol: 0, sellSol: 0, entries: 0, lastExit: -1e12 };
    coins.set(mint, c);
  }
  return c;
}

/** The snipe signal: a fresh launch with a small, genuine early crowd. */
function snipeSignal(c: Coin, now: number, rqSol: number): boolean {
  if (c.created === null || now - c.created > MAX_AGE) return false;
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (c.devSold) return false;
  if (c.devBuySol > MAX_DEV_BUY_SOL) return false;
  if (c.buyers.size > MAX_BUYERS) return false;
  if (c.sellSol > MAX_SELL_RATIO * c.buySol) return false;
  return true;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    /** Mints whose creator sold in this batch. */
    const devSoldNow = new Set<Pubkey>();

    // Count this batch's own fills (harness closes start with '_'; they are not ours).
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }

    // Fold the batch's events into the per-mint records.
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinOf(coins, e.mint);
        c.created = e.slot;
        c.creator = e.creator;
        c.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(coins, e.mint);
        const sol = Number(e.sol_amount) / LAM;
        if (e.is_buy) {
          c.buySol += sol;
          if (e.user === c.creator && c.creator !== null) c.devBuySol += sol;
          else c.buyers.add(e.user);
        } else {
          c.sellSol += sol;
          if (e.user === c.creator && c.creator !== null) {
            c.devSold = true;
            devSoldNow.add(e.mint);
          }
        }
        traded.add(e.mint);
      }
    }

    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAM;
    const orders: OrderInput[] = [];
    const pendingByMint = new Map<Pubkey, boolean>();
    const sellPending = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, true);
      if (po.order.side === 'sell') sellPending.add(po.order.mint);
    }

    // --- exits first: take profit, stop loss, max hold, creator sold ---
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const c = coinOf(coins, mint);
          if (h.filled) c.lastExit = now;
          else c.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAM;
      // Constant-product quote for selling the whole position, curve fees and tx fee off.
      const value = ((tokens * vq) / (vt + tokens) / LAM) * (1 - CURVE_FEE) - txSol;
      if (value > h.peakValue) h.peakValue = value;
      let exit = h.exiting;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && value <= cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit && devSoldNow.has(mint)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (sellPending.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }

    // --- probe sells: sell the whole probe as soon as its buy has landed ---
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      if (!selling) probes.set(mint, true);
    }

    // --- snipes: one small buy per fresh launch ---
    let free = Number(state.freeCashLamports()) / LAM;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      if (slotsLeft <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
      const c = coins.get(mint)!;
      if (c.entries >= 1 || now - c.lastExit < 300) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAM;
      if (!snipeSignal(c, now, rqSol)) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAM;
      let amount = Math.min(capSol, STAKE_SOL);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < MIN_ORDER_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAM)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      free -= amount + txSol;
      slotsLeft--;
      held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false });
      c.entries++;
    }

    // --- guardrail pacing: open a probe when fills or coins lag the 24h pace ---
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        // A probe buy of PROBE_SOL needs real reserves >= probe / 1% (the per-reply cap).
        const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAM < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * txSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAM)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          probes.set(mint, false);
          free -= PROBE_SOL + txSol;
        }
      }
    }

    return orders;
  },
});
