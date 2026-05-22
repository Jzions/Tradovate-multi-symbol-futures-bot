// ─── session-guard.js ─────────────────────────────────────────────────────────
// Multi-symbol session guard — handles four protective layers:
//   1. Session filter    — only trade NYSE primary session (9:30–15:45 ET)
//   2. EOD forced exit   — close all positions by 15:45 ET
//   3. Consecutive loss  — halt after BOT.maxConsecutiveLosses straight stop-outs
//                          (AGGREGATE across all symbols)
//   4. Economic calendar — block entries around high-impact events (global)
//
// Multi-symbol notes:
//   - Loss-halt is intentionally aggregate. 3 losses across MNQ/MES/MYM in any
//     order halts ALL symbols. Correlated equity index futures move together —
//     when one symbol sees stops, others usually do too.
//   - The new optional symbolKey arg to recordTradeResult is used for log
//     context only (showing which symbol contributed to the streak). The halt
//     decision is unchanged from the single-symbol baseline.
//
// All times are US Eastern (America/New_York). Bot uses UTC internally.

import { BOT } from "./config.js";

// ─── SESSION WINDOWS (Eastern Time) ──────────────────────────────────────────
const SESSION = {
  preMarketStart: { h:  8, m: 30 },
  regularStart:   { h:  9, m: 30 },
  noNewEntries:   { h: 15, m: 45 },
  hardClose:      { h: 15, m: 50 },
  rthClose:       { h: 16, m:  0 },   // [EOD] Reference for forceCloseMinutesBeforeClose
};

// ─── HIGH-IMPACT ECONOMIC EVENTS (RECURRING FALLBACK) ────────────────────────
const KNOWN_RECURRING_EVENTS = [
  { name: "NFP",            day: 5, h:  8, m: 30 },
  { name: "CPI",                   h:  8, m: 30 },
  { name: "FOMC",                  h: 14, m:  0 },
  { name: "Initial Claims", day: 4, h:  8, m: 30 },
  { name: "Retail Sales",          h:  8, m: 30 },
  { name: "GDP",                   h:  8, m: 30 },
  { name: "PCE",                   h:  8, m: 30 },
];

const BLOCK_BEFORE_MINS = 15;
const BLOCK_AFTER_MINS  = 5;

// ─── STATE ────────────────────────────────────────────────────────────────────
let consecutiveLosses = 0;
let lastLossSymbol    = null;   // [MULTI-SYMBOL] populated by recordTradeResult
let haltedForSession  = false;
let calendarEvents    = [];
let lastCalendarFetch = null;

// ─── HELPERS ──────────────────────────────────────────────────────────────────
function etNow() {
  const now = new Date();
  const etStr = now.toLocaleString("en-US", { timeZone: "America/New_York" });
  const et = new Date(etStr);
  return {
    h:         et.getHours(),
    m:         et.getMinutes(),
    dayOfWeek: et.getDay(),
    date:      et.toISOString().slice(0, 10),
    totalMins: et.getHours() * 60 + et.getMinutes(),
  };
}

function toMins(h, m) { return h * 60 + m; }

// ─── ECONOMIC CALENDAR ────────────────────────────────────────────────────────
export async function refreshCalendar() {
  const et = etNow();
  if (lastCalendarFetch === et.date) return;
  lastCalendarFetch = et.date;
  calendarEvents = [];

  try {
    const url = `https://nfs.faireconomy.media/ff_calendar_thisweek.json`;
    const res  = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Calendar fetch failed: ${res.status}`);
    const data = await res.json();

    calendarEvents = data
      .filter(e =>
        e.country === "USD" &&
        (e.impact === "High" || e.impact === "Medium") &&
        e.date?.startsWith(et.date)
      )
      .map(e => {
        const timeStr = e.time || "";
        const match   = timeStr.match(/(\d+):(\d+)(am|pm)/i);
        if (!match) return null;
        let h = parseInt(match[1]);
        const m = parseInt(match[2]);
        if (match[3].toLowerCase() === "pm" && h !== 12) h += 12;
        if (match[3].toLowerCase() === "am" && h === 12) h = 0;
        return { name: e.title, totalMins: toMins(h, m) };
      })
      .filter(Boolean);

    console.log(`[CALENDAR] ${calendarEvents.length} high/medium-impact events today:`,
      calendarEvents.map(e => `${e.name} @ ${Math.floor(e.totalMins/60)}:${String(e.totalMins%60).padStart(2,"0")}`).join(", ") || "none"
    );
  } catch (err) {
    console.warn(`[CALENDAR] Could not fetch calendar: ${err.message} — using fallback`);
  }
}

function isNearHighImpactEvent() {
  const et = etNow();
  const now = et.totalMins;
  return calendarEvents.some(e =>
    now >= e.totalMins - BLOCK_BEFORE_MINS &&
    now <= e.totalMins + BLOCK_AFTER_MINS
  );
}

// ─── SESSION CHECK ────────────────────────────────────────────────────────────
export function isSessionOpen() {
  const et = etNow();
  if (et.dayOfWeek === 0 || et.dayOfWeek === 6) return false;
  const now   = et.totalMins;
  const start = toMins(SESSION.regularStart.h, SESSION.regularStart.m);
  const end   = toMins(SESSION.noNewEntries.h, SESSION.noNewEntries.m);
  return now >= start && now < end;
}

export function isPreMarket() {
  const et = etNow();
  if (et.dayOfWeek === 0 || et.dayOfWeek === 6) return false;
  const now   = et.totalMins;
  const start = toMins(SESSION.preMarketStart.h, SESSION.preMarketStart.m);
  const end   = toMins(SESSION.regularStart.h, SESSION.regularStart.m);
  return now >= start && now < end;
}

export function isHardCloseTime() {
  const et  = etNow();
  const now = et.totalMins;
  return now >= toMins(SESSION.hardClose.h, SESSION.hardClose.m);
}

// ─── [OPEN_LOCKOUT] Block first N minutes after RTH open ─────────────────────
// Driven by BOT.openLockoutMinutes. Returns true when current time is in the
// first N minutes after 9:30 ET on a weekday. Default 6 min if config absent.
// Returns false on weekends or when openLockoutMinutes is 0/missing.
export function isInOpenLockout() {
  const lockoutMins = BOT.openLockoutMinutes ?? 6;
  if (lockoutMins <= 0) return false;
  const et = etNow();
  if (et.dayOfWeek === 0 || et.dayOfWeek === 6) return false;
  const openMin = toMins(SESSION.regularStart.h, SESSION.regularStart.m);
  return et.totalMins >= openMin && et.totalMins < (openMin + lockoutMins);
}

// ─── [EOD_FORCE_CLOSE] N minutes before RTH close (16:00 ET) ────────────────
// Driven by BOT.forceCloseMinutesBeforeClose. Returns true when current time
// is within the force-close window. Used by symbol-engine to trigger MKT
// close on open positions. Default 6 min if config absent.
export function isForceCloseTime() {
  const minsBeforeClose = BOT.forceCloseMinutesBeforeClose ?? 6;
  if (minsBeforeClose <= 0) return false;
  const et = etNow();
  if (et.dayOfWeek === 0 || et.dayOfWeek === 6) return false;
  const closeMin = toMins(SESSION.rthClose.h, SESSION.rthClose.m);
  return et.totalMins >= (closeMin - minsBeforeClose) && et.totalMins < closeMin;
}

// ─── ENTRY GATE ───────────────────────────────────────────────────────────────
export function canEnter() {
  // Session-hours check — toggled by BOT.sessionFilterEnabled.
  // Default behavior (flag missing or true): block entries outside RTH.
  // When flag is false: skip this check — useful for overnight testing.
  if (BOT.sessionFilterEnabled !== false && !isSessionOpen()) {
    return { allowed: false, reason: "Outside session hours" };
  }
  if (isInOpenLockout()) {
    return { allowed: false, reason: `Open lockout (first ${BOT.openLockoutMinutes ?? 6} min of RTH)` };
  }
  if (haltedForSession) {
    const reason = lastLossSymbol
      ? `Halted — ${consecutiveLosses} consecutive losses (last: ${lastLossSymbol})`
      : `Halted — ${consecutiveLosses} consecutive losses`;
    return { allowed: false, reason };
  }
  if (isNearHighImpactEvent()) {
    return { allowed: false, reason: "High-impact economic event window" };
  }
  return { allowed: true, reason: "" };
}

// ─── LOSS TRACKER ─────────────────────────────────────────────────────────────
// [MULTI-SYMBOL] symbolKey is optional and used for log context only.
// Halt decision remains aggregate across all symbols.
export function recordTradeResult(wasStopLoss, symbolKey = null) {
  const symTag = symbolKey ? `[${symbolKey}] ` : "";
  if (wasStopLoss) {
    consecutiveLosses++;
    lastLossSymbol = symbolKey;
    console.log(`[GUARD] ${symTag}Consecutive losses: ${consecutiveLosses}/${BOT.maxConsecutiveLosses}`);
    if (consecutiveLosses >= BOT.maxConsecutiveLosses) {
      haltedForSession = true;
      const lastInfo = symbolKey ? ` (last: ${symbolKey})` : "";
      console.log(`🛑 [GUARD] ${consecutiveLosses} consecutive losses${lastInfo} — halting new entries for remainder of session`);
    }
  } else {
    if (consecutiveLosses > 0) {
      console.log(`[GUARD] ${symTag}Consecutive loss streak broken — resetting counter`);
    }
    consecutiveLosses = 0;
    lastLossSymbol    = null;
  }
}

// ─── SESSION RESET ────────────────────────────────────────────────────────────
export function resetSession() {
  consecutiveLosses = 0;
  lastLossSymbol    = null;
  haltedForSession  = false;
  console.log("[GUARD] Session reset — consecutive loss counter cleared");
}

export function getSessionStatus() {
  const et = etNow();
  return {
    sessionOpen:       isSessionOpen(),
    preMarket:         isPreMarket(),
    hardCloseTime:     isHardCloseTime(),
    consecutiveLosses,
    lastLossSymbol,
    halted:            haltedForSession,
    nearEvent:         isNearHighImpactEvent(),
    etTime:            `${et.h}:${String(et.m).padStart(2,"0")} ET`,
    eventsToday:       calendarEvents.map(e => e.name),
  };
}
