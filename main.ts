// BTC Ledger keeper: EMA trend bot with a full ledger simulation and drawdown guards.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin, one JSON
// decision per line on stdout, nothing else. Prices are decimal integer strings in
// pBTC (10^-12 BTC) per whole unit. Each 15-minute step sends one line per asset in
// the order ETH, SOL, RAY. An order decided on a line fills at the open of that
// asset's next candle (the next step); an order on the last step, or whose asset has
// no candle at the next step, never fills. Every trade pays a 0.3% fee and must be
// at least 20% of total holdings. Score = final BTC * (1 - worst drawdown), so
// protecting the equity peak matters as much as catching upside.
//
// Strategy, per asset:
//   - Track EMA-8 (fast) and EMA-32 (slow) of the close, in BTC terms.
//   - Enter (buy 20% of total holdings) when the fast EMA is above the slow EMA,
//     the close is above the fast EMA, the slow EMA has warmed up (>= 32 closes),
//     and total equity is within 0.25% of its peak (no buying into a drawdown).
//   - Exit (sell 100%) when the fast EMA falls below the slow EMA, when the
//     close trails 3% below its peak close since entry, or when total equity
//     falls 0.25% below its peak (equity drawdown guard: sell everything).
//   - Never hold more than the three assets; at most one pending order per asset.
//   - The bot simulates its own ledger exactly (balance, positions, pending fills,
//     fees, floor arithmetic) so every decision uses the true total holdings E and
//     the true equity peak. All money math is BigInt; floats are used only for the
//     EMA ratios, which are deterministic functions of the input.
//
// Deterministic: no randomness, no clock, no I/O besides stdin/stdout, so the two
// grading runs always agree. Lines are split on "\n" alone; an unreadable line is
// answered with a hold so the bot stays in lockstep.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n; // 1 BTC in pBTC
const SCALE = 1_000_000_000_000n; // 10^12, pBTC per BTC and 10^-12 units per asset unit
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;
const BUY_PCT = 20;
const SELL_PCT = 100;
const FAST_SPAN = 8;
const SLOW_SPAN = 32;
const WARMUP = 32;
const TRAIL_NUM = 97n; // sell when close < 97% of the entry peak close
const TRAIL_DEN = 100n;
const GUARD_NUM = 9975n; // equity drawdown guard: act below 99.75% of the peak
const GUARD_DEN = 10000n;
const HOLD = { action: 'hold' } as const;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / SCALE;
const afterFee = (amount: bigint): bigint => (amount * FEE_NUM) / FEE_DEN;

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: bigint; // buy: pBTC committed; sell: 0 (qty stored instead)
  qty: bigint; // sell: asset units (10^-12) to sell; buy: 0
}

interface AssetView {
  qty: bigint; // position, in 10^-12 units
  lastClose: bigint; // latest close, pBTC per whole unit
  closes: number; // closes seen (warmup counter)
  emaFast: number; // pBTC per whole unit, as a float
  emaSlow: number;
  entryPeak: number; // highest close since entry, pBTC per whole unit (float)
  pending: Pending | null;
}

const views = new Map<string, AssetView>();
let balance: bigint = START_PBTC;
let peakE: bigint = START_PBTC;

function view(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { qty: 0n, lastClose: 0n, closes: 0, emaFast: 0, emaSlow: 0, entryPeak: 0, pending: null };
    views.set(asset, v);
  }
  return v;
}

/** Total holdings E: BTC balance plus every position valued at its latest close. */
function totalHoldings(): bigint {
  let e = balance;
  for (const v of views.values()) {
    if (v.qty > 0n && v.lastClose > 0n) e += value(v.qty, v.lastClose);
  }
  return e;
}

/** PTC committed by buys still waiting to fill. */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const v of views.values()) {
    if (v.pending !== null && v.pending.side === 'buy') s += v.pending.spend;
  }
  return s;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  const openP = BigInt(open);
  const closeP = BigInt(close);
  const v = view(asset as string);

  // Resolve the order decided on this asset's previous line: it filled at this
  // candle's open only when this is the very next step; a later line means the
  // asset had no candle at the next step and the order was rejected.
  if (v.pending !== null) {
    if (tNum === v.pending.t + STEP_MS) {
      if (v.pending.side === 'buy') {
        const qty = (afterFee(v.pending.spend) * SCALE) / openP;
        if (qty > 0n) {
          balance -= v.pending.spend;
          v.qty += qty;
          v.entryPeak = Number(openP);
        }
        // qty 0: rejected at the fill, takes no BTC.
      } else {
        const proceeds = afterFee(value(v.pending.qty, openP));
        balance += proceeds;
        v.qty -= v.pending.qty;
        if (v.qty === 0n) v.entryPeak = 0;
      }
    }
    v.pending = null;
  }

  // Update this asset's state with the new candle.
  v.lastClose = closeP;
  v.closes += 1;
  const closeF = Number(closeP);
  const aFast = 2 / (FAST_SPAN + 1);
  const aSlow = 2 / (SLOW_SPAN + 1);
  if (v.closes === 1) {
    v.emaFast = closeF;
    v.emaSlow = closeF;
  } else {
    v.emaFast = aFast * closeF + (1 - aFast) * v.emaFast;
    v.emaSlow = aSlow * closeF + (1 - aSlow) * v.emaSlow;
  }
  if (v.qty > 0n && closeF > v.entryPeak) v.entryPeak = closeF;

  const e = totalHoldings();
  if (e > peakE) peakE = e;
  const inDrawdown = e * GUARD_DEN < peakE * GUARD_NUM;

  if (v.qty > 0n) {
    // Held: exit on trend reversal, trailing stop, or the equity drawdown guard.
    const trailHit = BigInt(Math.floor(v.entryPeak)) * TRAIL_NUM > closeP * TRAIL_DEN;
    if (v.emaFast < v.emaSlow || trailHit || inDrawdown) {
      const sellQty = v.qty; // pct 100 always sells the whole position
      v.pending = { side: 'sell', t: tNum, spend: 0n, qty: sellQty };
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Not held: enter only on a confirmed uptrend, warmed up, and not in a drawdown.
  if (v.pending !== null) return HOLD;
  if (v.closes < WARMUP) return HOLD;
  if (inDrawdown) return HOLD;
  if (v.emaFast > v.emaSlow && closeF > v.emaFast) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= balance - pendingBuySpend()) {
      v.pending = { side: 'buy', t: tNum, spend, qty: 0n };
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
