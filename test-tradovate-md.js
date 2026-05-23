// ─── test-tradovate-md.js ───────────────────────────────────────────────────
// STANDALONE PROBE. Touches no bot files. Answers one question:
//   Does my current Tradovate entitlement return chart bars via md/getChart?
//
// It logs in (your existing tradovate-auth.js), opens the MARKET-DATA socket
// (your existing tradovate-ws.js), authes with the md token, fires ONE
// md/getChart for MNQ asking for a few recent MinuteBars, and prints either:
//   - the bars  (=> entitlement OK; also shows the exact bar shape), or
//   - an explicit error/rejection (=> entitlement or request problem), or
//   - silence until timeout (=> ack received but no chart data; ambiguous —
//     usually a missing entitlement OR a sync step. Reported distinctly.)
//
// Run:  node test-tradovate-md.js
// Env:  uses your .env (TRADOVATE_ENV picks demo vs live md host).

import { login, getMdAccessToken, getAccessToken, TRADOVATE_HOSTS } from "./tradovate-auth.js";
import { TradovateSocket } from "./tradovate-ws.js";

const SYMBOL = process.env.PROBE_SYMBOL || "MNQM6";
const WAIT_FOR_BARS_MS = 12000;

function log(...a) { console.log("[PROBE]", ...a); }

async function main() {
  log(`env=${process.env.TRADOVATE_ENV || "demo"}  marketWs=${TRADOVATE_HOSTS.marketWs}`);

  // 1) REST login — populates both accessToken and mdAccessToken.
  log("logging in via tradovate-auth.login() ...");
  const auth = await login();
  log(`login ok. userId=${auth.userId} userStatus=${auth.userStatus}`);

  const mdToken = getMdAccessToken();
  const tradeToken = getAccessToken();
  log(`mdAccessToken present? ${mdToken ? "YES" : "NO"}   (length=${mdToken ? mdToken.length : 0})`);
  if (!mdToken) {
    log("!! No mdAccessToken returned by login. That itself suggests the account");
    log("!! has no market-data entitlement on the API. Will try the trading token");
    log("!! as a fallback so we still learn what the MD socket says.");
  }

  // 2) Open the MARKET-DATA socket and auth with the md token (fallback: trade token).
  const sock = new TradovateSocket(TRADOVATE_HOSTS.marketWs, "MARKET-DATA");

  let gotChart = false;
  let chartFrames = 0;

  // md/getChart bars arrive asynchronously as {e:"chart"} frames, re-emitted
  // by your socket as "event:chart". The request() reply is just an ack.
  sock.on("event:chart", (d) => {
    chartFrames++;
    if (!gotChart) {
      gotChart = true;
      log("✅ RECEIVED CHART DATA — entitlement looks ACTIVE.");
    }
    // Print the raw shape of the first frame so we can map it later to
    // {time,open,high,low,close,volume,date}.
    if (chartFrames <= 2) {
      log(`chart frame #${chartFrames} raw:`, JSON.stringify(d).slice(0, 800));
    }
  });

  log("connecting market-data socket ...");
  await sock.connect(mdToken || tradeToken);
  log("md socket authed.");

  // 3) Fire ONE md/getChart. Body mirrors the documented shape: a few recent
  // 1-minute bars for the front-month MNQ (continuous '@' symbol form).
  const body = {
    symbol: SYMBOL,
    chartDescription: {
      underlyingType: "MinuteBar",
      elementSize: 1,
      elementSizeUnit: "UnderlyingUnits",
      withHistogram: false,
    },
    timeRange: {
      asMuchAsElements: 5,
    },
  };
  log("sending md/getChart:", JSON.stringify(body));

  let ack;
  try {
    ack = await sock.request("md/getChart", body);
    log("md/getChart ACK (request reply):", JSON.stringify(ack));
  } catch (e) {
    log("❌ md/getChart REQUEST REJECTED:", e.message);
    log("   => This is an explicit failure (often entitlement or symbol). See status/body above.");
    sock.close();
    process.exit(1);
  }

  // 4) Wait for chart frames (or timeout) to disambiguate silence from data.
  log(`ack received; waiting up to ${WAIT_FOR_BARS_MS / 1000}s for chart frames ...`);
  await new Promise((r) => setTimeout(r, WAIT_FOR_BARS_MS));

  if (gotChart) {
    log(`DONE: entitlement ACTIVE. ${chartFrames} chart frame(s) received.`);
    sock.close();
    process.exit(0);
  } else {
    log("⚠️  AMBIGUOUS: md/getChart was ACKed but NO chart data arrived in time.");
    log("   Two likely causes, and they mean very different things:");
    log("     (a) No market-data entitlement on this account/API  -> the costly case");
    log("     (b) A missing sync/marketDataType step, or market closed / wrong symbol");
    log("   The ack body above and the env (demo vs live) are the clues. Demo accounts");
    log("   in particular often need an MD subscription enabled explicitly.");
    sock.close();
    process.exit(2);
  }
}

main().catch((e) => {
  console.error("[PROBE] fatal:", e.message);
  process.exit(1);
});
