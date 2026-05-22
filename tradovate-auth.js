// ─── tradovate-auth.js ────────────────────────────────────────────────────────
// Tradovate REST authentication and token lifecycle.
//
// Tradovate's auth model:
//   POST /auth/accesstokenrequest    — initial login, returns accessToken + mdAccessToken
//   POST /auth/renewaccesstoken      — refresh before 80min expiry
//
// Tokens live ~80 minutes. We refresh at 50 minutes to be safe.
//
// Required env vars (or .env):
//   TRADOVATE_USERNAME, TRADOVATE_PASSWORD
//   TRADOVATE_APP_ID    e.g. "MyBot"
//   TRADOVATE_APP_VER   e.g. "1.0"
//   TRADOVATE_CID       client id (numeric, from Tradovate dashboard)
//   TRADOVATE_SEC       app secret
//   TRADOVATE_DEVICE_ID stable UUID per bot install
//   TRADOVATE_ENV       "demo" or "live" (default: "demo")
//
// Note: Demo and live use different REST AND WebSocket hosts. The two
// environments have separate accounts; you cannot use demo creds against live.

import dotenv from "dotenv";
dotenv.config();

const ENV = process.env.TRADOVATE_ENV || "demo";

export const TRADOVATE_HOSTS = {
  demo: {
    rest:       "https://demo.tradovateapi.com/v1",
    tradingWs:  "wss://demo.tradovateapi.com/v1/websocket",
    marketWs:   "wss://md-demo.tradovateapi.com/v1/websocket",
  },
  live: {
    rest:       "https://live.tradovateapi.com/v1",
    tradingWs:  "wss://live.tradovateapi.com/v1/websocket",
    marketWs:   "wss://md.tradovateapi.com/v1/websocket",
  },
}[ENV];

if (!TRADOVATE_HOSTS) {
  throw new Error(`Invalid TRADOVATE_ENV: ${ENV} (expected "demo" or "live")`);
}

let _accessToken    = null;
let _mdAccessToken  = null;
let _expirationTime = null;          // epoch ms
let _userId         = null;
let _userStatus     = null;
let _refreshTimer   = null;
const _refreshCallbacks = [];

export function getAccessToken()       { return _accessToken; }
export function getMdAccessToken()     { return _mdAccessToken; }
export function getUserId()            { return _userId; }
export function getUserStatus()        { return _userStatus; }
export function isTokenValid()         {
  return _accessToken && _expirationTime && Date.now() < _expirationTime - 60_000;
}

/**
 * Initial login. Reads creds from env. Returns the full response object for
 * inspection (account list, etc). Schedules automatic refresh.
 */
export async function login() {
  const body = {
    name:       process.env.TRADOVATE_USERNAME,
    password:   process.env.TRADOVATE_PASSWORD,
    appId:      process.env.TRADOVATE_APP_ID,
    appVersion: process.env.TRADOVATE_APP_VER,
    cid:        Number(process.env.TRADOVATE_CID),
    sec:        process.env.TRADOVATE_SEC,
    deviceId:   process.env.TRADOVATE_DEVICE_ID,
  };
  for (const k of ["name","password","appId","appVersion","cid","sec","deviceId"]) {
    if (body[k] === undefined || body[k] === "" || (k === "cid" && Number.isNaN(body[k]))) {
      throw new Error(`Tradovate auth: missing env var for ${k}`);
    }
  }

  const url = `${TRADOVATE_HOSTS.rest}/auth/accesstokenrequest`;
  const res = await fetch(url, {
    method:  "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body:    JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Tradovate auth HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  // Common error shape: { errorText: "..." } with HTTP 200. Detect and throw.
  if (data.errorText) throw new Error(`Tradovate auth error: ${data.errorText}`);
  // Pending captcha / 2FA: { 'p-ticket': ..., 'p-time': ..., ... } — surface as error
  if (data["p-ticket"]) {
    throw new Error(`Tradovate auth requires p-ticket retry (captcha/2fa) — handle out of band`);
  }

  _accessToken    = data.accessToken;
  _mdAccessToken  = data.mdAccessToken;
  _userId         = data.userId;
  _userStatus     = data.userStatus;
  _expirationTime = new Date(data.expirationTime).getTime();
  _scheduleRefresh();
  return data;
}

/**
 * Refresh both tokens without re-entering credentials. The Tradovate API
 * specifies that the renew endpoint requires the existing accessToken in the
 * Authorization header.
 */
export async function refresh() {
  if (!_accessToken) throw new Error("Tradovate auth: refresh() called before login()");
  const url = `${TRADOVATE_HOSTS.rest}/auth/renewaccesstoken`;
  const res = await fetch(url, {
    method:  "GET",
    headers: { "Authorization": `Bearer ${_accessToken}`, "Accept": "application/json" },
  });
  if (!res.ok) {
    // 401 means the token already expired — fall back to full login.
    if (res.status === 401) {
      console.warn("[TVAUTH] renew rejected (401) — falling back to full login");
      return login();
    }
    throw new Error(`Tradovate renew HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  if (data.errorText) throw new Error(`Tradovate renew error: ${data.errorText}`);

  _accessToken    = data.accessToken;
  _mdAccessToken  = data.mdAccessToken;
  _expirationTime = new Date(data.expirationTime).getTime();
  _scheduleRefresh();
  for (const cb of _refreshCallbacks) {
    try { cb(_accessToken, _mdAccessToken); }
    catch (e) { console.error(`[TVAUTH] refresh callback error: ${e.message}`); }
  }
  return data;
}

/**
 * Register a callback that fires whenever the token is refreshed. Used by the
 * WebSocket layer to re-authenticate sockets that may have expired mid-session.
 * Note: Tradovate WS connections do NOT silently inherit a new token — sockets
 * authed with an old token start returning 401 once it expires. The cleanest
 * fix is to drop and reauth the socket on each refresh.
 */
export function onTokenRefresh(cb) { _refreshCallbacks.push(cb); }

function _scheduleRefresh() {
  if (_refreshTimer) clearTimeout(_refreshTimer);
  // Refresh 10 minutes before expiry. Tokens are ~80min; this gives a 70min
  // refresh cadence and a 10min buffer if the call is slow.
  const msUntilRefresh = Math.max(60_000, _expirationTime - Date.now() - 10 * 60 * 1000);
  _refreshTimer = setTimeout(() => {
    refresh().catch(err => {
      console.error(`[TVAUTH] auto-refresh failed: ${err.message} — retrying in 30s`);
      _refreshTimer = setTimeout(() => refresh().catch(e =>
        console.error(`[TVAUTH] retry failed: ${e.message}`)), 30_000);
    });
  }, msUntilRefresh);
}

/** REST GET helper that includes the Bearer token. */
export async function restGet(path) {
  const url = `${TRADOVATE_HOSTS.rest}${path}`;
  const res = await fetch(url, {
    headers: { "Authorization": `Bearer ${_accessToken}`, "Accept": "application/json" },
  });
  if (!res.ok) throw new Error(`Tradovate GET ${path} HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

/** REST POST helper that includes the Bearer token. */
export async function restPost(path, body) {
  const url = `${TRADOVATE_HOSTS.rest}${path}`;
  const res = await fetch(url, {
    method:  "POST",
    headers: {
      "Content-Type":  "application/json",
      "Authorization": `Bearer ${_accessToken}`,
      "Accept":        "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Tradovate POST ${path} HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}
