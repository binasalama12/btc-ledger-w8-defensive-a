// Defensive-A — a near-passive BTC Ledger bot.
//
// Why so quiet? The prize only requires at least one filled trade, but the
// score is final BTC multiplied by (1 - worst drawdown). Every extra trade
// pays the 0.3% fee twice over (in and out) and every hour spent holding a
// volatile asset risks a drawdown that is multiplied against the whole
// balance. So the cheapest eligible strategy is: make ONE small, early
// trade, get out quickly, and then sit in BTC for the rest of the window.
//
// Plan:
//   * Steps 0..7: just watch, recording closes.
//   * Step 8: rank the assets by their trailing 8-step return. When the
//     line of the current leader itself arrives, buy it with pct 20 (the
//     market minimum). The moment that order is placed the phase flips to
//     "buy-ordered", so the other assets' lines in the same step cannot
//     place a second order — one trade means one trade.
//   * While holding: sell everything (pct 100) as soon as the latest close
//     is +1.5% or -1.5% versus the entry close, or once 16 steps have been
//     held, whichever comes first.
//   * If the buy order lapses (the asset has no candle on the next step),
//     stay out forever. Chasing a second entry would break the whole idea.
//
// The bot keeps an exact bigint mirror of the account: buys are sized from
// total equity (BTC balance plus every position marked at its latest
// close), fills happen at the next candle's open with the 0.3% fee, and a
// pending order is settled — or dropped as lapsed — when a line arrives,
// before that line's decision is made.

import * as readline from "node:readline";

// ---------------------------------------------------------------------------
// Constants of the strategy (kept together so tuning is a one-line change).
// ---------------------------------------------------------------------------
const ENTRY_STEP = 8; // decide the single entry on this step
const ENTRY_PCT = 20; // market minimum size, percent of total equity
const TAKE_PROFIT_PPM = 1_015_000n; // +1.5% versus the entry close
const STOP_LOSS_PPM = 985_000n; //     -1.5% versus the entry close
const MAX_HOLD_STEPS = 16; //          time stop, counted from the fill step
const TRAILING_STEPS = 8; //           momentum look-back for picking the leader

const ONE = 1_000_000_000_000n; // starting BTC balance, in pBTC
const SCALE = 1_000_000_000_000n; // quantities are counted in 10^-12 units
const FEE_NUM = 9_970n; // 0.3% fee: keep 9970 / 10000 of every fill
const FEE_DEN = 10_000n;

// ---------------------------------------------------------------------------
// Account mirror types.
// ---------------------------------------------------------------------------
type PendingOrder = {
  side: "buy" | "sell";
  step: number; // step on which the order was decided
  spend: bigint; // buy only: pBTC reserved for the purchase
  qty: bigint; // sell only: quantity to hand over at the fill
};

type AssetState = {
  closes: bigint[]; // one close per step on which this asset appeared
  mark: bigint; // latest close seen (0 before the first line)
  qty: bigint; // quantity currently held
  pending: PendingOrder | null;
};

// The whole strategy is this little phase machine. "buy-ordered" and
// "sell-ordered" exist as separate phases (rather than re-deriving the
// state from the pending order) because the lock must engage at placement
// time, in the middle of a step, before any other asset's line is read.
type Phase =
  | "watching" // no trade yet, waiting for the entry step
  | "buy-ordered" // the one buy is placed, waiting for its fill or lapse
  | "holding" // position is open, watching for an exit trigger
  | "sell-ordered" // exit order placed, waiting for its fill or lapse
  | "done" // round trip finished: BTC forever
  | "stuck-out"; // the buy lapsed: stay out forever

const ASSET_NAMES = ["ETH", "SOL", "RAY"] as const;
type AssetName = (typeof ASSET_NAMES)[number];

const assets = new Map<AssetName, AssetState>();
for (const name of ASSET_NAMES) {
  assets.set(name, { closes: [], mark: 0n, qty: 0n, pending: null });
}

let btcBalance = ONE;
let phase: Phase = "watching";
let heldAsset: AssetName | null = null; // asset of the buy (ordered or held)
let entryClose = 0n; // close on the entry decision line
let fillStep = -1; // step on which the buy filled

// Step counting: a step is a distinct timestamp, numbered from 0 in the
// order timestamps first appear.
let currentStep = -1;
let lastTimestamp: string | null = null;

// Marked value of a quantity at a price, exactly as the ledger computes it.
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

// Total equity E: BTC balance plus all positions at their latest close.
function totalEquity(): bigint {
  let total = btcBalance;
  for (const state of assets.values()) {
    if (state.qty > 0n && state.mark > 0n) total += valueOf(state.qty, state.mark);
  }
  return total;
}

// pBTC already committed to buy orders that have not filled yet.
function reservedSpends(): bigint {
  let total = 0n;
  for (const state of assets.values()) {
    if (state.pending !== null && state.pending.side === "buy") {
      total += state.pending.spend;
    }
  }
  return total;
}

// Settle this asset's pending order against the candle that just arrived.
// A fill happens only when this candle is exactly one step after the order
// was placed, at this candle's open; a larger gap means the order lapsed.
function settlePending(
  name: AssetName,
  state: AssetState,
  open: bigint,
): void {
  const order = state.pending;
  if (order === null) return;
  state.pending = null;

  if (currentStep !== order.step + 1) {
    // Lapsed. A lapsed buy ends the strategy (stay out forever); a lapsed
    // sell simply returns us to holding, so the exit can be tried again on
    // this very line — the trigger that caused it is presumably still true.
    if (order.side === "buy") {
      phase = "stuck-out";
      heldAsset = null;
    } else if (phase === "sell-ordered") {
      phase = "holding";
    }
    return;
  }

  if (order.side === "buy") {
    const afterFee = (order.spend * FEE_NUM) / FEE_DEN;
    state.qty = (afterFee * SCALE) / open;
    btcBalance -= order.spend;
    fillStep = currentStep;
    phase = "holding";
  } else {
    const gross = valueOf(order.qty, open);
    btcBalance += (gross * FEE_NUM) / FEE_DEN;
    state.qty -= order.qty;
    if (state.qty <= 0n) {
      state.qty = 0n;
      phase = "done";
      heldAsset = null;
    } else if (phase === "sell-ordered") {
      // A partial sell should not happen (we always sell pct 100), but if
      // the mirror ever disagrees, keep managing what is left.
      phase = "holding";
    }
  }
}

// Trailing return of an asset as an exact fraction latest/old, where "old"
// is the close TRAILING_STEPS steps before the latest one (or the earliest
// close on record when the history is shorter than that).
function trailingFraction(state: AssetState): { num: bigint; den: bigint } {
  const closes = state.closes;
  const latest = closes[closes.length - 1];
  const backIndex = Math.max(0, closes.length - 1 - TRAILING_STEPS);
  return { num: latest, den: closes[backIndex] };
}

// Is `candidate` strictly ahead of `incumbent` on trailing return?
// Compared by cross-multiplication, so no floating point is involved.
function isAhead(
  candidate: { num: bigint; den: bigint },
  incumbent: { num: bigint; den: bigint },
): boolean {
  return candidate.num * incumbent.den > incumbent.num * candidate.den;
}

// Decide the answer for one input line. `state`/`open`/`close` describe the
// asset named on the line; the pending order for that asset has already
// been settled and its close has already been recorded by the caller.
function decide(name: AssetName, state: AssetState, close: bigint): string {
  const hold = JSON.stringify({ action: "hold" });

  // While any order for this asset is still pending, do nothing with it.
  if (state.pending !== null) return hold;

  // --- The single entry -------------------------------------------------
  if (phase === "watching" && currentStep === ENTRY_STEP) {
    // Rank every asset that has a price history. Assets whose line for
    // this step has not arrived yet are ranked on their latest close,
    // which is the best information available at this moment.
    let leader: AssetName | null = null;
    let leaderReturn: { num: bigint; den: bigint } | null = null;
    for (const otherName of ASSET_NAMES) {
      const other = assets.get(otherName)!;
      if (other.closes.length === 0) continue;
      const fraction = trailingFraction(other);
      if (leaderReturn === null || isAhead(fraction, leaderReturn)) {
        leader = otherName;
        leaderReturn = fraction;
      }
    }

    // Only the leader may be bought, and only on its own line.
    if (leader !== name) return hold;

    const equity = totalEquity();
    const spend = (equity * BigInt(ENTRY_PCT)) / 100n;
    if (spend <= 0n) return hold;
    // The ledger rejects a buy that overruns the unreserved BTC balance.
    if (spend > btcBalance - reservedSpends()) return hold;

    state.pending = { side: "buy", step: currentStep, spend, qty: 0n };
    heldAsset = name;
    entryClose = close;
    // Lock the machine NOW, at placement time — not at fill time. Without
    // this, the remaining lines of this same step would each see a fresh
    // "watching" state and could place extra orders.
    phase = "buy-ordered";
    return JSON.stringify({ action: "buy", pct: ENTRY_PCT });
  }

  // --- The single exit --------------------------------------------------
  if (phase === "holding" && heldAsset === name && state.qty > 0n) {
    // Triggers are judged on this close, but the sell fills at the NEXT
    // candle's open, so the realized exit can land a little past the
    // ±1.5% band. That slippage is acceptable here: the position is only
    // 20% of equity, and the time stop below caps how long it can drift.
    const scaledClose = close * 1_000_000n;
    const hitTarget = scaledClose >= entryClose * TAKE_PROFIT_PPM;
    const hitStop = scaledClose <= entryClose * STOP_LOSS_PPM;
    const heldLongEnough = currentStep - fillStep >= MAX_HOLD_STEPS;
    if (!hitTarget && !hitStop && !heldLongEnough) return hold;

    // Sell pct 100: sizing the order off the full equity (pct 100 of E)
    // always covers the whole position, but run the ledger's own sell
    // formula anyway so the mirrored quantity matches its books exactly.
    let sellQty = (totalEquity() * SCALE) / close;
    if (sellQty >= state.qty) sellQty = state.qty;
    if (sellQty <= 0n) return hold;

    state.pending = { side: "sell", step: currentStep, spend: 0n, qty: sellQty };
    phase = "sell-ordered";
    return JSON.stringify({ action: "sell", pct: 100 });
  }

  // Every other phase (buy-ordered, sell-ordered, done, stuck-out) and
  // every non-entry step: hold.
  return hold;
}

// ---------------------------------------------------------------------------
// Line loop: one JSON decision line out for every candle line in.
// ---------------------------------------------------------------------------
type CandleLine = {
  asset: string;
  t: number;
  open: string;
  close: string;
};

const reader = readline.createInterface({ input: process.stdin });

reader.on("line", (rawLine) => {
  const raw = rawLine.trim();
  if (raw === "") return; // blank lines carry no candle; emit nothing

  const candle = JSON.parse(raw) as CandleLine;
  const stamp = String(candle.t);
  if (stamp !== lastTimestamp) {
    lastTimestamp = stamp;
    currentStep += 1;
  }

  const name = candle.asset as AssetName;
  const state = assets.get(name);
  if (state === undefined) {
    // An asset outside the known three: nothing to mirror, still answer.
    process.stdout.write(JSON.stringify({ action: "hold" }) + "\n");
    return;
  }

  const open = BigInt(candle.open);
  const close = BigInt(candle.close);

  // Order of operations per line, mirroring the ledger: first settle a
  // pending order for this asset at this candle's open, then record the
  // close as the new mark, then decide.
  settlePending(name, state, open);
  state.closes.push(close);
  state.mark = close;

  process.stdout.write(decide(name, state, close) + "\n");
});
