// Standalone Tradovate auth debug script.
import dotenv from "dotenv";
dotenv.config();

const ENV = process.env.TRADOVATE_ENV || "demo";
const REST = ENV === "live"
  ? "https://live.tradovateapi.com/v1"
  : "https://demo.tradovateapi.com/v1";

const body = {
  name:       process.env.TRADOVATE_USERNAME,
  password:   process.env.TRADOVATE_PASSWORD,
  appId:      process.env.TRADOVATE_APP_ID,
  appVersion: process.env.TRADOVATE_APP_VER,
  cid:        Number(process.env.TRADOVATE_CID),
  sec:        process.env.TRADOVATE_SEC,
  deviceId:   process.env.TRADOVATE_DEVICE_ID,
};

console.log("=== Tradovate Auth Debug ===");
console.log("Env:", ENV);
console.log("Host:", REST);
console.log("Username present:", !!body.name, "len=" + (body.name?.length || 0));
console.log("Password present:", !!body.password, "len=" + (body.password?.length || 0));
console.log("AppId:", body.appId);
console.log("AppVersion:", body.appVersion);
console.log("CID:", body.cid, "(type:", typeof body.cid, ")");
console.log("Sec present:", !!body.sec, "len=" + (body.sec?.length || 0));
console.log("DeviceId:", body.deviceId);
console.log("");

console.log("POST", REST + "/auth/accesstokenrequest");
const res = await fetch(REST + "/auth/accesstokenrequest", {
  method:  "POST",
  headers: { "Content-Type": "application/json", "Accept": "application/json" },
  body:    JSON.stringify(body),
});
console.log("HTTP", res.status, res.statusText);
const text = await res.text();
console.log("Raw response body:");
console.log(text);

try {
  const j = JSON.parse(text);
  console.log("");
  console.log("=== Parsed fields ===");
  for (const k of Object.keys(j)) {
    const v = j[k];
    if (k === "accessToken" || k === "mdAccessToken") {
      console.log(k + ":", v ? `(present, len=${v.length})` : "(missing)");
    } else {
      console.log(k + ":", v);
    }
  }
} catch (e) {
  console.log("(could not parse JSON:", e.message + ")");
}