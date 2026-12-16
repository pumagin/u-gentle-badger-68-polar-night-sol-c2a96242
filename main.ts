// Polar Night SOL Hourly Sprint — bars-replay/v1 bot, self-contained (node: builtins only).
// Wire: read the hello line, then one batch per hourly bar; answer each batch with
// exactly one reply line holding the orders decided on that bar. Orders fill at the
// next bar's open, so every decision here uses closes up to and including this bar.
//
// Strategy, in one paragraph: start in a diversified basket so a straight-up final
// window is not missed while history is still short, then rotate every few bars into
// the strongest risk-adjusted momentum names (up to 4), sized inversely to realised
// volatility under a gross-exposure cap that shrinks when the median symbol is in a
// downtrend (sit mostly in cash then). A hard stop and a trailing stop cut losers
// between rebalances, and an equity drawdown brake halves exposure, then flattens,
// before a bad window can approach the 25% guardrail. Long only, no leverage,
// per-symbol weight kept under the kit cap. Deterministic: no clock, no randomness,
// no environment reads, so the two graded runs produce identical orders.

import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Order = {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

const MAX_WEIGHT = 0.235; // stay clear of the 2500 bps kit cap after price drift
const REBALANCE_EVERY = 8; // bars between scheduled rotations: hourly noise is
// not signal, and every rotation pays fee plus slippage on the turnover
const HARD_STOP = 0.035; // exit a position 3.5% below its average cost
const TRAIL_STOP = 0.025; // exit 2.5% below the best close seen while holding:
// with hourly volatility near 1%, waiting for a wider stop means the exit
// order fills after the crash bar, not before it
const COOLDOWN_BARS = 16; // no re-entry in a stopped-out symbol for this long
const DD_HALVE = 0.04; // drawdown brake, first step
const DD_FLATTEN = 0.07; // drawdown brake, second step: all cash for a while
const FREEZE_BARS = 16;

// Opening basket weights by symbol (unknown symbols get the small default). The
// liquid majors carry more; the meme names carry less. Total gross is about 47%:
// enough to share a straight-up open, small enough that the first momentum
// check can cut it before a downtrend does much damage.
const OPENING: Record<string, number> = {
  SOL: 0.1,
  WETH: 0.1,
  JITOSOL: 0.1,
  RAY: 0.05,
  WIF: 0.04,
  POPCAT: 0.04,
  FARTCOIN: 0.04,
};

let symbols: Sym[] = [];
let quoteScale = 6;
let warmupBars = 0;
let maxOrders = 16;
let minNotional = 1_000_000n;

const closes = new Map<string, number[]>();
const heldQty = new Map<string, bigint>();
const heldCost = new Map<string, bigint>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();

let cash = 0; // USDC, float view of the account
let equity = 0;
let equityPeak = 0;
let freezeUntil = -1;
let brakeArmed = true; // flatten once per drawdown episode, then allow re-entry
let forceRebalanceAt = -1;
let filledTrades = 0;
let orderSeq = 0;

function priceOf(sym: Sym, raw: string): number {
  return Number(BigInt(raw)) / 10 ** sym.price_scale;
}

function lastClose(symbol: string): number {
  const h = closes.get(symbol);
  return h && h.length > 0 ? h[h.length - 1]! : 0;
}

function positionValue(symbol: string): number {
  const sym = symbols.find((s) => s.symbol === symbol);
  const qty = heldQty.get(symbol) ?? 0n;
  if (!sym || qty === 0n) return 0;
  return (Number(qty) / 10 ** sym.qty_scale) * lastClose(symbol);
}

function averageCostPrice(symbol: string): number {
  const sym = symbols.find((s) => s.symbol === symbol);
  const qty = heldQty.get(symbol) ?? 0n;
  const cost = heldCost.get(symbol) ?? 0n;
  if (!sym || qty === 0n) return 0;
  return Number(cost) / 10 ** quoteScale / (Number(qty) / 10 ** sym.qty_scale);
}

function retOver(symbol: string, bars: number): number {
  const h = closes.get(symbol) ?? [];
  if (h.length < 2) return 0;
  const back = Math.min(bars, h.length - 1);
  const then = h[h.length - 1 - back]!;
  return then > 0 ? h[h.length - 1]! / then - 1 : 0;
}

function realisedVol(symbol: string, bars: number): number {
  const h = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - bars); i < h.length; i++) {
    if (h[i - 1]! > 0 && h[i]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.min(0.05, Math.max(0.003, Math.sqrt(variance)));
}

function sma(symbol: string, bars: number): number {
  const h = closes.get(symbol) ?? [];
  if (h.length === 0) return 0;
  const slice = h.slice(-Math.min(bars, h.length));
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

type Scored = {
  symbol: string;
  score: number;
  vol: number;
  ret12: number;
  ret6: number;
  ret24: number;
  trend: number;
};

function scoreSymbols(seq: number): Scored[] {
  const out: Scored[] = [];
  for (const sym of symbols) {
    const h = closes.get(sym.symbol) ?? [];
    if (h.length < 5) continue;
    if (seq < (cooldownUntil.get(sym.symbol) ?? -1)) continue;
    const vol = realisedVol(sym.symbol, 24);
    const ret12 = retOver(sym.symbol, 12);
    const ret6 = retOver(sym.symbol, 6);
    const ret24 = retOver(sym.symbol, 24);
    const trend = sma(sym.symbol, 18) > 0 ? lastClose(sym.symbol) / sma(sym.symbol, 18) - 1 : 0;
    const fastOverSlow = sma(sym.symbol, 18) > 0 ? sma(sym.symbol, 6) / sma(sym.symbol, 18) - 1 : 0;
    const blended = 0.42 * ret12 + 0.26 * ret6 + 0.17 * ret24 + 0.15 * trend + 0.35 * fastOverSlow;
    out.push({ symbol: sym.symbol, score: blended / (vol * Math.sqrt(12)), vol, ret12, ret6, ret24, trend });
  }
  return out.sort((a, b) => b.score - a.score);
}

// Target weights (fractions of equity) for this rebalance.
function targetWeights(seq: number): Map<string, number> {
  const targets = new Map<string, number>();
  const historyBars = Math.max(0, ...symbols.map((s) => (closes.get(s.symbol) ?? []).length));

  if (historyBars < 5) {
    // Not enough bars to judge momentum: hold the opening basket.
    for (const sym of symbols) {
      if (lastClose(sym.symbol) > 0 && seq >= (cooldownUntil.get(sym.symbol) ?? -1)) {
        targets.set(sym.symbol, OPENING[sym.symbol] ?? 0.07);
      }
    }
    return targets;
  }

  const scored = scoreSymbols(seq);
  const allRet12 = symbols
    .filter((s) => (closes.get(s.symbol) ?? []).length >= 5)
    .map((s) => retOver(s.symbol, 12));
  const med = median(allRet12);
  const med24 = median(
    symbols
      .filter((s) => (closes.get(s.symbol) ?? []).length >= 13)
      .map((s) => retOver(s.symbol, 24)),
  );
  const breadth = allRet12.length === 0 ? 0 : allRet12.filter((r) => r > 0).length / allRet12.length;

  // Gross cap by regime: press a broad uptrend, tread water in chop, mostly cash
  // when the median symbol is falling (that is where buy-and-hold bleeds). The
  // 24-bar median vetoes size on a short bounce inside a longer downtrend —
  // that bounce is exactly where concentrated momentum entries get run over.
  let gross: number;
  if (med > 0.012 && breadth >= 0.57) gross = 0.85;
  else if (med > 0.004) gross = 0.6;
  else if (med > -0.004) gross = 0.3;
  else gross = 0.12;
  if (med24 < -0.04) gross = Math.min(gross, 0.18);
  else if (med24 < -0.02) gross = Math.min(gross, 0.32);
  else if (med24 < 0.005) gross = Math.min(gross, 0.5);
  // Same veto from the level, not just the change: while the median symbol
  // sits well below its 36-bar average, a bounce is a bounce, not a regime.
  const medLevel = median(
    symbols
      .filter((s) => (closes.get(s.symbol) ?? []).length >= 20)
      .map((s) => (sma(s.symbol, 36) > 0 ? lastClose(s.symbol) / sma(s.symbol, 36) - 1 : 0)),
  );
  if (medLevel < -0.06) gross = Math.min(gross, 0.18);
  else if (medLevel < -0.03) gross = Math.min(gross, 0.3);

  const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
  if (drawdown >= DD_HALVE) gross *= 0.5;
  if (seq < freezeUntil) return targets; // flattened by the brake: stay in cash

  // Strict entry: a name must actually be rising, above its own average, with a
  // risk-adjusted score well clear of noise. "Least bad in a falling market" is
  // not a buy signal — cash beats buy-and-hold there by doing nothing.
  // Hysteresis: a name already held only needs to stay decent (top half, score
  // still positive) to keep its seat, so borderline ranks do not churn the book.
  const strict = scored
    .filter(
      (s) =>
        s.score > 0.85 &&
        s.ret12 > 0.008 &&
        s.ret6 > -0.004 &&
        s.ret24 > -0.035 &&
        s.trend > 0 &&
        s.vol < 0.02,
    )
    .slice(0, 4);
  const kept = scored
    .slice(0, 4)
    .filter(
      (s) =>
        (heldQty.get(s.symbol) ?? 0n) > 0n &&
        s.score > 0.3 &&
        s.ret12 > -0.01 &&
        !strict.some((t) => t.symbol === s.symbol),
    );
  const eligible = [...strict, ...kept].slice(0, 4);
  if (eligible.length === 0) return targets; // nothing qualifies: cash
  if (gross <= 0.2 && strict.length === 0) return targets; // downtrend, no standout: cash
  if (gross <= 0.2 && strict[0]!.score < 1.0) return targets;

  // Inverse-volatility sizing, tilted by score, capped per symbol with the
  // leftover redistributed to the names still under the cap. The single-name
  // cap is tighter outside a strong regime: three names at the kit cap is a
  // concentrated bet, not a rotation.
  const nameCap = gross >= 0.8 ? 0.2 : 0.16;
  const raw = eligible.map((s) => ({
    symbol: s.symbol,
    w: (1 / s.vol ** 0.7) * (1 + Math.min(1.2, Math.max(0, s.score)) * 0.45),
  }));
  let remaining = gross;
  let pool = [...raw];
  while (pool.length > 0 && remaining > 0.0001) {
    const totalRaw = pool.reduce((a, b) => a + b.w, 0);
    const capped = pool.filter((p) => (remaining * p.w) / totalRaw >= nameCap);
    if (capped.length === 0) {
      for (const p of pool) targets.set(p.symbol, (remaining * p.w) / totalRaw);
      break;
    }
    for (const p of capped) {
      targets.set(p.symbol, nameCap);
      remaining -= nameCap;
    }
    pool = pool.filter((p) => !capped.includes(p));
  }
  return targets;
}

function sellOrder(symbol: string, qty: bigint, slippageBps: number): Order {
  orderSeq += 1;
  return { side: 'sell', client_id: `polar${orderSeq}`, symbol, qty: qty.toString(), max_slippage_bps: slippageBps };
}

function buyOrder(symbol: string, notionalUnits: bigint, slippageBps: number): Order {
  orderSeq += 1;
  return {
    side: 'buy',
    client_id: `polar${orderSeq}`,
    symbol,
    notional_quote_units: notionalUnits.toString(),
    max_slippage_bps: slippageBps,
  };
}

// Positions that must go now, whatever the rotation says.
function stopOrders(seq: number): Order[] {
  const orders: Order[] = [];
  const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
  if (drawdown < DD_HALVE) brakeArmed = true; // recovered: the brake can fire again
  const flatten = drawdown >= DD_FLATTEN && brakeArmed && seq >= freezeUntil;
  if (flatten) {
    freezeUntil = seq + FREEZE_BARS;
    brakeArmed = false;
  }

  for (const sym of symbols) {
    const qty = heldQty.get(sym.symbol) ?? 0n;
    if (qty === 0n) continue;
    const close = lastClose(sym.symbol);
    if (close <= 0) continue;
    const peak = Math.max(peakClose.get(sym.symbol) ?? close, close);
    peakClose.set(sym.symbol, peak);
    const avg = averageCostPrice(sym.symbol);
    const hardHit = avg > 0 && close <= avg * (1 - HARD_STOP);
    const trailHit = close <= peak * (1 - TRAIL_STOP) && peak > avg * 1.005;
    // Trend break: falling fast and back below its own average — the reason
    // for holding it is gone, whatever the cost basis says.
    const trendBreak =
      (closes.get(sym.symbol) ?? []).length >= 13 &&
      retOver(sym.symbol, 6) < -0.03 &&
      close < sma(sym.symbol, 18);
    if (flatten || hardHit || trailHit || trendBreak) {
      orders.push(sellOrder(sym.symbol, qty, 300));
      cooldownUntil.set(sym.symbol, seq + COOLDOWN_BARS);
      peakClose.delete(sym.symbol);
    }
  }
  return orders;
}

function rebalanceOrders(seq: number): Order[] {
  const targets = targetWeights(seq);
  const sells: Order[] = [];
  const buys: { symbol: string; want: number }[] = [];

  for (const sym of symbols) {
    const qty = heldQty.get(sym.symbol) ?? 0n;
    const value = positionValue(sym.symbol);
    const targetValue = (targets.get(sym.symbol) ?? 0) * equity;
    const diff = targetValue - value;
    if (qty > 0n && diff < -0.04 * equity) {
      if (targetValue <= 0.01 * equity) {
        sells.push(sellOrder(sym.symbol, qty, 200));
        peakClose.delete(sym.symbol);
      } else {
        const fraction = Math.min(1, -diff / Math.max(value, 1));
        const sellQty = BigInt(Math.max(1, Math.floor(Number(qty) * fraction)));
        sells.push(sellOrder(sym.symbol, sellQty > qty ? qty : sellQty, 200));
      }
    } else if (diff > 0.03 * equity && lastClose(sym.symbol) > 0) {
      buys.push({ symbol: sym.symbol, want: diff });
    }
  }

  // Sell proceeds do not fund buys in the same reply, so a rotation sells on
  // this bar and buys on the next one with the cash actually in hand.
  if (sells.length > 0) {
    forceRebalanceAt = seq + 1;
    return sells.slice(0, maxOrders);
  }

  const orders: Order[] = [];
  let spendable = cash * 0.985;
  for (const buy of buys.sort((a, b) => b.want - a.want)) {
    if (orders.length >= maxOrders || spendable <= 0) break;
    const room = MAX_WEIGHT * equity - positionValue(buy.symbol);
    const amount = Math.min(buy.want, spendable, room);
    if (amount < Math.max(25, Number(minNotional) / 10 ** quoteScale)) continue;
    const units = BigInt(Math.floor(amount * 10 ** quoteScale));
    if (units < minNotional) continue;
    orders.push(buyOrder(buy.symbol, units, 140));
    spendable -= amount;
  }
  return orders;
}

function decide(seq: number): Order[] {
  if (seq < warmupBars) return [];
  const stops = stopOrders(seq);
  if (stops.length > 0) {
    forceRebalanceAt = seq + 1;
    return stops.slice(0, maxOrders);
  }
  const sinceOpen = seq - warmupBars;
  const scheduled = sinceOpen === 0 || sinceOpen === 4 || sinceOpen % REBALANCE_EVERY === 0;
  if (scheduled || seq === forceRebalanceAt) {
    forceRebalanceAt = -1;
    return rebalanceOrders(seq);
  }
  // Guardrail insurance: if fills are somehow still short of the 8-trade
  // minimum well into the window, trim the largest holding once; the next
  // scheduled rotation redeploys it.
  if (seq >= warmupBars + 30 && filledTrades < 8) {
    let largest = '';
    let largestValue = 0;
    for (const sym of symbols) {
      const v = positionValue(sym.symbol);
      if (v > largestValue) {
        largestValue = v;
        largest = sym.symbol;
      }
    }
    const qty = heldQty.get(largest) ?? 0n;
    if (qty > 0n) {
      forceRebalanceAt = seq + 1;
      return [sellOrder(largest, BigInt(Math.max(1, Math.floor(Number(qty) * 0.3))), 200)];
    }
  }
  return [];
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line: string) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.type === 'hello') {
    symbols = msg.symbols as Sym[];
    quoteScale = msg.capital?.quote_scale ?? 6;
    warmupBars = msg.warmup_bars ?? 0;
    maxOrders = msg.caps?.max_orders_per_bar ?? 16;
    minNotional = BigInt(msg.fees?.min_notional_quote_units ?? '1000000');
    equity = cash = Number(BigInt(msg.capital?.quote_units ?? '0')) / 10 ** quoteScale;
    equityPeak = equity;
    return;
  }

  if (msg.type === 'batch') {
    for (const bar of msg.bars ?? []) {
      const sym = symbols.find((s) => s.symbol === bar.symbol);
      if (!sym) continue;
      const h = closes.get(bar.symbol) ?? [];
      h.push(priceOf(sym, bar.c));
      closes.set(bar.symbol, h);
    }
    for (const fill of msg.fills ?? []) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    heldQty.clear();
    heldCost.clear();
    for (const pos of msg.account?.positions ?? []) {
      heldQty.set(pos.symbol, BigInt(pos.qty));
      heldCost.set(pos.symbol, BigInt(pos.cost_quote_units));
      if (!peakClose.has(pos.symbol)) peakClose.set(pos.symbol, lastClose(pos.symbol));
    }
    for (const symbol of [...peakClose.keys()]) {
      if (!heldQty.has(symbol)) peakClose.delete(symbol);
    }
    cash = Number(BigInt(msg.account?.cash_quote_units ?? '0')) / 10 ** quoteScale;
    equity = Number(BigInt(msg.account?.equity_quote_units ?? '0')) / 10 ** quoteScale;
    if (equity > equityPeak) equityPeak = equity;

    const orders = decide(msg.seq as number);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    return;
  }
  // 'done' needs no reply.
});
