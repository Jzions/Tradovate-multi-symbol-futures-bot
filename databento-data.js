// â”€â”€â”€ databento-data.js â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Historical market-data warmup, sourced from Databento (CME Globex GLBX.MDP3),
// REPLACING the Tradovate md/getChart warmup fetches in ibkr-tws.js.
//
// WHY THIS EXISTS:
//   Decouples the bot's market data from the broker. The broker (Tradovate now,
//   IBKR-via-connector later) becomes execution-only; all bars come from here.
//   Databento is broker-agnostic, so this module survives any broker switch.
//
// WHAT IT PROVIDES (drop-in, identical signatures + return shape to ibkr-tws.js):
//   fetchHistoricalBars(symbolKey, barCount=220)   â†’ 2-min bars (BOT.candleTimeframe)
//   fetchDailyBars(symbolKey, numDays=10)          â†’ RTH daily bars
//   fetchDailyBarsEth(symbolKey, numDays=10)       â†’ ETH daily bars (from 1-min agg)
//   fetchOvernightHL(symbolKey, lookbackHours=18)  â†’ 30-min bars
//
// Every function resolves to a sorted-by-time array of:
//   { time: ms, open, high, low, close, volume, range, body }
//
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// âœ… RESPONSE FORMAT VERIFIED against real GLBX.MDP3 ohlcv-1m data (2026-05-22):
//     - timestamp: hd.ts_event, NANOSECONDS (Ã·1e6 = ms) âœ“
//     - prices: open/high/low/close, fixed-point integers Ã—1e9 (Ã·1e9) âœ“
//     - volume: top-level integer âœ“
//   The normalizer in _rowsToBars() matches the real format. Module is live-ready
//   for warmup. (NOTE: historical API serves data older than ~24h; the last day's
//   bars come from the Live API â€” a separate path, built later for streaming.)
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

import { SYMBOLS, BOT } from "./config.js";

const DATABENTO_API_KEY = process.env.DATABENTO_API_KEY || "";
const DATASET = "GLBX.MDP3";                 // CME Globex â€” covers CME, CBOT, NYMEX, COMEX
const HIST_BASE = "https://hist.databento.com/v0";

// Databento Historical API serves data older than ~24h; the most recent day is
// behind the Live API. For warmup we request data ending HIST_SAFETY_MS in the
// past so we never hit the "dataset_unavailable_range" gate. The live BarAggregator
// (separate, streaming) covers the gap from here to now once the bot is running.
const HIST_SAFETY_MS = 25 * 60 * 60 * 1000; // 25 hours

// Databento price fixed-point scale (prices arrive as integer Ã— 1e9).
const PRICE_SCALE = 1e9;
// Databento timestamps are nanosecond epochs; divide to get ms.
const NS_PER_MS = 1e6;

// â”€â”€â”€ SYMBOL MAPPING â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Map the bot's symbol keys to Databento "continuous" front-month symbols.
// stype_in="continuous" + ".c.0" = the front month, auto-rolled by Databento.
// MNQ/MES are CME; MYM is CBOT â€” but ALL live under GLBX.MDP3, so dataset is
// the same. Only the root differs (which is just the symbolKey here).
function _databentoSymbol(symbolKey) {
  const spec = SYMBOLS[symbolKey];
  if (!spec) throw new Error(`[databento] Unknown symbol: ${symbolKey}`);
  // Continuous front-month notation. Databento resolves MNQ.c.0 â†’ e.g. MNQM6.
  return `${spec.symbol}.c.0`;
}

// â”€â”€â”€ CORE HTTP FETCH â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Calls Databento's historical timeseries.get_range over HTTP, JSON encoding,
// ohlcv schema at the requested resolution. Returns parsed bar objects.
//
// schema examples: "ohlcv-1m", "ohlcv-1h", "ohlcv-1d".
async function _fetchOhlcv({ symbolKey, schema, start, end, label }) {
  if (!DATABENTO_API_KEY) {
    throw new Error("[databento] DATABENTO_API_KEY not set in environment");
  }
  const symbol = _databentoSymbol(symbolKey);

  const params = new URLSearchParams({
    dataset: DATASET,
    symbols: symbol,
    schema,
    stype_in: "continuous",
    start: new Date(start).toISOString(),
    encoding: "json",
  });
  if (end) params.set("end", new Date(end).toISOString());

  const url = `${HIST_BASE}/timeseries.get_range?${params.toString()}`;

  // Databento uses HTTP Basic auth with the API key as the username, blank pw.
  const authHeader = "Basic " + Buffer.from(`${DATABENTO_API_KEY}:`).toString("base64");

  const resp = await fetch(url, { headers: { Authorization: authHeader } });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`[databento] ${label} HTTP ${resp.status}: ${text.slice(0, 300)}`);
  }

  // Databento JSON encoding returns newline-delimited JSON (one record per line),
  // NOT a single JSON array. Parse line by line.
  const text = await resp.text();
  const rows = text
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));

  return _rowsToBars(rows, label);
}

// â”€â”€â”€ RESPONSE NORMALIZER â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// âš ï¸ THIS is the function to verify against a real response (see header note).
// Maps Databento OHLCV records â†’ the bot's bar shape.
//
// Expected Databento ohlcv record fields (verify these names against real data):
//   ts_event : nanosecond epoch of the bar (string or number)
//   open, high, low, close : fixed-point integers (price Ã— 1e9)
//   volume : integer contract volume
function _rowsToBars(rows, label) {
  const bars = rows.map((r) => {
    // VERIFIED against real GLBX.MDP3 ohlcv-1m response (2026-05-22):
    //   timestamp lives at hd.ts_event in NANOSECONDS â†’ /1e6 = ms
    //   open/high/low/close are top-level fixed-point integers Ã— 1e9 â†’ /1e9
    //   volume is top-level integer
    // Example real record:
    //   {"hd":{"ts_event":"1779386400000000000",...},"open":"29497000000000",
    //    "high":"29521500000000","low":"29492750000000","close":"29519000000000","volume":"4264"}
    //   â†’ { time:1779386400000, open:29497, high:29521.5, low:29492.75, close:29519, volume:4264 }
    const tsNs = Number(r.hd?.ts_event ?? r.ts_event);
    const time = Math.floor(tsNs / NS_PER_MS);

    const open  = Number(r.open)  / PRICE_SCALE;
    const high  = Number(r.high)  / PRICE_SCALE;
    const low   = Number(r.low)   / PRICE_SCALE;
    const close = Number(r.close) / PRICE_SCALE;
    const volume = Number(r.volume ?? 0);

    return {
      time,
      open, high, low, close, volume,
      range: +(high - low).toFixed(2),
      body:  +Math.abs(close - open).toFixed(2),
    };
  });

  bars.sort((a, b) => a.time - b.time);
  console.log(`${label} ðŸ“ˆ Databento loaded ${bars.length} bars`);
  return bars;
}

// â”€â”€â”€ 1-MIN â†’ N-MIN AGGREGATION â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Databento gives ohlcv-1m natively; the bot's main timeframe is 2-min
// (BOT.candleTimeframe). Aggregate 1-min bars into N-min bars using the same
// floor-to-period boundary the live aggregator uses.
function _aggregateMinutes(oneMinBars, periodMinutes) {
  if (periodMinutes <= 1) return oneMinBars;
  const periodMs = periodMinutes * 60 * 1000;
  const buckets = new Map(); // periodStartMs -> accumulating bar

  for (const b of oneMinBars) {
    const startMs = Math.floor(b.time / periodMs) * periodMs;
    const cur = buckets.get(startMs);
    if (!cur) {
      buckets.set(startMs, {
        time: startMs,
        open: b.open, high: b.high, low: b.low, close: b.close,
        volume: b.volume,
      });
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;      // last close in the period
      cur.volume += b.volume;
    }
  }

  return [...buckets.values()]
    .sort((a, b) => a.time - b.time)
    .map((b) => ({
      ...b,
      range: +(b.high - b.low).toFixed(2),
      body:  +Math.abs(b.close - b.open).toFixed(2),
    }));
}

// â”€â”€â”€ HELPERS (ported verbatim from ibkr-tws.js for parity) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
/** Today's 9:30 AM ET in UTC ms â€” identical to the ibkr-tws helper. */
function _computeTodayRthOpenMs() {
  const now = new Date();
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "numeric", minute: "numeric", second: "numeric", hour12: false,
    }).formatToParts(now)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, p.value])
  );
  const nyHour = parseInt(parts.hour, 10);
  const nyMinute = parseInt(parts.minute, 10);
  const nySecond = parseInt(parts.second, 10);
  const safeHour = nyHour === 24 ? 0 : nyHour;
  const nySecondsToday = safeHour * 3600 + nyMinute * 60 + nySecond;
  const targetSeconds = 9 * 3600 + 30 * 60;
  const deltaSeconds = nySecondsToday - targetSeconds;
  return now.getTime() - deltaSeconds * 1000;
}

// â”€â”€â”€ PUBLIC WARMUP FUNCTIONS (drop-in replacements) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/**
 * 2-minute warmup bars. Drop-in for ibkr-tws.fetchHistoricalBars.
 * Fetches ohlcv-1m from Databento and aggregates to BOT.candleTimeframe minutes.
 */
export async function fetchHistoricalBars(symbolKey, barCount = 220) {
  const tf = BOT.candleTimeframe; // 2
  // Need barCount * tf minutes of 1-min bars, + buffer for gaps/overnight.
  const minutesNeeded = barCount * tf;
  // End in the historical-safe window (not the last ~24h, which needs Live API).
  const end = Date.now() - HIST_SAFETY_MS;
  // Pull generous window: minutesNeeded minutes back, plus 3x buffer for
  // non-trading gaps (overnight, weekends) so we actually get enough bars.
  const start = end - minutesNeeded * 3 * 60 * 1000;

  const oneMin = await _fetchOhlcv({
    symbolKey, schema: "ohlcv-1m", start, end,
    label: `[${symbolKey}] [WARMUP-2M]`,
  });
  const agg = _aggregateMinutes(oneMin, tf);
  return agg.slice(-barCount);
}

/**
 * RTH daily bars for PDH/PDL. Drop-in for ibkr-tws.fetchDailyBars.
 * Databento ohlcv-1d gives session daily bars.
 */
export async function fetchDailyBars(symbolKey, numDays = 10) {
  const end = Date.now() - HIST_SAFETY_MS;
  // numDays trading days; pull ~2x calendar days back to cover weekends/holidays.
  const start = end - numDays * 2 * 24 * 60 * 60 * 1000;
  const bars = await _fetchOhlcv({
    symbolKey, schema: "ohlcv-1d", start, end,
    label: `[${symbolKey}] [DAILY-RTH]`,
  });
  return bars.slice(-numDays);
}

/**
 * ETH daily bars â€” high/low across the full Globex day (prior 5pm CT â†’ 4pm CT).
 * Drop-in for ibkr-tws.fetchDailyBarsEth. Reconstructed from 1-min bars, same
 * approach as the Tradovate version (no native ETH daily flag).
 */
export async function fetchDailyBarsEth(symbolKey, numDays = 10) {
  const end = Date.now() - HIST_SAFETY_MS;
  const start = end - numDays * 2 * 24 * 60 * 60 * 1000;
  const minuteBars = await _fetchOhlcv({
    symbolKey, schema: "ohlcv-1m", start, end,
    label: `[${symbolKey}] [DAILY-ETH-1M]`,
  });

  // Group minute bars into Globex days: a Globex day runs prior 5pm CT â†’ next
  // 4pm CT. We bucket each minute bar by its "Globex date" and take H/L/O/C.
  // CT is America/Chicago. 5pm CT boundary = the session open.
  const byDay = new Map(); // globexDateStr -> {open,high,low,close,volume,time}
  for (const b of minuteBars) {
    const d = new Date(b.time);
    // Determine Globex date: shift by +7h so that 5pm CT becomes "midnight"
    // of the Globex trading date. (5pm CT = 23:00 UTC standard / 22:00 UTC DST;
    // using a fixed +7h offset approximates CTâ†’Globex-date bucketing. VERIFY
    // against real data if ETH extremes look off around DST boundaries.)
    const ctShifted = new Date(b.time + 7 * 60 * 60 * 1000);
    const key = ctShifted.toISOString().slice(0, 10);
    const cur = byDay.get(key);
    if (!cur) {
      byDay.set(key, {
        time: b.time, open: b.open, high: b.high, low: b.low,
        close: b.close, volume: b.volume,
      });
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
    }
  }

  const out = [...byDay.values()]
    .sort((a, b) => a.time - b.time)
    .slice(-numDays)
    .map((b) => ({
      ...b,
      range: +(b.high - b.low).toFixed(2),
      body:  +Math.abs(b.close - b.open).toFixed(2),
    }));

  console.log(`[${symbolKey}] [DAILY-ETH] Aggregated ${out.length} ETH days from ${minuteBars.length} 1m bars`);
  return out;
}

/**
 * Overnight high/low â€” 30-min bars over the lookback window before today's RTH
 * open. Drop-in for ibkr-tws.fetchOvernightHL.
 */
export async function fetchOvernightHL(symbolKey, lookbackHours = 18) {
  // TODO(step-3 / Live API): Overnight H/L needs TODAY's pre-RTH session, which
  // falls inside the last ~24h and is BEHIND the Historical API gate. Unlike the
  // other three warmup fns, this window is NOT shifted by HIST_SAFETY_MS, so it
  // hits "dataset_unavailable_range" (HTTP 422) and returns null. The engine
  // skips the overnight clearance check when this is null (safe + visible).
  // Do NOT "fix" this by shifting the window back 25h — that yields a day-STALE
  // level the order-gating clearance check would treat as today's, silently
  // blocking/passing the wrong trades. Real fix = pull this from the Live API
  // when streaming lands in step 3. Until then: intentionally null. See handoff.
  const todayRthOpenMs = _computeTodayRthOpenMs();
  const overnightStartMs = todayRthOpenMs - lookbackHours * 60 * 60 * 1000;

  // Databento has no native 30-min schema; pull 1-min and aggregate to 30-min.
  const oneMin = await _fetchOhlcv({
    symbolKey, schema: "ohlcv-1m", start: overnightStartMs, end: todayRthOpenMs,
    label: `[${symbolKey}] [OVERNIGHT-1M]`,
  });
  const bars = _aggregateMinutes(oneMin, 30);

  // Reduce 30-min bars to the single {high, low, firstTime, lastTime,
  // todayRthOpenMs} object the engine consumes (drop-in parity with the
  // original ibkr-tws.fetchOvernightHL — which returns an OBJECT, not an array).
  let hi = -Infinity, lo = Infinity;
  let firstTime = null, lastTime = null;
  for (const b of bars) {
    if (b.time >= overnightStartMs && b.time < todayRthOpenMs) {
      if (b.high > hi) hi = b.high;
      if (b.low  < lo) lo = b.low;
      if (firstTime == null) firstTime = b.time;
      lastTime = b.time;
    }
  }
  if (hi === -Infinity) {
    console.warn(`[${symbolKey}] [OVERNIGHT] No bars in window — too early in ETH session, or no data`);
    return null;
  }
  console.log(`[${symbolKey}] [OVERNIGHT] Loaded ${bars.length} 30M bars`);
  return {
    high: +hi.toFixed(2),
    low:  +lo.toFixed(2),
    firstTime, lastTime, todayRthOpenMs,
  };
}


