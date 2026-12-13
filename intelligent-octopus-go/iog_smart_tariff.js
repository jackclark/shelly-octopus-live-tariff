// IOG smart tariff updater v3 (light). Set the values below. Keep your key and account out of any public copy.
let CONFIG = {
// Shelly Cloud > Live Tariff URL
tariffUrl: "PASTE_YOUR_SHELLY_TARIFF_URL_HERE",
// Octopus account > API access
apiKey: "PASTE_YOUR_OCTOPUS_API_KEY_HERE",
account: "A-XXXXXXXX",
// Your tariff's public Octopus rates URL, ending in "/". Format:
// https://api.octopus.energy/v1/products/PRODUCT_CODE/electricity-tariffs/TARIFF_CODE/
// Find your tariff code (e.g. E-1R-<product>-<region letter>) on your Octopus account or bill,
// or list them at https://api.octopus.energy/v1/products/PRODUCT_CODE/
base: "PASTE_YOUR_OCTOPUS_TARIFF_URL_HERE",
};
let lastRun = 0, lastPence = -1, lastPost = 0, chargedBlk = -1;
let tok = "", tokTs = 0, rates = {}, busy = 0;
let evtTimer = 0, evtDue = 0, charging = false, highCount = 0;
function nowS() { return Math.floor(Date.now() / 1000); }
function noteCharging(w) {
if (w >= 200) chargedBlk = Math.floor(Date.now() / 1800000);
}
function scheduleCheck(sec) {
let due = nowS() + sec;
if (evtTimer && evtDue <= due) return;
if (evtTimer) Timer.clear(evtTimer);
evtDue = due;
evtTimer = Timer.set(sec * 1000, false, function () {
evtTimer = 0;
evtDue = 0;
updateTariff();
});
}
function dig2(s, i) { return JSON.parse(s.slice(i, i + 1)) * 10 + JSON.parse(s.slice(i + 1, i + 2)); }
function dayNum(y, m, d) {
let yy = m <= 2 ? y - 1 : y;
let era = Math.floor(yy / 400);
let yoe = yy - era * 400;
let doy = Math.floor((153 * (m > 2 ? m - 3 : m + 9) + 2) / 5) + d - 1;
return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
}
function parseTime(s) {
if (!s || s.length < 19) return -1;
let t = dayNum(dig2(s, 0) * 100 + dig2(s, 2), dig2(s, 5), dig2(s, 8)) * 86400 + dig2(s, 11) * 3600 + dig2(s, 14) * 60 + dig2(s, 17);
let tail = s.slice(19), sign = 1, p = tail.indexOf("+");
if (p < 0) { p = tail.indexOf("-"); sign = -1; }
if (p >= 0 && tail.length >= p + 6) t -= sign * (dig2(tail, p + 1) * 3600 + dig2(tail, p + 4) * 60);
return t;
}
function isNight() {
let s = Shelly.getComponentStatus("sys");
let t = s ? s.time : null;
if (!t || t.length < 5) return false;
let m = dig2(t, 0) * 60 + dig2(t, 3);
return m >= 1410 || m < 330;
}
function gql(query, vars, auth, cb) {
let h = { "Content-Type": "application/json" };
if (auth) h["Authorization"] = auth;
Shelly.call("HTTP.Request", { method: "POST", url: "https://api.octopus.energy/v1/graphql/", headers: h, body: JSON.stringify({ query: query, variables: vars }), timeout: 15 }, function (res, err) {
if (err || !res || res.code !== 200) { cb(null, "HTTP " + (res ? res.code : "none") + " " + (res && res.body ? res.body.slice(0, 150) : "")); return; }
let d;
try { d = JSON.parse(res.body); } catch (e) { cb(null, "bad JSON"); return; }
if (d.errors) { cb(null, "GraphQL error"); return; }
cb(d, null);
});
}
function getToken(cb) {
let now = nowS();
if (tok && now - tokTs < 3000) { let t0 = tok; Timer.set(1, false, function () { cb(t0, null); }); return; }
gql("mutation($k:String!){obtainKrakenToken(input:{APIKey:$k}){token}}", { k: CONFIG.apiKey }, null, function (d, e) {
if (e) { cb(null, e); return; }
let t = d.data && d.data.obtainKrakenToken ? d.data.obtainKrakenToken.token : null;
if (t) { tok = t; tokTs = now; }
cb(t, t ? null : "no token");
});
}
function checkDispatch(nowSec, cb, again) {
getToken(function (token, e) {
if (!token) { print("Dispatch skipped (auth): " + e); cb(false); return; }
gql("query($a:String!){plannedDispatches(accountNumber:$a){start end delta meta{source location}}}", { a: CONFIG.account }, token, function (d, e2) {
if (e2) {
tok = "";
if (!again) { checkDispatch(nowSec, cb, true); return; }
print("Dispatch skipped (query): " + e2);
cb(false);
return;
}
let list = d.data && d.data.plannedDispatches ? d.data.plannedDispatches : [];
d = null;
let found = false;
for (let i = 0; i < list.length; i++) {
let x = list[i];
if (!x.meta || x.meta.source !== "bump-charge") {
let st = parseTime(x.start), en = parseTime(x.end);
if (st >= 0 && en >= 0 && st <= nowSec && nowSec < en) found = true;
}
}
cb(found);
});
});
}
function postPrice(p, label) {
let now = nowS();
if (p === lastPence && now - lastPost < 1500) { busy = 0; return; }
print("IOG " + label + ": " + p.toFixed(2) + "p -> posting");
Shelly.call("HTTP.POST", { url: CONFIG.tariffUrl, content_type: "application/x-www-form-urlencoded", body: "price=" + (p / 100), timeout: 10 }, function (r, e) {
busy = 0;
if (e || !r || r.code !== 200) {
print("ERROR posting to Shelly Cloud");
scheduleCheck(180);
return;
}
let changed = p !== lastPence;
lastPence = p;
lastPost = now;
if (changed) Shelly.call("KVS.Set", { key: "iogLast", value: JSON.stringify([p, now]) });
print("IOG tariff updated OK");
});
}
function fetchRate(night, label) {
let ep = night ? "night-unit-rates" : "day-unit-rates";
let c = rates[ep], now = nowS();
if (c && now - c.t < 21600) { postPrice(c.v, label); return; }
Shelly.call("HTTP.GET", { url: CONFIG.base + ep + "/?page_size=1", timeout: 10 }, function (res, err) {
if (err || !res || res.code !== 200) {
print("ERROR fetching Octopus rate");
if (c) postPrice(c.v, label); else busy = 0;
return;
}
let v = null;
try { v = JSON.parse(res.body).results[0].value_inc_vat; } catch (e) {}
if (typeof v !== "number") { print("ERROR no rate data"); if (c) postPrice(c.v, label); else busy = 0; return; }
rates[ep] = { v: v, t: now };
postPrice(v, label);
});
}
function updateTariff() {
let now = nowS();
if (busy && now - busy < 60) { scheduleCheck(30); return; }
busy = now;
lastRun = now;
let pst = Shelly.getComponentStatus("switch:0");
if (pst && typeof pst.apower === "number") noteCharging(pst.apower);
if (isNight()) { fetchRate(true, "night window"); return; }
checkDispatch(now, function (inD) {
if (inD && chargedBlk !== Math.floor(now / 1800)) {
print("Planned slot but no charging yet this half-hour");
inD = false;
scheduleCheck(300);
}
if (inD) {
fetchRate(true, "smart-charge slot");
scheduleCheck(300);
} else {
fetchRate(false, "day");
}
});
}
function scheduleNext() {
let now = nowS();
Timer.set(((Math.floor(now / 1800) + 1) * 1800 - now) * 1000, false, function () {
updateTariff();
scheduleNext();
});
}
function onChargerPower(w) {
noteCharging(w);
if (w >= 500) {
highCount++;
if (!charging && highCount >= 3) {
charging = true;
print("Charger drawing " + Math.round(w) + "W - checking rate");
if (nowS() - lastRun >= 90) Timer.set(500, false, updateTariff);
scheduleCheck(120);
}
} else {
highCount = 0;
if (w < 100 && charging) {
charging = false;
print("Charger stopped - re-checking rate shortly");
scheduleCheck(60);
}
}
}
Shelly.addStatusHandler(function (ev) {
if (ev.component !== "switch:0" || !ev.delta) return;
let w = ev.delta.apower;
if (typeof w === "number") onChargerPower(w);
});
Shelly.call("KVS.Get", { key: "iogLast" }, function (r, e) {
if (!e && r && r.value) {
try { let a = JSON.parse(r.value); lastPence = a[0]; lastPost = a[1]; } catch (x) {}
}
updateTariff();
scheduleNext();
print("IOG updater v3 started");
});
