// ============================================================
// Octopus Agile → Shelly Cloud Live Tariff Updater
// Region: set the letter at the end of octopusUrl to match your region
// Runs on: Shelly Gen2/Gen3 device
// Fires exactly on Agile half-hour slot boundaries (:00 and :30)
// ============================================================

let CONFIG = {
  shellyTariffUrl: "https://shelly-XX-eu.shelly.cloud/v2/users/pp-ltu/PASTE_YOUR_LIVE_TARIFF_TOKEN_HERE",
  octopusUrl: "https://api.octopus.energy/v1/products/AGILE-24-10-01/electricity-tariffs/E-1R-AGILE-24-10-01-A/standard-unit-rates/",
};

function toISOString(epochSeconds) {
  function pad(n) { return n < 10 ? "0" + n : "" + n; }

  let s = epochSeconds;
  let days = Math.floor(s / 86400);
  let timeOfDay = s % 86400;
  let hours = Math.floor(timeOfDay / 3600);
  let minutes = Math.floor((timeOfDay % 3600) / 60);

  let y = 1970;
  while (true) {
    let daysInYear = ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 366 : 365;
    if (days < daysInYear) break;
    days -= daysInYear;
    y++;
  }
  let monthDays = [31, (((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 29 : 28), 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  let m = 0;
  while (days >= monthDays[m]) {
    days -= monthDays[m];
    m++;
  }

  return y + "-" + pad(m + 1) + "-" + pad(days + 1) + "T" + pad(hours) + ":" + pad(minutes) + ":00Z";
}

function isBST(epochSeconds) {
  // BST runs from last Sunday of March 01:00 UTC to last Sunday of October 01:00 UTC
  // Approximate by checking if month is between April and October inclusive
  // For precision around the changeover days we check the exact boundary
  let days = Math.floor(epochSeconds / 86400);
  let y = 1970;
  while (true) {
    let daysInYear = ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 366 : 365;
    if (days < daysInYear) break;
    days -= daysInYear;
    y++;
  }
  let monthDays = [31, (((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 29 : 28), 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  let m = 0;
  while (days >= monthDays[m]) {
    days -= monthDays[m];
    m++;
  }
  let month = m + 1; // 1-12

  // Definitely BST in May-Sep, definitely GMT in Nov-Feb
  if (month >= 5 && month <= 9) return true;
  if (month <= 2 || month >= 11) return false;

  // For March and October, find last Sunday
  // day = days (0-indexed day of month)
  let dayOfMonth = days + 1;
  let daysInMonth = monthDays[m];
  // Find day of week for 1st of month using Zeller-like approach
  // Use known anchor: 2026-01-01 is Thursday (day 4, 0=Sun)
  let totalDays = Math.floor(epochSeconds / 86400);
  let dow = (totalDays + 4) % 7; // 0=Sun, 1=Mon ... 6=Sat
  // Find last Sunday of month
  let lastSunday = daysInMonth - ((dow - (daysInMonth % 7) + 7 + (dayOfMonth - 1) % 7) % 7);
  // Rough: just use month boundaries with a small buffer
  if (month === 3) return dayOfMonth > lastSunday || (dayOfMonth === lastSunday && Math.floor(epochSeconds % 86400) >= 3600);
  if (month === 10) return dayOfMonth < lastSunday || (dayOfMonth === lastSunday && Math.floor(epochSeconds % 86400) < 3600);

  return false;
}

function updateTariff() {
  let nowSec = Math.floor(Date.now() / 1000);

  // Octopus Agile slot boundaries are in local UK time
  // Add UTC offset before snapping to 30-min boundary, then remove it
  let utcOffsetSec = isBST(nowSec) ? 3600 : 0;
  let localSec = nowSec + utcOffsetSec;
  let slotStartLocal = localSec - (localSec % 1800);
  let slotStartSec = slotStartLocal - utcOffsetSec;
  let slotEndSec = slotStartSec + 1800;

  let slotStart = toISOString(slotStartSec);
  let slotEnd = toISOString(slotEndSec);

  let url = CONFIG.octopusUrl +
    "?period_from=" + slotStart +
    "&period_to=" + slotEnd +
    "&page_size=1";

  print("Fetching Agile price for slot: " + slotStart + " to " + slotEnd);

  Shelly.call(
    "HTTP.GET",
    { url: url, timeout: 10 },
    function (res, err) {
      if (err || !res || res.code !== 200) {
        print("ERROR fetching Octopus price: " + JSON.stringify(err));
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
        print("No price data returned from Octopus API");
        return;
      }

      let price = data.results[0].value_inc_vat / 100;

      print("Agile price: " + price.toFixed(2) + "p/kWh → posting to Shelly Cloud");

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
            return;
          }
          print("Shelly Cloud tariff updated OK: " + res2.body);
        }
      );
    }
  );
}

function scheduleNext() {
  let nowSec = Math.floor(Date.now() / 1000);
  let nextSlotSec = (Math.floor(nowSec / 1800) + 1) * 1800;
  let delayMs = (nextSlotSec - nowSec) * 1000;
  print("Next update scheduled in " + Math.round(delayMs / 1000) + "s");
  Timer.set(delayMs, false, function () {
    updateTariff();
    scheduleNext();
  });
}

// Run immediately on start, then schedule on exact half-hour boundaries
updateTariff();
scheduleNext();
print("Octopus Agile tariff updater started.");