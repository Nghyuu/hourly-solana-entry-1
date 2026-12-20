// Hourly Solana Trading Bot Sprint — agent-fun/bars-replay/v1
//
// Self-contained Node stdlib bot: line-delimited JSON on stdin/stdout.
// hello -> batch (one hourly bar per symbol) -> reply {seq, orders}.
// Orders decided on a bar fill at the next bar's open (1-bar latency),
// paying a 10 bps fee, 5 bps modelled slippage, and constant-product
// price impact against pool depth. Earlier versions rotated between
// assets on hourly momentum scores and paid for the churn; the assets
// are highly correlated, so rotation added cost without adding signal.
// This version instead switches *gross exposure* slowly and holds a
// diversified basket while invested.
//
// Strategy: regime-switched diversified basket with a momentum tilt.
//  - Core basket across all seven assets, near-equal weights with a mild
//    liquidity lean (SOL/WETH/JITOSOL heaviest),
//    tilted modestly toward assets with stronger risk-adjusted
//    8/16/32 h momentum and EMA(8)/EMA(24) trend, capped under the
//    25% max-weight rule. Assets in a confirmed downtrend drop out.
//  - Gross exposure (risk budget) follows market breadth (share of
//    assets in an uptrend), the median 16/32 h trend, SOL's own trend,
//    realised volatility, and an equity drawdown guard. It moves in
//    limited steps at 8-bar rebalances: near-fully invested in a broad
//    uptrend (so it can beat buy-and-hold via the tilt and by not
//    holding the weakest names), mostly cash in a downtrend.
//  - A starter basket at partial size on the first tradable bar keeps
//    participation if the window runs away immediately; the regime
//    system then scales exposure up or down. Between rebalances only
//    severe per-asset stops fire.
// Deterministic: no clock, no randomness, no environment, no file or
// network access. The same bars always produce the same orders.

import { createInterface } from "node:readline";

// ---- tunable parameters (kept in one block; tuned on the dev window with
// ---- a local replay simulator, chosen for robustness, not best fit) ----
const PARAMS = {
  starterTotal: 0.6, // first-bar basket size (fraction of equity)
  maxWeight: 0.235, // under the 2500 bps cap, leaving room for price drift
  rebalanceEveryBars: 8,
  tradeBand: 0.035, // min |target - current| weight to trade (fee-aware)
  budgetStep: 0.5, // max risk-budget change per rebalance
  budgetCrashStep: 0.65, // faster de-risking when the regime collapses
  scoreTilt: 0.28, // momentum tilt strength on core weights
  dropScore: -1.2, // assets scoring below this leave the basket
  buySlippageBps: 300,
  sellSlippageBps: 1000, // exits must fill even in a fast drop
  minTradeUsd: 100,
};

// Core basket weights (relative), most liquid names first.
const CORE: Array<[string, number]> = [
  ["SOL", 0.18],
  ["WETH", 0.16],
  ["JITOSOL", 0.15],
  ["RAY", 0.13],
  ["WIF", 0.13],
  ["POPCAT", 0.125],
  ["FARTCOIN", 0.125],
];

interface SymbolInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
}

interface Holding {
  qty: bigint;
  cost: bigint; // quote units, fees included
  valueUsd: number;
  weight: number;
}

const symbols = new Map<string, SymbolInfo>();
const closes = new Map<string, number[]>();
const opens = new Map<string, number[]>();
let quoteScale = 6;
let warmupBars = 0;
let maxOrdersPerBar = 16;
let minNotionalUnits = 1_000_000n;
let equityPeakUsd = 0;
let filledTrades = 0;
let ordersSent = 0;
let starterDone = false;
let currentBudget = 0; // gross exposure we are currently steering toward
let orderCounter = 0;

function ema(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance =
    values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function retOver(values: number[], hours: number): number {
  const h = Math.min(hours, values.length - 1);
  if (h <= 0) return 0;
  const from = values[values.length - 1 - h];
  if (from <= 0) return 0;
  return values[values.length - 1] / from - 1;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

interface AssetView {
  symbol: string;
  price: number;
  score: number;
  vol: number; // hourly log-return stdev
  trendOk: boolean;
  retShort: number; // 8 h
  retMed: number; // 16 h
  retLong: number; // 32 h
}

function viewAsset(symbol: string): AssetView | null {
  const c = closes.get(symbol);
  if (!c || c.length === 0) return null;
  const price = c[c.length - 1];
  const logRets: number[] = [];
  for (let i = Math.max(1, c.length - 36); i < c.length; i++) {
    if (c[i - 1] > 0 && c[i] > 0) logRets.push(Math.log(c[i] / c[i - 1]));
  }
  const vol = Math.max(stdev(logRets), 0.003);
  const emaFast = ema(c.slice(-60), 8);
  const emaSlow = ema(c.slice(-90), 24);
  const retShort = retOver(c, 8);
  const retMed = retOver(c, 16);
  const retLong = retOver(c, 32);
  // Risk-adjusted momentum: return per sqrt(hour), scaled by volatility,
  // so a calm steady climb outranks a noisy spike of the same size.
  const momentumZ =
    (0.4 * (retShort / Math.sqrt(8)) +
      0.35 * (retMed / Math.sqrt(16)) +
      0.25 * (retLong / Math.sqrt(32))) /
    vol;
  const trendZ = emaSlow > 0 ? (emaFast / emaSlow - 1) / (vol * Math.sqrt(24)) : 0;
  const score = momentumZ * 1.6 + trendZ * 0.7;
  const trendOk = price >= emaSlow * 0.997 && emaFast >= emaSlow * 0.998;
  return { symbol, price, score, vol, trendOk, retShort, retMed, retLong };
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function nextId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

function targetBudget(views: AssetView[], drawdown: number, historyBars: number): number {
  const breadth =
    views.filter((v) => v.trendOk && v.retMed > 0).length / Math.max(views.length, 1);
  let budget: number;
  if (breadth >= 0.7) budget = 0.97;
  else if (breadth >= 0.55) budget = 0.78;
  else if (breadth >= 0.4) budget = 0.52;
  else if (breadth >= 0.25) budget = 0.3;
  else budget = 0.12;
  // Median longer-horizon trend caps the budget: a bounce inside a broader
  // downtrend gets only partial size until the longer trend confirms.
  if (median(views.map((v) => v.retMed)) < 0) budget = Math.min(budget, 0.3);
  else if (median(views.map((v) => v.retLong)) < 0) budget = Math.min(budget, 0.6);
  const sol = views.find((v) => v.symbol === "SOL");
  if (sol && !sol.trendOk && sol.retLong < 0) budget = Math.min(budget, 0.45);
  const medianVol = median(views.map((v) => v.vol));
  if (medianVol > 0.012) budget *= 0.8;
  else if (medianVol > 0.009) budget *= 0.9;
  if (drawdown > 0.09) budget *= 0.25;
  else if (drawdown > 0.06) budget *= 0.4;
  else if (drawdown > 0.04) budget *= 0.6;
  else if (drawdown > 0.025) budget *= 0.8;
  if (historyBars < 16) budget = Math.min(budget, 0.8);
  return budget;
}

function basketTargets(views: AssetView[], budget: number): Map<string, number> {
  const bySymbol = new Map(views.map((v) => [v.symbol, v]));
  const raw = new Map<string, number>();
  let total = 0;
  for (const [sym, core] of CORE) {
    const v = bySymbol.get(sym);
    if (!v) continue;
    if (v.score < PARAMS.dropScore || v.retMed < -0.03) continue; // confirmed weak: out
    const tilt = Math.min(1.7, Math.max(0.45, 1 + PARAMS.scoreTilt * v.score));
    const w = (core * tilt) / Math.pow(v.vol / 0.007, 0.25);
    raw.set(sym, w);
    total += w;
  }
  const targets = new Map<string, number>();
  if (total <= 0 || budget <= 0.02) return targets;
  // Normalise to the budget, cap per-asset weight, redistribute the excess.
  let remaining = budget;
  let pool = new Map(raw);
  for (let iter = 0; iter < 4 && pool.size > 0; iter++) {
    const poolTotal = [...pool.values()].reduce((a, b) => a + b, 0);
    const next = new Map<string, number>();
    let cappedAny = false;
    for (const [sym, w] of pool) {
      const share = (w / poolTotal) * remaining;
      if (share > PARAMS.maxWeight) {
        targets.set(sym, PARAMS.maxWeight);
        remaining -= PARAMS.maxWeight;
        cappedAny = true;
      } else {
        next.set(sym, w);
      }
    }
    if (!cappedAny) {
      for (const [sym, w] of next) targets.set(sym, (w / poolTotal) * remaining);
      break;
    }
    pool = next;
  }
  for (const [sym, w] of [...targets]) if (w < 0.03) targets.delete(sym);
  return targets;
}

function decide(seq: number, cashUsd: number, equityUsd: number, holdings: Map<string, Holding>): Order[] {
  const orders: Order[] = [];
  if (equityUsd <= 0) return orders;
  if (equityUsd > equityPeakUsd) equityPeakUsd = equityUsd;
  const drawdown = equityPeakUsd > 0 ? 1 - equityUsd / equityPeakUsd : 0;

  const views: AssetView[] = [];
  for (const sym of symbols.keys()) {
    const v = viewAsset(sym);
    if (v) views.push(v);
  }
  if (views.length === 0) return orders;
  const bySymbol = new Map(views.map((v) => [v.symbol, v]));
  const minTrade = Math.max(PARAMS.minTradeUsd, Number(minNotionalUnits) / 10 ** quoteScale);
  const historyBars = Math.max(...views.map((v) => closes.get(v.symbol)?.length ?? 0));

  // --- starter basket on the first tradable bar ---
  if (!starterDone && holdings.size === 0) {
    starterDone = true;
    let down = 0;
    let seen = 0;
    for (const sym of symbols.keys()) {
      const o = opens.get(sym);
      const c = closes.get(sym);
      if (o && c && o.length > 0 && c.length > 0 && o[o.length - 1] > 0) {
        seen += 1;
        if (c[c.length - 1] / o[o.length - 1] - 1 < -0.004) down += 1;
      }
    }
    const breadthFactor = seen > 0 && down / seen >= 0.6 ? 0.65 : 1;
    currentBudget = PARAMS.starterTotal * breadthFactor;
    const targets = basketTargets(views, currentBudget);
    let cashLeft = cashUsd * 0.985;
    for (const [sym, w] of [...targets.entries()].sort((a, b) => b[1] - a[1])) {
      if (orders.length >= maxOrdersPerBar) break;
      const notional = Math.min(w * equityUsd, cashLeft);
      if (notional < minTrade) continue;
      orders.push({
        side: "buy",
        client_id: nextId(),
        symbol: sym,
        notional_quote_units: String(Math.floor(notional * 10 ** quoteScale)),
        max_slippage_bps: PARAMS.buySlippageBps,
      });
      ordersSent += 1;
      cashLeft -= notional;
    }
    return orders;
  }
  starterDone = true;

  // --- severe per-asset stops, any bar ---
  const stopped = new Set<string>();
  for (const [sym, hold] of holdings) {
    const v = bySymbol.get(sym);
    if (!v) continue;
    const costUsd = Number(hold.cost) / 10 ** quoteScale;
    const pnlVsCost = costUsd > 0 ? hold.valueUsd / costUsd - 1 : 0;
    if (pnlVsCost < -0.06 || (v.retShort < -0.045 && v.score < -1.2)) {
      if (orders.length >= maxOrdersPerBar) break;
      orders.push({
        side: "sell",
        client_id: nextId(),
        symbol: sym,
        qty: hold.qty.toString(),
        max_slippage_bps: PARAMS.sellSlippageBps,
      });
      ordersSent += 1;
      stopped.add(sym);
    }
  }
  if (orders.length > 0) return orders;

  // --- scheduled rebalance toward the regime budget ---
  const isRebalance = seq > 0 && seq % PARAMS.rebalanceEveryBars === 0;
  if (!isRebalance) {
    // Minimum-trades guardrail: small liquid buys if almost nothing has traded.
    if (
      filledTrades + ordersSent < 8 &&
      seq >= 24 &&
      seq % 6 === 0 &&
      cashUsd > 400
    ) {
      const pick = ["SOL", "WETH", "JITOSOL"].find(
        (s) => bySymbol.has(s) && (holdings.get(s)?.weight ?? 0) < 0.2,
      );
      if (pick) {
        orders.push({
          side: "buy",
          client_id: nextId(),
          symbol: pick,
          notional_quote_units: String(Math.floor(150 * 10 ** quoteScale)),
          max_slippage_bps: PARAMS.buySlippageBps,
        });
        ordersSent += 1;
      }
    }
    return orders;
  }

  const wanted = targetBudget(views, drawdown, historyBars);
  const step =
    wanted < currentBudget - 0.35 ? PARAMS.budgetCrashStep : PARAMS.budgetStep;
  currentBudget += Math.max(-step, Math.min(step, wanted - currentBudget));
  const targets = basketTargets(views, currentBudget);

  // Sells first (overweight or dropped names), then buys with cash on hand:
  // sell proceeds from this same reply do not fund buys.
  for (const [sym, hold] of holdings) {
    if (orders.length >= maxOrdersPerBar) break;
    const target = targets.get(sym) ?? 0;
    const excess = hold.weight - target;
    if (excess < PARAMS.tradeBand && target > 0) continue;
    if (target === 0 && hold.valueUsd < minTrade) continue;
    const sellUsd = Math.min(hold.valueUsd, excess * equityUsd);
    if (target > 0 && sellUsd < minTrade) continue;
    const fraction = Math.min(1, sellUsd / Math.max(hold.valueUsd, 1e-9));
    const qty =
      fraction >= 0.98 ? hold.qty : (hold.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
    if (qty <= 0n) continue;
    orders.push({
      side: "sell",
      client_id: nextId(),
      symbol: sym,
      qty: qty.toString(),
      max_slippage_bps: PARAMS.sellSlippageBps,
    });
    ordersSent += 1;
  }
  let cashLeft = cashUsd * 0.985;
  const ranked = [...targets.entries()].sort((a, b) => b[1] - a[1]);
  for (const [sym, target] of ranked) {
    if (orders.length >= maxOrdersPerBar) break;
    const current = holdings.get(sym)?.weight ?? 0;
    const diff = target - current;
    if (diff < PARAMS.tradeBand) continue;
    const room = Math.max(0, PARAMS.maxWeight + 0.01 - current) * equityUsd;
    const notional = Math.min(diff * equityUsd, room, cashLeft);
    if (notional < minTrade) continue;
    orders.push({
      side: "buy",
      client_id: nextId(),
      symbol: sym,
      notional_quote_units: String(Math.floor(notional * 10 ** quoteScale)),
      max_slippage_bps: PARAMS.buySlippageBps,
    });
    ordersSent += 1;
    cashLeft -= notional;
  }
  return orders.slice(0, maxOrdersPerBar);
}

function main(): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.type === "hello") {
      quoteScale = msg.capital?.quote_scale ?? 6;
      warmupBars = msg.warmup_bars ?? 0;
      maxOrdersPerBar = msg.caps?.max_orders_per_bar ?? 16;
      try {
        minNotionalUnits = BigInt(msg.fees?.min_notional_quote_units ?? "1000000");
      } catch {
        minNotionalUnits = 1_000_000n;
      }
      for (const s of msg.symbols ?? []) {
        symbols.set(s.symbol, {
          symbol: s.symbol,
          priceScale: s.price_scale,
          qtyScale: s.qty_scale,
        });
        closes.set(s.symbol, []);
        opens.set(s.symbol, []);
      }
      return;
    }
    if (msg.type === "done") {
      rl.close();
      process.stdin.destroy();
      return;
    }
    if (msg.type !== "batch") return;

    for (const bar of msg.bars ?? []) {
      const info = symbols.get(bar.symbol);
      if (!info) continue;
      const scale = 10 ** info.priceScale;
      const close = Number(bar.c) / scale;
      const open = Number(bar.o) / scale;
      if (close > 0) closes.get(bar.symbol)!.push(close);
      if (open > 0) opens.get(bar.symbol)!.push(open);
    }
    for (const fill of msg.fills ?? []) {
      if (fill.status === "filled") filledTrades += 1;
    }

    const account = msg.account ?? {};
    const cashUsd = Number(BigInt(account.cash_quote_units ?? "0")) / 10 ** quoteScale;
    const equityUsd = Number(BigInt(account.equity_quote_units ?? "0")) / 10 ** quoteScale;
    const holdings = new Map<string, Holding>();
    for (const p of account.positions ?? []) {
      const info = symbols.get(p.symbol);
      const c = closes.get(p.symbol);
      if (!info || !c || c.length === 0) continue;
      const qty = BigInt(p.qty);
      if (qty <= 0n) continue;
      const price = c[c.length - 1];
      const valueUsd = (Number(qty) / 10 ** info.qtyScale) * price;
      holdings.set(p.symbol, {
        qty,
        cost: BigInt(p.cost_quote_units ?? "0"),
        valueUsd,
        weight: equityUsd > 0 ? valueUsd / equityUsd : 0,
      });
    }

    const warmingUp = warmupBars > 0 && msg.seq < warmupBars;
    const orders = warmingUp ? [] : decide(msg.seq, cashUsd, equityUsd, holdings);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  });
}

main();
