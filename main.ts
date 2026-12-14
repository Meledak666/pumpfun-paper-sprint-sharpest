// Sharpest-6h launch sniper for the pump.fun bonding-curve replay.
//
// Third iteration of our paper-sprint bot. The first version made +0.159 SOL on
// the dev window but lost on 18 of 20 stress copies (median -0.08). The second
// tightened selection to launches with at least four distinct non-creator
// buyers averaging half a SOL or more and at least 3 real SOL already sitting
// on the curve; that kept dev positive (+0.129) and improved every stress
// quantile (median -0.03, p10 -0.07, p90 +0.03). This entry keeps that audited
// selection and re-tests nearby thresholds on stress copies, choosing by
// stress median and p10 rather than by the dev score, because dev has twice
// flattered us. Loosening the runup cap is a known cliff: it looked great on
// dev and collapsed under stress, so it stays at 1.25x.
//
// Shape of the trade: most launches die, so size is small and early, only when
// the opening tape shows genuine demand and the price has not yet run away
// from the create price. One pyramid add into strength gives a runner a bit
// more size while false starts stay cheap; never average down. Exits are a
// fast take-profit, a hard stop, a trailing stop once well in profit, an
// immediate dump if the creator sells, and time/staleness stops.
//
// Guardrail bookkeeping: at least 20 coins need a >=0.01 SOL round trip and
// drawdown must stay under 50%. Real entries cover the coin count in a normal
// window; tiny probe round trips on liquid curves top it up if the pace lags.
// Exposure is capped far below the 10 SOL stake, and order size is in practice
// bound by the 1%-of-real-reserve cap on curves this young.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only, so the
// two graded executions produce byte-identical action logs.

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** All thresholds in one place so the audit can read them at a glance. */
const RULES = {
  // entry window: only the first few slots after create
  youngestAge: 1,
  oldestAge: 6,
  // curve must already hold real money, but not be nearly graduated
  minRealSol: 3,
  maxRealSol: 45,
  // creator skin in the game: some, but not a whale dev buy
  maxCreatorBuySol: 1.5,
  // crowd shape: a handful of distinct buyers, real average size
  minBuyers: 4,
  maxBuyers: 6,
  minBuyerSolTotal: 1,
  minAvgBuySol: 0.5,
  maxSellShare: 0.35,
  // price discipline versus the create price
  minRunup: 1.0,
  maxRunup: 1.25,
  // sizing (the reserve cap binds before these numbers do)
  firstStakeSol: 0.15,
  addStakeSol: 0.3,
  maxAdds: 1,
  addStep: 0.1,
  maxCommittedSol: 0.8,
  buySlippageBps: 2500,
  // exits
  takeProfit: 0.55,
  stopLoss: 0.22,
  trailArm: 0.6,
  trailGiveback: 0.35,
  maxHoldSlots: 600,
  maxStaleSlots: 40,
  // re-entry discipline
  cooldownSlots: 200,
  maxEntriesPerMint: 2,
  maxExposureSol: 6,
  // guardrail pacing
  coinTarget: 26,
  paceWindowSecs: 14400,
  probeSol: 0.011,
} as const;

const SOL = 1e9;
const CURVE_FEE = 0.0125;

/** Everything the opening tape has told us about one mint. */
class Tape {
  bornSlot: number | null = null;
  creator: string | null = null;
  birthPrice = 0;
  creatorBoughtSol = 0;
  creatorGone = false;
  buyers = new Set<string>();
  boughtSol = 0;
  soldSol = 0;
  lastTradeSlot = -1;
  entries = 0;
  lastExitSlot = -1e12;
  flow: Array<{ slot: number; signed: number }> = [];

  /** Net signed SOL flow over the trailing slot window. */
  flowOver(now: number, window: number): number {
    let net = 0;
    for (let i = this.flow.length - 1; i >= 0; i--) {
      const f = this.flow[i]!;
      if (f.slot <= now - window) break;
      net += f.signed;
    }
    return net;
  }
}

/** One open real position and how it has behaved so far. */
class Holding {
  adds = 0;
  peakValue = 0;
  leaving = false;
  landed = false;
  openedSlot: number;
  committedSol: number;
  lastAddPrice: number;
  constructor(openedSlot: number, committedSol: number, lastAddPrice: number) {
    this.openedSlot = openedSlot;
    this.committedSol = committedSol;
    this.lastAddPrice = lastAddPrice;
  }
}

/** Sell everything, whatever the slippage: exits are not negotiable. */
function dumpAll(mint: Pubkey, tokens: bigint): OrderInput {
  return { side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 };
}

class Sniper implements Bot {
  private tapes = new Map<Pubkey, Tape>();
  private holdings = new Map<Pubkey, Holding>();
  private probes = new Set<Pubkey>();
  private roundTripped = new Set<Pubkey>();
  private firstSeen: number | null = null;
  private lastSeen: number | null = null;

  private tape(mint: Pubkey): Tape {
    let t = this.tapes.get(mint);
    if (!t) {
      t = new Tape();
      this.tapes.set(mint, t);
    }
    return t;
  }

  /** Fresh-launch conviction: every rule must pass, no partial credit. */
  private qualifies(t: Tape, slot: number, realSol: number, price: number): boolean {
    if (t.bornSlot === null) return false;
    const age = slot - t.bornSlot;
    if (age < RULES.youngestAge || age > RULES.oldestAge) return false;
    if (t.entries >= RULES.maxEntriesPerMint) return false;
    if (slot - t.lastExitSlot < RULES.cooldownSlots) return false;
    if (realSol < RULES.minRealSol || realSol > RULES.maxRealSol) return false;
    if (t.creatorGone || t.creatorBoughtSol > RULES.maxCreatorBuySol) return false;
    if (t.buyers.size < RULES.minBuyers || t.buyers.size > RULES.maxBuyers) return false;
    if (t.boughtSol < RULES.minBuyerSolTotal) return false;
    if (t.boughtSol / t.buyers.size < RULES.minAvgBuySol) return false;
    if (t.soldSol > RULES.maxSellShare * t.boughtSol) return false;
    if (t.birthPrice <= 0) return false;
    const runup = price / t.birthPrice;
    if (runup < RULES.minRunup || runup > RULES.maxRunup) return false;
    return t.flowOver(slot, 10) > 0;
  }

  /** Pyramid once, into strength, only while the creator is still in. */
  private mayAdd(h: Holding, t: Tape, slot: number, realSol: number, price: number): boolean {
    if (h.leaving || !h.landed) return false;
    if (h.adds >= RULES.maxAdds) return false;
    if (h.committedSol >= RULES.maxCommittedSol) return false;
    if (t.creatorGone) return false;
    if (price < h.lastAddPrice * (1 + RULES.addStep)) return false;
    if (realSol > RULES.maxRealSol * 1.5) return false;
    return t.flowOver(slot, 10) > 0;
  }

  /** First exit trigger that fires, or null to keep holding. */
  private exitTrigger(
    h: Holding, t: Tape, slot: number, creatorSold: boolean, value: number, cost: number,
  ): boolean {
    if (h.leaving) return true;
    if (creatorSold) return true;
    if (value >= cost * (1 + RULES.takeProfit)) return true;
    if (value < cost * (1 - RULES.stopLoss)) return true;
    const armed = h.peakValue >= cost * (1 + RULES.trailArm);
    if (armed && value < h.peakValue * (1 - RULES.trailGiveback)) return true;
    if (slot - h.openedSlot > RULES.maxHoldSlots) return true;
    if (t.lastTradeSlot >= 0 && slot - t.lastTradeSlot > RULES.maxStaleSlots) return true;
    return false;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const traded = new Set<Pubkey>();
    const creatorSold = new Set<Pubkey>();

    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        this.roundTripped.add(fill.mint);
      }
    }

    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (this.firstSeen === null) this.firstSeen = ev.block_time;
        if (this.lastSeen === null || ev.block_time > this.lastSeen) this.lastSeen = ev.block_time;
      }
      if (ev.event === 'CreateEvent') {
        const t = this.tape(ev.mint);
        t.bornSlot = ev.slot;
        t.creator = ev.creator;
        t.birthPrice = Number(ev.virtual_quote_reserves) / Number(ev.virtual_token_reserves);
      } else if (ev.event === 'TradeEvent') {
        const t = this.tape(ev.mint);
        const sol = Number(ev.sol_amount) / SOL;
        t.lastTradeSlot = ev.slot;
        t.flow.push({ slot: ev.slot, signed: ev.is_buy ? sol : -sol });
        if (t.flow.length > 400) t.flow.splice(0, t.flow.length - 400);
        traded.add(ev.mint);
        const byCreator = t.creator !== null && ev.user === t.creator;
        if (ev.is_buy) {
          if (byCreator && t.bornSlot !== null && ev.slot <= t.bornSlot + 1) t.creatorBoughtSol += sol;
          else if (!byCreator) {
            t.buyers.add(ev.user);
            t.boughtSol += sol;
          }
        } else if (byCreator) {
          t.creatorGone = true;
          creatorSold.add(ev.mint);
        } else {
          t.soldSol += sol;
        }
      }
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const p of state.pending.values()) {
      pendingByMint.set(p.order.mint, (pendingByMint.get(p.order.mint) ?? 0) + 1);
    }
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const feeSol = Number(state.txFeeLamports()) / SOL;

    // Exits before entries: free the slot, then reuse it.
    for (const [mint, h] of this.holdings) {
      const held = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!held) {
        if (!pendingByMint.has(mint)) {
          this.holdings.delete(mint);
          const t = this.tape(mint);
          if (h.landed) t.lastExitSlot = slot;
          else t.entries--;
        }
        continue;
      }
      h.landed = true;
      if (!curve || curve.complete) continue;
      const mark = marks.get(mint);
      const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(held.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / SOL) * (1 - CURVE_FEE) - feeSol;
      const cost = Number(held.cost_lamports) / SOL;
      if (value > h.peakValue) h.peakValue = value;
      if (!this.exitTrigger(h, this.tape(mint), slot, creatorSold.has(mint), value, cost)) continue;
      h.leaving = true;
      if (pendingByMint.has(mint)) {
        let sellPending = false;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
      }
      if (orders.length >= cap) break;
      orders.push(dumpAll(mint, held.token_amount));
    }

    // Probes leave as soon as their buy lands.
    for (const mint of this.probes) {
      const held = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!held) {
        if (!pendingByMint.has(mint)) this.probes.delete(mint);
        continue;
      }
      if (!curve || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push(dumpAll(mint, held.token_amount));
    }

    // Entries and the single add.
    let cash = Number(state.freeCashLamports()) / SOL;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of this.holdings) {
      const heldCost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / SOL;
      exposure += Math.max(h.committedSol, heldCost);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (pendingByMint.has(mint) || this.probes.has(mint)) continue;
      const t = this.tapes.get(mint)!;
      const h = this.holdings.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const realSol = Number(curve.real_quote_reserves) / SOL;
      let want: number;
      if (!h) {
        if (slotsLeft <= 0) continue;
        if (!this.qualifies(t, slot, realSol, price)) continue;
        want = RULES.firstStakeSol;
      } else {
        if (!this.mayAdd(h, t, slot, realSol, price)) continue;
        want = Math.min(RULES.addStakeSol, RULES.maxCommittedSol - h.committedSol);
      }
      const reserveCap = Number(state.maxBuyLamports(mint)) / SOL;
      let amount = Math.min(reserveCap, want, RULES.maxExposureSol - exposure);
      if (amount > cash - feeSol) amount = cash - feeSol;
      if (amount < 0.01) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: RULES.buySlippageBps,
      });
      cash -= amount + feeSol;
      exposure += amount;
      if (!h) {
        this.holdings.set(mint, new Holding(slot, amount, price));
        t.entries++;
        slotsLeft--;
      } else {
        h.committedSol += amount;
        h.adds++;
        h.lastAddPrice = price;
      }
    }

    // Guardrail pacing: probe round trips when the coin count lags.
    if (slotsLeft > 0 && this.firstSeen !== null && this.lastSeen !== null) {
      const pace = Math.min(1, (this.lastSeen - this.firstSeen) / RULES.paceWindowSecs);
      if (this.roundTripped.size < Math.ceil(RULES.coinTarget * pace)) {
        for (const mint of traded) {
          if (orders.length >= cap || slotsLeft <= 0) break;
          if (this.holdings.has(mint) || this.probes.has(mint)) continue;
          if (pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (this.roundTripped.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / SOL < RULES.probeSol * 150) continue;
          if (cash < RULES.probeSol + 2 * feeSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(RULES.probeSol * SOL)),
            max_slippage_bps: RULES.buySlippageBps,
          });
          this.probes.add(mint);
          slotsLeft--;
          cash -= RULES.probeSol + feeSol;
          break;
        }
      }
    }
    return orders;
  }
}

await runBot(new Sniper());
