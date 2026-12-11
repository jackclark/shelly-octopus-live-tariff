// IOG smart tariff updater v2 (lean). Set apiKey + accountNumber below.
let CONFIG = {
shellyTariffUrl: "https://shelly-XX-eu.shelly.cloud/v2/users/pp-ltu/PASTE_YOUR_LIVE_TARIFF_TOKEN_HERE",
baseUrl: "https://api.octopus.energy/v1/products/IOG-SMB-VAR-26-11-04/electricity-tariffs/E-1R-IOG-SMB-VAR-26-11-04-A/",
graphqlUrl: "https://api.octopus.energy/v1/graphql/",
apiKey: "PASTE_YOUR_OCTOPUS_API_KEY_HERE",
accountNumber: "A-XXXXXXXX",
nightStartMin: 23 * 60 + 30,
nightEndMin: 5 * 60 + 30,
debug: false,
powerComponent: "switch:0",
powerField: "apower",
startWatts: 500,
stopWatts: 100,
confirmReadings: 3,
minGapSec: 90,
followUpSec: 120,
stopCheckSec: 60,
slotRecheckSec: 300,
requireCharging: true,
blockWatts: 200,
authPrefix: "",
tokenTtlSec: 3000,
rateTtlSec: 21600,
retrySec: 180,
};
let lastRun = 0;
let lastPence = -1;
let lastPostSec = 0;
let chargedBlk = -1;
let tok = "";
let tokTs = 0;
let rates = {};
function noteCharging(w) {
if (w >= CONFIG.blockWatts) chargedBlk = Math.floor(Date.now() / 1800000);
}
let evtTimer = 0;
let evtDue = 0;
function scheduleCheck(sec) {
let due = Math.floor(Date.now() / 1000) + sec;
if (evtTimer && evtDue <= due) return;
if (evtTimer) Timer.clear(evtTimer);
evtDue = due;
evtTimer = Timer.set(sec * 1000, false, function () {
evtTimer = 0;
evtDue = 0;
updateTariff();
});
}
function pad(n) { return n < 10 ? "0" + n : "" + n; }
function isLeap(y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; }
function toISOString(epochSeconds) {
let days = Math.floor(epochSeconds / 86400);
let timeOfDay = epochSeconds % 86400;
let hours = Math.floor(timeOfDay / 3600);
let minutes = Math.floor((timeOfDay % 3600) / 60);
let y = 1970;
while (true) {
let diy = isLeap(y) ? 366 : 365;
if (days < diy) break;
days -= diy;
y++;
}
let md = [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
let m = 0;
while (days >= md[m]) {
days -= md[m];
m++;
}
return y + "-" + pad(m + 1) + "-" + pad(days + 1) + "T" + pad(hours) + ":" + pad(minutes) + ":00Z";
}
function daysFromCivil(y, m, d) {
let yy = m <= 2 ? y - 1 : y;
let era = Math.floor(yy / 400);
let yoe = yy - era * 400;
let mp = m > 2 ? m - 3 : m + 9;
let doy = Math.floor((153 * mp + 2) / 5) + d - 1;
let doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
return era * 146097 + doe - 719468;
}
function yearOf(epochSeconds) {
let days = Math.floor(epochSeconds / 86400);
let y = 1970;
while (true) {
let diy = isLeap(y) ? 366 : 365;
if (days < diy) break;
days -= diy;
y++;
}
return y;
}
function lastSunday(y, m) {
let dim = [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
let last = daysFromCivil(y, m, dim[m - 1]);
let dow = (last + 4) % 7;
return last - dow;
}
function isBST(epochSeconds) {
let y = yearOf(epochSeconds);
let start = lastSunday(y, 3) * 86400 + 3600;
let end = lastSunday(y, 10) * 86400 + 3600;
return epochSeconds >= start && epochSeconds < end;
}
function isNightNow(nowSec) {
let localSec = nowSec + (isBST(nowSec) ? 3600 : 0);
let mins = Math.floor((localSec % 86400) / 60);
return mins >= CONFIG.nightStartMin || mins < CONFIG.nightEndMin;
}
function dig2(s, i) { return JSON.parse(s.slice(i, i + 1)) * 10 + JSON.parse(s.slice(i + 1, i + 2)); }
function parseTime(s) {
if (!s || s.length < 19) return -1;
let y = dig2(s, 0) * 100 + dig2(s, 2);
let mo = dig2(s, 5);
let d = dig2(s, 8);
let h = dig2(s, 11);
let mi = dig2(s, 14);
let sec = dig2(s, 17);
let off = 0;
let tail = s.slice(19);
let p = tail.indexOf("+");
let sign = 1;
if (p < 0) { p = tail.indexOf("-"); sign = -1; }
if (p >= 0 && tail.length >= p + 6) {
off = sign * (dig2(tail, p + 1) * 3600 + dig2(tail, p + 4) * 60);
}
return daysFromCivil(y, mo, d) * 86400 + h * 3600 + mi * 60 + sec - off;
}
function gql(query, vars, auth, cb) {
let headers = { "Content-Type": "application/json" };
if (auth) headers["Authorization"] = auth;
Shelly.call(
"HTTP.Request",
{
method: "POST",
url: CONFIG.graphqlUrl,
headers: headers,
body: JSON.stringify({ query: query, variables: vars }),
timeout: 15,
},
function (res, err) {
if (err || !res || res.code !== 200) {
let b = res && res.body ? res.body.slice(0, 200) : "";
cb(null, "HTTP " + (res ? res.code : "none") + " " + b);
return;
}
let data;
try {
data = JSON.parse(res.body);
} catch (e) {
cb(null, "bad JSON from Octopus GraphQL");
return;
}
if (data.errors) {
cb(null, "GraphQL error: " + JSON.stringify(data.errors).slice(0, 300));
return;
}
cb(data, null);
}
);
}
function getToken(cb) {
let now = Math.floor(Date.now() / 1000);
if (tok && now - tokTs < CONFIG.tokenTtlSec) { cb(tok, null); return; }
gql(
"mutation($k:String!){obtainKrakenToken(input:{APIKey:$k}){token}}",
{ k: CONFIG.apiKey },
null,
function (d, e) {
if (e) { cb(null, e); return; }
let t = null;
if (d.data && d.data.obtainKrakenToken) t = d.data.obtainKrakenToken.token;
if (t) { tok = t; tokTs = now; }
cb(t, t ? null : "no token in response");
}
);
}
function queryPlanned(token, cb) {
gql(
"query($a:String!){plannedDispatches(accountNumber:$a){start end delta meta{source location}}}",
{ a: CONFIG.accountNumber },
CONFIG.authPrefix + token,
function (d, e) {
if (e) { cb(null, e); return; }
let list = d.data ? d.data.plannedDispatches : null;
if (!list) list = [];
cb(list, null);
}
);
}
function inSmartCharge(list, nowSec) {
let found = false;
for (let i = 0; i < list.length; i++) {
let dsp = list[i];
let src = dsp.meta ? dsp.meta.source : null;
if (src !== "bump-charge") {
let st = parseTime(dsp.start ? dsp.start : dsp.startDt);
let en = parseTime(dsp.end ? dsp.end : dsp.endDt);
if (st >= 0 && en >= 0 && st <= nowSec && nowSec < en) found = true;
}
}
return found;
}
function checkDispatch(nowSec, cb, again) {
getToken(function (token, e) {
if (!token) { print("Dispatch check skipped (auth): " + e); cb(false); return; }
queryPlanned(token, function (list, e2) {
if (e2) {
tok = "";
if (!again) { checkDispatch(nowSec, cb, true); return; }
print("Dispatch check skipped (query): " + e2);
cb(false);
return;
}
if (CONFIG.debug) print("Dispatches: " + JSON.stringify(list).slice(0, 400));
cb(inSmartCharge(list, nowSec));
});
});
}
function postPrice(penceIncVat, label) {
let nowSec = Math.floor(Date.now() / 1000);
if (penceIncVat === lastPence && nowSec - lastPostSec < 1500) {
print("IOG " + label + ": " + penceIncVat.toFixed(2) + "p/kWh unchanged - not reposting");
return;
}
let price = penceIncVat / 100;
print("IOG " + label + ": " + penceIncVat.toFixed(2) + "p/kWh -> posting " + price.toFixed(5));
Shelly.call(
"HTTP.POST",
{
url: CONFIG.shellyTariffUrl,
content_type: "application/x-www-form-urlencoded",
body: "price=" + price,
timeout: 10,
},
function (res2, err2) {
if (err2 || !res2 || res2.code !== 200) {
print("ERROR posting to Shelly Cloud: " + JSON.stringify(err2));
if (res2) print("Response: " + res2.body);
scheduleCheck(CONFIG.retrySec);
return;
}
let changed = penceIncVat !== lastPence;
lastPence = penceIncVat;
lastPostSec = nowSec;
if (changed) Shelly.call("KVS.Set", { key: "iogLast", value: JSON.stringify([penceIncVat, nowSec]) });
print("Shelly Cloud tariff updated OK: " + res2.body);
}
);
}
function fetchRate(endpoint, label, windowQuery, allowRetry) {
let c = rates[endpoint];
let now = Math.floor(Date.now() / 1000);
if (c && allowRetry && now - c.t < CONFIG.rateTtlSec) { postPrice(c.v, label); return; }
let url = CONFIG.baseUrl + endpoint + "/?page_size=1" + windowQuery;
Shelly.call("HTTP.GET", { url: url, timeout: 10 }, function (res, err) {
if (err || !res || res.code !== 200) {
print("ERROR fetching Octopus rate: " + JSON.stringify(err));
if (c) postPrice(c.v, label);
return;
}
let data;
try {
data = JSON.parse(res.body);
} catch (e) {
print("ERROR parsing Octopus response: " + res.body);
return;
}
if (!data.results || data.results.length === 0) {
if (allowRetry) {
fetchRate(endpoint, label, "", false);
} else {
print("No rate data returned for " + endpoint);
}
return;
}
rates[endpoint] = { v: data.results[0].value_inc_vat, t: now };
postPrice(data.results[0].value_inc_vat, label);
});
}
function applyRate(night, label, nowSec) {
let slotStartSec = nowSec - (nowSec % 1800);
let windowQuery = "&period_from=" + toISOString(slotStartSec) +
"&period_to=" + toISOString(slotStartSec + 1800);
fetchRate(night ? "night-unit-rates" : "day-unit-rates", label, windowQuery, true);
}
function updateTariff() {
let nowSec = Math.floor(Date.now() / 1000);
lastRun = nowSec;
let pst = Shelly.getComponentStatus(CONFIG.powerComponent);
if (pst && typeof pst[CONFIG.powerField] === "number") noteCharging(pst[CONFIG.powerField]);
if (isNightNow(nowSec)) {
applyRate(true, "night window", nowSec);
return;
}
checkDispatch(nowSec, function (inDispatch) {
if (inDispatch && CONFIG.requireCharging && chargedBlk !== Math.floor(nowSec / 1800)) {
print("Planned slot but no charging yet this half-hour");
inDispatch = false;
scheduleCheck(CONFIG.slotRecheckSec);
}
if (inDispatch) {
applyRate(true, "smart-charge slot", nowSec);
scheduleCheck(CONFIG.slotRecheckSec);
} else {
applyRate(false, "day", nowSec);
}
});
}
function scheduleNext() {
let nowSec = Math.floor(Date.now() / 1000);
let nextSlotSec = (Math.floor(nowSec / 1800) + 1) * 1800;
let delayMs = (nextSlotSec - nowSec) * 1000;
print("Next update in " + Math.round(delayMs / 1000) + "s");
Timer.set(delayMs, false, function () {
updateTariff();
scheduleNext();
});
}
let charging = false;
let highCount = 0;
function onChargerPower(w) {
noteCharging(w);
if (w >= CONFIG.startWatts) {
highCount++;
if (!charging && highCount >= CONFIG.confirmReadings) {
charging = true;
print("Charger drawing " + Math.round(w) + "W - checking rate");
let nowSec = Math.floor(Date.now() / 1000);
if (nowSec - lastRun >= CONFIG.minGapSec) {
updateTariff();
} else {
print("Rate checked " + (nowSec - lastRun) + "s ago - skipping");
}
scheduleCheck(CONFIG.followUpSec);
}
} else {
highCount = 0;
if (w < CONFIG.stopWatts && charging) {
charging = false;
print("Charger stopped - re-checking rate shortly");
scheduleCheck(CONFIG.stopCheckSec);
}
}
}
Shelly.addStatusHandler(function (ev) {
if (ev.component !== CONFIG.powerComponent) return;
if (!ev.delta) return;
let w = ev.delta[CONFIG.powerField];
if (typeof w === "number") onChargerPower(w);
});
Shelly.call("KVS.Get", { key: "iogLast" }, function (r, e) {
if (!e && r && r.value) {
try {
let a = JSON.parse(r.value);
lastPence = a[0];
lastPostSec = a[1];
} catch (x) {}
}
updateTariff();
scheduleNext();
print("Octopus IOG smart tariff updater v2 started (charger trigger on " + CONFIG.powerComponent + ").");
});
