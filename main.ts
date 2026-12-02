// Slackwater: a one-position cbBTC bot for the 24-hour race (agent-fun/bars-replay/v1).
//
// Plan for the day:
//   1. Wait for a pullback: the close sits DIP below the highest close of the last LOOKBACK bars and
//      the latest bar ticked up. With no pullback by bar TOKEN_AT, make one tiny 2 USDC round trip so
//      the day still has a trade, and otherwise stay in cash.
//   2. Buy the whole account in CHUNKS equal slices, one slice a bar, to keep price impact small.
//   3. Ride it. Once the close has been ARM above the entry, a trailing lock is on: sell when the
//      close falls TRAIL below the best close seen. A hard stop sells at STOP below the entry.
//   4. After an exit, wait COOLDOWN bars; at most MAX_RIDES rides a day, later ones need REDIP.
//   5. Be flat before the window ends: sell out in slices over the last bars.
// Nothing here reads the clock, the environment, files or random numbers: bar time comes from the batch.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const WINDOW_BARS = 1440;
const LOOKBACK = 240;
const DIP = 0.008;
const REDIP = 0.008;
const TOKEN_AT = 1380;
const ARM = 0.01;
const TRAIL = 0.005;
const STOP = 0.015;
const COOLDOWN = 30;
const MAX_RIDES = 1;
const CHUNKS = 4n;
const WARMUP = 30;
const EXIT_FROM = WINDOW_BARS - 8;
const MAX_SLIP_BPS = 300;
const TWO_USDC = 2_000_000n;

let symbol = '';
let firstClose = 0;
const recent: number[] = [];
let previous = 0;
let wantLong = false;
let entry = 0;
let best = 0;
let rides = 0;
let nextAllowed = 0;
let tokenSent = false;

function decide(index: number, close: number): void {
  recent.push(close);
  if (recent.length > LOOKBACK) recent.shift();
  let high = 0;
  for (const c of recent) if (c > high) high = c;
  const tickedUp = previous > 0 && close > previous;
  previous = close;

  if (index >= EXIT_FROM) {
    wantLong = false;
    return;
  }
  if (!wantLong) {
    if (rides >= MAX_RIDES || index < nextAllowed || index >= TOKEN_AT) return;
    const need = rides === 0 ? DIP : REDIP;
    const pullback = index >= WARMUP && tickedUp && close <= high * (1 - need);
    if (pullback) {
      wantLong = true;
      entry = close;
      best = close;
      rides += 1;
    }
    return;
  }
  if (close > best) best = close;
  const locked = best >= entry * (1 + ARM) && close <= best * (1 - TRAIL);
  const stopped = close <= entry * (1 - STOP);
  if (locked || stopped) {
    wantLong = false;
    nextAllowed = index + COOLDOWN;
  }
}

function orders(state: BarsState, index: number): OrderInput[] {
  if (index >= WINDOW_BARS - 1) return [];
  const held = state.positions.get(symbol)?.qty ?? 0n;
  const slice = state.equity / CHUNKS;
  if (wantLong) {
    if (state.cash < TWO_USDC) return [];
    let spend = state.cash < slice ? state.cash : slice;
    if (state.cash - spend < TWO_USDC) spend = state.cash;
    return [{ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS }];
  }
  if (held === 0n) {
    // A day with no pullback still needs one trade: a single 2 USDC buy, sold on the next bar.
    if (rides === 0 && !tokenSent && index >= TOKEN_AT && index < EXIT_FROM && state.cash >= TWO_USDC) {
      tokenSent = true;
      return [{ side: 'buy', symbol, notional_quote_units: TWO_USDC, max_slippage_bps: MAX_SLIP_BPS }];
    }
    return [];
  }
  const worth = state.value(symbol, held);
  let qty = held;
  if (worth > slice + TWO_USDC) qty = (held * slice) / worth;
  if (qty <= 0n) return [];
  return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIP_BPS }];
}

await runBars({
  onHello(state: BarsState) {
    symbol = state.hello.symbols[0].symbol;
    firstClose = state.hello.first_close_ms;
  },
  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) return [];
    const index = Math.round((batch.t - firstClose) / 60000) - state.warmupBars;
    const close = state.close(symbol);
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar && close !== null) decide(index, Number(close));
    return orders(state, index);
  },
});
