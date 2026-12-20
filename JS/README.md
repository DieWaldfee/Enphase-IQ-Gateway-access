# JavaScript version for ioBroker

> Proposal for the updated `JS/README.md` (state: enphase_local.js V3.6.9, enphase_cloud.js V3.6.7, enphase_summary.js V1.2.5).
> Passages marked **(please check)** come from the code or the Enphase documentation and were not verified on a real system.

The folder contains three scripts for the ioBroker JavaScript adapter:

| Script | Task | Source of the data |
|---|---|---|
| `enphase_local.js` | reads live, meter, production, consumption and device data from the local IQ Gateway | gateway in your LAN (token based) |
| `enphase_cloud.js` | reads systems, device status, events and alarms | Enphase cloud API v4 (OAuth2) |
| `enphase_summary.js` | combines both into a compact view for controlling and visualisation | datapoints of the two scripts |

All data is stored below `0_userdata.0.enphase.`:

```
0_userdata.0.enphase.
├── config.local.credentials.*      user name, password, serial number, gateway IP   (you fill this)
├── config.local.polling.*          polling intervals of the local script
├── config.local.config.debug_level log level of the local script (0-3)
├── config.local.config.tls_fingerprint SHA-256 fingerprint of the gateway certificate (stored at the first contact)
├── config.cloud.credentials.*      Client_ID, Client_Secret, Api_Key, tokens
├── config.cloud.config.*           Port, server_URI, devices_interval_hours, debug_level, api_monthly_limit
├── config.summary.minSoC           minimum state of charge for the battery summary
├── local.*                         data of the local gateway                          (enphase_local.js)
├── status.local.*                  health of the local polling                        (enphase_local.js)
├── cloud.*                         data of the Enphase cloud                          (enphase_cloud.js)
└── summary.*                       combined data                                      (enphase_summary.js)
```

---

## Install

1. Create three scripts in the ioBroker JavaScript adapter (type JavaScript) and copy the content of the three files into
   them. `enphase_local.js` and `enphase_cloud.js` can be used on their own; `enphase_summary.js` needs both.
2. Add the npm modules in the settings of the JavaScript adapter (see "Dependencies"). Restart the adapter.
3. Start the scripts one after the other (local, cloud, summary). The first start creates all datapoints.
4. Fill in the credentials datapoints (see below) and restart the script.

### Dependencies
* `enphase_local.js`: `node-fetch@2` (the modules `querystring` and `https` are part of Node.js). The adapter "http" is **not**
  needed (older versions of the script header still named it).
* `enphase_cloud.js`: `node-fetch`, `express`, `open`.
* `enphase_summary.js`: no additional module.
* Setting of the JavaScript adapter: *Maximum setState per minute* (`maxSetStatePerMinute`, default 1000). The local script writes
  many datapoints; set it to 10000 (see "setState monitor").

---

## enphase_local.js

### Configuration
Datapoints below `0_userdata.0.enphase.config.local.credentials.`:

| Datapoint | Content |
|---|---|
| `username` | e-mail of your Enphase Enlighten account |
| `password` | password of the account (stored as plain text in the datapoint - see the note on access rights below) |
| `serial_no` | serial number of the IQ Gateway |
| `gateway_ip` | IP address (IPv4) of the gateway in your LAN. **Enter the IP address, not a host name**: a host name needs a correct DNS configuration in your network (and the certificate check of the script works with the address). Give the gateway a fixed address: reserve it in your router (DHCP reservation) or set a static address in the gateway, so the address does not change. |

Datapoints below `0_userdata.0.enphase.config.local.polling.` (**seconds**, changes take effect after a script restart):

| Datapoint | Default | Min | Max | Meaning |
|---|---|---|---|---|
| `highPollingIntervalSec` | 30 | 10 | 3600 | live data and meters |
| `medPollingIntervalSec` | 300 | 60 | 3600 | production, consumption, inverters, inventory |
| `lowPollingIntervalSec` | 900 | 60 | 3600 | device list, meter configuration |

The rule `high < med < low` must hold. A wrong configuration is reported at the start of the script and the defaults are
used. The datapoints of older versions (`lowPollingInterval`, `medPollingInterval`, `highPollingIntervalMin`, in minutes)
are migrated once and marked `DEPRECATED`; the old name `midPollingIntervalSec` of earlier documentation is **`medPollingIntervalSec`**.

Log level: datapoint `0_userdata.0.enphase.config.local.config.debug_level` (0-3, default 0, takes effect immediately, no restart):

| Level | Log |
|---|---|
| 0 | start message with the script version, one line "Initial data fetched: high ok \| med ok \| low ok" after the first complete round, **one info line per hour** ("Cyclic data fetched in the last hour: high 120 ok \| med 12 ok \| low 4 ok", paused endpoints are named), plus all warnings and errors - the default |
| 1 | info: every cycle, token renewal, status of the connection |
| 2 | advanced: every request and the processing of the data |
| 3 | debug: complete gateway answers. A warning reminds you that the log then contains serial numbers of your devices |

(Earlier documentation listed "0 = none, 1 = error, 2 = info, 3 = debug" and a variable `let debug` in the script - this is not what
the code does.) The first line after the start shows the version: `Enphase Local script V3.6.9 started (log level 0)`.

### How the polling works
* One **dispatcher** ticks every second and starts **exactly one job at a time** (one connection to the gateway, the gateway
  is not able to handle parallel requests reliably). A job that is still running is not started a second time; if a cycle
  is late, `status.local.<level>.lastLagMs` shows it.
* The three levels start shifted (high at 0 s, med at 13 s, low at 45 s after the start) so they rarely collide.
* Every request has an idle timeout of 10 s and an overall limit of 30 s; a dropped or aborted connection ends the request with an
  error. A job that does not finish within 5 minutes is aborted by a watchdog and the connection is closed (the polling then
  continues with the next cycle). The connection is also closed when the script is stopped. Values in the gateway answers given in milli-units (e.g. `agg_p_mw`) stay as delivered
  (1000 = 1 W); the summary script converts them.
* **Token:** the script gets a token from the Enphase servers with your Enlighten credentials
  (`enlighten.enphaseenergy.com` → `entrez.enphaseenergy.com/tokens`) and renews it every night around midnight (random offset of
  -2 ... +2 minutes, chosen at script start). The token, the session id and the password never appear in the log.
  If no token could be obtained at the script start (e.g. the Enphase cloud is not reachable yet after a restart), a new token is
  requested every 10 minutes until it is received; no requests are sent to the gateway meanwhile. All token requests (after a 401,
  missing token) together are limited to 3 per hour, so that your Enphase account is not locked by repeated logins. If Enphase
  rejects the user name or password, the script writes an error message and stops - correct `username`/`password` in
  `config.local.credentials` and start the script again.
* **Gateway certificate:** the gateway uses a self-signed certificate that cannot be verified. At the first contact the script stores
  its SHA-256 fingerprint in `config.local.config.tls_fingerprint` (trust on first use). If the certificate changes later (gateway
  reset, firmware update, or a different device behind the IP address), the log shows one warning per script run and the connection
  is still used and `status.local.tlsChanged` is `true`. Clear the datapoint to accept the new certificate. Note: the first contact is
  trusted without a check (trust on first use) - start the script once with the correct gateway IP address, in your own network.
  If the gateway answers 3 requests in a row of a cycle with HTTP 401, the script renews the token by itself (at most every 10 minutes). After 3 failed renewals
  an error text names what to check. Counter: `status.local.tokenRenewalAttempts`.
* **HTTP status:** HTTP 401 for 1 or 2 requests of a cycle is only a warning, the cycle is continued (an endpoint may need another
  permission); an endpoint that answers 401 in 3 cycles in a row is paused for 6 h. Only 3 requests in a row with 401 within one
  cycle count as rejected token: the rest of the cycle is skipped and the token self-healing starts. HTTP 403/404 means that
  the gateway/firmware may not offer this endpoint: after 3 such answers in a row the endpoint is paused for 6 h (one warning,
  not counted as an error, no false "gateway offline"); a success resets the counter, a new token lifts the pause. The livedata
  endpoint is never paused. Other HTTP errors (>= 400) are failed requests; an endpoint that fails 5 times in a row (while the
  gateway answers the other requests) is requested only every 10 minutes (one warning). A GET is repeated once if the gateway
  closed the connection (`ECONNRESET`).
* **Gateway offline:** after 3 consecutive cycles in which ALL requests failed (not when only a single endpoint hangs or fails -
  that endpoint is requested only every 10 minutes after 5 failures in a row, the backoff is cleared as soon as a cycle fails
  completely) the gateway is marked offline (`status.local.gatewayOffline`),
  only a probe request is sent until it answers again, then the normal polling continues. A probe answer with HTTP 401 starts a token renewal only after 3 in a row.
* **setState monitor:** the number of written datapoints per minute is counted. At 80 % of `maxSetStatePerMinute` a warning
  is logged (the adapter would otherwise silently drop writes). See `status.local.setStatesLastMinute` / `...Peak`.
* **Live data stream:** the endpoint `livedata` only delivers data while `sc_stream` is enabled. The script enables it with a
  POST at start and whenever `local.livedata.connection.sc_stream` changes to `disabled`.

### What is queried and what do the data contain?
(The gateway updates the meter readings, the inverter data and the reports every 5 minutes. Only `livedata` is live.)

| Cycle | Endpoint (gateway) | Datapoint tree | Content |
|---|---|---|---|
| start | `/ivp/eh/devs` | `local.eh_devs` | device list of the gateway, active and passive devices |
| low | `/ivp/ensemble/device_list` | `local.device_list` | `devices[]` with `serial_number`, `device_type` (13 = battery/storage, 14 = microinverter), `status`, `dev_info` |
| low | `/ivp/meters` | `local.meters.status` | state and configuration of the CT meters (production, consumption; measurement type, phase mode, status) |
| med | `/ivp/meters/reports/production` | `local.production` | report of the production meter: current power (`currW`), energy counters (`whDlvdCum`, `whRcvdCum`), RMS voltage and current, per phase in `lines` |
| med | `/ivp/meters/reports/consumption` | `local.consumption` | the same for the consumption meter (total and net consumption) |
| med | `/production.json` | `local.prod_stat` | production, consumption and net-consumption with `wNow`, `whToday`, `whLastSevenDays`, `whLifetime` per type (inverters, eim) |
| med | `/api/v1/production/inverters` | `local.inverter` | per microinverter: `serialNumber`, `lastReportDate`, `devType`, `lastReportWatts`, `maxReportWatts` |
| med | `/ivp/ensemble/inventory` | `local.inventory` | inventory of the installed ensemble devices (batteries, IQ relay, ...) with serial numbers, status, firmware and for batteries capacity and SoC |
| med | `/api/v1/production` | `local.production` | totals of the system: `wattHoursToday`, `wattHoursSevenDays`, `wattHoursLifetime`, `wattsNow` |
| high | `/ivp/meters/readings` | `local.meters` | per meter: `activePower`, `apparentPower`, `reactivePower`, `voltage`, `current`, `freq`, energy counters and `channels` per phase |
| high | `/ivp/livedata/status` | `local.livedata` | `connection` (mqtt_state, prov_state, auth_state, sc_stream), `meters` (SoC; per source pv / storage / grid / load / generator: `agg_p_mw` = power in mW, `agg_s_mva`, per phase values), `tasks`, `counters` |
| high | `/ivp/meters/gridReading` | `local.meters.gridReading` | grid measurement per phase L1/L2/L3: `activePower`, `reactivePower`, `voltage`, `current`, `freq`. Negative power = feed-in |
| high | `/ivp/pdm/energy` | `local.PDM.energy` | energy of the production (`pcu`, `rgm`, `eim`) and consumption with `wattHoursToday`, `wattHoursSevenDays`, `wattHoursLifetime`, `wattsNow` |

**Datapoint types:** if the gateway delivers another type for an existing datapoint (e.g. text instead of number) the datapoint is
set to type `mixed` once (warning). A single faulty attribute is skipped with one warning per path; the rest of the answer is
written. Datapoints are never deleted.

**Special fields:** for every value that looks like a timestamp (number between 1,685,000,000 and 4,100,000,000) the script
creates an additional datapoint `<name>_str` with a readable date (e.g. `livedata.tasks.timestamp_str`). Names that end in `ts` as part of a word (`...Watts`, `...Counts`) are no timestamps; `ts`, `_ts`, `...Ts` and `...At` are. The same rule applies to the cloud script (since V3.6.7). Attributes whose name looks
like a counter (energy, power, watt, hours, lifetime, today, total, ...) are not converted, even if the value is in that range.
Characters that are not allowed in a datapoint name are removed from the attribute names. An attribute **without a name** (the gateway sends one below
`livedata.dry_contacts`) cannot become a datapoint and is skipped; since V3.6.9 this is no warning, at log level 1 or higher one info line per path shows the
value. A name that has characters but none that is allowed is still reported as a warning.
If the gateway is not reachable at the script start, the first read of `/ivp/eh/devs` (`local.eh_devs`) is repeated every 10 minutes
(at most 4 times, same rule as the system list of the cloud script). If the system clock is set back, the polling schedule is restarted.

### Status datapoints `status.local.*`

| Datapoint | Content |
|---|---|
| `gatewayOffline` | `true` while the gateway is marked offline |
| `consecutiveErrors` | cycles with errors in a row |
| `tokenRenewalAttempts` | failed token renewals in a row |
| `tokenMissing` | `true` while there is no token (no requests are sent to the gateway) |
| `tlsChanged` | `true` while the gateway certificate differs from the stored fingerprint (usable for a notification) |
| `lastUpdate.livedata` | time of the last successful livedata request (unix time in ms), written after all meter values are stored; trigger of enphase_summary.js |
| `pendingJobs` | jobs waiting in the dispatcher |
| `setStatesLastMinute`, `setStatesLastMinutePeak` | written datapoints in the last minute and highest value |
| `high.*`, `med.*`, `low.*` | per level: `lastStart`, `lastDurationMs`, `lastLagMs`, `lastErrors` |

---

## enphase_cloud.js

### Configuration
1. Create a free account at [https://developer-v4.enphase.com](https://developer-v4.enphase.com) and an **application**
   (plan "Watt", free). The application gets an API key, a Client ID and a Client Secret. As redirect URI enter
   `<server_URI>:<Port>/callback`, e.g. `http://192.168.1.10:3080/callback` (`server_URI` and `Port` are datapoints in
   `config.cloud.config`).
2. Start the script once. It creates the datapoints below `0_userdata.0.enphase.config.cloud.credentials.`:
   `Api_Key`, `Client_ID`, `Client_Secret` (you fill these) and `access_token`, `refresh_token`, `access_expires_at`,
   `access_expires_at_ts` (the script fills these).
3. Enter the three values and restart the script. The log shows the login address.

> **Note on secrets:** the Enlighten password (local script) and `Client_Secret`, `Api_Key` and the tokens (cloud script) are stored as
> plain text in datapoints below `0_userdata.0.enphase.config`. Everybody who can read these objects (admin interface, other scripts,
> backups of ioBroker) can read them. Restrict the access rights of the objects if other users have access to your ioBroker, and do not
> publish exports of the object tree. The scripts never write these values to the log.
4. Open `http://<IP of your ioBroker>:3080` in a browser, log in with your **Enlighten** account and allow the access. After
   the redirect the script stores the tokens and immediately fetches all data once.
5. The access token lives one day and is renewed automatically (every 6 hours); the refresh token is valid one month and is
   replaced with every renewal. If the script is stopped for more than a month, repeat step 4.

Datapoints below `0_userdata.0.enphase.config.cloud.config.`:

| Datapoint | Default | Meaning |
|---|---|---|
| `Port` | 3080 | port of the small login web server |
| `server_URI` | - | address of your ioBroker incl. `http://`, without port (e.g. `http://192.168.1.10`); together with `Port` it forms the redirect URI |
| `devices_interval_hours` | 1 | fetch of the devices every n hours: 1, 2, 3, 4, 6, 8, 12, 24; 0 = off. Takes effect without restart |
| `debug_level` | 0 | log level, see below. Takes effect without restart |
| `api_monthly_limit` | 1000 | monthly request limit of your plan (Watt = 1000), used for the budget check |

### Log level
| Level | Log |
|---|---|
| 0 | one info line per cyclic fetch ("cyclic data fetched") plus all warnings and errors - the **default** |
| 1 | info: what is fetched, datapoints missing in an answer, data cleanup |
| 2 | advanced: requests, counts, timing |
| 3 | debug: everything. A warning reminds you that the log then contains the name and address of your plant - do not publish it |

All log texts are English.

### When is what fetched?
| What | When |
|---|---|
| devices | every `devices_interval_hours` hours, at minute 0 + a random offset of -2 ... +2 minutes (chosen once at script start) |
| events and alarms | daily at 00:05 + the same offset |
| token renewal | every 6 hours |
| system list | at start/login and weekly, Sunday 03:30 |
| event types | once at the first run after start (list of all event types, the descriptions rarely change) |

* After login or script start one complete fetch is done at once; the fetches run one after the other (queue) and respect the
  limit of 10 requests per minute.
* Temporary errors (network, HTTP 5xx) are retried once after 5 minutes. HTTP 403/404 pause the affected endpoint for 24 hours
  (e.g. an endpoint that is not part of your API plan); a new login or a changed API key lifts the pause. HTTP 429 (limit): the script waits for the minute limit or pauses until the
  next month for the monthly limit.
* **Budget:** per system and month about `31 * 24 / devices_interval_hours` (devices) + 62 (events and alarms) + 5 (reserve)
  requests, i.e. 811 with the hourly default, 439 with 2 hours, 253 with 4 hours. The script checks this against
  `api_monthly_limit` at start and when the system list changes, and warns (log level 0) with a suggested interval if your
  settings exceed it.

### What is queried and what do the data contain?
(Source: Enphase API v4 specification, [System API](https://developer-v4.enphase.com/swagger/spec/System_API.json).)

| Endpoint | Datapoint tree | Content |
|---|---|---|
| `GET /api/v4/systems` | `cloud.SystemIDs`, `cloud.Systems.System_<id>.*` | all systems of your account (paged): `system_id`, `name`, `public_name`, `timezone`, `address`, `connection_type`, `status`, `stage`, `last_report_at`, `last_energy_at`, `operational_at`, `attachment_type`, `interconnect_date`, `reference`. `energy_lifetime`, `energy_today`, `system_size` are deprecated at Enphase and always -1 |
| `GET /api/v4/systems/{id}/devices` | `cloud.Systems.System_<id>.devices.devices.<type>.<index>.*` | only **active** devices, grouped by type: `micros`, `meters`, `gateways`, `q_relays`, `ACBs`, `encharges`, `enpowers`, `ev_chargers`, `heat_pump`, `iq_collars`, `iq_air`, `generators`. Per device `id`, `serial_number`, `name`, `model`, `part_number`, `sku`, `status`, `active`, `state`, `last_report_at`, `config_type`, `product_name`, `emu_sw_version`, `warranty_status`/`warranty_expiration_date`, depending on type also `config_phase`, `feoc_compliant`, `dom_compliant` |
| `GET /api/v4/systems/{id}/events` | `cloud.Systems.System_<id>.events.*` | events of the last 24 hours (Enphase allows max. 1 week per call and max. 9 months back): `event_type_id`, `status` (Info, Open, Closed), `event_start_time`, `event_end_time` (epoch), `serial_number` of the device |
| `GET /api/v4/systems/{id}/alarms` | `cloud.Systems.System_<id>.alarms.*` | active alarms of the last 24 hours (an alarm is an escalated event): `id`, `event_type_id`, `cleared`, `alarm_start_time`, `alarm_end_time`, `severity` (1 fatal, 2 error, 3 warning, 4 info, 5 debug, 6 none), `events` (impacted devices with `serial_number`, `start_date`, `end_date`) |
| `GET /api/v4/systems/event_types` | `cloud.Systems.event_types.*` | description of all event types: `event_type_id`, `event_type_key`, `event_name`, `event_description`, `recommended_action`, `stateful` (true = lasts until closed, false = transient) |

Status values of a device or system (Enphase): e.g. `normal`, `comm` = *Envoy Not Reporting*, `micro` = *Microinverters Not
Reporting*, `no_data` = *No Data*; see the status table in the Enphase documentation.

**(please check)** The datapoint subtrees `events`, `alarms` and `event_types` are taken from the script (the event types are written below `cloud.Systems`);
the content follows the specification above.

### Handling of the data (since V3.6.5)
* Datapoints are **never deleted**. If a field is missing in an answer (e.g. a device is gone) the datapoint stays with its old
  value; the **timestamp of the datapoint** shows that it is outdated. From log level 1 the log names the missing datapoints.
* `Systems.System_<id>.last_update.devices|events|alarms` hold the time (ISO, UTC) of the last successful write of this
  endpoint.
* **Exception events and alarms:** they are a snapshot. After a valid, error-free answer entries that no longer exist are
  removed, so closed alarms do not stay forever.
* If the type of a value changes (e.g. number → text), the datapoint becomes type `mixed`. If two names are equal after cleaning
  the name, the second one gets the suffix `_2`.
* A failed or invalid answer (HTTP error, HTML error page, invalid JSON) never overwrites existing data.

---

## enphase_summary.js

The script needs `enphase_local.js` and (for the device status) `enphase_cloud.js`. It reads and calculates:

| Reads | From |
|---|---|
| state of charge, `sc_stream`, grid power (`agg_p_mw`) | `local.livedata.*` |
| inverters | `local.inverter` |
| batteries | `local.inventory.0.devices` |
| energy of the day (production and consumption) | `local.PDM.energy.production.eim.wattHoursToday`, `...consumption.eim...` |
| system IDs | `cloud.SystemIDs` (array, JSON or comma separated) |
| device status of inverters, batteries, gateways | `cloud.Systems.System_<id>.devices.devices.micros / encharges / gateways.<index>.{status,serial_number,active,id}` |

It writes below `summary.`: `powerflow`, `pv`, `grid`, `load`, `storage`, `battery`, `inverters`, `gateway`, `sumValues`,
`maxValues`, `histValues`, `SoC`, `lifedataState`, plus `config.summary.minSoC` (minimum state of charge, configuration). The
datapoints are described in [datapoints.md](datapoints.md) - the sections `battery` (`total_capacity_Wh`), the `_mod` power
values and `sumValues.energy.solarChargeEnergyEstimated` are missing there so far.

**Note on the cloud data:** the summary walks the arrays `micros`, `encharges`, `gateways` **by index** until the first
missing entry (since V1.2.0 every system starts again with index 0). Since the cloud script no longer deletes outdated
datapoints (V3.6.5), a removed cloud device stays at its old index with an old timestamp and is still listed there.

**Old local devices (since V1.2.0):** an inverter or battery whose local data were not updated for more than 1 hour is marked with
`<serial>.stale = true`; the production of such an inverter is 0, and a stale battery is not part of `battery.total_capacity_Wh`.
`summary.lastUpdate` (unix time in ms) shows the time of the last power update of the summary.

**Battery and grid charging (since V1.2.1):** PV power that charges the battery is not self consumption; the energy from the battery is counted
once, as `storageConsumptionPower`, when it is used in the house. `powerflow.gridCharging` is `true` while the battery is charged from the grid
(estimate from the power balance: `gridChargePower` at least 50 W in two calculations in a row, off below 20 W, always off if the battery does not
charge or the livedata are older than `max(5 min, 2.5 x highPollingIntervalSec)`). The gateway does not report where the charge comes from. Energy that was charged from the grid
and is used in the house later still counts as autarky (`storageConsumptionPower`).

**Note on the autarky of the battery:** the autarky counts everything that comes out of the battery as own supply, also energy that was charged from the grid before (for
example with a cheap tariff). The script does not keep track which part of the stored energy comes from the sun. Without grid charging (the battery is only charged by the PV)
the value is exact; with grid charging the autarky is higher than the share of the PV. `powerflow.gridCharging` and `gridChargeEnergyEstimated` show when and how much was charged from the grid.

**Daily jobs at 23:55:** the daily energy values (`ProductionEnergy`, the `...Estimated` values) are stored as `_yesterday` and reset
at **23:55**, not at 00:00. Around midnight there is no solar yield, so nothing is lost, and the shifted time spreads the write
operations: at 00:00 the other jobs run (maximum values, new year, history values). Energy that is produced or consumed between
23:55 and 00:00 counts for the next day. The monthly and yearly sums are added by the same job.

**Coupling to the local script (since V1.2.2, needs enphase_local.js V3.6.8):** enphase_local.js writes `status.local.lastUpdate.livedata`
after each successful livedata request, when all meter values are stored. The summary calculates the power flow at this moment; the time between two
calculations is the difference of the values of this datapoint. Without the datapoint (older local script, the summary was started before
it) the grid meter value is the trigger as before - the script reports this at the start; restart the summary after the update of the local script.
The limits follow the polling intervals of the local script: a time gap and the age of the livedata are accepted up to
`max(5 min, 2.5 x highPollingIntervalSec)`, old devices (`stale`) are recognized after `max(1 h, 2 x medPollingIntervalSec)` (inverter and battery data are read in the med cycle). If no new livedata arrive
(gateway outage), a job every 5 minutes sets `powerflow.gridCharging` to false; the other power values keep their last value.

**Resolution of the energy sums (since V1.2.4):** the estimated energies (`sumValues.energy.*Estimated`) and the `histValues` are stored
with 0.001 Wh. Each step is read back from the datapoint, added and written again; with the former resolution of 0.1 Wh the part of
every step below it was lost (30 s interval: -0.4 % at 1 kW, -4 % at 100 W, -10 % at 40 W). Sums of earlier days stay as they are.
The daily autarky `sumValues.energy.autarkyEnergyEstimated` is limited to 100 %.

**Energies and gaps:** the estimated energies are calculated as power x time since the last update. If the time between two updates
is unknown or longer than the limit above (at least 5 minutes; script restart, gateway outage), no energy is added for that gap (before V1.1.0 the current
power was multiplied with the outage time). A value that did not change is written again after 5 minutes at the latest (less load for
the setState limit of the JavaScript adapter). Every 5 minutes the devices are searched again, so new devices need no restart.

**Year change (January 1st, 00:00):** the monthly and yearly values are copied to `lastYear` and then set to 0. (Before V1.1.0 the monthly values
were not reset, and the monthly values of the new year were added to the old ones.)

---

## Version history of enphase_summary.js (short)
V1.1.0 corrections: year change resets the monthly values, `histValues.solarChargeEnergy_*` reset, `solarChargeEnergyEstimated` daily
reset and `_yesterday`, no energy for gaps longer than 5 minutes, self consumption never negative, start values of `SoC` and
`lifedataState`; V1.2.0 robustness: several systems, single phase systems, no NaN, stale devices, `lastUpdate`, fewer writes, handlers
at the first start, device search every 5 minutes, summary jobs one after the other; V1.2.1 battery balance: self consumption limited to
the consumption, autarky max. 100 % (summed values of earlier days with battery charging are too high), new datapoint
`powerflow.gridCharging`, the warning for old devices is logged once per device; V1.2.2 coupling to the livedata reading of the local script, limits
from the polling intervals, `gridCharging` is reset when no livedata arrive; V1.2.4 energy sums with 0.001 Wh, daily autarky max. 100 %; V1.2.5 limit for old devices from the med interval.

## Version history of enphase_cloud.js (short)
V3.5.5 log level datapoint; V3.5.6 - V3.6.2 stability, token handling, API limits, device interval, monthly budget;
V3.6.3 random time offset, English log texts; V3.6.4 robust against faulty datapoints and HTML error pages; V3.6.5 HTTP 401 per endpoint, certificate fingerprint; V3.6.6 probe: 3 x 401 in a row before a token renewal; V3.6.7 status `tlsChanged`; V3.6.8 status `lastUpdate.livedata` (trigger for the summary); V3.6.9 attribute with an empty name is skipped without a warning;
V3.6.5 datapoints are never deleted, `last_update`; V3.6.6 no start warning for the new `api_monthly_limit` datapoint; V3.6.7 `_str` datapoints only for time stamp values.
The complete history is in the header of the script.

## Known limits
* The free cloud plan allows 1000 requests per month and 10 per minute; local polling has no such limit.
* The local API needs a token; the token brief of Enphase is linked in the main README.
* The scripts were developed against one system (IQ Gateway with microinverters, optionally IQ batteries). Systems with other
  components (EV charger, generator, three phases) may show additional or differently named datapoints.
