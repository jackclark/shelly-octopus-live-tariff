# Shelly live tariff from Octopus

Shelly scripts that push your Octopus unit rate to the Shelly Cloud Live Tariff, so Shelly's cost history follows what you are billed.

- `intelligent-octopus-go/` follows Intelligent Octopus Go: night rate 23:30 to 05:30, cheap rate during smart-charge slots when the charger is really drawing power, day rate otherwise.
- `agile/` pushes the Agile half-hourly price.

Unit rate only. Shelly's live tariff takes a price and has no standing charge, so Shelly's cost will run below your bill.

## Setup (Intelligent Octopus Go)

1. In Shelly Cloud, enable Live Tariff and copy the URL it gives you into `tariffUrl`.
2. Put your Octopus API key and account number in `apiKey` and `account` (Octopus account, API access). Keep them out of any public copy.
3. Set `base` to your tariff's public Octopus rates URL. The comment above it shows the format and where to find your tariff code.
4. The script watches `switch:0` as the charger relay. Paste it into a script on a Shelly Gen2/3 device and enable "Run on startup".

## How the price is chosen

1. 23:30 to 05:30: night rate.
2. A planned smart-charge slot and the charger drew power this half-hour: cheap rate.
3. Otherwise: day rate.

Octopus bills a half-hour block at the cheap rate if the car charged at all in it, and does not for a planned slot with no charging. That is from my own data over a few days, so treat it as evidence, not a rule. Still unclear: whether a slot that starts mid-block bills its first block cheap.

## Caveats

v3 is a lighter rewrite of v2 to cut memory use (peak about 12 KB); v2 is in the git history. It also defers the rate check when the charger starts, so the call chain can no longer overflow the script stack ("Too much recursion"), which crashed earlier versions at the start of a charge. Tested on a Shelly Plus 1PM, firmware 1.7.6. The Shelly script engine has no Date.toISOString, so dates are done by hand. Shelly Cloud rate-limits the live tariff post; a failed post retries after three minutes. Not affiliated with Octopus Energy, Ohme or Shelly. Use at your own risk.
