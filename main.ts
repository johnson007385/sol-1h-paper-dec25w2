// Capitulation dip-buyer for hourly Solana-universe bars (bars-replay/v1).
//
// Idea: in a 72-hour forward window the reliable edge is not chasing strength
// (hourly momentum in this universe whipsaws and pays fees both ways) but
// providing liquidity into capitulation. The bot therefore sits in cash by
// default and only buys a symbol after a genuine washout: RSI(14) at or below
// 25 AND a 24-hour drop of at least 3%. Positions are sized at 24% of equity
// (just under the 25% weight cap) because washouts in correlated alts tend to
// bounce together, and cash left idle is the hedge.
//
// Exits are mechanical: RSI recovering to 55 (the bounce has played out), a
// 48-bar time stop (a dip that has not bounced in two days is a trend, not a
// dip), or an 8% stop-loss from the decision close. A 6-bar cooldown after an
// exit prevents immediately re-buying the same falling knife.
//
// Guardrail fallback: the competition requires at least 8 trades. If by bar
// 60 fewer than 8 orders have been placed (a calm, rising window with no
// washouts), the bot buys small 6% probes in the four most liquid symbols and
// sells them at bar 66, so the entry always clears the minimum-trade bar
// with bounded risk.
//
// Fully deterministic: decisions depend only on bar closes and account state.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const RSI_PERIOD = 14;
const RSI_BUY = 25;
const RSI_SELL = 55;
const DROP_LOOKBACK = 24;
const DROP_MIN = 0.03;
const SIZE_FRAC_BPS = 2400n; // 24% of equity per position
const MAX_HOLD_BARS = 48;
const STOP_LOSS = 0.08;
const COOLDOWN_BARS = 6;
const MAX_SLIPPAGE_BPS = 500;

const FALLBACK_BAR = 60;
const FALLBACK_SELL_BAR = 66;
const FALLBACK_SYMBOLS = ['SOL', 'WETH', 'JITOSOL', 'RAY'];
const FALLBACK_FRAC_BPS = 600n; // 6% of equity per probe

const closes = new Map<string, number[]>();
const entryClose = new Map<string, number>();
const entryBar = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const fallbackHeld = new Set<string>();
let ordersPlaced = 0;

function rsi(history: number[], period: number): number {
  if (history.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = history.length - period; i < history.length; i++) {
    const diff = history[i] - history[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

await runBars({
  onBatch(state, batch) {
    const bar = state.seq - state.warmupBars;
    // Append only bars that actually arrived this batch: state.close() repeats
    // the latest close for a symbol with a missing bar, which would fake a
    // flat hour and distort RSI and the 24-hour drop.
    for (const b of batch.bars) {
      const history = closes.get(b.symbol) ?? [];
      history.push(Number(BigInt(b.c)));
      closes.set(b.symbol, history);
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const held = new Set(state.positions.keys());

    // Exits first, so a symbol sold this bar is never also bought this bar.
    for (const symbol of held) {
      const history = closes.get(symbol) ?? [];
      const entry = entryClose.get(symbol);
      const since = entryBar.get(symbol);
      if (history.length === 0 || entry === undefined || since === undefined) continue;
      const last = history[history.length - 1];
      const ret = last / entry - 1;
      const isFallback = fallbackHeld.has(symbol);
      const shouldSell = isFallback
        ? bar >= FALLBACK_SELL_BAR
        : rsi(history, RSI_PERIOD) >= RSI_SELL ||
          bar - since >= MAX_HOLD_BARS ||
          ret <= -STOP_LOSS;
      if (shouldSell) {
        const qty = state.positions.get(symbol)?.qty ?? 0n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cooldownUntil.set(symbol, bar + COOLDOWN_BARS);
          fallbackHeld.delete(symbol);
          entryClose.delete(symbol);
          entryBar.delete(symbol);
        }
      }
    }

    // Entries: washout only, one position per symbol, cash is the default.
    let cashLeft = state.cash;
    for (const symbol of state.symbols.keys()) {
      if (held.has(symbol)) continue;
      if (bar < (cooldownUntil.get(symbol) ?? 0)) continue;
      const history = closes.get(symbol) ?? [];
      if (history.length <= DROP_LOOKBACK) continue;
      const last = history[history.length - 1];
      const drop24 = last / history[history.length - 1 - DROP_LOOKBACK] - 1;
      if (rsi(history, RSI_PERIOD) > RSI_BUY || drop24 > -DROP_MIN) continue;
      let notional = (state.equity * SIZE_FRAC_BPS) / 10000n;
      const room = (state.weightRoom(symbol) * 98n) / 100n;
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
      entryClose.set(symbol, last);
      entryBar.set(symbol, bar);
    }

    // Minimum-trade guardrail fallback for a window with no washouts.
    if (bar === FALLBACK_BAR && ordersPlaced + orders.length < 8) {
      for (const symbol of FALLBACK_SYMBOLS) {
        if (held.has(symbol) || !state.symbols.has(symbol)) continue;
        let notional = (state.equity * FALLBACK_FRAC_BPS) / 10000n;
        const room = (state.weightRoom(symbol) * 98n) / 100n;
        if (notional > room) notional = room;
        if (notional > cashLeft) notional = cashLeft;
        if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        const history = closes.get(symbol) ?? [];
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= notional;
        fallbackHeld.add(symbol);
        entryClose.set(symbol, history[history.length - 1] ?? 0);
        entryBar.set(symbol, bar);
      }
    }

    ordersPlaced += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
