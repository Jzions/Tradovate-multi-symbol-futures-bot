// tradovate-debug-symbols.mjs
//
// Diagnostic: connects to Tradovate market-data WebSocket and tries
// md/getChart with several different symbol-format variants for MNQ/MES/MYM.
// Tells us whether the bot's "UnknownSymbol" errors are because:
//   (a) the symbol-string format is wrong (some variants succeed)  → fixable in code
//   (b) market data subscription is missing (every variant fails)  → fixable on Tradovate
//
// Usage (in the bot folder, after .env is configured):
//   node tradovate-debug-symbols.mjs

import dotenv from "dotenv";
import WebSocket from "ws";
dotenv.config();

const ENV = process.env.TRADOVATE_ENV || "demo";
const REST = ENV === "live"
  ? "https://live.tradovateapi.com/v1"
  : "https://demo.tradovateapi.com/v1";
const WS_URL = ENV === "live"
  ? "wss://md.tradovateapi.com/v1/websocket"
  : "wss://md-demo.tradovateapi.com/v1/websocket";

// ── Step 1: log in to get tokens ────────────────────────────────────────────
console.log("=== Tradovate Symbol Probe ===\n");
console.log("Env:", ENV);
console.log("Market data WS:", WS_URL);
console.log("");
console.log("[1/3] Logging in...");

const loginBody = {
  name:       process.env.TRADOVATE_USERNAME,
  password:   process.env.TRADOVATE_PASSWORD,
  appId:      process.env.TRADOVATE_APP_ID,
  appVersion: process.env.TRADOVATE_APP_VER,
  cid:        Number(process.env.TRADOVATE_CID),
  sec:        process.env.TRADOVATE_SEC,
  deviceId:   process.env.TRADOVATE_DEVICE_ID,
};

const loginRes = await fetch(REST + "/auth/accesstokenrequest", {
  method: "POST",
  headers: { "Content-Type": "application/json", "Accept": "application/json" },
  body:   JSON.stringify(loginBody),
});
const loginData = await loginRes.json();
if (!loginData.mdAccessToken) {
  console.error("Login failed — no mdAccessToken");
  console.error(JSON.stringify(loginData, null, 2));
  process.exit(1);
}
console.log("  ✓ Logged in as", loginData.name, "userId", loginData.userId);
console.log("  hasMarketData:", loginData.hasMarketData);
console.log("  hasSimPlus:   ", loginData.hasSimPlus);
console.log("  hasLive:      ", loginData.hasLive);
console.log("  hasFunded:    ", loginData.hasFunded);
console.log("");

// ── Step 2: open market-data WebSocket and authorize ────────────────────────
console.log("[2/3] Connecting to market-data WebSocket...");
const ws = new WebSocket(WS_URL);
const pending = new Map();
let nextReqId = 1;
let authed = false;
const events = [];

ws.on("message", (raw) => {
  const text = raw.toString();
  if (!text || text.length === 0) return;
  const head = text[0];
  if (head === "h") return;
  if (head === "o") {
    ws.send(`authorize\n0\n\n${loginData.mdAccessToken}`);
    setInterval(() => { try { ws.send("[]"); } catch (_) {} }, 2500);
    return;
  }
  if (head !== "a") return;
  let payload;
  try { payload = JSON.parse(text.slice(1)); } catch (_) { return; }
  for (const msg of payload) {
    if (msg.e === "chart") events.push(msg.d);
    if (msg.i === 0 && msg.s === 200) { authed = true; }
    if (msg.i !== undefined && pending.has(msg.i)) {
      const p = pending.get(msg.i);
      pending.delete(msg.i);
      p(msg);
    }
  }
});

function wsRequest(endpoint, body) {
  const id = nextReqId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    ws.send(`${endpoint}\n${id}\n\n${JSON.stringify(body)}`);
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); resolve({ timeout: true }); }
    }, 5000);
  });
}

await new Promise(r => ws.on("open", r));
await new Promise(r => {
  const check = setInterval(() => {
    if (authed) { clearInterval(check); r(); }
  }, 100);
  setTimeout(() => { clearInterval(check); r(); }, 8000);
});

if (!authed) {
  console.error("  ✗ WebSocket auth failed");
  process.exit(1);
}
console.log("  ✓ Authorized\n");

// ── Step 3: probe symbol formats ────────────────────────────────────────────
console.log("[3/3] Probing symbol formats...\n");

// Tradovate uses single-letter month codes:
//   F=Jan G=Feb H=Mar J=Apr K=May M=Jun N=Jul Q=Aug U=Sep V=Oct X=Nov Z=Dec
// June 2026 = M6 (or M26 in some formats). September 2026 = U6.
//
// Test matrix: for each instrument, try several common symbol-string formats.
const symbols = [
  // MNQ — Micro Nasdaq
  { product: "MNQ", variants: ["MNQM6", "MNQM26", "@MNQ", "MNQ", "/MNQ", "MNQ6", "MNQ.M6"] },
  // MES — Micro S&P
  { product: "MES", variants: ["MESM6", "MESM26", "@MES", "MES", "/MES", "MES6", "MES.M6"] },
  // MYM — Micro Dow
  { product: "MYM", variants: ["MYMM6", "MYMM26", "@MYM", "MYM", "/MYM", "MYM6", "MYM.M6"] },
];

const results = [];
for (const { product, variants } of symbols) {
  console.log(`── ${product} ──`);
  for (const sym of variants) {
    const reply = await wsRequest("md/getChart", {
      symbol: sym,
      chartDescription: {
        underlyingType:  "MinuteBar",
        elementSize:     2,
        elementSizeUnit: "UnderlyingUnits",
        withHistogram:   false,
      },
      timeRange: { asMuchAsElements: 1 },
    });
    let status, info;
    if (reply.timeout) {
      status = "TIMEOUT";
      info = "no reply in 5s";
    } else if (reply.d?.errorText) {
      status = "ERROR";
      info = `${reply.d.errorCode}: ${reply.d.errorText}`;
    } else if (reply.d?.realtimeId || reply.d?.historicalId) {
      status = "✓ SUCCESS";
      info = `realtimeId=${reply.d.realtimeId} mode=${reply.d.mode}`;
    } else {
      status = "?";
      info = JSON.stringify(reply.d).slice(0, 100);
    }
    const pad = sym.padEnd(10);
    console.log(`  ${pad}  ${status}  ${info}`);
    results.push({ product, sym, status, info });
    // Brief delay between requests to avoid rate limits
    await new Promise(r => setTimeout(r, 200));
  }
  console.log("");
}

// ── Summary ────────────────────────────────────────────────────────────────
console.log("=== SUMMARY ===");
const successes = results.filter(r => r.status.includes("SUCCESS"));
if (successes.length > 0) {
  console.log("");
  console.log(`✓ ${successes.length} symbol format(s) succeeded:`);
  for (const s of successes) console.log(`  ${s.product}: ${s.sym}`);
  console.log("");
  console.log("DIAGNOSIS: Symbol-string format issue. The bot's shim needs to use");
  console.log("           the format that succeeded above instead of what it currently sends.");
} else {
  console.log("");
  console.log("✗ Zero symbol formats succeeded. Every variant returned an error.");
  console.log("");
  console.log("DIAGNOSIS: This is a market-data entitlement issue, NOT a code issue.");
  console.log("           Tradovate is rejecting every variant of every product because");
  console.log("           the account doesn't have real-time API access to CME/CBOT data.");
  console.log("");
  console.log("           Common causes:");
  console.log("           - CME Bundle Level 1 'Top of Book' shows Active in the GUI but");
  console.log("             takes hours-to-days to propagate to API entitlements");
  console.log("           - Need to log out / log back in on the Tradovate web app to");
  console.log("             refresh the entitlement cache");
  console.log("           - Some Tradovate plans require a SEPARATE 'API Access Plus' or");
  console.log("             'SimPlus' subscription to grant API data access (even when");
  console.log("             the GUI subscription is active)");
  console.log("");
  console.log("           Recommended: contact Tradovate support with the exact error:");
  console.log("           \"All md/getChart requests on the demo WebSocket return");
  console.log("            'UnknownSymbol' / 'Symbol is inaccessible' for MNQ, MES, MYM");
  console.log("            despite having CME Bundle Level 1 - Top of Book Active.\"");
}

ws.close();
process.exit(0);
