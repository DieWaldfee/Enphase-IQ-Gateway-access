# Enphase-IQ-Gateway-access and enphase-cloud-access

> Proposal for the updated root `README.md` (state: enphase_local.js V3.6.9, enphase_cloud.js V3.6.7, enphase_summary.js V1.2.5).
> Passages marked **(please check)** could not be verified against a real system.

## Quick overview
* Accessing the IQ Gateway **local API** with token-based authentication to gather production, consumption and live data.
* Accessing the **Enphase cloud API (v4)** for the status of all devices, events and alarms.
* Summarizing local and cloud data into one consistent view of your Enphase system (`enphase_summary.js`).

All data is written into **ioBroker datapoints** below `0_userdata.0.enphase.` (path adjustable).

### What can you expect?
If you want to control e.g. your dishwasher with your own solar power, you are right here. Consumers that you do not
want to switch off again immediately are fine with the polling frequencies below.<br>
The project provides the datapoints you need to control your system and to visualize it. A really high polling
frequency is not needed for that.<br>
If you need high-frequency grid-feed-in data (e.g. to switch a heater rod exactly on the edge of your production), install
a separate sensor, e.g. a Shelly Pro 3EM or Shelly 3EM. That guarantees a polling rate of seconds or faster.

### Polling frequencies
| Source | What | Default | Adjustable |
|---|---|---|---|
| local, `high` cycle | live data, meter readings, grid reading, PDM energy | 30 s | 10 ... 3600 s (datapoint, restart needed) |
| local, `med` cycle | production/consumption reports, inverters, inventory (batteries), production counters | 300 s | 60 ... 3600 s |
| local, `low` cycle | device list, meter configuration | 900 s | 60 ... 3600 s |
| cloud, devices | status of all devices (inverters, batteries, gateway, ...) | hourly | 1, 2, 3, 4, 6, 8, 12, 24 h or off (datapoint, takes effect immediately) |
| cloud, events + alarms | events and alarms of the last 24 hours | once a day, shortly after midnight | no |

* The local cycles run one after the other over **one single connection** to the gateway (never in parallel).
* The cloud times are shifted by a **random offset of -2 ... +2 minutes** (chosen at script start), so many installations do
  not hit the Enphase cloud at the same second (e.g. 11:58 ... 12:02).
* The free cloud plan ("Watt") allows 1000 requests per month. Every system needs about 811 requests per month with the
  hourly device fetch. More than one system needs a longer device interval - the script checks this at start and warns.
* **Data freshness:** Enphase documents that the gateway updates the meter readings, the inverter data and the
  production/consumption reports every five minutes only. Only the live data (`livedata`) is live. A polling interval below
  five minutes therefore does not make every value fresher.

### What is queried and what do the data contain?
The detailed list is in [JS/README.md](JS/README.md#what-is-queried-and-what-do-the-data-contain).
In short:

* **enphase_local.js** reads the gateway endpoints `/ivp/livedata/status`, `/ivp/meters/readings`,
  `/ivp/meters/gridReading`, `/ivp/pdm/energy` (live and meter values), `/ivp/meters/reports/production`,
  `/ivp/meters/reports/consumption`, `/production.json`, `/api/v1/production`, `/api/v1/production/inverters`,
  `/ivp/ensemble/inventory` (energy, power, inverters, batteries) and `/ivp/ensemble/device_list`, `/ivp/meters`,
  `/ivp/eh/devs` (configuration and device status).
* **enphase_cloud.js** reads `/systems`, `/systems/{id}/devices`, `/systems/{id}/events`, `/systems/{id}/alarms` and
  `/systems/event_types` (system list, status of all devices, events and alarms, descriptions of the event types).
* **enphase_summary.js** calculates from both a compact view: power flow in W, energy sums, autarky, battery, inverter and
  gateway summary, maximum values, history values for charts.

### Examples
Below the folder `examples` you find a visualisation widget for ioBroker vis
[(Link)](https://github.com/DieWaldfee/Enphase-IQ-Gateway-access/tree/developement/examples/visualisation).
The [Readme.md](https://github.com/DieWaldfee/Enphase-IQ-Gateway-access/blob/developement/examples/visualisation/Readme.md) in this
folder describes installation and configuration. The example is based on the data of the three scripts `enphase_local.js`,
`enphase_cloud.js` and `enphase_summary.js`.

---

## Description

This JavaScript code enables access to the **local Enphase IQ Gateway** and to your **Enphase cloud data** and stores all
retrieved data in **ioBroker datapoints**.

Key points for the local connection (`enphase_local.js`):

* An **internet connection** is required to obtain a **bearer token** from the Enphase servers.
* You need an **Enphase Enlighten account** ([https://enlighten.enphaseenergy.com](https://enlighten.enphaseenergy.com)).
  With your credentials the script requests the token that authenticates the access to your **local IQ Gateway**.
* The token is renewed automatically every night. If the gateway answers 3 requests in a row of a cycle with HTTP 401 (token rejected), the script
  renews it by itself (at most every 10 minutes). If the gateway still rejects the token after 3 renewals, an error message
  in the log tells you what to check (credentials, serial number, then stop/start the script).
* The script requests all relevant data and writes it into ioBroker datapoints: existing datapoints are updated, missing
  ones are created.
* Live data (`livedata`) needs the gateway's *sc_stream*. The script enables it automatically if it is disabled.
* If the gateway does not answer in three consecutive cycles it is marked offline; then only a light probe request is sent
  until it answers again. Status datapoints below `status.local` show the state of the polling.

Key points for the cloud connection (`enphase_cloud.js`):

* An **internet connection** is required to obtain the **access and refresh token** from the Enphase cloud.
* You need an account on the **Enphase developer website** ([https://developer-v4.enphase.com](https://developer-v4.enphase.com))
  and an application there. Its credentials (API key, client id, client secret) are used in the OAuth2 process.
* In the background the script starts a small web server (default port 3080) that handles the OAuth2 login. Details:
  [JS/README.md](JS/README.md).
* After the login the script stores both tokens in datapoints and renews the access token automatically (every 6 hours).
* Events and alarms are a snapshot of the last 24 hours: outdated entries are removed after every successful fetch. All other
  datapoints are **never deleted**; datapoints that are missing in an answer are kept with their old timestamp (and reported in
  the log from log level 1).
* The log level (0 = one line per fetch, 1 = info, 2 = advanced, 3 = debug) is set in a datapoint.

Key points for the summary (`enphase_summary.js`):

* Some data is gathered locally, some from the cloud. To get a consistent picture the data is combined.
* The summary compresses the relevant data to control something. Data in milliwatt is calculated into Watt, status strings are
  converted to true/false.
* Datapoints are ordered by the **serial number** of the device to avoid problems when the order of devices changes.
* The daily energy values are stored as `_yesterday` and reset at **23:55** (no solar yield around midnight; spreads the write operations
  away from the jobs at 00:00). Gaps longer than 5 minutes, or longer than 2.5 x the `high` interval if that is larger (restart, outage), are not added to the estimated energies.
* The summary needs `enphase_local.js` (livedata, inverter, inventory, PDM energy) and, for the device status of inverters,
  batteries and gateways, `enphase_cloud.js` (`cloud.Systems.System_<id>.devices` and `cloud.SystemIDs`).

---

## Change Log

* V0.1.0  redesign in javascript. resource reference (1) see below
* V0.1.1  event handler added to sc_stream -> stay always online
* V2.0.1  split cron events in high, mid and low frequency. aim to minimize traffic
* V2.0.2  Bugfix in high frequency cron
* V3.0.0  cloud access integrated and redesign of the ioBroker datapoints from the local gateway
* V3.1.0  summary and conclusion built from local and cloud data in `enphase.summary`
* V3.1.1  Bugfix
* V3.1.2  comments added
* V3.2.1  update in enphase_summary: battery & gateway summary added
* V3.2.2  checking required modules (open, express, node-fetch)
* V3.2.3  Feature updates to enphase_summary.js
* V3.3.0  breaking change in enphase_local! polling interval now in datapoint
* V3.3.1  estimated energy values integrated based on calculated power values and the timestamps of datapoints
* V3.3.2  bugfix: Fix yesterday's autarky energy state handling
* V3.3.3  histValues added to enphase_summary.js to support eCharts. Description of the datapoints added.
* V3.3.4  Bugfix in histValues: zero-schedule corrected
* V3.3.5  visualisation example added
* V3.3.6  Bugfix in example/visualisation
* enphase_summary.js V1.1.0 / V1.2.0 / V1.2.1 / V1.2.2 / V1.2.4 / V1.2.5  corrections (year change, `solarChargeEnergy`, gaps in the energy calculation, self consumption), robustness
  (several systems, single phase, stale devices, fewer writes, device search every 5 minutes), V1.2.1 battery balance (self consumption, autarky max. 100 %) and `powerflow.gridCharging`, V1.2.2 coupling to the reading of enphase_local.js (needs V3.6.8) and limits that follow the polling intervals, V1.2.4 accuracy of the energy sums (0.001 Wh), V1.2.5 limit for old devices from the med interval; see `JS/README.md`
* V3.3.7  storageChargePower - gridChargePower => solarChargePower added + token validation in enphase_local.js added
* V3.3.8  Update in example based on V3.3.7
* **enphase_local.js** (own version numbers from here, **please check the wording**)
  * V3.5.0  single connection to the gateway (dispatcher, one job at a time, Issue #42); polling intervals in seconds
    (Issue #43), old minute datapoints are migrated and marked DEPRECATED; configuration is validated at start
  * V3.5.1  bugfix: missing `<field>_str` datapoint is created (e.g. `livedata.tasks.timestamp_str`)
  * V3.5.2  setState rate monitor: warning at 80 % of the `maxSetStatePerMinute` limit of the JavaScript adapter; datapoints
    `status.local.setStatesLastMinute` and `...Peak`
  * V3.5.4  token self-healing after HTTP 401 of the gateway; datapoint `status.local.tokenRenewalAttempts`; 15 s timeout for the
    requests to the Enphase cloud; the endpoint is part of the error messages
  * V3.5.5  start message with the script version and the log level
  * V3.5.6  stability: overall request time limit and watchdog for hanging requests, a faulty datapoint no longer aborts a cycle,
    HTTP 403/404 pauses an endpoint (no false "gateway offline"), HTTP 401 skips the rest of the cycle, secrets masked in the log,
    random time of the daily token renewal, keep-alive connection closed on script stop
  * V3.6.0  log level as datapoint `config.local.config.debug_level` (effective immediately), hourly info line at level 0,
    datapoint type guard (`mixed`)
  * V3.6.1  HTTP 403/404 pauses an endpoint only after 3 such answers in a row (6 h); a single failing endpoint no longer causes
    "gateway offline" (backoff per endpoint instead); a GET is repeated once after a closed connection; clear hint for a missing
    or wrong `node-fetch`; one info line after the first complete data fetch (level 0), paused endpoints named in the hourly line
  * V3.6.3  "gateway offline" only if all requests of a cycle fail (a single hanging endpoint is handled by a per-endpoint backoff);
    retry of `/ivp/eh/devs` (every 10 min, 4 times) and of a missing token (every 10 min); med/low cycle no longer skipped after a failed
    cycle; polling schedule restarted after the system clock was set back; `_str` date datapoints only for timestamp-like values
    (no longer for energy/power counters); less CPU load (answer no longer serialized and parsed again)
  * V3.6.4  wrong Enlighten user name or password stops the script with an error message; token requests limited to 3 per hour;
    no gateway requests while there is no token; robust against jumps of the system clock
  * V3.6.5  HTTP 401 for a single request no longer skips the cycle or starts a token renewal (warning, endpoint paused after 3 cycles);
    only 3 rejected requests in a row count as a token problem; names ending in `...Watts`/`...Counts` get no `_str` datapoint;
    datapoint `status.local.tokenMissing`; Enphase answer text in the "invalid login" error; fingerprint of the gateway certificate
    is stored at the first contact (`config.local.config.tls_fingerprint`), a changed certificate is reported as warning
  * V3.6.6  gateway probe (gateway marked offline): only 3 answers in a row with HTTP 401 start a token renewal (sporadic 401 of some
    firmware versions); fingerprint comparison ignores colons and case; `...At` names (e.g. `lastReportAt`) count as time stamps
  * V3.6.7  datapoint `status.local.tlsChanged` (`true` while the gateway certificate differs from the stored fingerprint)
  * V3.6.8  datapoint `status.local.lastUpdate.livedata` (time of the last livedata reading, trigger of enphase_summary.js V1.2.2)
  * V3.6.9  an attribute with an empty name in a gateway answer (e.g. below `livedata.dry_contacts`) is skipped without a warning (info with its value at log level 1)
* **enphase_cloud.js** (own version numbers from here, **please check the wording**)
  * V3.5.5  log level in the datapoint `config.cloud.config.debug_level`: one info line per cyclic fetch (level 0), more detail
    in levels 1 to 3; a failed answer no longer overwrites existing data with `null`
  * V3.5.6 - V3.6.1  stability and security: tokens also kept in memory, shared token refresh, handling of API limits
    (HTTP 429), paged system list, retry only for temporary errors, first fetch right after login, pause of an endpoint after
    HTTP 403/404, OAuth `state`, no tokens on the web page, clear message for missing credentials, monthly API budget check
    (`api_monthly_limit`)
  * V3.6.2  system list kept in memory; interval and limit take effect without restart; less log noise when logged out or when
    the limit is reached
  * V3.6.3  cloud fetch times shifted by a random offset of -2 ... +2 minutes; all log texts in English; warning at log level 3
  * V3.6.4  a faulty datapoint no longer aborts a cycle; HTML error pages are no longer taken for a rejected token
  * V3.6.5  datapoints are never deleted (only events and alarms are a snapshot); log of datapoints missing in an answer;
    datapoints `Systems.System_<id>.last_update.*`; type guard; attribute name collisions
  * V3.6.6  fix: warning "getState ... not found" for `api_monthly_limit` at the first start after an update
  * V3.6.7  `<name>_str` date datapoints only for values that look like a time stamp (no longer for energy/power counters)
* V4.0.0  planned: redesign in typescript parallel to the javascript version (free to choose js or ts)
* V5.0.0  planned: redesign into an ioBroker adapter

---

## Installation

A detailed installation guide: [JS/README.md](https://github.com/DieWaldfee/Enphase-IQ-Gateway-access/tree/developement/JS)

---

## ⚠️ Disclaimer / Liability Notice

This project is provided **as-is**, without any guarantees, warranties, or liabilities.
It is a **beta project** and may contain errors, incomplete implementations, or unexpected behavior.

* **Use at your own risk.**
* The authors and contributors are **not responsible for any damage, loss of data, malfunction, or breach of service agreements** caused by using this code.
* Before using this project, you must ensure that your usage complies with **Enphase's license agreements, API terms, and server access policies** applicable in your region.

By using this project, you acknowledge and agree that:

* You are solely responsible for compliance with Enphase's **API and service license terms**.
* You will not hold the authors or contributors liable for any direct or indirect damages.

---

## Status of the Project

This project is currently in **beta status**.
Please carefully review your **regional license agreement** with Enphase regarding:

* Access to their servers
* Usage limitations of their API
* Restrictions on local data collection and processing

---

## Legal Notice on API and Server Usage

All rights to the **Enphase API, servers, authentication mechanisms, and data access methods** belong to **Enphase Energy, Inc.**

This project:

* **Does not grant** you any license, ownership, or rights to Enphase's services, API, or servers.
* **Relies on Enphase's infrastructure**, which is governed by their official terms of service and license agreements.
* May cease to function at any time if Enphase modifies or restricts API access.

You are required to review and comply with Enphase's official terms before using this code.
Failure to comply may violate your agreement with Enphase.

---

## API reference

### relevant for enphase_local.js

(1) https://enphase.com/download/iq-gateway-local-apis-or-ui-access-using-token <br>
(2) https://enphase.com/download/iq-gateway-access-using-local-apis-or-local-ui-token-based-authentication-tech-brief<br>

### relevant for enphase_cloud.js

(3) https://developer-v4.enphase.com/docs.html (API reference and OAuth description; the machine-readable specification is
available at https://developer-v4.enphase.com/swagger/spec/System_API.json)

---

## Reference

* Community discussion: (1) [https://forum.iobroker.net/topic/66908/enphase-envoy-iq-gateway-solar-blockly-skript/5](https://forum.iobroker.net/topic/66908/enphase-envoy-iq-gateway-solar-blockly-skript/5)
* Original code contributions from: **steffe-s** and **greoj**

---
