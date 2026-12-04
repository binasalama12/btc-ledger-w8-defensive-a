// BTC Ledger bot — variant w8 "Defensive-A"
//
// Strategy in plain language:
// The prize only requires at least one filled trade, but every trade costs a
// 0.3% fee and every open position risks a drawdown, and the final score
// multiplies the ending BTC balance by (1 - worst drawdown). So the cheapest
// way to stay eligible is to trade exactly once, small and early, and then
// sit in BTC for the rest of the window:
//
//   * At step 8, look at each asset's trailing 8-step return and buy the
//     leader with pct 20 (the smallest size the market allows). The buy is
//     decided on the leader's own candle line, and the moment the order is
//     placed the state machine locks into an "ordered" phase — without that
//     lock, the other assets' lines in the same step could each place their
//     own order and the bot would trade more than once.
//   * Exit the position with a pct 100 sell as soon as the held asset's close
//     is +1.5% or -1.5% versus the close at entry, or after 16 steps held,
//     whichever comes first.
//   * If the buy never fills (the asset has no candle on the next step), the
//     chance is gone: stay out forever rather than chasing a later entry.
//
// The bot keeps an exact integer mirror of the exchange account (bigint
// pBTC everywhere, same fill/floor rules as the ledger) so its sizing and
// its idea of the position never drift from the real account.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------------------
// Constants from the market rules
// ---------------------------------------------------------------------------

const ONE = 1_000_000_000_000n; // starting BTC balance, in pBTC
const UNIT = 1_000_000_000_000n; // quantities are counted in 10^-12 units
const FEE_NUM = 9970n; // fills keep 99.7% (0.3% fee)
const FEE_DEN = 10000n;

const ASSET_ORDER = ["ETH", "SOL", "RAY"];

// Strategy parameters
const ENTRY_STEP = 8; // step on which the single entry is decided
const LOOKBACK = 8; // trailing return window, in steps
const ENTRY_PCT = 20; // market minimum size
const EXIT_PCT = 100; // sell the whole position
const TAKE_PROFIT_X1000 = 1015n; // +1.5% vs entry close (parts per 1000)
const STOP_LOSS_X1000 = 985n; // -1.5% vs entry close
const MAX_HOLD_STEPS = 16; // time stop

// ---------------------------------------------------------------------------
// Account mirror
// ---------------------------------------------------------------------------

type PendingOrder = {
  kind: "buy" | "sell";
  spend: bigint; // buys: pBTC committed at decision time
  qty: bigint; // sells: quantity committed at decision time
  step: number; // step the order was decided on
};

type AssetState = {
  closes: bigint[]; // every close seen, in arrival order
  mark: bigint; // latest close (0 before the first candle)
  qty: bigint; // units currently held
  pending: PendingOrder | null;
};

const assets = new Map<string, AssetState>();
for (const name of ASSET_ORDER) {
  assets.set(name, { closes: [], mark: 0n, qty: 0n, pending: null });
}

let btcBalance = ONE;

// Marked value of a quantity at a price, exactly as the ledger computes it.
function valueAt(qty: bigint, price: bigint): bigint {
  return (qty * price) / UNIT;
}

// Total equity E: BTC balance plus every position marked at its latest close.
function totalEquity(): bigint {
  let total = btcBalance;
  for (const state of assets.values()) {
    total += valueAt(state.qty, state.mark);
  }
  return total;
}

// ---------------------------------------------------------------------------
// Strategy state machine
// ---------------------------------------------------------------------------

// "watch"   -> no trade yet, waiting for the entry step
// "ordered" -> the single buy has been placed; locked, nothing else may act
// "holding" -> the buy filled, waiting for an exit trigger
// "exiting" -> the sell has been placed; locked until it settles
// "done"    -> position closed (or the buy lapsed): BTC forever
type Phase = "watch" | "ordered" | "holding" | "exiting" | "done";
let phase: Phase = "watch";

let chosenAsset: string | null = null; // asset of the single trade
let entryClose = 0n; // chosen asset's close on the entry step
let fillStep = -1; // step on which the buy filled
let fallbackLeader: string | null = null; // leader snapshot if step 8 misfires

// Step counting: distinct `t` values in arrival order, first one is step 0.
let currentStep = -1;
let lastT: string | null = null;

// Trailing return of an asset as a ratio pair (latest close over the close
// LOOKBACK steps earlier), so returns of different assets can be compared
// exactly by cross-multiplication, with no floating point anywhere.
function trailingReturn(state: AssetState): { now: bigint; base: bigint } | null {
  const n = state.closes.length;
  if (n < 2) return null;
  const baseIdx = n - 1 - LOOKBACK >= 0 ? n - 1 - LOOKBACK : 0;
  return { now: state.closes[n - 1], base: state.closes[baseIdx] };
}

// Name of the asset with the best trailing return right now, using whatever
// closes have arrived so far. Ties go to the earlier asset in ASSET_ORDER.
function currentLeader(): string | null {
  let leader: string | null = null;
  let leaderRet: { now: bigint; base: bigint } | null = null;
  for (const name of ASSET_ORDER) {
    const ret = trailingReturn(assets.get(name)!);
    if (ret === null) continue;
    if (
      leaderRet === null ||
      ret.now * leaderRet.base > leaderRet.now * ret.base
    ) {
      leader = name;
      leaderRet = ret;
    }
  }
  return leader;
}

// ---------------------------------------------------------------------------
// Order settlement (runs when a line arrives, before any decision)
// ---------------------------------------------------------------------------

function settlePending(name: string, state: AssetState, open: bigint): void {
  const order = state.pending;
  if (order === null) return;

  if (currentStep === order.step + 1) {
    // Fill at this candle's open.
    if (order.kind === "buy") {
      const qty = (((order.spend * FEE_NUM) / FEE_DEN) * UNIT) / open;
      state.qty += qty;
      btcBalance -= order.spend;
      fillStep = currentStep;
      phase = "holding";
    } else {
      const proceeds = (valueAt(order.qty, open) * FEE_NUM) / FEE_DEN;
      state.qty -= order.qty;
      btcBalance += proceeds;
      phase = "done";
    }
  } else if (currentStep > order.step + 1) {
    // The asset had no candle on the step after the order: it lapsed.
    if (order.kind === "buy") {
      // Design rule: a lapsed buy means stay out forever.
      phase = "done";
    } else {
      // A lapsed sell leaves the position open; go back to watching for
      // the exit trigger so the sell can be placed again.
      phase = "holding";
    }
  }
  // currentStep === order.step cannot occur for this asset: while one of its
  // orders is pending we answer hold for it, and it prints once per step.
  state.pending = null;
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

function placeBuy(name: string, state: AssetState): string {
  const spend = (totalEquity() * BigInt(ENTRY_PCT)) / 100n;
  state.pending = { kind: "buy", spend, qty: 0n, step: currentStep };
  chosenAsset = name;
  entryClose = state.mark;
  // Lock the machine NOW, at placement time — not at fill time. The rest of
  // this step's lines (for the other assets) must not be able to order too.
  phase = "ordered";
  return JSON.stringify({ action: "buy", pct: ENTRY_PCT });
}

function placeSell(state: AssetState): string {
  // Amount the ledger would sell for pct 100, capped at the whole position.
  const amount = (((totalEquity() * BigInt(EXIT_PCT)) / 100n) * UNIT) / state.mark;
  const qty = amount >= state.qty ? state.qty : amount;
  state.pending = { kind: "sell", spend: 0n, qty, step: currentStep };
  phase = "exiting";
  return JSON.stringify({ action: "sell", pct: EXIT_PCT });
}

function decide(name: string, state: AssetState): string {
  const hold = JSON.stringify({ action: "hold" });

  // While an order for this asset is waiting to fill, always hold.
  if (state.pending !== null) return hold;

  if (phase === "watch") {
    if (currentStep === ENTRY_STEP) {
      // Buy only on the leader's own line: if the asset whose candle just
      // arrived is the current leader, it becomes the one and only entry.
      if (currentLeader() === name && trailingReturn(state) !== null) {
        return placeBuy(name, state);
      }
    } else if (currentStep === ENTRY_STEP + 1 && fallbackLeader === name) {
      // Step 8 ended without any asset being leader on its own line (the
      // lead changed hands mid-step). Fall back to the leader snapshot taken
      // from the complete step-8 closes and enter on its own line now.
      return placeBuy(name, state);
    }
    return hold;
  }

  if (phase === "holding" && name === chosenAsset) {
    const close = state.mark;
    const gainedEnough = close * 1000n >= entryClose * TAKE_PROFIT_X1000;
    const lostEnough = close * 1000n <= entryClose * STOP_LOSS_X1000;
    const heldTooLong = currentStep - fillStep >= MAX_HOLD_STEPS;
    if (gainedEnough || lostEnough || heldTooLong) {
      return placeSell(state);
    }
  }

  return hold;
}

// ---------------------------------------------------------------------------
// Main loop: one JSON line in, exactly one JSON line out
// ---------------------------------------------------------------------------

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  if (line.trim() === "") return;
  const candle = JSON.parse(line);
  const name: string = candle.asset;
  const state = assets.get(name);
  if (state === undefined) {
    process.stdout.write(JSON.stringify({ action: "hold" }) + "\n");
    return;
  }

  // Advance the step counter when a new timestamp shows up.
  const tKey = String(candle.t);
  if (tKey !== lastT) {
    lastT = tKey;
    currentStep += 1;
    // First line of the step after entry: if step 8 produced no order,
    // snapshot the leader from the closes as they stood at the end of
    // step 8 (this line's candle has not been folded in yet).
    if (currentStep === ENTRY_STEP + 1 && phase === "watch") {
      fallbackLeader = currentLeader();
    }
  }

  const open = BigInt(candle.open);
  const close = BigInt(candle.close);

  // Fills happen at this step's opens, before the step's decisions.
  settlePending(name, state, open);

  // Fold this candle into the mirror, then decide on it.
  state.closes.push(close);
  state.mark = close;

  process.stdout.write(decide(name, state) + "\n");
});
