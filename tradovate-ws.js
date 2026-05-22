// ─── tradovate-ws.js ──────────────────────────────────────────────────────────
// Tradovate WebSocket client — handles framing, heartbeat, auth, reconnect.
// Used by tradovate-tws.js for both the trading socket and the market-data
// socket (two separate connections, same protocol).
//
// Tradovate WS frames are SockJS-style strings, NOT JSON. Frame types:
//   "o"          — open frame: server ready, client must send `authorize`
//   "h"          — heartbeat from server
//   "a[...]"    — data array (most responses come this way)
//   "c[...]"    — close frame with code+reason
//
// Client must send `[]` every ~2.5s as its own heartbeat or the server drops.
// Connection is dropped after ~24h regardless; caller should plan to reconnect
// daily (e.g. a cron, or on token renewal).
//
// Request format on the wire (plain text, NOT JSON):
//   <endpoint>\n<requestId>\n<queryString>\n<jsonBody>
//
// Example request:
//   order/placeorder\n42\n\n{"accountId":1234,"action":"Buy",...}
//
// The third segment (query string) is only used by a few endpoints; pass ""
// for everything we care about.

import WebSocket from "ws";
import { EventEmitter } from "events";

const HEARTBEAT_MS  = 2500;
const REQUEST_TIMEOUT_MS = 15000;

export class TradovateSocket extends EventEmitter {
  /**
   * @param {string} url        wss://demo.tradovateapi.com/v1/websocket etc.
   * @param {string} label      "TRADING" or "MARKET-DATA" — used in logs only
   */
  constructor(url, label = "WS") {
    super();
    this.url     = url;
    this.label   = label;
    this.ws      = null;
    this.authed  = false;
    this._reqId  = 1;
    this._pending = new Map();        // reqId -> { resolve, reject, timer }
    this._heartbeatTimer = null;
    this._reconnectAttempt = 0;
    this._token  = null;
    this._closedByUser = false;
  }

  /**
   * Open the socket and authorize with the given accessToken. Returns when
   * the authorize response arrives successfully. Subsequent calls to send()
   * are queued internally until auth completes.
   */
  async connect(accessToken) {
    this._token = accessToken;
    this._closedByUser = false;
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err); else resolve();
      };

      this.ws = new WebSocket(this.url);

      this.ws.on("open", () => {
        // Don't send auth yet — Tradovate requires waiting for "o" frame.
        // Heartbeat timer starts after we see "o".
      });

      this.ws.on("message", (raw) => {
        const text = raw.toString();
        if (!text || text.length === 0) return;
        const head = text[0];

        if (head === "o") {
          // Server is ready for auth. Send authorize as request id 0 — this
          // is a one-shot before we start the normal request counter at 1.
          this._send(`authorize\n0\n\n${this._token}`);
          this._startHeartbeat();
          return;
        }

        if (head === "h") return;     // server heartbeat, ignore

        if (head === "c") {
          // close frame — body looks like c[1000,"Going away"]
          console.warn(`[TVW:${this.label}] server close frame: ${text}`);
          return;
        }

        if (head !== "a") return;

        let payload;
        try { payload = JSON.parse(text.slice(1)); }
        catch (e) {
          console.warn(`[TVW:${this.label}] non-JSON 'a' frame: ${text}`);
          return;
        }

        if (!Array.isArray(payload)) return;
        for (const msg of payload) this._handleMessage(msg, settle);
      });

      this.ws.on("error", (err) => {
        console.error(`[TVW:${this.label}] socket error: ${err.message}`);
        settle(err);
      });

      this.ws.on("close", (code, reasonBuf) => {
        const reason = reasonBuf?.toString?.() || "";
        this.authed = false;
        this._stopHeartbeat();
        this._rejectAllPending(new Error(`socket closed (${code})`));
        this.emit("close", { code, reason });
        if (!this._closedByUser) {
          this._scheduleReconnect();
        }
      });

      // Auth timeout
      setTimeout(() => {
        if (!this.authed) settle(new Error(`[TVW:${this.label}] auth timeout`));
      }, 10000);
    });
  }

  /**
   * Inspect a single decoded message. Auth response is special-cased; everything
   * else is either a reply to a tracked request (matched by `i`) or an event
   * (`e` field set, e.g. "chart"). Events are re-emitted as named events.
   */
  _handleMessage(msg, authSettle) {
    // Event message — { e: "chart", d: {...} } or { e: "props", d: {...} } etc.
    if (msg.e) {
      this.emit("event", msg);
      this.emit(`event:${msg.e}`, msg.d);
      return;
    }

    const id = msg.i;
    if (id === undefined || id === null) return;

    // Auth response — id 0 always means our authorize call.
    if (id === 0) {
      if (msg.s === 200) {
        this.authed = true;
        if (authSettle) authSettle();
      } else {
        const err = new Error(`[TVW:${this.label}] auth failed: status=${msg.s}`);
        if (authSettle) authSettle(err);
      }
      return;
    }

    // Match to pending request
    const pending = this._pending.get(id);
    if (!pending) return;       // stale or unknown — ignore
    this._pending.delete(id);
    clearTimeout(pending.timer);
    // status 200 = ok; anything else is an error. Body is in msg.d.
    if (msg.s !== undefined && msg.s !== 200) {
      pending.reject(new Error(`[TVW:${this.label}] request failed: status=${msg.s} body=${JSON.stringify(msg.d)}`));
    } else {
      pending.resolve(msg.d);
    }
  }

  /**
   * Send a Tradovate request and await its reply. Returns the `d` (data)
   * field of the response. `query` is rarely needed; pass "" by default.
   */
  async request(endpoint, body = null, query = "") {
    if (!this.authed) throw new Error(`[TVW:${this.label}] not authed`);
    const id = this._reqId++;
    const bodyStr = body === null ? "" : JSON.stringify(body);
    const wire = `${endpoint}\n${id}\n${query}\n${bodyStr}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`[TVW:${this.label}] request timeout: ${endpoint}`));
      }, REQUEST_TIMEOUT_MS);
      this._pending.set(id, { resolve, reject, timer });
      try { this._send(wire); }
      catch (e) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(e);
      }
    });
  }

  /** Low-level send; doesn't wait for response. Used for auth + heartbeats. */
  _send(text) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`[TVW:${this.label}] socket not open`);
    }
    this.ws.send(text);
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(() => {
      try { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send("[]"); }
      catch (_) { /* ignore — close handler will fire */ }
    }, HEARTBEAT_MS);
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _rejectAllPending(err) {
    for (const [id, p] of this._pending) {
      clearTimeout(p.timer);
      try { p.reject(err); } catch (_) {}
    }
    this._pending.clear();
  }

  _scheduleReconnect() {
    // Exponential backoff capped at 60s. Caller (tradovate-tws.js) is expected
    // to refresh the token if needed before retrying — we just emit "reconnect"
    // and let the higher layer drive it.
    this._reconnectAttempt++;
    const wait = Math.min(60000, 1000 * Math.pow(2, this._reconnectAttempt));
    console.warn(`[TVW:${this.label}] reconnect in ${wait}ms (attempt ${this._reconnectAttempt})`);
    setTimeout(() => {
      this.emit("reconnect-needed");
    }, wait);
  }

  /** Close the socket cleanly. Call before process exit. */
  close() {
    this._closedByUser = true;
    this._stopHeartbeat();
    this._rejectAllPending(new Error("closed by user"));
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
    this.authed = false;
  }
}
