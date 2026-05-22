// ─── strategy.js ─────────────────────────────────────────────────────────────
// Pure strategy engine — no UI, no simulator, no Tradovate dependencies.
// Takes in OHLCV candle arrays, returns signals and zone state.
// This is the direct port of the simulator's core logic.

import { BOT } from "./config.js";
import { logEval, newSignalId } from "./signal-eval-logger.js";

const {
  zoneThickness, breakBuffer, minRR,
  tp1R, tp2R, beSafetyR, tp2SafetyR,
  leg1Pct, leg2Pct, trailAtrMult,
  maxStopAtrMult, minEntryRR,
  trendLookback, trendStrength, trendMaxStopMult, trendClearancePct,
  trendApproachBuf, trendApproachBars, emaPeriod,
  confluenceTol, atrPeriod, atrMultiplier,
} = BOT;

// ─── EMA HELPER ──────────────────────────────────────────────────────────────
export function calcEMA(candles, period) {
  if (candles.length < period) return null;
  const k = 2 / (period + 1);
  let ema = candles.slice(0, period).reduce((s,c) => s + c.close, 0) / period;
  for (let i = period; i < candles.length; i++)
    ema = candles[i].close * k + ema * (1 - k);
  return +ema.toFixed(2);
}

// ─── HYBRID ATR BUFFER HELPER ────────────────────────────────────────────────
// Returns the points-buffer to pad stops past zone edges or trigger candles.
// Uses a hybrid of short-term volatility (last 20 2-min bars) and long-term
// volatility (last 600 2-min bars, ~2 days). Floor: BOT.minStopBuffer (0.5).
//
// Formula:
//   shortAtr  = mean(high - low) over last 20 bars        (~40 min real-time)
//   longAtr   = mean(high - low) over last 600 bars       (~2 trading days)
//   effective = max(shortAtr, 0.7 × longAtr)              (don't go below 70% baseline)
//   buffer    = max(BOT.minStopBuffer, 0.5 × effective)   (with floor)
//
// Used by all setup-type-aware SL formulas (Cases 1-4 in manual-zone state machine).
export function calcBuffer(candles2M) {
  if (!candles2M || candles2M.length < 20) {
    return BOT.minStopBuffer ?? 0.5;
  }
  const sumRange = (arr) => arr.reduce((s, c) => s + (c.high - c.low), 0);

  const shortBars = candles2M.slice(-20);
  const shortAtr  = sumRange(shortBars) / shortBars.length;

  // Long-term: up to 600 bars, but use what's available
  const longCount = Math.min(600, candles2M.length);
  const longBars  = candles2M.slice(-longCount);
  const longAtr   = sumRange(longBars) / longBars.length;

  const effective = Math.max(shortAtr, 0.7 * longAtr);
  const floor     = BOT.minStopBuffer ?? 0.5;
  return Math.max(floor, 0.5 * effective);
}

// ─── BREAK OF STRUCTURE DETECTOR ─────────────────────────────────────────────
// ─── BOS PHASE 1: STRUCTURAL BREAK DETECTION ─────────────────────────────────
// Detects a clean structural break. Does NOT enter — just records the broken
// level so Phase 2 can watch for the retest and hold confirmation.
export function detectBOSBreak(candles2M, trend, atr=20) {
  if (trend === "NEUTRAL" || candles2M.length < 8) return null;
  const bars = candles2M.slice(-8);
  const last = bars[bars.length-1];
  const prev = bars[bars.length-2];
  if (trend === "UP") {
    const lookback  = bars.slice(0, -2);
    const swingLow  = Math.min(...lookback.map(c => c.low));
    const swingHigh = Math.max(...lookback.map(c => c.high));
    if ((swingHigh - swingLow) < atr) return null;
    const higherLow  = prev.low > swingLow;
    const cleanBreak = last.close > swingHigh && last.close > last.open &&
                       (last.close - swingHigh) > 2;
    if (higherLow && cleanBreak)
      return { direction:"LONG", swingHigh, swingLow, brokenLevel: swingHigh };
  }
  if (trend === "DOWN") {
    const lookback  = bars.slice(0, -2);
    const swingHigh = Math.max(...lookback.map(c => c.high));
    const swingLow  = Math.min(...lookback.map(c => c.low));
    if ((swingHigh - swingLow) < atr) return null;
    const lowerHigh  = prev.high < swingHigh;
    const cleanBreak = last.close < swingLow && last.close < last.open &&
                       (swingLow - last.close) > 2;
    if (lowerHigh && cleanBreak)
      return { direction:"SHORT", swingHigh, swingLow, brokenLevel: swingLow };
  }
  return null;
}

// ─── BOS PHASE 2: RETEST AND HOLD DETECTION ──────────────────────────────────
// After a structural break, watches for price to pull back to the broken
// swing level and show a hold candle before entering.
// Returns a signal object, "EXPIRED", "FAILED", or null (still watching).
export function detectBOSRetest(candles2M, pendingBOS, barIdx, atr=20) {
  if (!pendingBOS) return null;
  const { direction, brokenLevel, swingLow, swingHigh, detectedAt } = pendingBOS;
  const barsElapsed = barIdx - detectedAt;

  // Retest window expired — structural context has changed
  if (barsElapsed > (BOT.bosRetestWindow ?? 12)) return "EXPIRED";

  const bars = candles2M.slice(-4);
  if (bars.length < 3) return null;
  const last      = bars[bars.length-1];
  const prev      = bars[bars.length-2];
  const bodySize  = Math.abs(last.close - last.open) || 0.01;
  const totalSize = last.high - last.low || 0.01;
  const isBull    = last.close > last.open;
  const isBear    = last.close < last.open;
  const lowerWick = Math.min(last.open, last.close) - last.low;
  const upperWick = last.high - Math.max(last.open, last.close);
  const retestBuf = BOT.bosRetestBuffer ?? 8;

  if (direction === "LONG") {
    const nearLevel = last.low  <= brokenLevel + retestBuf &&
                      last.high >= brokenLevel - retestBuf;
    if (!nearLevel) return null;
    // Price closed back below the level — retest failed
    if (last.close < brokenLevel - retestBuf * 2) return "FAILED";
    // Hold candle — bullish rejection at the broken level
    const isHammer = lowerWick > bodySize * 1.2 && lowerWick > totalSize * 0.35 && isBull;
    const isEngulf = isBull && prev.close < prev.open &&
                     last.close > prev.open && last.open < prev.close;
    const isMoment = isBull && last.close > brokenLevel + 2;
    if (isHammer || isEngulf || isMoment) {
      const entryPrice = last.close;
      const sl = +(Math.min(last.low, brokenLevel - 4) - 2).toFixed(2);
      return { direction, entryPrice, stopLoss: sl, brokenLevel, swingLow, swingHigh,
        pattern: isHammer ? "BOS Retest Hammer" : isEngulf ? "BOS Retest Engulf" : "BOS Retest Hold" };
    }
  }

  if (direction === "SHORT") {
    const nearLevel = last.high >= brokenLevel - retestBuf &&
                      last.low  <= brokenLevel + retestBuf;
    if (!nearLevel) return null;
    if (last.close > brokenLevel + retestBuf * 2) return "FAILED";
    const isStar   = upperWick > bodySize * 1.2 && upperWick > totalSize * 0.35 && isBear;
    const isEngulf = isBear && prev.close > prev.open &&
                     last.close < prev.open && last.open > prev.close;
    const isMoment = isBear && last.close < brokenLevel - 2;
    if (isStar || isEngulf || isMoment) {
      const entryPrice = last.close;
      const sl = +(Math.max(last.high, brokenLevel + 4) + 2).toFixed(2);
      return { direction, entryPrice, stopLoss: sl, brokenLevel, swingLow, swingHigh,
        pattern: isStar ? "BOS Retest Star" : isEngulf ? "BOS Retest Engulf" : "BOS Retest Hold" };
    }
  }
  return null;
}

// ─── 4H ZONE DETECTION ───────────────────────────────────────────────────────
// Three-factor qualification: volume spike + consolidation + touch count.
// Only STRONG zones (score ≥ 7) are returned.
export function detect4HZones(candles4H) {
  if (candles4H.length < 10) return [];
  const N = 3;
  const avgVol = candles4H.reduce((s, c) => s + (c.volume ?? 1000), 0) / candles4H.length;
  const candidates = [];

  for (let i = N; i < candles4H.length - N; i++) {
    const c     = candles4H[i];
    const left  = candles4H.slice(i - N, i);
    const right = candles4H.slice(i + 1, i + N + 1);
    const isSwingHigh = left.every(x => x.high <= c.high) && right.every(x => x.high <= c.high);
    const isSwingLow  = left.every(x => x.low  >= c.low)  && right.every(x => x.low  >= c.low);
    if (!isSwingHigh && !isSwingLow) continue;

    // Volume score
    const volRatio = (c.volume ?? avgVol) / avgVol;
    const volScore = Math.min(3, volRatio);

    // Consolidation score
    const window = candles4H.slice(Math.max(0, i - 4), Math.min(candles4H.length, i + 5));
    const bodyMid = isSwingHigh ? c.high : c.low;
    const tightCandles = window.filter(w => Math.abs((w.open + w.close) / 2 - bodyMid) < (c.range ?? 20) * 0.6);
    const consolidationScore = Math.min(3, tightCandles.length / 2);

    // Touch count score
    const zTop = (isSwingHigh ? c.high : c.low) + zoneThickness;
    const zBot = (isSwingHigh ? c.high : c.low) - zoneThickness;
    const touchCount = candles4H.filter((w, wi) => Math.abs(wi - i) > N && w.low <= zTop && w.high >= zBot).length;
    const touchScore = Math.min(4, touchCount);

    const strength = +(volScore + consolidationScore + touchScore).toFixed(1);
    if (strength < 1.5) continue;

    // Change 3: recency weight
    const lastTestIdx = candles4H.map((w,wi) => wi > i && w.low <= zTop && w.high >= zBot ? wi : -1)
                                  .filter(x=>x>0).pop() ?? i;
    const barsSinceTest = candles4H.length - 1 - lastTestIdx;
    const recencyMult = barsSinceTest <= 20 ? 1.20 : barsSinceTest >= 50 ? 0.80 : 1.0;
    const adjustedStrength = +(strength * recencyMult).toFixed(1);

    const quality = adjustedStrength >= 7 ? "STRONG" : adjustedStrength >= 4 ? "MODERATE" : "WEAK";
    if (quality !== "STRONG") continue;

    const thickness = zoneThickness + Math.floor(adjustedStrength * 1.2);
    const price     = isSwingHigh ? c.high : c.low;
    const type      = isSwingHigh ? "resistance" : "support";

    candidates.push({
      price, type, originalType: type,
      top: price + thickness, bot: price - thickness,
      touches: touchCount, status: "fresh", breakCount: 0,
      strength: adjustedStrength, quality, thickness, barsSinceTest,
    });
  }

  // Merge nearby zones
  const merged = [];
  for (const z of candidates) {
    const near = merged.find(m => m.type === z.type && Math.abs(m.price - z.price) < 20);
    if (near) {
      near.price    = (near.price * near.touches + z.price * z.touches) / (near.touches + z.touches);
      near.touches += z.touches + 1;
      near.strength = Math.min(10, near.strength + z.strength * 0.4);
      near.thickness= zoneThickness + Math.floor(near.strength * 1.2);
      near.top      = near.price + near.thickness;
      near.bot      = near.price - near.thickness;
      near.quality  = near.strength >= 7 ? "STRONG" : "MODERATE";
    } else {
      merged.push({ ...z });
    }
  }

  return merged.sort((a, b) => b.strength - a.strength).slice(0, 7);
}

// ─── MULTI-TIMEFRAME ZONE DETECTION ──────────────────────────────────────────
// Ported from options bot with NQ-specific adaptations:
//   • Daily (weight 2.0) + 4H (weight 1.4) + 15M (weight 0.8)
//   • Volume profile from 15M candles (HVN = strong S/R)
//   • Wick rejection detector for both 4H and 15M
//   • Percentage-based proximity (NQ ~27000 → tick ~54pts)
//   • Two dedup passes for clean zone map
export function detectMultiTimeframeZones(candles4H, candlesDay, candles15M) {
  const refPrice = candles4H.length > 0
    ? candles4H[candles4H.length - 1].close
    : 27000;
  const tick = refPrice * 0.002; // ~54pts at 27000

  // ── Volume Profile ──────────────────────────────────────────────────────────
  function buildVolumeProfile(candles) {
    if (!candles || candles.length < 10) return null;
    const prices  = candles.map(c => (c.high + c.low) / 2);
    const minP    = Math.min(...prices);
    const maxP    = Math.max(...prices);
    const range   = maxP - minP;
    if (range <= 0) return null;
    const BUCKETS    = 100;
    const bucketSize = range / BUCKETS;
    const vol        = new Array(BUCKETS).fill(0);
    for (const c of candles) {
      const mid = (c.high + c.low) / 2;
      const idx = Math.min(BUCKETS - 1, Math.floor((mid - minP) / bucketSize));
      vol[idx] += (c.volume ?? 1000);
    }
    const maxVol = Math.max(...vol);
    return (price) => {
      const idx = Math.min(BUCKETS - 1, Math.max(0, Math.floor((price - minP) / bucketSize)));
      return vol[idx] / maxVol;
    };
  }

  // ── Swing Detector ──────────────────────────────────────────────────────────
  function detectSwings(candles, N, timeframe, weightMult, minTouches, volProfile) {
    if (!candles || candles.length < N * 2 + 1) return [];
    const avgVol = candles.reduce((s, c) => s + (c.volume ?? 1000), 0) / candles.length;
    const zones  = [];
    for (let i = N; i < candles.length - N; i++) {
      const c     = candles[i];
      const left  = candles.slice(i - N, i);
      const right = candles.slice(i + 1, i + N + 1);
      const isH   = left.every(x => x.high <= c.high) && right.every(x => x.high <= c.high);
      const isL   = left.every(x => x.low  >= c.low)  && right.every(x => x.low  >= c.low);
      if (!isH && !isL) continue;

      const price = isH ? c.high : c.low;
      const zT    = price + tick;
      const zB    = price - tick;

      // Touch count — capped at 5
      const touches = Math.min(5, candles.filter((w, wi) =>
        Math.abs(wi - i) > N && w.low <= zT && w.high >= zB
      ).length);
      if (touches < minTouches) continue;

      // Volume scoring
      const candleVol = Math.min(3, (c.volume ?? avgVol) / avgVol);

      // Volume profile bonus
      const vpScore = volProfile ? volProfile(price) : 0.5;
      const vpBonus = vpScore >= 0.7 ? 1.5 : vpScore >= 0.4 ? 0.5 : -0.5;

      // Recency
      const lastTest  = candles.map((w, wi) => wi > i && w.low <= zT && w.high >= zB ? wi : -1)
                               .filter(x => x > 0).pop() ?? i;
      const barsSince = candles.length - 1 - lastTest;
      const recency   = barsSince <= 5 ? 1.3 : barsSince <= 15 ? 1.1 : barsSince >= 40 ? 0.8 : 1.0;

      const adjStr = +((candleVol + touches + vpBonus) * recency * weightMult).toFixed(1);
      if (adjStr < 2.5) continue;

      zones.push({
        price, type: isH ? "resistance" : "support",
        strength: adjStr, touches, timeframe,
        vpScore: +vpScore.toFixed(2),
        date: new Date(c.time || 0).toISOString().slice(0, 10),
      });
    }
    return zones;
  }

  // ── Wick Rejection Detector ─────────────────────────────────────────────────
  function detectWickRejections(candles, timeframe, weightMult, volProfile) {
    if (!candles || candles.length < 10) return [];
    const avgVol = candles.reduce((s, c) => s + (c.volume ?? 1000), 0) / candles.length;
    const out    = [];
    for (let i = 2; i < candles.length - 1; i++) {
      const c     = candles[i];
      const body  = Math.abs(c.close - c.open);
      const range = c.high - c.low;
      if (range < 0.001) continue;
      const upperWick = c.high - Math.max(c.open, c.close);
      const lowerWick = Math.min(c.open, c.close) - c.low;

      // Enhanced wick quality — require wick to be at least 60% of total range
      // for a "strong" rejection. This filters out minor wicks.
      const isUpperStrong = upperWick > body * 1.5 && upperWick > range * 0.6;
      const isLowerStrong = lowerWick > body * 1.5 && lowerWick > range * 0.6;
      const isUpperMod    = upperWick > body * 1.5 && upperWick > range * 0.4;
      const isLowerMod    = lowerWick > body * 1.5 && lowerWick > range * 0.4;

      const isUpper = isUpperMod;
      const isLower = isLowerMod;
      if (!isUpper && !isLower) continue;

      // Wick quality multiplier — strong rejections weighted 1.5×
      const wickQuality = (isUpper && isUpperStrong) || (isLower && isLowerStrong) ? 1.5 : 1.0;

      const price = isUpper ? c.high : c.low;
      const zT    = price + tick;
      const zB    = price - tick;

      let confirms = 0;
      let strongConfirms = 0; // confirmations that are also strong wick rejections
      for (let k = 0; k < candles.length; k++) {
        if (k === i) continue;
        const ck      = candles[k];
        const ckBody  = Math.abs(ck.close - ck.open);
        const ckRange = ck.high - ck.low;
        if (ckRange < 0.001) continue;
        if (isUpper) {
          const uw = ck.high - Math.max(ck.open, ck.close);
          if (ck.high >= zB && ck.high <= zT + tick && uw > ckBody * 0.8) {
            confirms++;
            if (uw > ckRange * 0.6) strongConfirms++;
          }
        } else {
          const lw = Math.min(ck.open, ck.close) - ck.low;
          if (ck.low >= zB - tick && ck.low <= zT && lw > ckBody * 0.8) {
            confirms++;
            if (lw > ckRange * 0.6) strongConfirms++;
          }
        }
        if (confirms >= 3) break;
      }
      if (confirms < 2) continue;

      const vs      = Math.min(2, (c.volume ?? avgVol) / avgVol);
      const vpScore = volProfile ? volProfile(price) : 0.5;
      const vpBonus = vpScore >= 0.7 ? 1.0 : vpScore >= 0.4 ? 0.3 : -0.3;

      // Strong confirm bonus — if multiple confirmations were also strong rejections
      const strongConfirmBonus = strongConfirms >= 2 ? 1.0 : strongConfirms >= 1 ? 0.5 : 0;

      const str = +((vs + confirms + vpBonus + strongConfirmBonus) * weightMult * wickQuality).toFixed(1);
      if (str < 3.0) continue;
      if (out.some(z => Math.abs(z.price - price) / refPrice < 0.003)) continue;

      out.push({
        price, type: isUpper ? "resistance" : "support",
        strength: str, touches: confirms, timeframe,
        vpScore: +vpScore.toFixed(2),
        wickQuality, strongConfirms,
        date: new Date(c.time || 0).toISOString().slice(0, 10),
      });
    }
    return out;
  }

  // Build volume profile from 15M candles
  const volProfile = buildVolumeProfile(candles15M);

  // Combine all timeframes
  const all = [
    ...detectSwings(candlesDay,  2, "D",   2.0, 1, volProfile),
    ...detectSwings(candles4H,   3, "4H",  1.4, 1, volProfile),
    ...detectSwings(candles15M,  3, "15M", 0.8, 2, volProfile),
    ...detectWickRejections(candles4H,  "4H",  1.2, volProfile),
    ...detectWickRejections(candles15M, "15M", 0.9, volProfile),
  ];

  // Dedup radius — NQ at ~27000 uses ~0.3% (~80pts)
  const dedupPct = 0.003;

  // First merge pass
  const merged = [];
  for (const z of all) {
    const near = merged.find(m => Math.abs(m.price - z.price) / refPrice < dedupPct);
    if (near) {
      near.strength   = Math.min(10, +(near.strength + z.strength * 0.5).toFixed(1));
      near.touches   += z.touches;
      near.timeframes = [...(near.timeframes || [near.timeframe]), z.timeframe];
      if (z.timeframe === "D" || z.timeframe === "4H") near.timeframe = z.timeframe;
      near.price      = +((near.price * 0.6 + z.price * 0.4)).toFixed(2);
      if (near.type !== z.type) near.isFlipZone = true;
      if ((z.vpScore || 0) > (near.vpScore || 0)) near.vpScore = z.vpScore;
    } else {
      merged.push({ ...z, timeframes: [z.timeframe] });
    }
  }

  // Second dedup pass
  const deduped = [];
  for (const z of merged) {
    const dup = deduped.find(d => Math.abs(d.price - z.price) / refPrice < dedupPct);
    if (dup) {
      if (z.strength > dup.strength) {
        dup.price    = z.price;
        dup.strength = Math.min(10, +(z.strength + dup.strength * 0.3).toFixed(1));
        dup.touches += z.touches;
      }
    } else {
      deduped.push(z);
    }
  }

  return deduped
    .filter(z => {
      const distPct = Math.abs(z.price - refPrice) / refPrice;
      return distPct <= 0.08 ? z.strength >= 5.5 : z.strength >= 6.5;
    })
    .sort((a, b) => b.strength - a.strength)
    .slice(0, 12)
    .map(z => {
      // ── Flip zone bonus ────────────────────────────────────────────────────
      // Levels where price held on one side then rejected from the other are
      // the most institutionally significant. Give them a +2.0 strength bonus.
      const flipBonus = z.isFlipZone ? 2.0 : 0;

      // ── Volume confirmation ────────────────────────────────────────────────
      // HVN zones (high volume node) get a bonus — strong volume means
      // institutions transacted heavily at this level.
      // Low volume zones get a penalty — less institutional significance.
      const vp      = z.vpScore || 0;
      const volMod  = vp >= 0.7 ? 1.5 : vp >= 0.4 ? 0 : -1.0;

      const finalStrength = Math.min(10, +(z.strength + flipBonus + volMod).toFixed(1));

      const thickness = zoneThickness + Math.floor(finalStrength * 1.5);
      const quality   = finalStrength >= 7 ? "STRONG" : finalStrength >= 4 ? "MODERATE" : "WEAK";
      return {
        price: +z.price.toFixed(2), type: z.type, originalType: z.type,
        top:  z.price + thickness, bot: z.price - thickness,
        thickness, strength: finalStrength, quality,
        touches: z.touches, timeframe: z.timeframe,
        timeframes: z.timeframes || [z.timeframe],
        vpScore: z.vpScore || 0,
        isFlipZone: z.isFlipZone || false,
        flipBonus, volMod,
        status: "fresh", breakCount: 0, failCount: 0,
        cooldownUntil: 0, lastFailPrice: null,
        date: z.date,
      };
    })
    // Re-sort by final strength after bonuses applied
    .sort((a, b) => b.strength - a.strength)
    // Enforce minimum 175pt spacing
    .filter((z, i, arr) => {
      for (let j = 0; j < i; j++) {
        if (Math.abs(arr[j].price - z.price) < 175) return false;
      }
      return true;
    });
}

// ─── ZONE TYPE CORRECTION ─────────────────────────────────────────────────────
// After zone detection, correct zone types based on current price position.
// A zone BELOW current price is support (price can bounce off it going up).
// A zone ABOVE current price is resistance (price can reject off it going down).
// This prevents the bot from looking for longs at levels above price or
// shorts at levels below price.
export function correctZoneTypes(zones, currentPrice) {
  return zones.map(z => {
    const isAbovePrice = z.price > currentPrice;
    const correctType  = isAbovePrice ? "resistance" : "support";
    if (z.type !== correctType) {
      return {
        ...z,
        type:         correctType,
        originalType: correctType,
        status:       "fresh",
      };
    }
    return { ...z, originalType: z.originalType || z.type };
  });
}
export function detectPDHL(candlesDay) {
  if (!candlesDay || candlesDay.length < 2) return null;
  // today in ET (RTH timezone)
  const todayET = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  // Walk backwards: most recent bar whose date is NOT today.
  // Handles in-progress bar present (skip it) or absent on cold-start pre-RTH.
  for (let i = candlesDay.length - 1; i >= 0; i--) {
    const bar = candlesDay[i];
    if (!bar) continue;
    const barDate = bar.dateStr || new Date(bar.time).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    if (barDate !== todayET) {
      return { pdh: bar.high, pdl: bar.low, dateStr: barDate };
    }
  }
  return null;
}

export function generatePDHLZones(candlesDay, existingZones) {
  const pdhl = detectPDHL(candlesDay);
  if (!pdhl) return [];
  const { pdh, pdl } = pdhl;
  const thickness = (BOT.zoneThickness ?? 8) + 4;
  const zones = [];

  if (!existingZones.some(z => Math.abs(z.price - pdh) < 30)) {
    zones.push({
      price: pdh, type: "resistance", originalType: "resistance",
      top: pdh + thickness, bot: pdh - thickness,
      thickness, strength: 6.5, quality: "STRONG",
      status: "fresh", breakCount: 0, failCount: 0,
      cooldownUntil: 0, lastFailPrice: null, touches: 2,
      barsSinceTest: 1, isPDHL: true, isPDH: true,
    });
  }

  if (!existingZones.some(z => Math.abs(z.price - pdl) < 30)) {
    zones.push({
      price: pdl, type: "support", originalType: "support",
      top: pdl + thickness, bot: pdl - thickness,
      thickness, strength: 6.5, quality: "STRONG",
      status: "fresh", breakCount: 0, failCount: 0,
      cooldownUntil: 0, lastFailPrice: null, touches: 2,
      barsSinceTest: 1, isPDHL: true, isPDL: true,
    });
  }

  return zones;
}

// ─── DAILY PIVOT DETECTION ────────────────────────────────────────────────────
export function detectDailyPivots(dailyCandles) {
  const pivots = [];
  const N = 2;
  for (let i = N; i < dailyCandles.length - N; i++) {
    const c       = dailyCandles[i];
    const isHigh  = dailyCandles.slice(i-N,i).every(x=>x.high<=c.high) && dailyCandles.slice(i+1,i+N+1).every(x=>x.high<=c.high);
    const isLow   = dailyCandles.slice(i-N,i).every(x=>x.low>=c.low)   && dailyCandles.slice(i+1,i+N+1).every(x=>x.low>=c.low);
    if (isHigh) pivots.push({ price: c.high, type: "resistance" });
    if (isLow)  pivots.push({ price: c.low,  type: "support" });
  }
  return pivots;
}

// ─── PRICE DISCOVERY ZONE DETECTION ──────────────────────────────────────────
// Generates synthetic support zones when price is in price discovery territory
// (above all known 4H zones). Two sources:
//   1. Prior 4H swing highs now broken above → flip to synthetic support
//   2. Round number levels (every pdRoundNumberInterval pts)
export function detectPriceDiscoveryZones(candles4H, currentPrice, existingZones) {
  if (candles4H.length < 6) return [];
  const {
    zoneThickness,
    pdSwingLookback  = 20,
    pdMinSwingSize   = 30,
    pdZoneStrength   = 6.0,
    pdRoundNumberInterval = 500,
  } = BOT;

  const maxExistingZone = existingZones.length > 0
    ? Math.max(...existingZones.map(z => z.price))
    : 0;

  // Only generate PD zones when price is genuinely above all known zones
  if (currentPrice <= maxExistingZone + 50) return [];

  const zones = [];
  const recent = candles4H.slice(-pdSwingLookback);

  // ── Source 1: prior swing highs converted to synthetic support ────────────
  for (let i = 2; i < recent.length - 2; i++) {
    const c = recent[i];
    const isSwingHigh = recent.slice(i-2, i).every(x => x.high <= c.high) &&
                        recent.slice(i+1, i+3).every(x => x.high <= c.high);
    if (!isSwingHigh) continue;
    const leftClear  = c.high - Math.max(...recent.slice(i-2,i).map(x=>x.high));
    const rightClear = c.high - Math.max(...recent.slice(i+1,i+3).map(x=>x.high));
    if (leftClear < pdMinSwingSize || rightClear < pdMinSwingSize) continue;
    if (c.high >= currentPrice - zoneThickness) continue;
    if (existingZones.some(z => Math.abs(z.price - c.high) < 30)) continue;
    if (zones.some(z => Math.abs(z.price - c.high) < 30)) continue;

    const price     = c.high;
    const thickness = zoneThickness + Math.floor(pdZoneStrength * 1.2);
    zones.push({
      price, type: "support", originalType: "support",
      top: price + thickness, bot: price - thickness,
      thickness, strength: pdZoneStrength, quality: "STRONG",
      status: "fresh", breakCount: 0, failCount: 0,
      cooldownUntil: 0, lastFailPrice: null, touches: 1,
      barsSinceTest: 5, isPriceDiscovery: true, isSwingFlip: true,
    });
  }

  // ── Source 2: round number support levels ─────────────────────────────────
  if (pdRoundNumberInterval > 0) {
    const nearestRound = Math.floor(currentPrice / pdRoundNumberInterval) * pdRoundNumberInterval;
    for (let level = nearestRound; level >= nearestRound - pdRoundNumberInterval * 2; level -= pdRoundNumberInterval) {
      if (level <= 0) continue;
      if (level >= currentPrice - zoneThickness) continue;
      if (existingZones.some(z => Math.abs(z.price - level) < 50)) continue;
      if (zones.some(z => Math.abs(z.price - level) < 50)) continue;
      const thickness = zoneThickness + Math.floor((pdZoneStrength - 0.5) * 1.2);
      zones.push({
        price: level, type: "support", originalType: "support",
        top: level + thickness, bot: level - thickness,
        thickness, strength: pdZoneStrength - 0.5, quality: "STRONG",
        status: "fresh", breakCount: 0, failCount: 0,
        cooldownUntil: 0, lastFailPrice: null, touches: 0,
        barsSinceTest: 99, isPriceDiscovery: true, isRoundNumber: true,
      });
    }
  }

  return zones.sort((a, b) => b.price - a.price).slice(0, 4);
}

// ─── ZONE FLIP ENGINE ────────────────────────────────────────────────────────
export function processZoneFlips(zones, candles2M, barIdx=0) {
  if (candles2M.length < 3) return zones;
  const last = candles2M[candles2M.length - 1];
  const prev = candles2M[candles2M.length - 2];

  return zones.map(z => {
    // Manual zones are managed exclusively by updateZoneStates() in manual-zones.js.
    // processZoneFlips only handles auto-derived zones (PDHL, price-discovery, etc.)
    // to prevent dual-state-machine conflicts that mutate z.type and z.status differently.
    if (z.isManual) return z;
    if (z.status === "spent") return z;
    const zone = { ...z };

    if (zone.status === "fresh" || zone.status === "flipped") {
      if (zone.type === "resistance" && prev.close > zone.top + atr * (BOT.zoneStopBufferAtrMult ?? 0.10) && last.close > zone.top + atr * (BOT.zoneStopBufferAtrMult ?? 0.10)) {
        zone.status     = "broken";
        zone.breakCount = (zone.breakCount || 0) + 1;
        zone.brokenAt   = barIdx;
        zone.sweepHigh  = last.high;
        zone.sweepLow   = last.low;
      }
      if (zone.type === "support" && prev.close < zone.bot - atr * (BOT.zoneStopBufferAtrMult ?? 0.10) && last.close < zone.bot - atr * (BOT.zoneStopBufferAtrMult ?? 0.10)) {
        zone.status     = "broken";
        zone.breakCount = (zone.breakCount || 0) + 1;
        zone.brokenAt   = barIdx;
        zone.sweepLow   = last.low;
        zone.sweepHigh  = last.high;
      }
    }

    if (zone.status === "broken") {
      const retestBuf = Math.round(zone.thickness * 0.5) + 2;
      const ra = zone.originalType === "resistance" &&
                 last.low  <= zone.top + retestBuf &&
                 last.close >= zone.bot - retestBuf;
      const rb = zone.originalType === "support" &&
                 last.high >= zone.bot - retestBuf &&
                 last.close <= zone.top + retestBuf;
      if (ra || rb) {
        zone.status        = "flipped";
        zone.flipBar       = barIdx; // [BUG-FLIP] required by Case 4 freshness window
        zone.type          = zone.originalType === "resistance" ? "support" : "resistance";
        zone.failCount     = 0;
        zone.cooldownUntil = 0;
        zone.lastFailPrice = null;
      }
    }

    return zone;
  });
}

// ─── SWEEP / LIQUIDITY TRAP DETECTOR ─────────────────────────────────────────
const SWEEP_WINDOW = 5;

function detectSweepReclaim(candles2M, zones, barIdx, atr) {
  if (candles2M.length < 4) return null;
  const last      = candles2M[candles2M.length-1];
  const prev      = candles2M[candles2M.length-2];
  const totalSize = last.high - last.low || 0.01;
  const isBull    = last.close > last.open;
  const isBear    = last.close < last.open;
  const closeStr  = isBull
    ? (last.close - last.low) / totalSize
    : (last.high - last.close) / totalSize;
  if (closeStr < 0.40) return null;
  if (totalSize > atr * 2.5) return null;

  for (const zone of zones) {
    if (zone.status !== "broken") continue;
    const barsSinceBreak = barIdx - (zone.brokenAt ?? 0);
    if (barsSinceBreak > SWEEP_WINDOW || barsSinceBreak < 1) continue;

    if (zone.originalType === "support" &&
        prev.close < zone.bot &&
        last.close > zone.bot &&
        last.close > zone.price &&
        isBull) {
      const entryPrice = last.close;
      const sweepLow   = zone.sweepLow ?? (zone.bot - atr * (BOT.zoneStopBufferAtrMult ?? 0.10));
      const sl         = +(sweepLow - 4).toFixed(2);
      const risk       = entryPrice - sl;
      if (risk <= 0 || risk > atr * 2.0) continue;
      return { type:"LONG", zone, entry:entryPrice, stopLoss:sl,
               sweepLow, isSweepReclaim:true, pattern:"Sweep Reclaim", confidence:85 };
    }

    if (zone.originalType === "resistance" &&
        prev.close > zone.top &&
        last.close < zone.top &&
        last.close < zone.price &&
        isBear) {
      const entryPrice = last.close;
      const sweepHigh  = zone.sweepHigh ?? (zone.top + atr * (BOT.zoneStopBufferAtrMult ?? 0.10));
      const sl         = +(sweepHigh + 4).toFixed(2);
      const risk       = sl - entryPrice;
      if (risk <= 0 || risk > atr * 2.0) continue;
      return { type:"SHORT", zone, entry:entryPrice, stopLoss:sl,
               sweepHigh, isSweepReclaim:true, pattern:"Sweep Reclaim", confidence:85 };
    }
  }
  return null;
}

// ─── BULL FLAG DETECTION ─────────────────────────────────────────────────────
function detectBullFlag(candles2M, zones, atr, trend = "NEUTRAL") {
  // [FLAG_MULTIBAR_QUALITY] multi-bar pole (1-5) + 80% retrace cap + per-bar + net-move quality gates
  const { flagPoleMinBars, flagPoleMaxBars,
          flagPoleMinAtr, flagPolePerBarMinAtr, flagPoleNetMoveAtr,
          flagMaxRetracePct,
          flagMinBars, flagMaxBars, flagMaxBarRangeAtr,
          flagLookback, flagAtZoneConfidence, flagAnywhereConfidence,
          flagZoneProximity, flagTrendOnly } = BOT;

  const poleMinBars   = flagPoleMinBars ?? 1;
  const poleMaxBars   = flagPoleMaxBars ?? 5;
  const perBarMinAtr  = flagPolePerBarMinAtr ?? 0.5;
  const netMoveAtr    = flagPoleNetMoveAtr ?? 1.0;
  const maxRetracePct = flagMaxRetracePct ?? 0.80;

  const needed = flagMaxBars + poleMaxBars + 1;
  if (candles2M.length < needed) return null;

  const lastIdx = candles2M.length - 1;
  const last    = candles2M[lastIdx];

  if (last.close <= last.open) return null;

  for (let poleBars = poleMinBars; poleBars <= poleMaxBars; poleBars++) {
    for (let flagBars = flagMinBars; flagBars <= flagMaxBars; flagBars++) {
      const poleStartIdx = lastIdx - flagBars - poleBars;
      if (poleStartIdx < 0) continue;
      if (lastIdx - poleStartIdx > flagLookback) continue;

      const poleSlice = candles2M.slice(poleStartIdx, poleStartIdx + poleBars);
      const flagSlice = candles2M.slice(poleStartIdx + poleBars, lastIdx);
      if (poleSlice.length !== poleBars) continue;
      if (flagSlice.length !== flagBars) continue;

      const poleFirst = poleSlice[0];
      const poleLast  = poleSlice[poleSlice.length - 1];
      const poleHigh  = Math.max(...poleSlice.map(b => b.high));
      const poleLow   = Math.min(...poleSlice.map(b => b.low));
      const poleRange = poleHigh - poleLow;

      // Overall range gate (existing)
      if (poleRange < flagPoleMinAtr * atr) continue;
      // Gate A: per-bar range minimum (anti-creep)
      if (poleRange / poleBars < perBarMinAtr * atr) continue;
      // Gate B: net displacement minimum (anti-chop, subsumes net-bullish)
      if ((poleLast.close - poleFirst.open) < netMoveAtr * atr) continue;

      const wideBar = flagSlice.find(b => (b.high - b.low) >= flagMaxBarRangeAtr * atr);
      if (wideBar) continue;

      const flagHigh = Math.max(...flagSlice.map(b => b.high));
      const flagLow  = Math.min(...flagSlice.map(b => b.low));

      // Containment: flag stays under pole high
      if (flagHigh >= poleHigh) continue;
      // Retrace cap: flag low cannot exceed maxRetracePct of pole range
      const retraceFloor = poleHigh - maxRetracePct * poleRange;
      if (flagLow < retraceFloor) continue;
      // Breakout trigger
      if (last.close <= flagHigh) continue;

      const entry = last.close;
      const sl    = +(flagLow - 4).toFixed(2);
      const risk  = entry - sl;
      if (risk <= 0 || risk > atr * 2.5) continue;

      let nearZone = null;
      for (const zone of zones) {
        if (zone.status === "broken") continue;
        if (Math.abs(entry - zone.price) > flagZoneProximity) continue;
        const isSupport = (zone.originalType ?? zone.type) === "support";
        if (isSupport) { nearZone = zone; break; }
        if (!nearZone) nearZone = zone;
      }

      let confidence, tier;
      if (nearZone) {
        confidence = flagAtZoneConfidence;
        tier = 1;
      } else {
        if (flagTrendOnly && trend !== "UP") continue;
        confidence = flagAnywhereConfidence;
        tier = 2;
      }

      const sig = _buildSignal("LONG", entry, sl, risk, "Bull Flag",
                               nearZone, false, confidence, null, atr);
      sig.isBullFlag = true;
      sig.flagTier   = tier;
      sig.flagHigh   = +flagHigh.toFixed(2);
      sig.flagLow    = +flagLow.toFixed(2);
      sig.poleHigh   = +poleHigh.toFixed(2);
      sig.poleBars   = poleBars;
      sig.flagBars   = flagBars;
      return sig;
    }
  }

  return null;
}

// ─── BEAR FLAG DETECTION ─────────────────────────────────────────────────────
function detectBearFlag(candles2M, zones, atr, trend = "NEUTRAL") {
  // [FLAG_MULTIBAR_QUALITY] multi-bar pole (1-5) + 80% retrace cap + per-bar + net-move quality gates
  const { flagPoleMinBars, flagPoleMaxBars,
          flagPoleMinAtr, flagPolePerBarMinAtr, flagPoleNetMoveAtr,
          flagMaxRetracePct,
          flagMinBars, flagMaxBars, flagMaxBarRangeAtr,
          flagLookback, flagAtZoneConfidence, flagAnywhereConfidence,
          flagZoneProximity, flagTrendOnly } = BOT;

  const poleMinBars   = flagPoleMinBars ?? 1;
  const poleMaxBars   = flagPoleMaxBars ?? 5;
  const perBarMinAtr  = flagPolePerBarMinAtr ?? 0.5;
  const netMoveAtr    = flagPoleNetMoveAtr ?? 1.0;
  const maxRetracePct = flagMaxRetracePct ?? 0.80;

  const needed = flagMaxBars + poleMaxBars + 1;
  if (candles2M.length < needed) return null;

  const lastIdx = candles2M.length - 1;
  const last    = candles2M[lastIdx];

  if (last.close >= last.open) return null;

  for (let poleBars = poleMinBars; poleBars <= poleMaxBars; poleBars++) {
    for (let flagBars = flagMinBars; flagBars <= flagMaxBars; flagBars++) {
      const poleStartIdx = lastIdx - flagBars - poleBars;
      if (poleStartIdx < 0) continue;
      if (lastIdx - poleStartIdx > flagLookback) continue;

      const poleSlice = candles2M.slice(poleStartIdx, poleStartIdx + poleBars);
      const flagSlice = candles2M.slice(poleStartIdx + poleBars, lastIdx);
      if (poleSlice.length !== poleBars) continue;
      if (flagSlice.length !== flagBars) continue;

      const poleFirst = poleSlice[0];
      const poleLast  = poleSlice[poleSlice.length - 1];
      const poleHigh  = Math.max(...poleSlice.map(b => b.high));
      const poleLow   = Math.min(...poleSlice.map(b => b.low));
      const poleRange = poleHigh - poleLow;

      // Overall range gate (existing)
      if (poleRange < flagPoleMinAtr * atr) continue;
      // Gate A: per-bar range minimum (anti-creep)
      if (poleRange / poleBars < perBarMinAtr * atr) continue;
      // Gate B: net displacement minimum (anti-chop, subsumes net-bearish)
      if ((poleFirst.open - poleLast.close) < netMoveAtr * atr) continue;

      const wideBar = flagSlice.find(b => (b.high - b.low) >= flagMaxBarRangeAtr * atr);
      if (wideBar) continue;

      const flagHigh = Math.max(...flagSlice.map(b => b.high));
      const flagLow  = Math.min(...flagSlice.map(b => b.low));

      // Containment: flag stays above pole low
      if (flagLow <= poleLow) continue;
      // Retrace cap: flag high cannot exceed maxRetracePct of pole range
      const retraceCeiling = poleLow + maxRetracePct * poleRange;
      if (flagHigh > retraceCeiling) continue;
      // Breakdown trigger
      if (last.close >= flagLow) continue;

      const entry = last.close;
      const sl    = +(flagHigh + 4).toFixed(2);
      const risk  = sl - entry;
      if (risk <= 0 || risk > atr * 2.5) continue;

      let nearZone = null;
      for (const zone of zones) {
        if (zone.status === "broken") continue;
        if (Math.abs(entry - zone.price) > flagZoneProximity) continue;
        const isResistance = (zone.originalType ?? zone.type) === "resistance";
        if (isResistance) { nearZone = zone; break; }
        if (!nearZone) nearZone = zone;
      }

      let confidence, tier;
      if (nearZone) {
        confidence = flagAtZoneConfidence;
        tier = 1;
      } else {
        if (flagTrendOnly && trend !== "DOWN") continue;
        confidence = flagAnywhereConfidence;
        tier = 2;
      }

      const sig = _buildSignal("SHORT", entry, sl, risk, "Bear Flag",
                               nearZone, false, confidence, null, atr);
      sig.isBearFlag = true;
      sig.flagTier   = tier;
      sig.flagHigh   = +flagHigh.toFixed(2);
      sig.flagLow    = +flagLow.toFixed(2);
      sig.poleLow    = +poleLow.toFixed(2);
      sig.poleBars   = poleBars;
      sig.flagBars   = flagBars;
      return sig;
    }
  }

  return null;
}

// ─── TREND DETECTION ─────────────────────────────────────────────────────────
export function detectTrend(candles4H) {
  const { trendLookback, trendStrength } = BOT;
  if (candles4H.length < trendLookback + 1) return "NEUTRAL";
  const recent = candles4H.slice(-(trendLookback + 1));
  let ups = 0, downs = 0;
  for (let i = 1; i < recent.length; i++) {
    if (recent[i].close > recent[i-1].close) ups++;
    else if (recent[i].close < recent[i-1].close) downs++;
  }
  if (ups >= trendStrength) return "UP";
  if (downs >= trendStrength) return "DOWN";
  return "NEUTRAL";
}

// ─── ZONE COOLDOWN HELPERS ────────────────────────────────────────────────────
export function applyZoneCooldown(zones, zonePrice, barIdx) {
  const { cooldown1, cooldown2, cooldown3, extraStrongThreshold } = BOT;
  return zones.map(z => {
    if (Math.abs(z.price - zonePrice) > 20) return z;
    const failCount  = (z.failCount || 0) + 1;
    const maxFails   = z.strength >= extraStrongThreshold ? 4 : 3;
    const cooldownBars = failCount >= maxFails ? cooldown3 : failCount === 2 ? cooldown2 : cooldown1;
    return { ...z, failCount, cooldownUntil: barIdx + cooldownBars, lastFailPrice: zonePrice };
  });
}

export function updateCooldownResets(zones, currentPrice, barIdx) {
  const { cooldownResetMult } = BOT;
  return zones.map(z => {
    if (!z.cooldownUntil || barIdx >= z.cooldownUntil) return z;
    if (!z.lastFailPrice) return z;
    const awayEnough = Math.abs(currentPrice - z.price) >= z.thickness * cooldownResetMult;
    if (awayEnough) return { ...z, cooldownUntil: 0, failCount: Math.max(0, (z.failCount||0) - 1) };
    return z;
  });
}

function zoneIsAvailable(zone, barIdx) {
  if (!zone.cooldownUntil) return true;
  return barIdx >= zone.cooldownUntil;
}

// ─── SIGNAL DETECTION ────────────────────────────────────────────────────────

// ─── MANUAL-ZONE ENTRY DETECTORS (Cases 1-4) ─────────────────────────────────
// Used by detectSignal when BOT.useManualZones is true.


// ---- M4: risk-based contract sizing ----
export function calcContracts(entry, sl, multiplier, riskBudget, minCt, maxCt) {
  const pointDistance = Math.abs(entry - sl);
  if (pointDistance === 0) return 0;
  const dollarPerContract = pointDistance * multiplier;
  const rawContracts = riskBudget / dollarPerContract;
  const floored = Math.floor(rawContracts);
  if (floored < minCt) return 0;
  return Math.min(floored, maxCt);
}

// [2BAR-AUGMENT] 2-bar retest helpers — augment for Cases 1 & 4.
// Pattern: prev wicked into zone, last confirms with bull/bear close.
function _detect2BarRetestLong(z, last, prev, buffer, atr, abovePDH, minConf, reasonLabel, setupType, isFlipped) {
  if (!prev) return null;
  const prevWickedIn  = prev.low <= z.top + buffer && prev.low >= z.bot - buffer;
  const prevHeldZone  = prev.close >= z.bot - buffer;
  const lastBullClose = last.close > z.bot && last.close > last.open;
  const lastNoNewLow  = last.low > z.bot - buffer;
  if (!prevWickedIn || !prevHeldZone || !lastBullClose || !lastNoNewLow) return null;
  const entry = last.close;
  const sl    = Math.min(prev.low, last.low) - buffer;
  const risk  = entry - sl;
  if (risk <= 0 || risk > atr * 2.5) return null;
  let conf = 68;
  if (z.strength >= 8) conf += 5;
  if ((z.tags || []).includes("P-ATH")) conf += 5;
  if (abovePDH) conf += 3;
  if (conf < minConf) return null;
  return _buildSignal("LONG", entry, sl, risk,
    reasonLabel + " (2-bar)", z, isFlipped, conf,
    null, atr, { setupType: setupType + "-2bar", bufferUsed: buffer });
}

function _detect2BarRetestShort(z, last, prev, buffer, atr, belowPDL, minConf, reasonLabel, setupType, isFlipped) {
  if (!prev) return null;
  const prevWickedIn  = prev.high >= z.bot - buffer && prev.high <= z.top + buffer;
  const prevHeldZone  = prev.close <= z.top + buffer;
  const lastBearClose = last.close < z.top && last.close < last.open;
  const lastNoNewHigh = last.high < z.top + buffer;
  if (!prevWickedIn || !prevHeldZone || !lastBearClose || !lastNoNewHigh) return null;
  const entry = last.close;
  const sl    = Math.max(prev.high, last.high) + buffer;
  const risk  = sl - entry;
  if (risk <= 0 || risk > atr * 2.5) return null;
  let conf = 68;
  if (z.strength >= 8) conf += 5;
  if ((z.tags || []).includes("P-ATH")) conf += 5;
  if (belowPDL) conf += 3;
  if (conf < minConf) return null;
  return _buildSignal("SHORT", entry, sl, risk,
    reasonLabel + " (2-bar)", z, isFlipped, conf,
    null, atr, { setupType: setupType + "-2bar", bufferUsed: buffer });
}

// ─────────────────────────────────────────────────────────────────────────────
// ENGULFING PATTERN HELPERS (used in Case 1)
// Bullish engulfing at support / Bearish engulfing at resistance.
// 2-bar pattern: prev bar tests zone with reversal-direction body, current bar
// fully engulfs prev's body in the opposite direction, closing back at/above
// (or at/below) the zone's holding edge.
// ─────────────────────────────────────────────────────────────────────────────
function _detectEngulfingLong(z, last, prev, buffer, atr, abovePDH, minConf) {
  if (!prev) return null;
  const prevTested     = prev.low <= z.top + buffer && prev.high >= z.bot - buffer;
  const prevBearish    = prev.close < prev.open;
  const lastBullish    = last.close > last.open;
  const engulfsBody    = last.open <= prev.close && last.close >= prev.open;
  const closedAboveBot = last.close >= z.bot - buffer;
  if (!prevTested || !prevBearish || !lastBullish || !engulfsBody || !closedAboveBot) return null;
  const entry = last.close;
  const sl    = Math.min(prev.low, last.low) - buffer;
  const risk  = entry - sl;
  if (risk <= 0 || risk > atr * 2.5) return null;
  let conf = 70;
  if (z.strength >= 8) conf += 5;
  if ((z.tags || []).includes("P-ATH")) conf += 5;
  if (abovePDH) conf += 3;
  if (conf < minConf) return null;
  return _buildSignal("LONG", entry, sl, risk,
    "Bullish Engulfing", z, false, conf,
    null, atr, { setupType: "case1-engulf", bufferUsed: buffer });
}

function _detectEngulfingShort(z, last, prev, buffer, atr, belowPDL, minConf) {
  if (!prev) return null;
  const prevTested     = prev.high >= z.bot - buffer && prev.low <= z.top + buffer;
  const prevBullish    = prev.close > prev.open;
  const lastBearish    = last.close < last.open;
  const engulfsBody    = last.open >= prev.close && last.close <= prev.open;
  const closedBelowTop = last.close <= z.top + buffer;
  if (!prevTested || !prevBullish || !lastBearish || !engulfsBody || !closedBelowTop) return null;
  const entry = last.close;
  const sl    = Math.max(prev.high, last.high) + buffer;
  const risk  = sl - entry;
  if (risk <= 0 || risk > atr * 2.5) return null;
  let conf = 70;
  if (z.strength >= 8) conf += 5;
  if ((z.tags || []).includes("P-ATH")) conf += 5;
  if (belowPDL) conf += 3;
  if (conf < minConf) return null;
  return _buildSignal("SHORT", entry, sl, risk,
    "Bearish Engulfing", z, false, conf,
    null, atr, { setupType: "case1-engulf", bufferUsed: buffer });
}

// ─────────────────────────────────────────────────────────────────────────────
// 3-BAR CONSOLIDATION BREAKOUT HELPERS (used in Case 2)
// Pattern: 2 bars of consolidation at zone (both tested zone, both held, neither
// broke out yet), then a directional breakout candle.
// ─────────────────────────────────────────────────────────────────────────────
function _detect3BarConsolidationBreakoutLong(z, candles2M, atr, abovePDH, minConf, buffer) {
  if (candles2M.length < 4) return null;
  const last  = candles2M[candles2M.length - 1];
  const prev1 = candles2M[candles2M.length - 2];
  const prev2 = candles2M[candles2M.length - 3];
  if (!prev1 || !prev2) return null;
  // Both consolidation bars tested zone (low into zone, high above zone bot)
  const prev1Tested = prev1.low <= z.top + buffer && prev1.high >= z.bot - buffer;
  const prev2Tested = prev2.low <= z.top + buffer && prev2.high >= z.bot - buffer;
  // Both held above z.bot
  const prev1Held = prev1.close >= z.bot - buffer;
  const prev2Held = prev2.close >= z.bot - buffer;
  // Neither broke out of the zone yet (highs stayed within or near zone)
  const prev1NotBrokenOut = prev1.high <= z.top + atr * 0.3;
  const prev2NotBrokenOut = prev2.high <= z.top + atr * 0.3;
  // Current bar is a clean bullish breakout
  const currentBreakout = last.close > z.top && last.close > last.open;
  if (!prev1Tested || !prev2Tested || !prev1Held || !prev2Held ||
      !prev1NotBrokenOut || !prev2NotBrokenOut || !currentBreakout) return null;
  const entry = last.close;
  const sl    = Math.min(prev1.low, prev2.low, last.low) - buffer;
  const risk  = entry - sl;
  if (risk <= 0 || risk > atr * 2.5) return null;
  let conf = 68;
  if (z.strength >= 8) conf += 5;
  if ((z.tags || []).includes("P-ATH")) conf += 5;
  if (abovePDH) conf += 3;
  if (conf < minConf) return null;
  return _buildSignal("LONG", entry, sl, risk,
    "3-Bar Consolidation Breakout", z, false, conf,
    null, atr, { setupType: "case2-consolidation", bufferUsed: buffer });
}

function _detect3BarConsolidationBreakdownShort(z, candles2M, atr, belowPDL, minConf, buffer) {
  if (candles2M.length < 4) return null;
  const last  = candles2M[candles2M.length - 1];
  const prev1 = candles2M[candles2M.length - 2];
  const prev2 = candles2M[candles2M.length - 3];
  if (!prev1 || !prev2) return null;
  const prev1Tested = prev1.high >= z.bot - buffer && prev1.low <= z.top + buffer;
  const prev2Tested = prev2.high >= z.bot - buffer && prev2.low <= z.top + buffer;
  const prev1Held = prev1.close <= z.top + buffer;
  const prev2Held = prev2.close <= z.top + buffer;
  const prev1NotBrokenDown = prev1.low >= z.bot - atr * 0.3;
  const prev2NotBrokenDown = prev2.low >= z.bot - atr * 0.3;
  const currentBreakdown = last.close < z.bot && last.close < last.open;
  if (!prev1Tested || !prev2Tested || !prev1Held || !prev2Held ||
      !prev1NotBrokenDown || !prev2NotBrokenDown || !currentBreakdown) return null;
  const entry = last.close;
  const sl    = Math.max(prev1.high, prev2.high, last.high) + buffer;
  const risk  = sl - entry;
  if (risk <= 0 || risk > atr * 2.5) return null;
  let conf = 68;
  if (z.strength >= 8) conf += 5;
  if ((z.tags || []).includes("P-ATH")) conf += 5;
  if (belowPDL) conf += 3;
  if (conf < minConf) return null;
  return _buildSignal("SHORT", entry, sl, risk,
    "3-Bar Consolidation Breakdown", z, false, conf,
    null, atr, { setupType: "case2-consolidation", bufferUsed: buffer });
}

function detectInsideZoneBounce(candles2M, zones, atr, abovePDH, belowPDL) {
  if (candles2M.length < 3) return null;
  const last = candles2M[candles2M.length - 1];
  const prev = candles2M[candles2M.length - 2];
  const buffer = calcBuffer(candles2M);
  const range = last.high - last.low;
  if (range === 0) return null;
  const minConf = BOT.minEntryConfidence ?? 60;

  for (const z of zones) {
    if (!z.isManual) continue;
    if (z.state !== "TESTING") continue;

    if (z.type === "support") {
      const lowerWick = Math.min(last.open, last.close) - last.low;
      const wickedIn = last.low <= z.top && last.low >= z.bot - buffer;
      const closedAbove = last.close >= z.bot;
      const bullishBody = last.close >= last.open;
      const bigLowerWick = lowerWick / range > 0.5;

      // [CASE1-CONFIRM] Require N consecutive closes above zone.top (same knob as Case 2)
      const _c1LongN      = BOT.case2BreakdownConfirmBars ?? 2;
      const _c1LongCloses = candles2M.slice(-_c1LongN).every(c => c.close > z.top);
      // [BODY-FILTER] Body must be >= 30% of candle range — filters doji/indecision candles
      const _c1LongBody   = range > 0 ? (last.close - last.open) / range >= (BOT.minBodyRangePct ?? 0.30) : false;
      if (wickedIn && closedAbove && bullishBody && bigLowerWick && _c1LongCloses && _c1LongBody) {
        const entry = last.close;
        const sl = z.bot - buffer;
        const risk = entry - sl;
        if (risk <= 0 || risk > atr * 2.5) continue;

        let conf = 70;
        if (z.strength >= 8) conf += 5;
        if ((z.tags || []).includes("P-ATH")) conf += 5;
        if (abovePDH) conf += 3;
        if (conf < minConf) continue;

        return _buildSignal("LONG", entry, sl, risk,
          "Inside-Zone Bounce", z, false, conf,
          null, atr, { setupType: "case1", bufferUsed: buffer });
      }

      // [ENGULF] Case 1 LONG alternative: bullish engulfing pattern.
      const _engulf_case1_long = _detectEngulfingLong(z, last, candles2M[candles2M.length-2], buffer, atr, abovePDH, minConf);
      if (_engulf_case1_long) return _engulf_case1_long;

      // [2BAR-AUGMENT] Case 1 LONG fallback: 2-bar retest.
      const _2bar_case1_long = _detect2BarRetestLong(z, last, candles2M[candles2M.length-2], buffer, atr, abovePDH, minConf, "Inside-Zone Bounce", "case1", false);
      if (_2bar_case1_long) return _2bar_case1_long;
    }

    if (z.type === "resistance") {
      const upperWick = last.high - Math.max(last.open, last.close);
      const wickedIn = last.high >= z.bot && last.high <= z.top + buffer;
      const closedBelow = last.close <= z.top;
      const bearishBody = last.close <= last.open;
      const bigUpperWick = upperWick / range > 0.5;

      // [CASE1-CONFIRM] Require N consecutive closes below zone.bot (same knob as Case 2)
      const _c1ShortN      = BOT.case2BreakdownConfirmBars ?? 2;
      const _c1ShortCloses = candles2M.slice(-_c1ShortN).every(c => c.close < z.bot);
      // [BODY-FILTER] Body must be >= 30% of candle range — filters doji/indecision candles
      const _c1ShortBody   = range > 0 ? (last.open - last.close) / range >= (BOT.minBodyRangePct ?? 0.30) : false;
      if (wickedIn && closedBelow && bearishBody && bigUpperWick && _c1ShortCloses && _c1ShortBody) {
        const entry = last.close;
        const sl = z.top + buffer;
        const risk = sl - entry;
        if (risk <= 0 || risk > atr * 2.5) continue;

        let conf = 70;
        if (z.strength >= 8) conf += 5;
        if ((z.tags || []).includes("P-ATH")) conf += 5;
        if (belowPDL) conf += 3;
        if (conf < minConf) continue;

        return _buildSignal("SHORT", entry, sl, risk,
          "Inside-Zone Bounce", z, false, conf,
          null, atr, { setupType: "case1", bufferUsed: buffer });
      }

      // [ENGULF] Case 1 SHORT alternative: bearish engulfing pattern.
      const _engulf_case1_short = _detectEngulfingShort(z, last, candles2M[candles2M.length-2], buffer, atr, belowPDL, minConf);
      if (_engulf_case1_short) return _engulf_case1_short;

      // [2BAR-AUGMENT] Case 1 SHORT fallback: 2-bar retest.
      const _2bar_case1_short = _detect2BarRetestShort(z, last, candles2M[candles2M.length-2], buffer, atr, belowPDL, minConf, "Inside-Zone Bounce", "case1", false);
      if (_2bar_case1_short) return _2bar_case1_short;
    }
  }
  return null;
}

function detectAboveZoneBreakout(candles2M, zones, atr, abovePDH, belowPDL) {
  if (candles2M.length < 3) return null;
  const last = candles2M[candles2M.length - 1];
  const prev = candles2M[candles2M.length - 2];
  const buffer = calcBuffer(candles2M);
  const minConf = BOT.minEntryConfidence ?? 60;

  for (const z of zones) {
    if (!z.isManual) continue;
    if (z.state !== "HELD" && z.state !== "TESTING") continue;

    if (z.type === "support") {
      const prevTested = prev.low <= z.top && prev.close >= z.bot;
      const currentBreakout = last.close > z.top && last.close > last.open;

      // [CASE2-CONFIRM] Require N consecutive closes above zone.top before firing.
      const _breakoutN = BOT.case2BreakdownConfirmBars ?? 2;
      const _closesAbove = candles2M.slice(-_breakoutN).every(c => c.close > z.top);

      // [BODY-FILTER] Body must be >= 30% of candle range — filters doji/indecision candles
      const _c2LongRange = last.high - last.low;
      const _c2LongBody  = _c2LongRange > 0 ? (last.close - last.open) / _c2LongRange >= (BOT.minBodyRangePct ?? 0.30) : false;
      if (prevTested && currentBreakout && _closesAbove && _c2LongBody) {
        const entry = last.close;
        const sl = last.low - buffer;
        const risk = entry - sl;
        if (risk <= 0 || risk > atr * 2.5) continue;

        let conf = 68;
        if (z.strength >= 8) conf += 5;
        if ((z.tags || []).includes("P-ATH")) conf += 5;
        if (abovePDH) conf += 3;
        if (conf < minConf) continue;

        return _buildSignal("LONG", entry, sl, risk,
          "Above-Zone Breakout", z, false, conf,
          null, atr, { setupType: "case2", bufferUsed: buffer });
      }

      // [3BAR-CONSOLIDATION] Case 2 LONG alternative: 3-bar consolidation breakout.
      const _3bar_case2_long = _detect3BarConsolidationBreakoutLong(z, candles2M, atr, abovePDH, minConf, buffer);
      if (_3bar_case2_long) return _3bar_case2_long;
    }

    if (z.type === "resistance") {
      const prevTested = prev.high >= z.bot && prev.close <= z.top;
      const currentBreakdown = last.close < z.bot && last.close < last.open;

      // [CASE2-CONFIRM] Require N consecutive closes below zone.bot before firing.
      // Prevents single-bar barely-below-zone entries with no sustained confirmation.
      const _breakdownN = BOT.case2BreakdownConfirmBars ?? 2;
      const _closesBelow = candles2M.slice(-_breakdownN).every(c => c.close < z.bot);

      // [BODY-FILTER] Body must be >= 30% of candle range — filters doji/indecision candles
      const _c2ShortRange = last.high - last.low;
      const _c2ShortBody  = _c2ShortRange > 0 ? (last.open - last.close) / _c2ShortRange >= (BOT.minBodyRangePct ?? 0.30) : false;
      if (prevTested && currentBreakdown && _closesBelow && _c2ShortBody) {
        const entry = last.close;
        const sl = last.high + buffer;
        const risk = sl - entry;
        if (risk <= 0 || risk > atr * 2.5) continue;

        let conf = 68;
        if (z.strength >= 8) conf += 5;
        if ((z.tags || []).includes("P-ATH")) conf += 5;
        if (belowPDL) conf += 3;
        if (conf < minConf) continue;

        return _buildSignal("SHORT", entry, sl, risk,
          "Below-Zone Breakdown", z, false, conf,
          null, atr, { setupType: "case2", bufferUsed: buffer });
      }

      // [3BAR-CONSOLIDATION] Case 2 SHORT alternative: 3-bar consolidation breakdown.
      const _3bar_case2_short = _detect3BarConsolidationBreakdownShort(z, candles2M, atr, belowPDL, minConf, buffer);
      if (_3bar_case2_short) return _3bar_case2_short;
    }
  }
  return null;
}

function detectZoneReclaim(candles2M, zones, atr, barIdx, abovePDH, belowPDL) { // [CASE3-2BAR]
  if (candles2M.length < 2) return null;
  const last = candles2M[candles2M.length - 1];
  const buffer = calcBuffer(candles2M);
  const minConf = BOT.minEntryConfidence ?? 60;

  for (const z of zones) {
    if (!z.isManual) continue;
    // [CASE3-2BAR] accept active RECLAIM_WINDOW OR recently-reclaimed HELD (1-3 bars ago)
    const _is2bar = z.state === "HELD" && z.reclaimedAt != null && (barIdx - z.reclaimedAt) >= 1 && (barIdx - z.reclaimedAt) <= 3;
    if (z.state !== "RECLAIM_WINDOW" && !_is2bar) continue;

    if (z.type === "support") {
      const reclaimedAbove = last.close > z.bot;
      const bullishBar = last.close >= last.open;

      if (reclaimedAbove && bullishBar) {
        const entry = last.close;
        const sl = z.bot - buffer;
        const risk = entry - sl;
        if (risk <= 0 || risk > atr * 2.5) continue;

        let conf = 65;
        if (z.strength >= 8) conf += 5;
        if ((z.tags || []).includes("P-ATH")) conf += 5;
        if (abovePDH) conf += 3;
        if (conf < minConf) continue;

        z.reclaimedAt = null; // [CASE3-2BAR] consume to prevent re-fire
        return _buildSignal("LONG", entry, sl, risk,
          "Pullback Reclaim" + (_is2bar ? " (2-bar)" : ""), z, true, conf,
          null, atr, { setupType: _is2bar ? "case3-2bar" : "case3", bufferUsed: buffer });
      }
    }

    if (z.type === "resistance") {
      const reclaimedBelow = last.close < z.top;
      const bearishBar = last.close <= last.open;

      if (reclaimedBelow && bearishBar) {
        const entry = last.close;
        const sl = z.top + buffer;
        const risk = sl - entry;
        if (risk <= 0 || risk > atr * 2.5) continue;

        let conf = 65;
        if (z.strength >= 8) conf += 5;
        if ((z.tags || []).includes("P-ATH")) conf += 5;
        if (belowPDL) conf += 3;
        if (conf < minConf) continue;

        z.reclaimedAt = null; // [CASE3-2BAR] consume to prevent re-fire
        return _buildSignal("SHORT", entry, sl, risk,
          "Pullback Reclaim" + (_is2bar ? " (2-bar)" : ""), z, true, conf,
          null, atr, { setupType: _is2bar ? "case3-2bar" : "case3", bufferUsed: buffer });
      }
    }
  }
  return null;
}

// [CASE5] Case 5: Shallow Pullback Hold — post-breakout continuation.
function detectShallowPullbackHold(candles2M, zones, atr, barIdx, abovePDH, belowPDL) {
  if (candles2M.length < 5) return null;
  const last = candles2M[candles2M.length - 1];
  const prev = candles2M[candles2M.length - 2];
  const buffer = calcBuffer(candles2M);
  const minConf = BOT.minEntryConfidence ?? 60;
  const lookback = candles2M.slice(-5, -1);

  for (const z of zones) {
    if (!z.isManual) continue;
    if (z.flipBar == null) continue;
    if (z.case5Fired) continue;
    if (z.postFlipExtreme == null) continue;
    const barsSinceFlip = barIdx - z.flipBar;
    if (barsSinceFlip < 3 || barsSinceFlip > 40) continue;

    if (z.type === "support") {
      if (last.high >= z.postFlipExtreme) continue; // chase prevention
      if (z.postFlipExtreme - z.top < 1.0 * atr) continue;
      let pbLow = Infinity;
      for (const b of lookback) if (b.low < pbLow) pbLow = b.low;
      if (z.postFlipExtreme - pbLow < 0.3 * atr) continue;
      if (pbLow <= z.top) continue;
      if (pbLow > z.top + 1.5 * atr) continue;
      const noNewLow = last.low > prev.low;
      const bullish = last.close > last.open || last.close > prev.close;
      if (!noNewLow || !bullish) continue;
      const entry = last.close;
      const sl = pbLow - buffer;
      const risk = entry - sl;
      if (risk <= 0 || risk > atr * 3) continue;
      let conf = 65;
      if (z.strength >= 8) conf += 5;
      if ((z.tags || []).includes("P-ATH")) conf += 5;
      if (abovePDH) conf += 3;
      if (conf < minConf) continue;
      z.case5Fired = true;
      return _buildSignal("LONG", entry, sl, risk,
        "Shallow Pullback Hold", z, true, conf,
        null, atr, { setupType: "case5", bufferUsed: buffer });
    }

    if (z.type === "resistance") {
      if (last.low <= z.postFlipExtreme) continue; // chase prevention
      if (z.bot - z.postFlipExtreme < 1.0 * atr) continue;
      let pbHigh = -Infinity;
      for (const b of lookback) if (b.high > pbHigh) pbHigh = b.high;
      if (pbHigh - z.postFlipExtreme < 0.3 * atr) continue;
      if (pbHigh >= z.bot) continue;
      if (pbHigh < z.bot - 1.5 * atr) continue;
      const noNewHigh = last.high < prev.high;
      const bearish = last.close < last.open || last.close < prev.close;
      if (!noNewHigh || !bearish) continue;
      const entry = last.close;
      const sl = pbHigh + buffer;
      const risk = sl - entry;
      if (risk <= 0 || risk > atr * 3) continue;
      let conf = 65;
      if (z.strength >= 8) conf += 5;
      if ((z.tags || []).includes("P-ATH")) conf += 5;
      if (belowPDL) conf += 3;
      if (conf < minConf) continue;
      z.case5Fired = true;
      return _buildSignal("SHORT", entry, sl, risk,
        "Shallow Pullback Hold", z, true, conf,
        null, atr, { setupType: "case5", bufferUsed: buffer });
    }
  }
  return null;
}

function detectFlippedRejection(candles2M, zones, atr, barIdx, abovePDH, belowPDL) {
  if (candles2M.length < 3) return null;
  const last = candles2M[candles2M.length - 1];
  const prev = candles2M[candles2M.length - 2];
  const buffer = calcBuffer(candles2M);
  const range = last.high - last.low;
  if (range === 0) return null;
  const minConf = BOT.minEntryConfidence ?? 60;
  const flipFreshness = 40; // [FLIP-WINDOW-40] bumped from 20 for slow grindback retests

  for (const z of zones) {
    if (!z.isManual) continue;
    if (z.flipBar == null) continue;
    if (barIdx - z.flipBar > flipFreshness) continue;

    if (z.type === "resistance") {
      const upperWick = last.high - Math.max(last.open, last.close);
      const wickedIn = last.high >= z.bot && last.high <= z.top + buffer;
      const closedBelow = last.close <= z.top;
      const bearishBody = last.close <= last.open;
      const bigUpperWick = upperWick / range > 0.5;

      if (wickedIn && closedBelow && bearishBody && bigUpperWick) {
        const entry = last.close;
        const sl = last.high + buffer;
        const risk = sl - entry;
        if (risk <= 0 || risk > atr * 2.5) continue;

        let conf = 72;
        if (z.strength >= 8) conf += 5;
        if ((z.tags || []).includes("P-ATH")) conf += 5;
        if (belowPDL) conf += 3;
        if (conf < minConf) continue;

        return _buildSignal("SHORT", entry, sl, risk,
          "Flipped-Zone Rejection", z, true, conf,
          null, atr, { setupType: "case4", bufferUsed: buffer });
      }

      // [2BAR-AUGMENT] Case 4 SHORT fallback: 2-bar retest.
      const _2bar_case4_short = _detect2BarRetestShort(z, last, candles2M[candles2M.length-2], buffer, atr, belowPDL, minConf, "Flipped-Zone Rejection", "case4", true);
      if (_2bar_case4_short) return _2bar_case4_short;
    }

    if (z.type === "support") {
      const lowerWick = Math.min(last.open, last.close) - last.low;
      const wickedIn = last.low <= z.top && last.low >= z.bot - buffer;
      const closedAbove = last.close >= z.bot;
      const bullishBody = last.close >= last.open;
      const bigLowerWick = lowerWick / range > 0.5;

      if (wickedIn && closedAbove && bullishBody && bigLowerWick) {
        const entry = last.close;
        const sl = last.low - buffer;
        const risk = entry - sl;
        if (risk <= 0 || risk > atr * 2.5) continue;

        let conf = 72;
        if (z.strength >= 8) conf += 5;
        if ((z.tags || []).includes("P-ATH")) conf += 5;
        if (abovePDH) conf += 3;
        if (conf < minConf) continue;

        return _buildSignal("LONG", entry, sl, risk,
          "Flipped-Zone Rejection", z, true, conf,
          null, atr, { setupType: "case4", bufferUsed: buffer });
      }

      // [2BAR-AUGMENT] Case 4 LONG fallback: 2-bar retest.
      const _2bar_case4_long = _detect2BarRetestLong(z, last, candles2M[candles2M.length-2], buffer, atr, abovePDH, minConf, "Flipped-Zone Rejection", "case4", true);
      if (_2bar_case4_long) return _2bar_case4_long;
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// CASE 0 / FALLBACK: Zone Touch
// Fires when last bar's close is INSIDE a zone band AND there's a sign of
// holding (close on the right side of the bar's midpoint). Used when no
// specific Case 1-5 / Flag pattern fired but price is sitting in the zone.
//
// Rationale: the user's intent is that "the entire zone is demand/supply" —
// any close inside the zone with a sign of buyer/seller absorption is enough
// to trigger an entry, without requiring hammer wicks, engulfing patterns, etc.
//
// PDH/PDL directional filter is applied at the call site via passesFilter().
// State filter: skips zones in BROKEN or RECLAIM_WINDOW state.
// Cooldown: respects BOT.zoneMinBarsBetweenEntries (default 5 bars = 10 min).
// ─────────────────────────────────────────────────────────────────────────────
function detectZoneTouchEntry(candles2M, zones, atr, abovePDH, belowPDL, barIdx, zoneLastEntry) {
  if (candles2M.length < 2) return null;
  const last = candles2M[candles2M.length - 1];
  const buffer = calcBuffer(candles2M);
  const range = last.high - last.low;
  if (range === 0) return null;
  const minConf = BOT.minEntryConfidence ?? 60;
  const cooldown = BOT.zoneMinBarsBetweenEntries ?? 5;

  for (const z of zones) {
    if (!z.isManual) continue;
    if (z.state === "BROKEN" || z.state === "RECLAIM_WINDOW") continue;

    // Cooldown — don't fire too frequently on same zone
    const zKey = z.price.toFixed(0);
    if (zoneLastEntry[zKey] !== undefined && barIdx - zoneLastEntry[zKey] < cooldown) continue;

    // Candle close must be inside the zone band
    const closeInZone = last.close >= z.bot && last.close <= z.top;
    if (!closeInZone) continue;

    // Bar midpoint — used for "sign of holding" check
    const midpoint = (last.high + last.low) / 2;

    // NOTE: We trust z.type as the canonical zone role. The state machine
    // (manual-zones.js updateZoneStates) is responsible for flipping z.type,
    // which it does only after a CLOSE outside the zone followed by 6 bars
    // of holding (no reclaim). This enforces the "hold outside" rule —
    // a wick or single-bar break above z.top doesn't flip the zone; only
    // sustained price action on the other side does.

    if (z.type === "support") {
      // Sign of holding for support: close in upper half of bar's range
      // (sellers tested lower, buyers absorbed and pulled close back up)
      const isHolding = last.close >= midpoint;
      if (!isHolding) continue;

      const entry = last.close;
      const sl = z.bot - buffer;
      const risk = entry - sl;
      if (risk <= 0 || risk > atr * 3.0) continue;

      let conf = 65; // base — below Case 1 (70) so pattern entries take priority
      if (z.strength >= 8) conf += 5;
      if ((z.tags || []).includes("P-ATH")) conf += 5;
      if (abovePDH) conf += 3;
      if (conf < minConf) continue;

      return _buildSignal("LONG", entry, sl, risk,
        "Zone Touch", z, z.status === "flipped", conf,
        null, atr, { setupType: "zoneTouch", bufferUsed: buffer });
    }

    if (z.type === "resistance") {
      // Sign of holding for resistance: close in lower half of bar's range
      const isHolding = last.close <= midpoint;
      if (!isHolding) continue;

      const entry = last.close;
      const sl = z.top + buffer;
      const risk = sl - entry;
      if (risk <= 0 || risk > atr * 3.0) continue;

      let conf = 65;
      if (z.strength >= 8) conf += 5;
      if ((z.tags || []).includes("P-ATH")) conf += 5;
      if (belowPDL) conf += 3;
      if (conf < minConf) continue;

      return _buildSignal("SHORT", entry, sl, risk,
        "Zone Touch", z, z.status === "flipped", conf,
        null, atr, { setupType: "zoneTouch", bufferUsed: buffer });
    }
  }
  return null;
}

export function detectSignal(candles2M, zones, dailyPivots, barIdx = 0, trend = "NEUTRAL", candlesDay = [], bosLosses = 0, zoneStops = {}, bosConsecWins = 0, zoneLastEntry = {}, pendingBOS = null) {
  if (candles2M.length < 6) return null;
  const last  = candles2M[candles2M.length - 1];
  const prev  = candles2M[candles2M.length - 2];
  const prev2 = candles2M.length >= 3 ? candles2M[candles2M.length - 3] : null;
  const price = last.close;
  const isTrending = trend !== "NEUTRAL";

  // ── ATR filter ────────────────────────────────────────────────────────────
  const atrCandles = candles2M.slice(-(atrPeriod + 1));
  const atr = atrCandles.reduce((s, c) => s + (c.high - c.low), 0) / atrCandles.length;

  // [SIGNAL_EVAL] ZONE_APPROACH event — log when any zone is in proximity to
  // the current bar. Captures bar/prev/atr/zone-state for ML training. Filters
  // to zones within 30pt of bar.high or bar.low, or zones the bar overlaps.
  // Most bars print nothing (no zones near); when zones ARE near, all relevant
  // ones get logged in one event.
  try {
    const APPROACH_PT = 30;
    const nearby = (zones || []).filter(z => {
      if (!z || z.top == null || z.bot == null) return false;
      const overlap = last.low <= z.top && last.high >= z.bot;
      if (overlap) return true;
      const distHigh = Math.min(Math.abs(last.high - z.top), Math.abs(last.high - z.bot));
      const distLow  = Math.min(Math.abs(last.low  - z.top), Math.abs(last.low  - z.bot));
      return distHigh <= APPROACH_PT || distLow <= APPROACH_PT;
    });
    if (nearby.length > 0) {
      logEval({
        type:    "ZONE_APPROACH",
        barTime: last.time,
        bar:     { o: last.open, h: last.high, l: last.low, c: last.close },
        prevBar: prev ? { o: prev.open, h: prev.high, l: prev.low, c: prev.close } : null,
        atr:     +atr.toFixed(2),
        trend,
        barIdx,
        zones: nearby.map(z => ({
          id:        z.id || null,
          top:       z.top,
          bot:       z.bot,
          ztype:     z.type,
          state:     z.state || null,
          status:    z.status || null,
          strength:  z.strength ?? null,
          flipBar:   z.flipBar ?? null,
          tags:      z.tags || []
        }))
      });
    }
  } catch (_) { /* logging never breaks signal detection */ }

  // ─── MANUAL-ZONE STRATEGY PATH ──────────────────────────────────────────────
  if (BOT.useManualZones) {
    if ((last.high - last.low) > atr * atrMultiplier) return null;

    const manualPdhl = candlesDay.length >= 2 ? detectPDHL(candlesDay) : null;
    const abovePDH = !!(manualPdhl && price > manualPdhl.pdh);
    const belowPDL = !!(manualPdhl && price < manualPdhl.pdl);

    // Hard directional filter: no shorts above PDH, no longs below PDL.
    const longsAllowed  = !manualPdhl || !belowPDL;
    const shortsAllowed = !manualPdhl || !abovePDH;
    function passesFilter(sig) {
      if (sig.type === "LONG"  && !longsAllowed)  return false;
      if (sig.type === "SHORT" && !shortsAllowed) return false;
      return true;
    }

    const c4 = detectFlippedRejection(candles2M, zones, atr, barIdx, abovePDH, belowPDL);
    if (c4 && passesFilter(c4)) {
      console.log("◆ SIGNAL [" + c4.pattern + "] " + c4.type + " | Case 4 | (" + c4.confidence + "%)");
      return c4;
    } else if (c4) {
      console.log("[FILTER] " + c4.type + " blocked (Case 4) - " + (abovePDH ? "above PDH" : "below PDL"));
    }
    // [CASE5] Case 5 sits between c4 (active rejection) and c3 (reclaim).
    const c5 = detectShallowPullbackHold(candles2M, zones, atr, barIdx, abovePDH, belowPDL);
    if (c5 && passesFilter(c5)) {
      console.log("◆ SIGNAL [" + c5.pattern + "] " + c5.type + " | Case 5 | (" + c5.confidence + "%)");
      return c5;
    } else if (c5) {
      console.log("[FILTER] " + c5.type + " blocked (Case 5) - " + (abovePDH ? "above PDH" : "below PDL"));
    }

    const c3 = detectZoneReclaim(candles2M, zones, atr, barIdx, abovePDH, belowPDL); // [CASE3-2BAR]
    if (c3 && passesFilter(c3)) {
      console.log("◆ SIGNAL [" + c3.pattern + "] " + c3.type + " | Case 3 | (" + c3.confidence + "%)");
      return c3;
    } else if (c3) {
      console.log("[FILTER] " + c3.type + " blocked (Case 3) - " + (abovePDH ? "above PDH" : "below PDL"));
    }

    const c2 = detectAboveZoneBreakout(candles2M, zones, atr, abovePDH, belowPDL);
    if (c2 && passesFilter(c2)) {
      console.log("◆ SIGNAL [" + c2.pattern + "] " + c2.type + " | Case 2 | (" + c2.confidence + "%)");
      return c2;
    } else if (c2) {
      console.log("[FILTER] " + c2.type + " blocked (Case 2) - " + (abovePDH ? "above PDH" : "below PDL"));
    }

    const c1 = detectInsideZoneBounce(candles2M, zones, atr, abovePDH, belowPDL);
    if (c1 && passesFilter(c1)) {
      console.log("◆ SIGNAL [" + c1.pattern + "] " + c1.type + " | Case 1 | (" + c1.confidence + "%)");
      return c1;
    } else if (c1) {
      console.log("[FILTER] " + c1.type + " blocked (Case 1) - " + (abovePDH ? "above PDH" : "below PDL"));
    }

    const manualActiveZones = zones.filter(function (z) {
      return z.isManual && (z.status === "fresh" || z.status === "flipped");
    });
    const minConfFlag = BOT.minEntryConfidence ?? 60;

    const bullFlagSig = detectBullFlag(candles2M, manualActiveZones, atr, "UP");
    if (bullFlagSig && bullFlagSig.flagTier === 1 && bullFlagSig.zone) {
      if (bullFlagSig.zone.type === "support") {
        if ((bullFlagSig.zone.tags || []).includes("P-ATH")) bullFlagSig.confidence += 5;
        if (abovePDH) bullFlagSig.confidence += 3;
        if (bullFlagSig.confidence >= minConfFlag) {
          if (longsAllowed) {
            console.log("[FLAG] bull tier=1 conf=" + bullFlagSig.confidence + " entry=" + bullFlagSig.entry);
            return bullFlagSig;
          } else {
            console.log("[FILTER] LONG blocked (Bull Flag) - below PDL");
          }
        }
      }
    }

    const bearFlagSig = detectBearFlag(candles2M, manualActiveZones, atr, "DOWN");
    if (bearFlagSig && bearFlagSig.flagTier === 1 && bearFlagSig.zone) {
      if (bearFlagSig.zone.type === "resistance") {
        if ((bearFlagSig.zone.tags || []).includes("P-ATH")) bearFlagSig.confidence += 5;
        if (belowPDL) bearFlagSig.confidence += 3;
        if (bearFlagSig.confidence >= minConfFlag) {
          if (shortsAllowed) {
            console.log("[FLAG] bear tier=1 conf=" + bearFlagSig.confidence + " entry=" + bearFlagSig.entry);
            return bearFlagSig;
          } else {
            console.log("[FILTER] SHORT blocked (Bear Flag) - above PDH");
          }
        }
      }
    }

    // ─── ZONE TOUCH FALLBACK (last resort if no specific pattern fired) ─────
    // Fires when last bar's close is inside a zone with sign of holding.
    // Lower priority than Cases 1-5 and Bull/Bear Flag.
    const ct = detectZoneTouchEntry(candles2M, zones, atr, abovePDH, belowPDL, barIdx, zoneLastEntry);
    if (ct && passesFilter(ct)) {
      console.log("◆ SIGNAL [" + ct.pattern + "] " + ct.type + " | Zone Touch | (" + ct.confidence + "%)");
      return ct;
    } else if (ct) {
      console.log("[FILTER] " + ct.type + " blocked (Zone Touch) - " + (abovePDH ? "above PDH" : "below PDL"));
    }

    return null;
  }


  if ((last.high - last.low) > atr * atrMultiplier) return null;
  // ── Change 4: daily macro trend filter ───────────────────────────────────
  let blockLongs = false, blockShorts = false;
  if (candlesDay.length >= 4) {
    const d = candlesDay.slice(-4);
    const allDown = d[1].close<d[0].close && d[2].close<d[1].close && d[3].close<d[2].close;
    const allUp   = d[1].close>d[0].close && d[2].close>d[1].close && d[3].close>d[2].close;
    blockLongs  = allDown;
    blockShorts = allUp;
  }

  // ── PDH/PDL structural context ────────────────────────────────────────────
  const pdhl     = BOT.pdhlEnabled ? detectPDHL(candlesDay) : null;
  const abovePDL = pdhl && price > pdhl.pdl;
  const belowPDH = pdhl && price < pdhl.pdh;
  const abovePDH = pdhl && price > pdhl.pdh;
  const belowPDL = pdhl && price < pdhl.pdl;

  function pdhlConfMod(direction) {
    if (!pdhl || !BOT.pdhlEnabled) return 0;
    const boost   = BOT.pdhlConfidenceBoost   ?? 10;
    const penalty = BOT.pdhlConfidencePenalty ?? 15;
    let mod = 0;
    if (direction === "LONG") {
      if (abovePDH)      mod += boost + 5;
      else if (abovePDL) mod += boost;
      else if (belowPDL) mod -= penalty;
    } else {
      if (belowPDL)      mod += boost + 5;
      else if (belowPDH) mod += boost;
      else if (abovePDH) mod -= penalty;
    }
    return mod;
  }

  const stopCap = isTrending ? trendMaxStopMult : maxStopAtrMult;

// DISABLED: Sweep Reclaim setup -- permanently disabled (was bypassing PDH/PDL filter)
    /*
  // ── Sweep / Liquidity Trap Reclaim ────────────────────────────────────────
  const sweepSig = detectSweepReclaim(candles2M, zones, barIdx, atr);
  if (sweepSig) {
    const isLong = sweepSig.type === "LONG";
    const { entry:entryPrice, stopLoss:sl } = sweepSig;
    const risk    = Math.abs(entryPrice - sl);
    const tp1     = isLong ? +(entryPrice+risk*tp1R).toFixed(2) : +(entryPrice-risk*tp1R).toFixed(2);
    const tp1Dist = Math.abs(tp1 - entryPrice);
    if (tp1Dist >= risk * minEntryRR) {
      const sweepResult = {
        ...sweepSig,
        risk:      +risk.toFixed(2),
        tp1,
        tp2:       isLong ? +(entryPrice+risk*tp2R).toFixed(2) : +(entryPrice-risk*tp2R).toFixed(2),
        safetyStop:isLong ? +(entryPrice+risk*beSafetyR).toFixed(2) : +(entryPrice-risk*beSafetyR).toFixed(2),
        tp2Safety: isLong ? +(entryPrice+risk*tp2SafetyR).toFixed(2) : +(entryPrice-risk*tp2SafetyR).toFixed(2),
        trailAtr:  +atr.toFixed(2), trailBest:null,
        isFlipTrade:false, isTrendTrade:false, trend,
      };
      if (sweepResult.confidence >= (BOT.minEntryConfidence ?? 65)) return sweepResult;
    }
  }
    */

  // All STRONG zones available — no hard directional block
  const activeZones = zones.filter(z => {
    if (z.quality !== "STRONG") return false;
    if (z.status !== "fresh" && z.status !== "flipped") return false;
    if (!zoneIsAvailable(z, barIdx)) return false;
    // Range mode: require higher zone strength — filter out mid-range noise zones
    if (!isTrending && z.strength < (BOT.rangeMinZoneStrength ?? 7.5)) return false;
    return true;
  });

  // Confidence modifier based on trend alignment
  function trendConfidenceMod(zoneType) {
    const aligned = (trend==="UP" && zoneType==="support") ||
                    (trend==="DOWN" && zoneType==="resistance");
    const counter = (trend==="UP" && zoneType==="resistance") ||
                    (trend==="DOWN" && zoneType==="support");
    let mod = 0;
    if (aligned) mod += 15;
    if (counter) mod -= 25;  // tightened — counter-trend needs a very strong pattern
    if (zoneType==="support"    && blockLongs)  mod -= 10;
    if (zoneType==="resistance" && blockShorts) mod -= 10;
    return mod;
  }

  // Clearance threshold — relaxed for trend-aligned trades only
  function getClearanceThreshold(zoneType, tp1, entryPrice) {
    const aligned = (trend==="UP" && zoneType==="support") ||
                    (trend==="DOWN" && zoneType==="resistance");
    if (isTrending && aligned)
      return zoneType==="support"
        ? tp1 - (tp1-entryPrice)*trendClearancePct
        : tp1 + (entryPrice-tp1)*trendClearancePct;
    return tp1;
  }

  // ── EMA confluence — boosts confidence when EMA aligns with zone ─────────
  const emaVal = calcEMA(candles2M, emaPeriod);
  const emaConfluence = emaVal !== null
    ? { ema: emaVal, nearZone: (z) => Math.abs(emaVal - z.price) <= z.thickness + atr * 0.3 }
    : null;

  const approachBuf  = isTrending ? trendApproachBuf  : 2;
  const approachBars = isTrending ? trendApproachBars : 5;

  for (const zone of activeZones) {
    const distToZone = Math.min(Math.abs(price - zone.top), Math.abs(price - zone.bot)); if (distToZone <= 100) console.log("[WATCH] zone="+zone.price.toFixed(0)+" type="+zone.type+" status="+zone.status+" price="+price+" dist="+distToZone.toFixed(1));
    const recent = candles2M.slice(-approachBars);
    if (!recent.some(c => c && c.low <= zone.top + approachBuf && c.high >= zone.bot - approachBuf)) continue;
    if (!(last.low <= zone.top + approachBuf && last.high >= zone.bot - approachBuf)) continue;

    // Fix 1: Zone re-entry distance check
    // After a stop at this zone, price must travel 2× thickness away before re-entry
    const zKey = zone.price.toFixed(0);
    if (zoneStops[zKey] !== undefined) {
      const distFromStop = Math.abs(price - zoneStops[zKey]);
      if (distFromStop < zone.thickness * (BOT.zoneReentryDistMult ?? 2.0)) continue;
    }
    // Minimum 5 bars between entries at this zone (10min real time)
    if (zoneLastEntry[zKey] !== undefined &&
        barIdx - zoneLastEntry[zKey] < (BOT.zoneMinBarsBetweenEntries ?? 5)) continue;

    // ── 3. Pattern ───────────────────────────────────────────────────────────
    const bodySize  = Math.abs(last.close - last.open);
    const totalSize = last.high - last.low || 0.01;
    const upperWick = last.high - Math.max(last.open, last.close);
    const lowerWick = Math.min(last.open, last.close) - last.low;
    const isBull    = last.close > last.open;
    const isBear    = last.close < last.open;
    const isFlipped = zone.status === "flipped";

    let signal = null;

    // Daily macro filter + trend alignment
    if (zone.type === "support"    && blockLongs)  continue;  // still allow but penalised via confMod
    if (zone.type === "resistance" && blockShorts) continue;
    const confMod = trendConfidenceMod(zone.type);

    // ── [MORNING_STAR] 3-bar long reversal at support ──────────────────────
    // Bar1: large bearish into zone | Bar2: small indecision at zone |
    // Bar3: bullish close above bar1 midpoint. Stop = bar3.low (tighter).
    // Runs first — if 3-bar fires, existing 1/2-bar patterns are skipped.
    if (!signal && zone.type === "support" && prev2 != null) {
      const b1 = prev2, b2 = prev, b3 = last;
      const b1Body     = Math.abs(b1.close - b1.open);
      const b2Body     = Math.abs(b2.close - b2.open);
      const b1Bear     = b1.close < b1.open;
      const b3Bull     = b3.close > b3.open;
      const b1Midpoint = (b1.open + b1.close) / 2;
      const isMorningStar =
        b1Bear                                 &&  // bar1 bearish
        b1Body     > atr * 0.30                &&  // bar1 meaningful (>30% ATR body)
        b2Body     < b1Body * 0.40             &&  // bar2 indecision (<40% of bar1)
        b2.low     <= zone.top + atr * 0.30    &&  // bar2 touches zone area
        b3Bull                                 &&  // bar3 bullish confirmation
        b3.close   > b1Midpoint;                   // bar3 closes above bar1 midpoint
      if (isMorningStar) {
        const entryPrice = zone.top;
        const sl   = b3.low - atr * (BOT.zoneStopBufferAtrMult ?? 0.10);
        const risk = entryPrice - sl;
        if (risk > 0 && risk <= atr * stopCap) {
          const tp1 = entryPrice + risk * tp1R;
          if ((tp1 - entryPrice) >= risk * minEntryRR) {
            const clearanceThreshold = getClearanceThreshold("support", tp1, entryPrice);
            const blockingRes = activeZones.filter(z => z.type === "resistance" && z.bot > entryPrice && z.bot < clearanceThreshold);
            if (blockingRes.length === 0) {
              const resAbove = activeZones.filter(z => z.type === "resistance" && z.bot > entryPrice).sort((a,b) => a.bot - b.bot)[0];
              if (!resAbove || (resAbove.bot - entryPrice) >= risk * minRR) {
                if (isTrending || !resAbove || (resAbove.bot - entryPrice) >= risk * (BOT.rangeMinOppZoneDist ?? 2.0)) {
                  const emaBoost  = emaConfluence && emaConfluence.nearZone(zone) ? 8 : 0;
                  const pdhlBoost = pdhlConfMod("LONG");
                  const sig = _buildSignal("LONG", entryPrice, sl, risk, "Morning Star", zone, isFlipped,
                    Math.max(20, Math.min(99, 85 + confMod + emaBoost + pdhlBoost)), resAbove ?? null, atr);
                  if (sig) {
                    sig.isRangeTrade   = !isTrending;
                    sig.rangeContracts = !isTrending ? (BOT.rangeContracts ?? 2) : undefined;
                    sig.hasPDHLContext = pdhlBoost !== 0;
                    sig.pdhlBoost      = pdhlBoost;
                    sig.isMorningStar  = true;
                  }
                  signal = sig;
                }
              }
            }
          }
        }
      }
    }

    // ── [EVENING_STAR] 3-bar short reversal at resistance ──────────────────
    // Bar1: large bullish into zone | Bar2: small indecision at zone |
    // Bar3: bearish close below bar1 midpoint. Stop = bar3.high (tighter).
    if (!signal && zone.type === "resistance" && prev2 != null) {
      const b1 = prev2, b2 = prev, b3 = last;
      const b1Body     = Math.abs(b1.close - b1.open);
      const b2Body     = Math.abs(b2.close - b2.open);
      const b1Bull     = b1.close > b1.open;
      const b3Bear     = b3.close < b3.open;
      const b1Midpoint = (b1.open + b1.close) / 2;
      const isEveningStar =
        b1Bull                                 &&  // bar1 bullish
        b1Body     > atr * 0.30                &&  // bar1 meaningful (>30% ATR body)
        b2Body     < b1Body * 0.40             &&  // bar2 indecision (<40% of bar1)
        b2.high    >= zone.bot - atr * 0.30    &&  // bar2 touches zone area
        b3Bear                                 &&  // bar3 bearish confirmation
        b3.close   < b1Midpoint;                   // bar3 closes below bar1 midpoint
      if (isEveningStar) {
        const entryPrice = zone.bot;
        const sl   = b3.high + atr * (BOT.zoneStopBufferAtrMult ?? 0.10);
        const risk = sl - entryPrice;
        if (risk > 0 && risk <= atr * stopCap) {
          const tp1 = entryPrice - risk * tp1R;
          if ((entryPrice - tp1) >= risk * minEntryRR) {
            const clearanceThreshold = getClearanceThreshold("resistance", tp1, entryPrice);
            const blockingSup = activeZones.filter(z => z.type === "support" && z.top < entryPrice && z.top > clearanceThreshold);
            if (blockingSup.length === 0) {
              const supBelow = activeZones.filter(z => z.type === "support" && z.top < entryPrice).sort((a,b) => b.top - a.top)[0];
              if (!supBelow || (entryPrice - supBelow.top) >= risk * minRR) {
                if (isTrending || !supBelow || (entryPrice - supBelow.top) >= risk * (BOT.rangeMinOppZoneDist ?? 2.0)) {
                  const emaBoost  = emaConfluence && emaConfluence.nearZone(zone) ? 8 : 0;
                  const pdhlBoost = pdhlConfMod("SHORT");
                  const sig = _buildSignal("SHORT", entryPrice, sl, risk, "Evening Star", zone, isFlipped,
                    Math.max(20, Math.min(99, 85 + confMod + emaBoost + pdhlBoost)), supBelow ?? null, atr);
                  if (sig) {
                    sig.isRangeTrade   = !isTrending;
                    sig.rangeContracts = !isTrending ? (BOT.rangeContracts ?? 2) : undefined;
                    sig.hasPDHLContext = pdhlBoost !== 0;
                    sig.pdhlBoost      = pdhlBoost;
                    sig.isEveningStar  = true;
                  }
                  signal = sig;
                }
              }
            }
          }
        }
      }
    }

    if (zone.type === "support") {
      const isHammer     = lowerWick > bodySize * 1.2 && lowerWick > totalSize * 0.4 && isBull;
      const isBullEngulf = isBull && prev.close < prev.open && last.close > prev.open && last.open < prev.close;
      const isMomentum   = isBull && prev.close > prev.open && price > zone.top;
      const isTrendPullback = trend === "UP" && prev.low <= zone.top + 5 && last.close > zone.top && isBull;
      if (isHammer || isBullEngulf || isMomentum || isTrendPullback) {
        // Counter-trend long in downtrend requires EMA confluence
        if (trend === "DOWN" && BOT.counterTrendRequiresEMA &&
            !(emaConfluence && emaConfluence.nearZone(zone))) continue;
        const pattern  = isTrendPullback ? "Trend Pullback"
          : isHammer ? "Hammer Pin Bar" : isBullEngulf ? "Bullish Engulf" : "Momentum Reclaim";
        const entryPrice = zone.top;
        const sl       = zone.bot - atr * (BOT.zoneStopBufferAtrMult ?? 0.10);
        const risk     = entryPrice - sl;
        if (risk <= 0) continue;
        if (risk > atr * stopCap) continue;
        const tp1 = entryPrice + risk * tp1R;
        if ((tp1 - entryPrice) < risk * minEntryRR) continue;
        const clearanceThreshold = getClearanceThreshold("support", tp1, entryPrice);
        const blockingRes = activeZones.filter(z => z.type === "resistance" && z.bot > entryPrice && z.bot < clearanceThreshold);
        if (blockingRes.length > 0) continue;
        const resAbove = activeZones.filter(z => z.type === "resistance" && z.bot > entryPrice).sort((a,b) => a.bot - b.bot)[0];
        if (resAbove && (resAbove.bot - entryPrice) < risk * minRR) continue;
        // Range filter: opposing zone must be far enough away
        if (!isTrending && resAbove && (resAbove.bot - entryPrice) < risk * (BOT.rangeMinOppZoneDist ?? 2.0)) continue;
        const baseConf  = isTrendPullback?80:isHammer?72:isBullEngulf?78:65;
        const emaBoost  = emaConfluence && emaConfluence.nearZone(zone) ? 8 : 0;
        const pdhlBoost = pdhlConfMod("LONG");
        const sig = _buildSignal("LONG", entryPrice, sl, risk, pattern, zone, isFlipped,
          Math.max(20, Math.min(99, baseConf + confMod + emaBoost + pdhlBoost)), resAbove ?? null, atr);
        if (sig) {
          sig.isRangeTrade    = !isTrending;
          sig.rangeContracts  = !isTrending ? (BOT.rangeContracts ?? 2) : undefined;
          sig.hasPDHLContext  = pdhlBoost !== 0;
          sig.pdhlBoost       = pdhlBoost;
        }
        signal = sig;
      }
      // ── SECONDARY ENTRY PATH: Pullback Reclaim ─────────────────────────
      // Fires when price penetrated zone then closed back above (no candle pattern required)
      // Lower confidence than primary patterns since it skips the rejection candle filter
      if (!signal && trend === "UP" && prev.low < zone.bot && last.close > zone.top) {
        const entryPrice = zone.top;
        const sl = zone.bot - atr * (BOT.zoneStopBufferAtrMult ?? 0.10);
        const risk = entryPrice - sl;
        if (risk > 0 && risk <= atr * stopCap) {
          const tp1 = entryPrice + risk * tp1R;
          if ((tp1 - entryPrice) >= risk * minEntryRR) {
            const clearanceThreshold = getClearanceThreshold("support", tp1, entryPrice);
            const blockingRes = activeZones.filter(z => z.type === "resistance" && z.bot > entryPrice && z.bot < clearanceThreshold);
            if (blockingRes.length === 0) {
              const resAbove = activeZones.filter(z => z.type === "resistance" && z.bot > entryPrice).sort((a,b) => a.bot - b.bot)[0];
              if (!resAbove || (resAbove.bot - entryPrice) >= risk * minRR) {
                if (isTrending || !resAbove || (resAbove.bot - entryPrice) >= risk * (BOT.rangeMinOppZoneDist ?? 2.0)) {
                  const baseConf = 62;
                  const emaBoost = emaConfluence && emaConfluence.nearZone(zone) ? 8 : 0;
                  const pdhlBoost = pdhlConfMod("LONG");
                  const sig = _buildSignal("LONG", entryPrice, sl, risk, "Pullback Reclaim", zone, isFlipped,
                    Math.max(20, Math.min(99, baseConf + confMod + emaBoost + pdhlBoost)), resAbove ?? null, atr);
                  if (sig) {
                    sig.isRangeTrade = !isTrending;
                    sig.rangeContracts = !isTrending ? (BOT.rangeContracts ?? 2) : undefined;
                    sig.hasPDHLContext = pdhlBoost !== 0;
                    sig.pdhlBoost = pdhlBoost;
                    sig.isPullbackReclaim = true;
                  }
                  signal = sig;
                }
              }
            }
          }
        }
      }
    }

    if (zone.type === "resistance") {
      const isStar       = upperWick > bodySize * 1.2 && upperWick > totalSize * 0.4 && isBear;
      const isBearEngulf = isBear && prev.close > prev.open && last.close < prev.open && last.open > prev.close;
      const isRejection  = isBear && prev.close < prev.open && price < zone.bot;
      const isTrendPullback = trend === "DOWN" && prev.high >= zone.bot - 5 && last.close < zone.bot && isBear;
      if (isStar || isBearEngulf || isRejection || isTrendPullback) {
        // Counter-trend short in uptrend requires EMA confluence
        if (trend === "UP" && BOT.counterTrendRequiresEMA &&
            !(emaConfluence && emaConfluence.nearZone(zone))) continue;
        const pattern  = isTrendPullback ? "Trend Pullback"
          : isStar ? "Shooting Star" : isBearEngulf ? "Bearish Engulf" : "Rejection Sweep";
        const entryPrice = zone.bot;
        const sl       = zone.top + atr * (BOT.zoneStopBufferAtrMult ?? 0.10);
        const risk     = sl - entryPrice;
        if (risk <= 0) continue;
        if (risk > atr * stopCap) continue;
        const tp1 = entryPrice - risk * tp1R;
        if ((entryPrice - tp1) < risk * minEntryRR) continue;
        const clearanceThreshold = getClearanceThreshold("resistance", tp1, entryPrice);
        const blockingSup = activeZones.filter(z => z.type === "support" && z.top < entryPrice && z.top > clearanceThreshold);
        if (blockingSup.length > 0) continue;
        const supBelow = activeZones.filter(z => z.type === "support" && z.top < entryPrice).sort((a,b) => b.top - a.top)[0];
        if (supBelow && (entryPrice - supBelow.top) < risk * minRR) continue;
        // Range filter: opposing zone must be far enough away
        if (!isTrending && supBelow && (entryPrice - supBelow.top) < risk * (BOT.rangeMinOppZoneDist ?? 2.0)) continue;
        const baseConf  = isTrendPullback?80:isStar?72:isBearEngulf?78:65;
        const emaBoost  = emaConfluence && emaConfluence.nearZone(zone) ? 8 : 0;
        const pdhlBoost = pdhlConfMod("SHORT");
        const sig = _buildSignal("SHORT", entryPrice, sl, risk, pattern, zone, isFlipped,
          Math.max(20, Math.min(99, baseConf + confMod + emaBoost + pdhlBoost)), supBelow ?? null, atr);
        if (sig) {
          sig.isRangeTrade    = !isTrending;
          sig.rangeContracts  = !isTrending ? (BOT.rangeContracts ?? 2) : undefined;
          sig.hasPDHLContext  = pdhlBoost !== 0;
          sig.pdhlBoost       = pdhlBoost;
        }
        signal = sig;
      }
      // ── SECONDARY ENTRY PATH: Pullback Reclaim (SHORT mirror) ─────────
      // Fires when price penetrated zone then closed back below (no candle pattern required)
      if (!signal && trend === "DOWN" && prev.high > zone.top && last.close < zone.bot) {
        const entryPrice = zone.bot;
        const sl = zone.top + atr * (BOT.zoneStopBufferAtrMult ?? 0.10);
        const risk = sl - entryPrice;
        if (risk > 0 && risk <= atr * stopCap) {
          const tp1 = entryPrice - risk * tp1R;
          if ((entryPrice - tp1) >= risk * minEntryRR) {
            const clearanceThreshold = getClearanceThreshold("resistance", tp1, entryPrice);
            const blockingSup = activeZones.filter(z => z.type === "support" && z.top < entryPrice && z.top > clearanceThreshold);
            if (blockingSup.length === 0) {
              const supBelow = activeZones.filter(z => z.type === "support" && z.top < entryPrice).sort((a,b) => b.top - a.top)[0];
              if (!supBelow || (entryPrice - supBelow.top) >= risk * minRR) {
                if (isTrending || !supBelow || (entryPrice - supBelow.top) >= risk * (BOT.rangeMinOppZoneDist ?? 2.0)) {
                  const baseConf = 62;
                  const emaBoost = emaConfluence && emaConfluence.nearZone(zone) ? 8 : 0;
                  const pdhlBoost = pdhlConfMod("SHORT");
                  const sig = _buildSignal("SHORT", entryPrice, sl, risk, "Pullback Reclaim", zone, isFlipped,
                    Math.max(20, Math.min(99, baseConf + confMod + emaBoost + pdhlBoost)), supBelow ?? null, atr);
                  if (sig) {
                    sig.isRangeTrade = !isTrending;
                    sig.rangeContracts = !isTrending ? (BOT.rangeContracts ?? 2) : undefined;
                    sig.hasPDHLContext = pdhlBoost !== 0;
                    sig.pdhlBoost = pdhlBoost;
                    sig.isPullbackReclaim = true;
                  }
                  signal = sig;
                }
              }
            }
          }
        }
      }
    }

    if (!signal) { console.log("[REJECT] no-pattern zone="+zone.price.toFixed(0)+" type="+zone.type); continue; }

    // Confidence gate — stricter threshold in range mode
    const confGate = !isTrending
      ? (BOT.rangeMinConfidence ?? 68)
      : (BOT.minEntryConfidence ?? 65);
    if (signal.confidence < confGate) { console.log("[REJECT] low-confidence zone="+zone.price.toFixed(0)+" conf="+signal.confidence+" gate="+confGate); continue; }

    // ── 4. Daily confluence ───────────────────────────────────────────────────
    const hasConfluence = dailyPivots.some(p =>
      p.type === signal.zone.type &&
      Math.abs(p.price - signal.zone.price) <= confluenceTol
    );
    if (!hasConfluence) { console.log("[REJECT] no-pdh-confluence zone="+zone.price.toFixed(0)); continue; }

    return signal;
  }

  // ── BULL/BEAR FLAG DETECTION (tier 1: at zone, tier 2: trend only) ────────
  const bullFlagSig = detectBullFlag(candles2M, activeZones, atr, trend);
  if (bullFlagSig) {
    const flagGate = bullFlagSig.flagTier === 2
      ? (BOT.minEntryConfidence ?? 65)
      : (!isTrending ? (BOT.rangeMinConfidence ?? 68) : (BOT.minEntryConfidence ?? 65));
    if (bullFlagSig.confidence >= flagGate) {
      if (bullFlagSig.flagTier === 2) {
        bullFlagSig.isRangeTrade = true;
        bullFlagSig.rangeContracts = BOT.rangeContracts ?? 2;
      }
      console.log("[FLAG] bull tier="+bullFlagSig.flagTier+" conf="+bullFlagSig.confidence+" entry="+bullFlagSig.entry);
      return bullFlagSig;
    }
  }

  const bearFlagSig = detectBearFlag(candles2M, activeZones, atr, trend);
  if (bearFlagSig) {
    const flagGate = bearFlagSig.flagTier === 2
      ? (BOT.minEntryConfidence ?? 65)
      : (!isTrending ? (BOT.rangeMinConfidence ?? 68) : (BOT.minEntryConfidence ?? 65));
    if (bearFlagSig.confidence >= flagGate) {
      if (bearFlagSig.flagTier === 2) {
        bearFlagSig.isRangeTrade = true;
        bearFlagSig.rangeContracts = BOT.rangeContracts ?? 2;
      }
      console.log("[FLAG] bear tier="+bearFlagSig.flagTier+" conf="+bearFlagSig.confidence+" entry="+bearFlagSig.entry);
      return bearFlagSig;
    }
  }


  // ── TREND-ONLY ENTRIES (no zone required) ──────────────────────────────────
  if (isTrending) {

    // ── Price Discovery EMA Entry ─────────────────────────────────────────────
    // Only fires when: confirmed trend AND no active zones near current price.
    // Catches pullbacks to the 20 EMA in uncharted territory with no zones.
    if (BOT.pdEMAEntryEnabled && activeZones.length === 0) {
      const ema = calcEMA(candles2M, emaPeriod);
      if (ema !== null) {
        const isBull    = last.close > last.open;
        const isBear    = last.close < last.open;
        const touchedEMA = last.low <= ema && last.high >= ema;
        const lowerWick  = Math.min(last.open, last.close) - last.low;
        const upperWick  = last.high - Math.max(last.open, last.close);
        const bodySize   = Math.abs(last.close - last.open) || 0.01;
        const totalSize  = last.high - last.low || 0.01;

        if (trend === "UP" && touchedEMA && isBull &&
            lowerWick > bodySize * 1.2 &&
            lowerWick > totalSize * 0.35 &&
            last.close > ema &&
            prev.close > ema) {
          const entryPrice = last.close;
          const sl   = +(ema - atr * 1.0).toFixed(2);
          const risk = entryPrice - sl;
          if (risk > 0 && risk <= atr * trendMaxStopMult) {
            const tp1 = +(entryPrice + risk * tp1R).toFixed(2);
            if ((tp1 - entryPrice) >= risk * minEntryRR) {
              return { type:"LONG", zone:null, entry:entryPrice, stopLoss:sl,
                risk:+risk.toFixed(2), tp1,
                tp2:+(entryPrice+risk*tp2R).toFixed(2),
                safetyStop:+(entryPrice+risk*beSafetyR).toFixed(2),
                tp2Safety:+(entryPrice+risk*tp2SafetyR).toFixed(2),
                trailAtr:+atr.toFixed(2), trailBest:null,
                pattern:"EMA Pullback (PD)", confidence:72,
                isFlipTrade:false, isTrendTrade:true, isPDEntry:true, trend };
            }
          }
        }

        if (trend === "DOWN" && touchedEMA && isBear &&
            upperWick > bodySize * 1.2 &&
            upperWick > totalSize * 0.35 &&
            last.close < ema &&
            prev.close < ema) {
          const entryPrice = last.close;
          const sl   = +(ema + atr * 1.0).toFixed(2);
          const risk = sl - entryPrice;
          if (risk > 0 && risk <= atr * trendMaxStopMult) {
            const tp1 = +(entryPrice - risk * tp1R).toFixed(2);
            if ((entryPrice - tp1) >= risk * minEntryRR) {
              return { type:"SHORT", zone:null, entry:entryPrice, stopLoss:sl,
                risk:+risk.toFixed(2), tp1,
                tp2:+(entryPrice-risk*tp2R).toFixed(2),
                safetyStop:+(entryPrice-risk*beSafetyR).toFixed(2),
                tp2Safety:+(entryPrice-risk*tp2SafetyR).toFixed(2),
                trailAtr:+atr.toFixed(2), trailBest:null,
                pattern:"EMA Pullback (PD)", confidence:72,
                isFlipTrade:false, isTrendTrade:true, isPDEntry:true, trend };
            }
          }
        }
      }
    }

    // ── Break of Structure — Two-Phase: Detect Break → Wait for Retest → Enter ─
    if (bosLosses < (BOT.bosSessionMaxLosses ?? 4)) {

      // Phase 2 first: if there's a pending break, check for retest hold
      if (pendingBOS) {
        const retest = detectBOSRetest(candles2M, pendingBOS, barIdx, atr);
        if (retest === "EXPIRED" || retest === "FAILED") {
          console.log("[BOS-REJECT] retest="+retest+" level="+pendingBOS.brokenLevel.toFixed(0));
          pendingBOS = null;
        } else if (retest && typeof retest === "object") {
          const inCaution = bosConsecWins >= (BOT.bosConsecWinsBeforeCaution ?? 4);
          let cautionOk = true;
          if (inCaution) {
            const pullback = retest.direction === "LONG"
              ? retest.brokenLevel - last.close
              : last.close - retest.brokenLevel;
            cautionOk = pullback >= atr * (BOT.bosCautionPullbackMult ?? 1.5);
          }
          if (cautionOk) {
            const isLong = retest.direction === "LONG";
            const { entryPrice, stopLoss: sl } = retest;
            const risk = Math.abs(entryPrice - sl);
            if (risk > 0 && risk <= atr * trendMaxStopMult) {
              const tp1 = isLong
                ? +(entryPrice + risk * tp1R).toFixed(2)
                : +(entryPrice - risk * tp1R).toFixed(2);
              if (Math.abs(tp1 - entryPrice) >= risk * minEntryRR) {
                return {
                  type: retest.direction, zone: null,
                  entry: entryPrice, stopLoss: +sl.toFixed(2),
                  risk: +risk.toFixed(2), tp1,
                  tp2: isLong ? +(entryPrice+risk*tp2R).toFixed(2) : +(entryPrice-risk*tp2R).toFixed(2),
                  safetyStop: isLong ? +(entryPrice+risk*beSafetyR).toFixed(2) : +(entryPrice-risk*beSafetyR).toFixed(2),
                  tp2Safety: isLong ? +(entryPrice+risk*tp2SafetyR).toFixed(2) : +(entryPrice-risk*tp2SafetyR).toFixed(2),
                  trailAtr: +atr.toFixed(2), trailBest: null,
                  pattern: retest.pattern, confidence: 82,
                  isBOSRetest: true, isBOSTrade: true,
                  isFlipTrade: false, isTrendTrade: true, trend,
                };
              }
            }
          }
        }
      }
    } // end BOS session cap
  }

  return null;
}

function _buildSignal(type, entry, sl, risk, pattern, zone, isFlipped, confidence, opposingZone, atr, opts = {}) {
  // [SIGNAL_EVAL] Unique ID linking this signal to all downstream trade events.
  const signalId = newSignalId();
  const dir = type === "LONG" ? 1 : -1;
  // Optional setupType metadata for new manual-zone detectors (M3+)
  // Recognized: "case1" (inside-zone bounce), "case2" (above-zone breakout),
  // "case3" (reclaim), "case4" (flipped-zone short). Does not affect calculation.
  const sig = {
    type, zone, entry,
    stopLoss:    +sl.toFixed(2),
    risk:        +risk.toFixed(2),
    tp1:         +(entry + dir * risk * tp1R).toFixed(2),      // 1× risk
    tp2:         +(entry + dir * risk * tp2R).toFixed(2),      // 1.5× risk
    safetyStop:  +(entry + dir * risk * beSafetyR).toFixed(2), // breakeven after TP1
    tp2Safety:   +(entry + dir * risk * tp2SafetyR).toFixed(2),// TP1 level after TP2
    trailAtr:    +atr.toFixed(2),   // ATR at entry — trail distance for runner
    trailBest:   null,              // tracks best price reached in TP3 leg
    pattern, confidence,
    isFlipTrade:  isFlipped,
    opposingZone: opposingZone ?? null,
    signalId,                       // [SIGNAL_EVAL] ML linking key
  };
  if (opts.setupType) sig.setupType = opts.setupType;
  if (opts.bufferUsed != null) sig.bufferUsed = +opts.bufferUsed.toFixed(2);

  // [SIGNAL_EVAL] SIGNAL_FIRED event. Captures zone state, side, entry/SL/risk,
  // confidence, pattern, setup type, ATR. Note: this fires BEFORE PDH/PDL
  // filter / sizing / position checks — a SIGNAL_FIRED in the log isn't
  // necessarily an executed trade.
  logEval({
    type:        "SIGNAL_FIRED",
    signalId,
    side:        type,
    entry:       +entry.toFixed(2),
    sl:          sig.stopLoss,
    risk:        sig.risk,
    tp1:         sig.tp1,
    tp2:         sig.tp2,
    pattern,
    confidence,
    isFlipped:   !!isFlipped,
    setupType:   opts.setupType || null,
    bufferUsed:  opts.bufferUsed != null ? +opts.bufferUsed.toFixed(2) : null,
    atr:         +atr.toFixed(2),
    zone: zone ? {
      id:        zone.id || null,
      top:       zone.top,
      bot:       zone.bot,
      ztype:     zone.type,
      state:     zone.state || null,
      status:    zone.status || null,
      strength:  zone.strength ?? null,
      flipBar:   zone.flipBar ?? null,
      tags:      zone.tags || []
    } : null,
    opposingZone: opposingZone ? {
      id:  opposingZone.id || null,
      top: opposingZone.top,
      bot: opposingZone.bot,
      ztype: opposingZone.type
    } : null
  });

  return sig;
}

// ─── POSITION STATE MACHINE ───────────────────────────────────────────────────
export function checkExits(position, bar) {
  if (!position) return null;

  const { type, stopLoss, safetyStop, tp1, tp2, tp2Safety,
          trailAtr, trailBest, leg, origContracts, contracts } = position;

  const isLong    = type === "LONG";
  const origCts   = origContracts ?? contracts;
  // 25% / 25% / 50% split
  const leg1Qty   = Math.max(1, Math.round(origCts * leg1Pct));
  const leg2Qty   = Math.max(1, Math.round(origCts * leg2Pct));
  const leg3Qty   = origCts - leg1Qty - leg2Qty;
  const stopLevel = leg === 0 ? stopLoss : safetyStop;

  // ── TP1 / TP2 — gated by parkedTPs flag ──────────────────────
  // When parkedTPs=true, broker handles TP fills via LMT orders; checkExits skips these branches.
  // When parkedTPs=false, falls back to bar-close MKT triggering (legacy behavior).
  if (!BOT.parkedTPs) {
    if (leg === 0 && (isLong ? bar.high >= tp1 : bar.low <= tp1))
      return { action:"TP1", qty:leg1Qty, price:tp1, newLeg:1,
               newContracts:leg2Qty+leg3Qty, newSafetyStop:safetyStop,
               reason:"TP1 (1.5R — 25%)" };

    if (leg === 1 && (isLong ? bar.high >= tp2 : bar.low <= tp2))
      return { action:"TP2", qty:leg2Qty, price:tp2, newLeg:2,
               newContracts:leg3Qty, newSafetyStop:tp2Safety ?? safetyStop,
               reason:"TP2 (2R — 25%)" };
  }

  // ── TP3 — ATR trailing runner — 50% of position ──────────────────────────
  if (leg >= 2) {
    const trail    = (trailAtr ?? 20) * trailAtrMult;
    const newBest  = trailBest === null
      ? (isLong ? bar.high : bar.low)
      : isLong ? Math.max(trailBest, bar.high) : Math.min(trailBest, bar.low);
    const trailStop = isLong ? newBest - trail : newBest + trail;
    const trailHit  = isLong ? bar.low <= trailStop : bar.high >= trailStop;
    if (trailHit)
      return { action:"TP3", qty:leg3Qty, price:+trailStop.toFixed(2),
               newContracts:0, reason:`Trail Stop (${trail.toFixed(0)}pt)`,
               newTrailBest:newBest };
    return { action:"UPDATE_TRAIL", newTrailBest:newBest };
  }

  // ── Fixed stop ────────────────────────────────────────────────────────────
  const stopHit = isLong ? bar.low <= stopLevel : bar.high >= stopLevel;
  if (stopHit) {
    const reason = leg === 0 ? "Stop Loss"
      : leg >= 2 ? "TP1 Lock Stop" : "Breakeven Stop";
    return { action:"STOP", qty:contracts, price:stopLevel,
             newContracts:0, reason };
  }

  return null;
}
