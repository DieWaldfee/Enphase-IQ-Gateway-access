// -------------------------------------------------------------------------------------------------------------------
// reference: https://forum.iobroker.net/topic/66908/enphase-envoy-iq-gateway-solar-blockly-skript/10?_=1757761762260
// thanks to gregj for the basic development and steffe-s for the further development
// this script transfers the blockly implementation into plain javascript
// -------------------------------------------------------------------------------------------------------------------
// This script reads the data from an Enphase Envoy IQ Gateway and writes it to the corresponding states in ioBroker
// -------------------------------------------------------------------------------------------------------------------
// Prerequisites:
// - An Enphase Envoy IQ Gateway
// - An ioBroker installation with the adapter "javascript" (npm module "node-fetch@2" under "Additional npm modules")
// - The Envoy must be reachable from the ioBroker host (ping test)
// - The Envoy must be configured to allow requests from the ioBroker host (see Envoy documentation)
// -------------------------------------------------------------------------------------------------------------------
// Configuration:
// - Enter username, password, serial number and IP address of the Envoy in the datapoints
//   0_userdata.0.enphase.config.local.credentials.* (created at the first start)
// - Set the polling intervals in SECONDS in the datapoints 0_userdata.0.enphase.config.local.polling.*
//   (highPollingIntervalSec, medPollingIntervalSec, lowPollingIntervalSec); the values are checked at start
//   and changes need a restart of the script
// - The log level (0-3) is set in the datapoint 0_userdata.0.enphase.config.local.config.debug_level (no restart needed)
// -------------------------------------------------------------------------------------------------------------------
// Version 0.0.1 - initial version by greoj
// Version 0.0.2 - lifedata added by steffe-s
// Version ... - further development by steffe-s
// Version 0.1.0 - complete transfer into plain javascript by Matthias Rauchschwalbe
// Version now monitored by GitHub - see stable release
// Version 3.5.0 - single connection to the gateway: one shared https agent (maxSockets 1) and a dispatcher that
//                 executes exactly one job at a time (OneConnect, Issue #42)
//               - polling intervals in seconds instead of minutes + seconds (Issue #43)
//               - configuration is validated at start (abort with error message), changes at runtime need a restart
// Version 3.5.1 - bugfix: warning 'State ... _str not found' (e.g. livedata.tasks.timestamp_str) in IObSetState: the
//                 human readable date state (<field>_str) is now created if it does not exist yet, e.g. when the
//                 timestamp value was outside the valid range before (new gateway firmware)
// Version 3.5.2 - setState rate monitor: the script counts its own setState/createState calls in a sliding 60 s window
//                 and reads maxSetStatePerMinute of the JavaScript adapter instance. The adapter stops a script that
//                 exceeds this limit in 2 consecutive minutes - the script now warns before (>= 80 % of the limit)
//               - new datapoints status.local.setStatesLastMinute (current value) and
//                 status.local.setStatesLastMinutePeak (maximum since script start)
// Version 3.5.4 - token self-healing: an HTTP 401 / "unauthorized" response of the gateway is now a failed request
//                 (before: counted as success with empty data, so an expired token was only replaced at midnight)
//                 and starts a token renewal at the Enphase cloud (at most once per 10 min, outside the dispatcher)
//               - if the gateway still rejects the token after 3 renewals, an error message tells the user what to
//                 check and to stop and start the script (repeated at most once per hour)
//               - new status datapoint status.local.tokenRenewalAttempts (renewals since the last accepted response)
//               - timeout of 15 s for the requests to the Enphase cloud (token renewal could hang before)
//               - error messages of the gateway requests contain the requested endpoint (path)
// Version 3.5.5 - start message with the script version and the log level, also written at log level 0
//                 ("Enphase Local script V3.5.5 started (log level 0)"), same style as enphase_cloud.js
// Version 3.5.6 - stability
//               - watchdog: a request has an overall time limit of 30 s and the response handlers also react on an aborted or
//                 closed connection; a job that does not finish within 5 minutes is aborted and the connection is closed
//                 (before: the script could stop polling without any message)
//               - one faulty datapoint (e.g. an attribute name that is empty after cleaning) no longer aborts the cycle:
//                 the attribute is skipped with one warning per path
//               - the HTTP status of the gateway is evaluated: 403/404 pauses the endpoint for 24 h (one warning, not counted
//                 as error, no false 'gateway offline'); other HTTP errors (>= 400) are failed requests
//               - first start: datapoints that were just created get their default value before they are read (no
//                 'getState not found' warning, no stop with 'Error reading polling intervals')
//               - HTTP 401: the remaining requests of the cycle are skipped (one error line instead of up to 10)
//               - the keep-alive connection to the gateway is closed when the script is stopped (onStop)
//               - secrets are masked in the log (token, session id), error pages are logged shortened, no HTML escaping of
//                 log texts
//               - token request: a login answer without session_id is reported; the token length limit is raised to 4096
//               - the daily token renewal runs at a random time within -2 ... +2 minutes around midnight
// Version 3.6.0 - log level as datapoint config.local.config.debug_level (0-3, default 0), effective immediately; the start
//                 message with version and log level is written after reading it
//               - log level 0: one info line per hour ("Cyclic data fetched in the last hour: ...") shows that the cycles run
//               - log level 3 starts with a warning (the answers contain serial numbers of the devices)
//               - another type of an existing datapoint sets it to 'mixed' once (warning per path)
//               - header: prerequisites corrected (node-fetch@2, the adapter http is not needed)
// Version 3.6.1 - HTTP 403/404: an endpoint is paused (6 h) only after 3 such answers in a row (a single 404 can happen while the
//                 gateway boots); the livedata endpoint is never paused; a 404/403 of livedata triggers the sc_stream enable
//               - a single failing endpoint (HTTP error, invalid answer) no longer causes 'gateway offline': offline is only
//                 declared if all requests of a cycle fail or a network error occurs; an endpoint that fails 5 times in a row
//                 is requested only every 10 minutes (one warning), the polling of the other endpoints is not slowed down
//               - a GET that hits a connection closed by the gateway (ECONNRESET, socket hang up) is repeated once
//               - missing or wrong node-fetch (version 3) is reported with a hint instead of a stack trace
//               - after an aborted job (watchdog) the next job starts only when the aborted one has ended (at most 2 min)
//               - log level 0: one info line after the first complete round of all three cycles ("Initial data fetched: ...");
//                 the hourly line names paused endpoints
// Version 3.6.3 - a single endpoint that hangs or fails (timeout, closed connection, HTTP error) no longer causes 'gateway offline':
//                 the gateway counts as failed only if ALL requests of a cycle fail; network errors count for the per-endpoint
//                 backoff as well (5 failures in a row -> requested every 10 min); the backoff counters are cleared when a cycle
//                 fails completely (the gateway itself is out) so that no endpoint stays in backoff after an outage
//               - the first read of /ivp/eh/devs is repeated every 10 min (at most 4 times, as the system list in enphase_cloud.js)
//                 if the gateway was not reachable at the script start
//               - missing token at the script start: a new token is requested every 10 min until it is received (independent of a 401)
//               - the med and low cycle are no longer skipped silently while a failed cycle slows down the high cycle (data gap of a
//                 whole interval)
//               - system clock set back: the polling schedule is restarted instead of waiting for the clock to catch up
//               - '_str' (date) datapoints only for timestamp-like values: counters/energy/power attributes in the range of a unix
//                 timestamp are no longer converted
//               - the answer of the gateway is no longer serialized to text and parsed again (less CPU load for large answers)
// Version 3.6.4 - Enphase login: wrong user name or password stops the script with an error message (no endless login attempts);
//                 all token requests (after a 401, missing token at the start) are limited to 3 per hour
//               - no requests to the gateway while there is no token (no 401 answers, no misleading 'token rejected' error)
//               - system clock jumps: elapsed times can no longer be negative (token renewal, sc_stream enable and the setState
//                 monitor stay usable after the clock was set back); after a clock jump forward or a long pause the schedule is
//                 restarted without the warning 'intervals too short'
//               - code cleanup of the low and med cycle
// -------------------------------------------------------------------------------------------------------------------
// Version 3.6.5 - HTTP 401 for a single request of a cycle (e.g. an endpoint that needs another permission) no longer skips the
//                 rest of the cycle and no longer starts a token renewal: warning, the cycle is continued; the endpoint is paused
//                 for 6 h after 3 cycles in a row. Only 3 rejected requests in a row within one cycle count as token problem
//               - timestamp detection: names ending in 'ts' (e.g. ...Watts, ...Counts) are no longer taken as time stamps
//                 (only 'ts', '_ts', '...Ts' and the other time names)
//               - new status datapoint status.local.tokenMissing (true while there is no token and no request is sent)
//               - wrong Enphase login: the answer text of Enphase is part of the error message
//               - TLS: fingerprint of the gateway certificate is stored at the first contact (config.tls_fingerprint, trust on
//                 first use); a changed certificate is reported as warning (the connection is still used)
// Version 3.6.6 - gateway probe (while the gateway is marked offline): a single HTTP 401 no longer starts a token renewal; only
//                 3 probe answers in a row with 401 count as rejected token (as in the cycles: the 401 of some firmware versions
//                 is sporadic and must not cause token renewals)
//               - certificate fingerprint: the comparison ignores colons and upper/lower case (hand-entered values)
//               - message of the endpoint pause after HTTP 401 reworded (cause can be the firmware as well)
//               - timestamp names: '...At' (e.g. lastReportAt) is recognized as time stamp as well
// Version 3.6.7 - new status datapoint status.local.tlsChanged: true while the certificate of the gateway differs from the stored
//                 fingerprint (for a notification); false again after the datapoint config.tls_fingerprint was cleared
// Version 3.6.8 - new status datapoint status.local.lastUpdate.livedata (unix time in ms): written after every successful livedata
//                 request when all meter values are stored; trigger for enphase_summary.js (V1.2.2) and shows how old the
//                 power values are
// Version 3.6.9 - an attribute with an EMPTY name in a gateway answer (e.g. below livedata.dry_contacts) is skipped without a warning;
//                 at log level 1 or higher it is reported once as info with its value. A name that is empty only after cleaning
//                 (it had characters, but none is allowed) is still a warning
// Note: extracted values are in milliWatt (1/1000 W), so a value of 1000 equals 1 Watt

// Import required modules
let fetch = null;
try {
   const fetchModule = require('node-fetch');
   fetch = typeof fetchModule === 'function' ? fetchModule : fetchModule && typeof fetchModule.default === 'function' ? fetchModule.default : null;
} catch (err) {
   log('Module node-fetch could not be loaded: ' + (err instanceof Error ? err.message.split('\n')[0] : String(err)), 'error');
}
if (!fetch) {
   log('node-fetch is not usable - script stopped. Please add "node-fetch@2" (version 2, not 3) under "Additional npm modules" in the settings of the JavaScript adapter and restart the adapter', 'error');
   stopScript();
   return;
}
const querystring = require('querystring');
const https = require('https');

// -------------------------------------------------------------------------------------------------------------------
// user configurable variables :: please adjust to your needs
// -------------------------------------------------------------------------------------------------------------------
// ENPHASE ENVOY/IQ GATEWAY LOADER Requires >=v7 of Envoy API (i.e. current token authentication method)
// *** USER INPUT ***
let debug = 0; // Log level (0=normal, 1=info, 2=advanced, 3=debug) - set by the datapoint config.local.config.debug_level
let bearer_token = ''; // Add existing Envoy token (optional, default='') will be created automatically if empty

// script version - shown in the start message
const SCRIPT_VERSION = 'V3.6.9';

// -------------------------------------------------------------------------------------------------------------------
// initialization of variables
// -------------------------------------------------------------------------------------------------------------------
// polling intervals in seconds - read from the datapoints at start (limits and defaults: see below)
let lowPollingIntervalSec = 900; // Polling interval in seconds (min: 60, max: 3600; default 900)
let medPollingIntervalSec = 300; // Polling interval in seconds (min: 60, max: 3600; default 300)
let highPollingIntervalSec = 30; // Polling interval in seconds (min: 10, max: 3600; default 30)
// Defaults and limits are the single source for datapoint creation, validation and error message.
// Rule: highPollingIntervalSec < medPollingIntervalSec < lowPollingIntervalSec (strict)
const POLLING_LEVELS = ['high', 'med', 'low']; // order = priority if two cycles are due at the same time
const POLLING_DEFAULTS = { high: 30, med: 300, low: 900 }; // seconds
const POLLING_LIMITS = {
   high: { min: 10, max: 3600 },
   med: { min: 60, max: 3600 },
   low: { min: 60, max: 3600 },
}; // seconds
// dispatcher: all gateway requests are executed one after another by a single timer
const DISPATCH_TICK_MS = 1000; // Dispatcher checks once per second whether a job is due
const START_OFFSET_SEC = { high: 0, med: 13, low: 45 }; // first run of each cycle after script start (seconds)
/** Time since ts in ms. A negative difference (system clock set back) counts as 'long ago', so that no timer can block. */
function elapsedSince(ts) {
   const d = Date.now() - ts;
   return d < 0 ? Infinity : d;
}
let tokenRetryTimer = null; // retry of a missing token (cleared as soon as a token is received)
let startupRetryTimer = null; // retry of the first read of /ivp/eh/devs
let dispatcherTimer = null; // timer of the dispatcher (cleared in stopMyScript)
// http response and error count
let skipHighCycles = 0; // high cycles to skip after a failed cycle (slows down polling while the gateway does not answer)
let http_resp_data = null; // answer of the last successful request (parsed JSON object)
// gateway offline detection
let consecutiveErrors = 0; // Counts consecutive network errors for gateway offline detection
let gatewayOffline = false; // True when gateway is detected as offline/rebooting
let lastCycleErrors; // failed requests of the last executed cycle (undefined if the cycle did not run) - for status datapoints
const MAX_CONSECUTIVE_ERRORS = 3; // Number of consecutive errors before marking gateway as offline
const REQUEST_TIMEOUT_MS = 10000; // Idle timeout for HTTP requests in milliseconds (10 sec)
const REQUEST_TOTAL_TIMEOUT_MS = 30000; // overall time limit of one request (30 sec)
const JOB_WATCHDOG_MS = 300000; // a dispatcher job that runs longer than this is aborted (5 min)
// token self-healing after an HTTP 401 of the gateway
const TOKEN_RENEWAL_COOLDOWN_MS = 600000; // at most one token renewal every 10 min after a 401
const TOKEN_REQUESTS_PER_HOUR = 3; // upper limit of all token requests at the Enphase cloud per hour (Enlighten may lock the account)
let tokenRequestTimes = []; // times (ms) of the token requests of the last hour
let lastTokenLimitLog = 0; // time of the last message about the limit
let loginStopped = false; // the script was stopped because of an invalid login
let tokenLoginInvalid = false; // set by renewEnvoyToken: the Enphase login rejected user name / password
let tokenLoginMessage = ''; // answer text of Enphase for the rejected login (for the error message)
const TOKEN_RENEWAL_MAX_ATTEMPTS = 3; // renewals without success before the user gets the restart instruction
const TOKEN_ERROR_REPEAT_MS = 3600000; // repeat the restart instruction at most once per hour
const ENLIGHTEN_TIMEOUT_MS = 15000; // timeout of the requests to the Enphase cloud (token renewal)
let lastTokenRenewal = 0; // time of the last token renewal (ms, 0 = none yet)
let tokenRenewalRunning = false; // true while a token renewal is running
let tokenRenewalAttempts = 0; // renewals after a 401 since the last response accepted by the gateway
let lastTokenRenewalOk = null; // result of the last renewal (true / false / null = none yet)
let lastTokenErrorLog = 0; // time of the last restart instruction (ms)
let dpPrefix = '0_userdata.0.enphase.local.'; // Prefix for ioBroker datapoints
const dpStatusPath = '0_userdata.0.enphase.status.local.'; // datapoint path for the status of the polling
// setState rate monitor: the JavaScript adapter stops a script that calls setState more than maxSetStatePerMinute times
// per minute in 2 consecutive minutes. The calls are counted in a sliding 60 s window (one bucket per second).
const SETSTATE_WARN_RATIO = 0.8; // warn at 80 % of the limit
const SETSTATE_CHECK_MS = 10000; // check interval
const SETSTATE_GRACE_MS = 90000; // no warning in the start phase (the adapter tolerates one minute above the limit)
const SETSTATE_WARN_REPEAT_MS = 3600000; // repeat the warning at most once per hour
const setStateBuckets = new Array(60).fill(0);
let setStateLastSec = Math.floor(Date.now() / 1000);
let setStateLimit = 1000; // maxSetStatePerMinute of the JavaScript adapter (read from the instance object)
let setStatePeak = 0; // maximum of calls in 60 s since script start
let setStateLastWarn = 0;
const setStateMonitorStart = Date.now();
let setStateMonitorTimer = null; // timer of the monitor (cleared in stopMyScript)
function rotateSetStateBuckets() {
   const sec = Math.floor(Date.now() / 1000);
   if (sec < setStateLastSec) setStateBuckets.fill(0); // system clock set back: start counting again
   const steps = Math.min(sec - setStateLastSec, 60);
   for (let i = 1; i <= steps; i++) setStateBuckets[(setStateLastSec + i) % 60] = 0; // clear expired seconds
   setStateLastSec = sec;
   return sec;
}
/** Counts one setState/createState call (the adapter counts every call, also if the value is unchanged). */
function countSetState() {
   setStateBuckets[rotateSetStateBuckets() % 60]++;
}
/** setState/createState with counting - used for all cyclic writes. */
function setStateC(id, val, ack) {
   countSetState();
   setState(id, val, ack);
}
function createStateC(id, val, force, common) {
   countSetState();
   createState(id, val, force, common);
}
/** Number of counted calls in the last 60 s. */
function setStatesLastMinute() {
   rotateSetStateBuckets();
   return setStateBuckets.reduce((a, b) => a + b, 0);
}
// credentials for enphase IQ Gateway
const dpBasicConfigPath = '0_userdata.0.enphase.config.local.'; // datapoint path to store the values
const dpCredentialsPath = dpBasicConfigPath + 'credentials.'; // datapoint path to store user credentials
const dpPollingPath = dpBasicConfigPath + 'polling.'; // datapoint path to store polling intervals
const SC_STREAM_ENABLE_BODY = JSON.stringify({ enable: 1 }); // body of the POST to enable the livedata stream
// endpoint for a single call
let ivp_eh_devs = '/ivp/eh/devs'; // URL path to get EH devs from local Envoy
// endpoint for low frequency calls
let ivp_device_list = '/ivp/ensemble/device_list'; // URL path to get device list from local Envoy
let ivp_meters_status = '/ivp/meters'; // URL path to get meters data from local Envoy
// endpoint for med frequency calls
let ivp_prod = '/ivp/meters/reports/production'; // URL path to get production data from local Envoy
let ivp_cons = '/ivp/meters/reports/consumption'; // URL path to get consumption data from local Envoy
let ivp_production = '/production.json'; // URL path to get production data (old URL, but includes "day" counter "whToday")
let ivp_inverters = '/api/v1/production/inverters'; // URL path to get inverter data from local Envoy
let ivp_production_v1 = '/api/v1/production'; // URL path to get production data from local Envoy
let ivp_inventory = '/ivp/ensemble/inventory'; // URL path to get inventory data from local Envoy
// endpoint for high frequency calls
let ivp_read = '/ivp/meters/readings'; // URL path to get meter readings from local Envoy
let ivp_grid_reading = '/ivp/meters/gridReading'; // URL path to get grid reading from local Envoy
let ivp_pdm_energy = '/ivp/pdm/energy'; // URL path to get PDM energy data from local Envoy
let ivp_livedata = '/ivp/livedata/status'; // URL path to get livedata from local Envoy
// endpoint to access lifedata stream
let ivp_livedata_stream = '/ivp/livedata/stream'; // URL path to get livedata stream from local Envoy
const MIN_VALID_TIMESTAMP = 1685000000; // unix timestamp -> seconds since 1970-01-01 :: 1685000000 ≈ Juni 2023
const MAX_VALID_TIMESTAMP = 4100000000; // unix timestamp -> seconds since 1970-01-01 :: 4100000000 ≈ Januar 2100

// -------------------------------------------------------------------------------------------------------------------
// log level (datapoint), start message, helpers
// -------------------------------------------------------------------------------------------------------------------
const dpTlsFingerprint = dpBasicConfigPath + 'config.tls_fingerprint'; // SHA-256 fingerprint of the gateway certificate (trust on first use)
const dpDebug = dpBasicConfigPath + 'config.debug_level'; // datapoint path to store the log level (0-3)
function toLogLevel(v) {
   const n = Number(v);
   return [0, 1, 2, 3].includes(n) ? n : 0;
}
function warnIfLevel3() {
   if (debug >= 3) {
      log('Log level 3: complete gateway answers are logged and contain serial numbers of your devices - remove them before posting a log in a forum', 'warn');
   }
}
const warnedKeys = new Set();
/** Logs a warning only once per key (script run). */
function warnOnce(key, text) {
   if (warnedKeys.has(key)) return;
   warnedKeys.add(key);
   log(text, 'warn');
}
/** Current log level (the parameter `debug` of IObSetState/IObSetAttr hides the global variable and is 0 in the calls). */
function logLevel() {
   return debug;
}
/** Shortens a text to one line (for log lines). */
function shortText(text, max = 200) {
   const t = String(text).replace(/\s+/g, ' ').trim();
   return t.length > max ? t.substring(0, max) + '...' : t;
}
if (!existsState(dpDebug)) {
   await createStateAsync(dpDebug, 0, {
      type: 'number',
      role: 'value',
      read: true,
      write: true,
      min: 0,
      max: 3,
      def: 0,
      desc: 'Log level: 0 = normal (hourly summary, warnings, errors), 1 = info, 2 = advanced, 3 = debug',
   });
}
if (!existsState(dpTlsFingerprint)) {
   await createStateAsync(dpTlsFingerprint, '', {
      type: 'string',
      role: 'text',
      read: true,
      write: true,
      def: '',
      desc: 'SHA-256 fingerprint of the gateway certificate, stored at the first contact (trust on first use). A changed certificate is reported as warning. Clear this datapoint to accept a new certificate.',
   });
}
{
   const st = await getStateAsync(dpDebug);
   if (!st || st.val === null || st.val === undefined) await setStateAsync(dpDebug, 0, true);
   debug = toLogLevel(st && st.val !== null && st.val !== undefined ? st.val : 0);
}
log('Enphase Local script ' + SCRIPT_VERSION + ' started (log level ' + debug + ')', 'info');
warnIfLevel3();
on({ id: dpDebug, change: 'ne' }, (obj) => {
   const n = toLogLevel(obj.state ? obj.state.val : 0);
   if (n === debug) return;
   debug = n;
   log('Log level changed to ' + debug, 'info');
   warnIfLevel3();
});

// -------------------------------------------------------------------------------------------------------------------
// create datapoints for credentials if not existing
// -------------------------------------------------------------------------------------------------------------------
// Create credentials datapoints if not existing, and wait for creation to finish
async function ensureCredentialsStates() {
   if (!existsState(dpCredentialsPath + 'username')) {
      await createStateAsync(dpCredentialsPath + 'username', '', {
         type: 'string',
         role: 'text',
         read: true,
         write: true,
         desc: 'Please enter your Enphase Enlighten username here',
      });
   }
   if (!existsState(dpCredentialsPath + 'password')) {
      await createStateAsync(dpCredentialsPath + 'password', '', {
         type: 'string',
         role: 'text',
         read: true,
         write: true,
         desc: 'Please enter your Enphase Enlighten password here',
      });
   }
   if (!existsState(dpCredentialsPath + 'serial_no')) {
      await createStateAsync(dpCredentialsPath + 'serial_no', '', {
         type: 'string',
         role: 'text',
         read: true,
         write: true,
         desc: 'Please enter the 12 digit serial number of your Enphase Envoy device here',
      });
   }
   if (!existsState(dpCredentialsPath + 'gateway_ip')) {
      await createStateAsync(dpCredentialsPath + 'gateway_ip', '', {
         type: 'string',
         role: 'text',
         read: true,
         write: true,
         desc: 'Please enter the IP address of your Enphase Envoy gateway device here',
      });
   }
}
await ensureCredentialsStates();
if (debug > 0) log('credentials, serial_no and gateway_ip datapoints created', 'info');

// -------------------------------------------------------------------------------------------------------------------
// create polling datapoints (seconds), migrate old values, create status datapoints
// -------------------------------------------------------------------------------------------------------------------
/** @param {string} level - 'high' | 'med' | 'low' */
function pollingStateName(level) {
   return level + 'PollingIntervalSec';
}
/** common attributes of the polling datapoints (seconds) */
function pollingCommon(level) {
   const names = { high: 'High', med: 'Medium', low: 'Low' };
   const lim = POLLING_LIMITS[level];
   return {
      read: true,
      write: true,
      type: 'number',
      role: 'value',
      def: POLLING_DEFAULTS[level],
      min: lim.min,
      max: lim.max,
      unit: 's',
      desc:
         names[level] + ' frequency polling interval in seconds (min: ' + lim.min + ', max: ' + lim.max +
         ', default: ' + POLLING_DEFAULTS[level] + ')',
   };
}
/**
 * Updates attributes of an existing datapoint's common part only if one of them differs.
 * Uses createState with forceCreation (always allowed) instead of extendObject, which is blocked by default in
 * the javascript adapter. Existing attributes (e.g. custom settings) and the current value are kept.
 */
async function updateCommonIfChanged(id, common) {
   const obj = getObject(id);
   if (!obj || !obj.common) return;
   const changed = Object.keys(common).some((key) => obj.common[key] !== common[key]);
   if (!changed) return;
   const current = getState(id);
   const initial = current && current.val !== null && current.val !== undefined ? current.val : undefined;
   await createStateAsync(id, initial, true, Object.assign({}, obj.common, common));
}
/** Creates the read-only status datapoints (written by the dispatcher). */
async function ensureStatusStates() {
   const defs = [
      ['gatewayOffline', { type: 'boolean', role: 'indicator', def: false, desc: 'True while the gateway offline detection is active' }, false],
      ['consecutiveErrors', { type: 'number', role: 'value', def: 0, desc: 'Consecutive cycles with errors' }, 0],
      ['tokenRenewalAttempts', { type: 'number', role: 'value', def: 0, desc: 'Token renewals after HTTP 401 since the last response accepted by the gateway (> 3: self-healing failed, see log)' }, 0],
      ['tokenMissing', { type: 'boolean', role: 'indicator', def: false, desc: 'True while there is no token: no requests are sent to the gateway until a token is received' }, false],
      ['tlsChanged', { type: 'boolean', role: 'indicator', def: false, desc: 'True while the certificate of the gateway differs from the stored fingerprint (config.tls_fingerprint); clear that datapoint to accept the new certificate' }, false],
      ['lastUpdate.livedata', { type: 'number', role: 'date', unit: 'ms', def: 0, desc: 'Time of the last successful livedata request (unix time in ms) - all meter values are stored; trigger for enphase_summary.js' }, 0],
      ['pendingJobs', { type: 'number', role: 'value', def: 0, desc: 'Number of waiting one-time and event jobs' }, 0],
      ['setStatesLastMinute', { type: 'number', role: 'value', def: 0, desc: 'setState calls of this script in the last 60 s (limit: maxSetStatePerMinute of the JavaScript adapter)' }, 0],
      ['setStatesLastMinutePeak', { type: 'number', role: 'value', def: 0, desc: 'Maximum of setState calls in 60 s since script start' }, 0],
   ];
   for (const level of POLLING_LEVELS) {
      const p = level + '.';
      defs.push([p + 'lastStart', { type: 'number', role: 'date', unit: 'ms', def: 0, desc: 'Start of the last ' + level + ' cycle (unix time in ms)' }, 0]);
      defs.push([p + 'lastDurationMs', { type: 'number', role: 'value', unit: 'ms', def: 0, desc: 'Duration of the last ' + level + ' cycle' }, 0]);
      defs.push([p + 'lastLagMs', { type: 'number', role: 'value', unit: 'ms', def: 0, desc: 'Wait time between due time and start of the last ' + level + ' cycle' }, 0]);
      defs.push([p + 'lastErrors', { type: 'number', role: 'value', def: 0, desc: 'Failed requests in the last ' + level + ' cycle' }, 0]);
   }
   for (const [name, common, initial] of defs) {
      if (!existsState(dpStatusPath + name)) {
         await createStateAsync(dpStatusPath + name, initial, Object.assign({ read: true, write: false }, common));
      }
   }
}
// Creates the datapoints in seconds if not existing and migrates the old minute values (V3.4.1 and older).
// Old datapoints stay as DEPRECATED. The new values are validated afterwards (validatePollingConfig).
async function readPollingIntervals() {
   // low and med: new = old (min) x 60 if the new datapoint does not exist yet
   for (const level of ['low', 'med']) {
      const newId = dpPollingPath + pollingStateName(level);
      const oldId = dpPollingPath + level + 'PollingInterval';
      if (!existsState(newId)) {
         let initial = POLLING_DEFAULTS[level];
         if (existsState(oldId)) {
            const oldVal = Number(getState(oldId).val);
            if (Number.isFinite(oldVal) && oldVal > 0) {
               initial = oldVal * 60;
               log('Polling interval migrated: ' + level + 'PollingInterval ' + oldVal + ' min -> ' + pollingStateName(level) + ' ' + initial + ' s', 'info');
            }
         }
         await createStateAsync(newId, initial, pollingCommon(level));
      }
   }
   // high: highPollingIntervalSec keeps its name (old range 0-59 s), highPollingIntervalMin > 0 -> sec = min x 60
   const highId = dpPollingPath + pollingStateName('high');
   const highMinId = dpPollingPath + 'highPollingIntervalMin';
   if (!existsState(highId)) {
      await createStateAsync(highId, POLLING_DEFAULTS.high, pollingCommon('high'));
   } else {
      await updateCommonIfChanged(highId, pollingCommon('high')); // new range, unit and description
      const oldMin = existsState(highMinId) ? Number(getState(highMinId).val) : 0;
      if (Number.isFinite(oldMin) && oldMin > 0) {
         await setStateAsync(highId, oldMin * 60, true);
         await setStateAsync(highMinId, 0, true); // marker: migrated
         log('Polling interval migrated: highPollingIntervalMin ' + oldMin + ' min -> ' + pollingStateName('high') + ' ' + oldMin * 60 + ' s', 'info');
      } else if (getState(highId).val === 0) {
         await setStateAsync(highId, POLLING_DEFAULTS.high, true); // old value 0 (= disabled) is below the minimum
         log('Polling interval migrated: highPollingIntervalSec 0 -> ' + POLLING_DEFAULTS.high + ' s (default)', 'info');
      }
   }
   // mark the old datapoints as deprecated
   const deprecated = {
      lowPollingInterval: 'lowPollingIntervalSec',
      medPollingInterval: 'medPollingIntervalSec',
      highPollingIntervalMin: 'highPollingIntervalSec',
   };
   for (const oldName of Object.keys(deprecated)) {
      if (existsState(dpPollingPath + oldName)) {
         await updateCommonIfChanged(dpPollingPath + oldName, {
            desc: 'DEPRECATED since V3.5.0, not used any more, use ' + deprecated[oldName],
         });
      }
   }
   await ensureStatusStates();
}
await readPollingIntervals();
if (debug > 0) log('polling intervals datapoints (seconds) and status datapoints created', 'info');
// A datapoint that has just been created can still be without a value (getState 'not found'): set the default first
async function readValue(id) {
   const st = await getStateAsync(id);
   return st ? st.val : undefined;
}
async function ensureValues() {
   const defaults = [];
   for (const name of ['username', 'password', 'serial_no', 'gateway_ip']) defaults.push([dpCredentialsPath + name, '']);
   for (const level of POLLING_LEVELS) defaults.push([dpPollingPath + pollingStateName(level), POLLING_DEFAULTS[level]]);
   for (const [id, def] of defaults) {
      const v = await readValue(id);
      if (v === null || v === undefined) await setStateAsync(id, def, true);
   }
}
await ensureValues();

// -------------------------------------------------------------------------------------------------------------------
// read credentials from iobroker datapoints
// -------------------------------------------------------------------------------------------------------------------
let envoy_username = ''; // Add your Enphase Enlighten Cloud username (mandatory)
let envoy_password = ''; // Add your Enphase Enlighten Cloud password (mandatory)
let envoy_serial_no = ''; // Add serial no (12 digit) and IP of local Envoy (mandatory)
let envoy_ip = ''; // Add IP of local Envoy (mandatory)
try {
   envoy_username = (await readValue(dpCredentialsPath + 'username')) ?? '';
   envoy_password = (await readValue(dpCredentialsPath + 'password')) ?? '';
   envoy_serial_no = (await readValue(dpCredentialsPath + 'serial_no')) ?? '';
   envoy_ip = (await readValue(dpCredentialsPath + 'gateway_ip')) ?? '';
} catch (error) {
   log('Error reading credentials from datapoints: ' + error.message, 'error');
   stopMyScript();
}

// -------------------------------------------------------------------------------------------------------------------
// check credentials from iobroker datapoints
// -------------------------------------------------------------------------------------------------------------------
if (!envoy_username || !envoy_password || !envoy_serial_no || !envoy_ip) {
   log('⚠️ One or more Enphase credentials are not set – script stopped', 'error');
   log('Please set the Enphase credentials in the corresponding datapoints under ' + dpCredentialsPath, 'info');
   log('Mandatory datapoints are: username, password, serial_no (12 digit), ip (IPv4 address)', 'info');
   log('The script created the necessary datapoints if they did not exist', 'info');
   log('After setting the credentials please restart this script', 'info');
   stopMyScript();
   return; // prevent further execution (parallel call of schedules)
}

// -------------------------------------------------------------------------------------------------------------------
// read and check polling intervals from iobroker datapoints (only at script start)
// -------------------------------------------------------------------------------------------------------------------
/**
 * Checks the three polling intervals. All errors are collected.
 * R1: value is a number | R2: value is an integer | R3: value is within the limits of its level
 * R4: high < med < low (strict)
 * @param {{high: any, med: any, low: any}} values - values read from the datapoints (seconds)
 * @returns {string[]} - list of error texts, empty if the configuration is valid
 */
function validatePollingConfig(values) {
   const errors = [];
   const show = (v) => (v === null || v === undefined || v === '' ? '(empty)' : JSON.stringify(v));
   const isNum = {};
   for (const level of POLLING_LEVELS) {
      const name = pollingStateName(level);
      const v = values[level];
      const lim = POLLING_LIMITS[level];
      isNum[level] = typeof v === 'number' && Number.isFinite(v);
      if (!isNum[level]) {
         errors.push(name + ' = ' + show(v) + ': not a number (R1)');
      } else if (!Number.isInteger(v)) {
         errors.push(name + ' = ' + v + ': not a whole number of seconds (R2)');
      } else if (v < lim.min) {
         errors.push(name + ' = ' + v + ': below minimum (' + lim.min + ' s) (R3)');
      } else if (v > lim.max) {
         errors.push(name + ' = ' + v + ': above maximum (' + lim.max + ' s) (R3)');
      }
   }
   if (isNum.high && isNum.med && values.med <= values.high) {
      errors.push(
         pollingStateName('med') + ' = ' + values.med + ' is not greater than ' + pollingStateName('high') + ' = ' + values.high + ' (R4)'
      );
   }
   if (isNum.med && isNum.low && values.low <= values.med) {
      errors.push(
         pollingStateName('low') + ' = ' + values.low + ' is not greater than ' + pollingStateName('med') + ' = ' + values.med + ' (R4)'
      );
   }
   return errors;
}
/** Builds the one-time error message for an invalid polling configuration. */
function buildPollingErrorMessage(errors) {
   const range = POLLING_LEVELS.map((l) => l + ' ' + POLLING_LIMITS[l].min + '-' + POLLING_LIMITS[l].max).join(' | ');
   const defs = POLLING_LEVELS.map((l) => l + ' ' + POLLING_DEFAULTS[l]).join(' | ');
   return [
      '⚠️ Invalid polling configuration – script stopped',
      ...errors,
      'Allowed range in s: ' + range,
      'Rule: ' + pollingStateName('high') + ' < ' + pollingStateName('med') + ' < ' + pollingStateName('low'),
      'Defaults in s: ' + defs,
      'Please correct the datapoints in ' + dpPollingPath,
      'and restart the script.',
   ].join('\n');
}
const pollingValues = {};
try {
   for (const level of POLLING_LEVELS) {
      pollingValues[level] = await readValue(dpPollingPath + pollingStateName(level));
   }
} catch (error) {
   log('Error reading polling intervals from datapoints: ' + error.message, 'error');
   stopMyScript();
   return; // prevent further execution
}
const pollingErrors = validatePollingConfig(pollingValues);
if (pollingErrors.length > 0) {
   log(buildPollingErrorMessage(pollingErrors), 'error');
   stopMyScript(); // stop script, the datapoint values are not changed
   return; // prevent further execution
}
highPollingIntervalSec = pollingValues.high;
medPollingIntervalSec = pollingValues.med;
lowPollingIntervalSec = pollingValues.low;
if (debug > 0) {
   log('Polling intervals in s: high ' + highPollingIntervalSec + ' | med ' + medPollingIntervalSec + ' | low ' + lowPollingIntervalSec, 'info');
}

// -------------------------------------------------------------------------------------------------------------------
// end this script if a mandatory variable is not set
// -------------------------------------------------------------------------------------------------------------------
function isValidIPv4(ip) {
   // Check if the IP address has valid format
   return /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every((num) => Number(num) >= 0 && Number(num) <= 255);
}
function stopMyScript() {
   // Stop the script and clear schedules
   try {
      clearSchedule(tokenRenewalSchedule);
   } catch (error) {}
   try {
      if (dispatcherTimer) clearInterval(dispatcherTimer);
   } catch (error) {}
   try {
      if (setStateMonitorTimer) clearInterval(setStateMonitorTimer);
      if (tokenRetryTimer) clearInterval(tokenRetryTimer);
      if (startupRetryTimer) clearTimeout(startupRetryTimer);
   } catch (error) {}
   stopScript(); // stop script
}

if (envoy_username === null || envoy_username === undefined || envoy_username === '') {
   log('⚠️ variable envoy_username not set – script stopped', 'error');
   log('Please set the variable envoy_username to your Enphase Enlighten Cloud username', 'info');
   stopMyScript(); // stop script
   return; // prevent further execution (parallel call of schedules)
}
if (envoy_password === null || envoy_password === undefined || envoy_password === '') {
   log('⚠️ variable envoy_password not set – script stopped', 'error');
   log('Please set the variable envoy_password to your Enphase Enlighten Cloud password', 'info');
   stopMyScript(); // stop script
   return; // prevent further execution (parallel call of schedules)
}
if (envoy_serial_no === null || envoy_serial_no === undefined || envoy_serial_no === '') {
   log('⚠️ variable envoy_serial_no not set – script stopped', 'error');
   log('Please set the variable envoy_serial_no to the serial number of your Envoy device', 'info');
   stopMyScript(); // stop script
   return; // prevent further execution (parallel call of schedules)
}
if (!/^\d{12}$/.test(envoy_serial_no)) {
   //check, if exactly 12 digits
   log('⚠️ envoy_serial_no must be exactly 12 digits – script stopped', 'error');
   log(
      'Please check the variable envoy_serial_no. It must contain exactly 12 digits (no letters, no special characters)',
      'info'
   );
   stopMyScript(); // stop script
   return; // prevent further execution (parallel call of schedules)
}
if (envoy_ip === null || envoy_ip === undefined || envoy_ip === '') {
   log('⚠️ variable envoy_ip not set – script stopped', 'error');
   log('Please set the variable envoy_ip to the IP address of your Envoy device', 'info');
   stopMyScript(); // stop script
   return; // prevent further execution (parallel call of schedules)
}
if (!isValidIPv4(envoy_ip)) {
   log('⚠️ envoy_ip is not a valid IPv4 address – script stopped', 'error');
   log('Please check the variable envoy_ip. It must contain a valid IPv4 address (e.g. 192.168.1.1)', 'info');
   stopMyScript(); // stop script
   return; // prevent further execution (parallel call of schedules)
}
if (debug > 0) log('All mandatory variables are set. Proceeding', 'info');

// -------------------------------------------------------------------------------------------------------------------
// get bearer token
// -------------------------------------------------------------------------------------------------------------------
// Check if initial Envoy bearer token needs to be requested from Enphase server
if (bearer_token == '') {
   bearer_token = await renewEnvoyToken(envoy_username, envoy_password, envoy_serial_no, debug);
   noteTokenRequest();
   if (bearer_token == '') {
      if (tokenLoginInvalid) {
         stopOnInvalidLogin();
         return; // prevent further execution
      }
      log('⚠️ No token received at script start – the script requests a token again (at most ' + TOKEN_REQUESTS_PER_HOUR + ' times per hour) until it is received; no requests are sent to the gateway meanwhile', 'warn');
      tokenRetryTimer = setInterval(retryMissingToken, TOKEN_RENEWAL_COOLDOWN_MS);
   }
}

// -------------------------------------------------------------------------------------------------------------------
// basic function: renewEnvoyToken
// -------------------------------------------------------------------------------------------------------------------
// Requests a new Enphase bearer token from the Enphase cloud.
// -------------------------------------------------------------------------------------------------------------------
/**
 * Validates the format of a bearer token.
 * @param {string} token - The token to validate.
 * @returns {boolean} - Returns true if the token is valid, false otherwise.
 */
function isValidToken(token) {
   // Check if the token is a non-empty string
   if (typeof token !== 'string' || token.trim() === '') {
      return false;
   }

   // Check the length of the token (Enphase tokens are JWTs of several hundred characters)
   if (token.length < 50 || token.length > 4096) {
      return false;
   }

   // Check for allowed characters (alphanumeric, dots, dashes, underscores)
   const tokenRegex = /^[a-zA-Z0-9._-]+$/;
   if (!tokenRegex.test(token)) {
      return false;
   }

   return true;
}
/** Parameters:
 * @param {string} envoy_username - Enphase Enlighten Cloud username.
 * @param {string} envoy_password - Enphase Enlighten Cloud password.
 * @param {string} envoy_serial_no - Serial number of the local Envoy device.
 * @param {number} debug - Debug level (0=none, 1=info, 2=advanced, 3=debug).
 * @returns {Promise<string>} - Returns a promise that resolves to the bearer token string.
 */
// -------------------------------------------------------------------------------------------------------------------
async function renewEnvoyToken(envoy_username, envoy_password, envoy_serial_no, debug = 0) {
   // Login request
   const loginData = querystring.stringify({
      'user[email]': envoy_username,
      'user[password]': envoy_password,
   });

   tokenLoginInvalid = false;
   tokenLoginMessage = '';
   if (debug > 0) log('Renew token. 1. Login to enlighten.enphaseenergy.com to get session_id', 'info');

   try {
      const loginResponse = await fetch('https://enlighten.enphaseenergy.com/login/login.json', {
         method: 'POST',
         body: loginData,
         timeout: ENLIGHTEN_TIMEOUT_MS, // node-fetch v2: abort if the Enphase cloud does not answer
         headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
         },
      });
      const responseData = await loginResponse.json();
      if (debug > 1) log('Login response received (session_id ' + (responseData && responseData.session_id ? 'present' : 'missing') + ')', 'info');

      // Token request
      const tokenData = {
         session_id: responseData.session_id,
         serial_num: envoy_serial_no,
         username: envoy_username,
      };
      // Check for invalid login
      if (/^invalid\b/i.test(String(responseData.message || '').trim())) {
         tokenLoginInvalid = true;
         tokenLoginMessage = shortText(responseData.message, 100);
         throw new Error('Invalid username or password');
      }
      if (!responseData.session_id) {
         throw new Error('No session_id received from the Enphase login' + (responseData.message ? ' (' + shortText(responseData.message, 80) + ')' : ''));
      }
      if (debug > 1) log('Login successful', 'info');
      if (debug > 2) log('Proceeding to token request (session_id masked)', 'info');

      if (debug > 0) log('2. Login to entrez.enphaseenergy.com to get new token', 'info');
      const tokenResponse = await fetch('https://entrez.enphaseenergy.com/tokens', {
         method: 'POST',
         body: JSON.stringify(tokenData),
         timeout: ENLIGHTEN_TIMEOUT_MS, // node-fetch v2: abort if the Enphase cloud does not answer
         headers: {
            'Content-Type': 'application/json',
         },
      });
      const tokenRaw = await tokenResponse.text();
      // Validate the token
      if (!isValidToken(tokenRaw)) {
         log('Invalid token received (' + String(tokenRaw).length + ' characters): ' + shortText(tokenRaw, 80), 'error');
         throw new Error('Token validation failed. Received an invalid token');
      }
      if (debug > 1) log('New token received (' + tokenRaw.length + ' characters, not shown)', 'info');
      return tokenRaw;
   } catch (error) {
      log('Error token renewal: ' + error.message, 'error');
      return '';
   }
}

// -------------------------------------------------------------------------------------------------------------------
// basic function: IObSetState
// -------------------------------------------------------------------------------------------------------------------
// Create new or update existing states in IOBroker according to the JSON structure received from local
// Envoy URL (function 'GetEnvoyData).In case of a unix timestamp field this function will create an
// additional IOBroker state to show the unix time in human readable format. The field name of this
// additional field is built from 'fieldname' followed by '_str' (e.g. 'fieldname_str'). The 'id' parameter
// specifies the tree hierarchy in IOBroker e.g. '0_userdata.0.enphase.consumption' in which PV data will
// be populated.
// Note: This function is called by the cyclic program loop below.
// -------------------------------------------------------------------------------------------------------------------
/** Parameters:
 * @param {string} id - ioBroker tree path to insert/update the Envoy information.
 * @param {object} obj - JSON object received from local Envoy URL.
 * @param {number} [debug=0] - Debug level (0=none, 1=info, 2=advanced, 3=debug).
 * @returns {Promise<void>} - Resolves when all states have been set or created.
 */
const stateTypeCache = new Map(); // state id -> type of the datapoint (only known types are cached)
function wantedStateType(value) {
   return typeof value === 'string' || value instanceof String ? 'string' : typeof value === 'boolean' ? 'boolean' : 'number';
}
/** If the type of the received value differs from the type of the datapoint, the datapoint is set to 'mixed' once. */
async function guardStateType(stateId, value) {
   const wanted = wantedStateType(value);
   let t = stateTypeCache.get(stateId);
   if (t === undefined) {
      const o = getObject(stateId);
      t = o && o.common ? o.common.type : undefined;
      if (t !== undefined) stateTypeCache.set(stateId, t);
   }
   if (t === undefined || t === 'mixed' || t === wanted) return;
   await updateCommonIfChanged(stateId, { type: 'mixed' });
   stateTypeCache.set(stateId, 'mixed');
   warnOnce('type:' + stateId, 'Datapoint ' + stateId + ' received a value of type ' + wanted + ' but is of type ' + t + ' - set to type mixed');
}
async function IObSetState(id, obj, debug = 0) {
   // Null oder undefined auf oberster Ebene abfangen
   if (obj === null || obj === undefined) {
      if (debug > 1) log('Writing null/undefined object for id: ' + id, 'info');
      if (existsState(id)) {
         setStateC(id, null, true);
      } else {
         createStateC(id, null, false, { type: 'mixed', read: true, write: true });
      }
      return;
   }
   if (debug > 2) log('IObSetState called with id: ' + id + ' and obj: ' + JSON.stringify(obj), 'info');
   // Loop through all attributes of the given object
   for (const i of Object.keys(obj)) {
      try {
         await IObSetAttr(id, i, obj[i], debug);
      } catch (err) {
         warnOnce('attr:' + id + '.' + i, 'Datapoint ' + id + '.' + i + ' could not be written and is skipped: ' + (err instanceof Error ? err.message : String(err)));
      }
   }
}
/** Writes one attribute (primitive value or nested object) below the given id. */
/**
 * True if a number is a unix timestamp (seconds). The value must be in the valid range (see MIN/MAX_VALID_TIMESTAMP) and the
 * attribute name must not look like a counter (energy, power, ...): such values can be in the same range.
 * A name that looks like a time (time, date, ts, _ts, ...Ts, _at, timestamp) is always accepted.
 */
const TIMESTAMP_NAME = /time|date|(^|[_.-])ts($|[_.-])|_at$|timestamp/i;
const TIMESTAMP_CAMEL = /[a-z0-9](Ts|At)$/; // e.g. readingTs, lastReportAt (case sensitive: 'Watts', 'Counts' do not match)
const COUNTER_NAME = /energy|lifetime|today|sevendays|counter|total|power|watt|hours|_mw|mwh|kwh|_wh|wh_/i;
function isTimestampValue(attr, value) {
   const n = Number(value);
   if (!(new Date(value).getTime() > 0 && n > MIN_VALID_TIMESTAMP && n < MAX_VALID_TIMESTAMP)) return false;
   const nameOnly = String(attr).replace(/lifetime/gi, ''); // ('lifetime' contains 'time')
   if (TIMESTAMP_NAME.test(nameOnly) || TIMESTAMP_CAMEL.test(nameOnly)) return true;
   return !COUNTER_NAME.test(attr);
}
async function IObSetAttr(id, i, value, debug = 0) {
      let attr = i.replace(/[^a-zA-Z0-9._-]+/g, ''); // Clean attribute name to avoid issues in IOBroker
      attr = attr.replace(/\.{2,}/g, '.').replace(/^\.+|\.+$/g, ''); // no empty path segments
      if (!attr) {
         if (String(i).trim() === '') {
            // the gateway sends an attribute without a name (e.g. below livedata.dry_contacts): nothing to store, no warning;
            // log level 1: one info per path with the value
            const emptyKey = 'emptyname:' + id;
            if (logLevel() > 0 && !warnedKeys.has(emptyKey)) {
               warnedKeys.add(emptyKey);
               log('Attribute with an empty name below ' + id + ' is skipped (value: ' + shortText(JSON.stringify(value)) + ')', 'info');
            }
         } else {
            warnOnce('empty:' + id + '.' + i, 'Attribute name "' + i + '" below ' + id + ' is empty after cleaning - skipped');
         }
         return;
      }

      if (typeof value == 'object') {
         // Nested object -> recursive call of IObSetState
         if (debug > 2)
            log('Nested object found for attribute: ' + attr + ' with value: ' + JSON.stringify(value), 'info');
         await IObSetState(id + '.' + attr, value, debug);
      } else {
         // Primitive value (string, number, date) -> create or update state in IOBroker
         if (existsState(id + '.' + attr)) {
            // Existing object => Update
            await guardStateType(id + '.' + attr, value);
            if (typeof value === 'string' || value instanceof String) {
               // value is a string
               if (debug > 1) log('Updating string state: ' + id + '.' + attr + ' with value: ' + value, 'info');
               setStateC(id + '.' + attr, value, true);
            } else if (typeof value === 'boolean') {
               // value is a boolean
               if (debug > 1) log('Updating boolean state: ' + id + '.' + attr + ' with value: ' + value, 'info');
               setStateC(id + '.' + attr, value, true);
            } else {
               // It is a number or date
               if (
                  isTimestampValue(attr, value)
               ) {
                  // value is a date
                  if (debug > 1) log('Updating date state: ' + id + '.' + attr + ' with value: ' + value, 'info');
                  if (debug > 2)
                     log(
                        'Updating additional human readable date state: ' +
                           id +
                           '.' +
                           attr +
                           '_str with value: ' +
                           formatDate(value, 'TT.MM.JJJJ SS:mm:ss'),
                        'info'
                     );
                  setStateC(id + '.' + attr, value, true); // unix timestamp
                  // human readable date; _str state may not exist yet (e.g. value was outside the valid timestamp range before) -> create it
                  const strId = id + '.' + attr + '_str';
                  const strVal = formatDate(value, 'TT.MM.JJJJ SS:mm:ss');
                  if (existsState(strId)) {
                     setStateC(strId, strVal, true);
                  } else {
                     createStateC(strId, strVal, false, { type: 'string', read: true, write: true });
                  }
               } else {
                  // value is a number
                  if (debug > 1) log('Updating number state: ' + id + '.' + attr + ' with value: ' + value, 'info');
                  setStateC(id + '.' + attr, Number(value), true);
               }
            }
         } else {
            // New object => create
            if (typeof value === 'string' || value instanceof String) {
               // value is a string
               if (debug > 1) log('Creating string state: ' + id + '.' + attr + ' with value: ' + value, 'info');
               createStateC(id + '.' + attr, value, false, { type: 'string', read: true, write: true });
            } else if (typeof value === 'boolean') {
               // value is a boolean
               if (debug > 1) log('Creating boolean state: ' + id + '.' + attr + ' with value: ' + value, 'info');
               createStateC(id + '.' + attr, value, false, { type: 'boolean', read: true, write: true });
            } else {
               // It is a number or date
               if (
                  isTimestampValue(attr, value)
               ) {
                  // value is a date
                  if (debug > 1) log('Creating date state: ' + id + '.' + attr + ' with value: ' + value, 'info');
                  if (debug > 2)
                     log(
                        'Creating additional human readable date state: ' +
                           id +
                           '.' +
                           attr +
                           '_str with value: ' +
                           formatDate(value, 'TT.MM.JJJJ SS:mm:ss'),
                        'info'
                     );
                  createStateC(id + '.' + attr, value, false, { type: 'number', read: true, write: true });
                  createStateC(id + '.' + attr + '_str', formatDate(value, 'TT.MM.JJJJ SS:mm:ss'), false, {
                     type: 'string',
                     read: true,
                     write: true,
                  });
               } else {
                  // value is a number
                  if (debug > 1) log('Creating number state: ' + id + '.' + attr + ' with value: ' + value, 'info');
                  createStateC(id + '.' + attr, value, false, { type: 'number', read: true, write: true }); // type set to 'number'; change to 'mixed' if mixed types are expected
               }
            }
         }
      }
   }

// -------------------------------------------------------------------------------------------------------------------
// basic function: GetEnvoyData
// -------------------------------------------------------------------------------------------------------------------
// Fetch PV data from your local Envoy. The JSON response of the given URL will then update (or create
// if not existing) the corresponding states in IOBroker (via function IObSetState)
/**
// Set up HTTPS request options for local Envoy
// @param {string} envoy_ip - The IP address of the Envoy device.
// @param {string} envoy_path - The API path to query on the Envoy device.
// @param {string} bearer_token - The bearer token for authentication.
// @param {string} log_msg - Message to log for this request.
// @param {number} [debug=0] - Debug level (0=none, 1=info, 2=advanced, 3=debug).
// @returns {Promise<boolean>} - Resolves to true if data was fetched and processed successfully, false otherwise.
*/
// Helper function: one HTTPS request to the gateway.
// - resolves with the response body (HTTP < 400)
// - rejects with err.unauthorized = true for HTTP 401 (token rejected -> token self-healing)
// - rejects with err.httpStatus for every other HTTP status >= 400
// - rejects if the connection is aborted/closed before the answer is complete, after an idle time of REQUEST_TIMEOUT_MS
//   or after the overall time limit REQUEST_TOTAL_TIMEOUT_MS (before: such a request could stay open forever)
function httpsRequestAsync(options, body) {
   return new Promise((resolve, reject) => {
      let settled = false;
      let totalTimer = null;
      const finish = (fn, value) => {
         if (settled) return;
         settled = true;
         if (totalTimer) clearTimeout(totalTimer);
         fn(value);
      };
      const req = https.request(options, (res) => {
         let data = '';
         if (typeof res.setEncoding === 'function') res.setEncoding('utf8');
         res.on('data', (chunk) => {
            data += chunk;
         });
         res.on('end', () => {
            const code = res.statusCode;
            if (code === 401) {
               // token rejected by the gateway -> failed request, starts the token self-healing
               const err = new Error('HTTP 401 Unauthorized - token invalid or expired');
               err.unauthorized = true;
               err.httpStatus = 401;
               finish(reject, err);
            } else if (code >= 400) {
               const err = new Error('HTTP ' + code + (res.statusMessage ? ' ' + res.statusMessage : ''));
               err.httpStatus = code;
               finish(reject, err);
            } else {
               finish(resolve, data);
            }
         });
         res.on('error', (error) => finish(reject, error));
         res.on('aborted', () => finish(reject, new Error('Response aborted by the gateway')));
         res.on('close', () => finish(reject, new Error('Connection closed before the response was complete')));
      });
      req.on('socket', (sock) => {
         // new connection (a reused keep-alive connection was checked when it was opened): check the certificate fingerprint
         if (sock && sock.connecting !== false && typeof sock.once === 'function') {
            sock.once('secureConnect', () => {
               try {
                  const cert = sock.getPeerCertificate();
                  if (cert && cert.fingerprint256) checkGatewayCertificate(cert.fingerprint256);
               } catch (e) {}
            });
         }
      });
      totalTimer = setTimeout(() => {
         req.destroy(new Error('Request exceeded the time limit of ' + REQUEST_TOTAL_TIMEOUT_MS + 'ms'));
      }, REQUEST_TOTAL_TIMEOUT_MS);
      req.setTimeout(REQUEST_TIMEOUT_MS, () => {
         req.destroy(new Error('Request timed out after ' + REQUEST_TIMEOUT_MS + 'ms'));
      });
      req.on('error', (error) => finish(reject, error));
      if (body) req.write(body);
      req.end();
   });
}
// Helper function to wrap https.request GET
function httpsRequestAsyncGet(options) {
   return httpsRequestAsync(options, null);
}
// Helper function to wrap https.request POST
function httpsRequestAsyncPost(options) {
   return httpsRequestAsync(options, SC_STREAM_ENABLE_BODY);
}
// Helper funtion checks if the response is an HTML error page instead of JSON/Token
function isHtmlError(response) {
   if (typeof response !== 'string') return false;
   const html = response.toLowerCase();
   return (
      html.includes('<html') ||
      html.includes('<!doctype html') ||
      html.includes('<body') ||
      (html.includes('error') && html.includes('unauthorized'))
   );
}
// Shared HTTPS agent for ALL gateway requests (GetEnvoyData, PostEnvoyData, probeGateway):
// - maxSockets: 1 -> never more than one connection to the gateway at the same time (OneConnect, Issue #42).
//   The dispatcher additionally makes sure that only one request is running at a time.
// - keepAlive: true -> the connection is reused, fewer TLS handshakes
// Background: firmware D8.3.5528.260506 reboots when too many connections are opened at once
let tlsMismatchWarned = '';
/** Fingerprint without colons/spaces in upper case (a hand-entered value may have another format). */
function normalizeFingerprint(x) {
   return String(x).replace(/[^0-9a-f]/gi, '').toUpperCase();
}
/** Called once per new TLS connection to the gateway: stores the fingerprint at the first contact, warns if it changed. */
function checkGatewayCertificate(fp) {
   try {
      if (!fp) return;
      const st = existsState(dpTlsFingerprint) ? getState(dpTlsFingerprint) : null;
      const stored = st && typeof st.val === 'string' ? st.val.trim() : '';
      if (stored === '') {
         setState(dpTlsFingerprint, fp, true);
         setStatus('tlsChanged', false);
         log('Certificate of the gateway ' + envoy_ip + ' seen for the first time - fingerprint stored in ' + dpTlsFingerprint + ' (SHA-256 ' + fp + '). A changed certificate is reported from now on.', 'info');
      } else if (normalizeFingerprint(stored) === normalizeFingerprint(fp)) {
         setStatus('tlsChanged', false);
      } else {
         setStatus('tlsChanged', true);
      }
      if (stored !== '' && normalizeFingerprint(stored) !== normalizeFingerprint(fp) && tlsMismatchWarned !== fp) {
         tlsMismatchWarned = fp;
         log('⚠️ The certificate of the gateway ' + envoy_ip + ' has changed (SHA-256 ' + fp + ', stored: ' + stored + '). ' +
             'Expected after a gateway reset or a firmware update; otherwise check that the IP address belongs to your gateway. ' +
             'The connection is still used. To accept the new certificate, clear the datapoint ' + dpTlsFingerprint + '.', 'warn');
      }
   } catch (e) {}
}
const envoyAgent = new https.Agent({
   keepAlive: true,
   keepAliveMsecs: 1000,
   maxSockets: 1,
   maxFreeSockets: 1,
});

// Endpoint handling (V3.6.1):
// - HTTP 403/404 ENDPOINT_REJECT_LIMIT times in a row: the endpoint is not available on this gateway/firmware and is not requested
//   for ENDPOINT_PAUSE_MS. Such an answer is neither a cycle error nor a reason for 'gateway offline' (a single 404 can happen
//   while the gateway boots). The livedata endpoint is never paused (it is needed to enable the sc_stream).
// - any other failure of an endpoint that is not a network error (HTTP error, invalid answer) ENDPOINT_FAIL_LIMIT times in a row:
//   the endpoint is requested only every ENDPOINT_BACKOFF_MS until it works again. A single failing endpoint does not make the
//   gateway 'offline' and does not slow down the other endpoints.
const ENDPOINT_PAUSE_MS = 6 * 60 * 60 * 1000;
const ENDPOINT_REJECT_LIMIT = 3;
const ENDPOINT_FAIL_LIMIT = 5;
const ENDPOINT_BACKOFF_MS = 10 * 60 * 1000;
const ABANDON_WAIT_MS = 120000; // after an aborted job the next job waits at most this long for it to end
const endpointPausedUntil = new Map(); // path -> time (ms) until which the endpoint is paused (HTTP 403/404)
const endpointRejects = new Map(); // path -> HTTP 403/404 answers in a row
const endpointBackoffUntil = new Map(); // path -> time (ms) until which the endpoint is requested no more (repeated failures)
const endpointFailures = new Map(); // path -> failures (no network error) in a row
const backoffAnnounced = new Set(); // paths for which the backoff warning was logged (until the next success)
const jobStats = { sent: 0, failed: 0 }; // requests of the running job: sent, failed (counted)
let abandonedJob = null; // { state, until } of a job aborted by the watchdog
let lastFailureCounts = true; // false: the last failed request does not count as a cycle error (paused endpoint, skipped after 401)
let lastRequestStatus = 0; // HTTP status of the last failed request (0 = none / network error)
let authFailedInJob = false; // true after AUTH_REJECT_LIMIT requests in a row with HTTP 401: the remaining requests of the job are skipped
let authRejectsInJob = 0; // requests in a row with HTTP 401 in the running job (reset by every other answer of the gateway)
const AUTH_REJECT_LIMIT = 3; // so many requests in a row with HTTP 401 within one job = the token is rejected
const endpointAuthRejects = new Map(); // path -> cycles in a row in which this single endpoint answered HTTP 401
/** Value for 'cycleErrors += ...' after a failed request. */
function failureWeight() {
   return lastFailureCounts ? 1 : 0;
}
/** A new token lifts all pauses and backoffs. */
function clearEndpointHolds() {
   endpointPausedUntil.clear();
   endpointRejects.clear();
   endpointAuthRejects.clear();
   endpointBackoffUntil.clear();
   endpointFailures.clear();
   backoffAnnounced.clear();
}
/** Paths that are currently paused or in backoff (for the hourly log line). */
function heldEndpointList() {
   const now = Date.now();
   const list = new Set();
   for (const [path, until] of endpointPausedUntil) if (until > now) list.add(path);
   for (const [path, until] of endpointBackoffUntil) if (until > now) list.add(path);
   return [...list];
}
/** The gateway itself did not answer: the failure counters and backoffs of the single endpoints are not valid then. */
function clearEndpointBackoffs() {
   endpointFailures.clear();
   endpointBackoffUntil.clear();
   backoffAnnounced.clear();
}
function noteEndpointSuccess(path) {
   endpointRejects.delete(path);
   endpointAuthRejects.delete(path);
   endpointFailures.delete(path);
   endpointBackoffUntil.delete(path);
   backoffAnnounced.delete(path);
}
function noteEndpointFailure(path) {
   if (path === ivp_livedata) return; // the livedata endpoint is always requested
   const n = (endpointFailures.get(path) || 0) + 1;
   endpointFailures.set(path, n);
   if (n >= ENDPOINT_FAIL_LIMIT) {
      endpointBackoffUntil.set(path, Date.now() + ENDPOINT_BACKOFF_MS);
      if (!backoffAnnounced.has(path)) {
         backoffAnnounced.add(path);
         log('⚠️ Endpoint ' + path + ' failed ' + n + ' times in a row (the gateway itself answers) - it is requested only every ' + ENDPOINT_BACKOFF_MS / 60000 + ' min until it works again', 'warn');
      }
   }
}
/**
 * A request was answered with HTTP 401. One or two such answers in a row within a job are no token problem (an endpoint can
 * need another permission): warning, the job is continued, the endpoint is paused after ENDPOINT_REJECT_LIMIT cycles in a row.
 * AUTH_REJECT_LIMIT requests in a row = the token is rejected: the rest of the job is skipped and the token is renewed.
 * @returns {boolean} true if this is a token problem
 */
function handleUnauthorized(ip, path) {
   authRejectsInJob++;
   if (authRejectsInJob >= AUTH_REJECT_LIMIT) {
      authFailedInJob = true; // the remaining requests of this job are skipped
      endpointAuthRejects.clear();
      requestTokenRenewal(path); // HTTP 401 -> token self-healing
      return true;
   }
   let text = '⚠️ Gateway ' + ip + ' answered HTTP 401 for ' + path + ' (' + authRejectsInJob + ' of ' + AUTH_REJECT_LIMIT +
      ' requests in a row) - the cycle is continued; the token is treated as rejected if ' + AUTH_REJECT_LIMIT + ' requests in a row are answered with 401';
   if (path !== ivp_livedata) {
      const n = (endpointAuthRejects.get(path) || 0) + 1;
      endpointAuthRejects.set(path, n);
      if (n >= ENDPOINT_REJECT_LIMIT) {
         endpointPausedUntil.set(path, Date.now() + ENDPOINT_PAUSE_MS);
         text += '. Answered with 401 in ' + n + ' cycles in a row - the endpoint may need another permission or the firmware rejects it; it is not requested for ' + ENDPOINT_PAUSE_MS / 3600000 + ' h';
      }
   }
   log(text, 'warn');
   return false;
}
/** Starts the sc_stream enable job (at most every 10 minutes). */
let lastScStreamRequest = 0;
function requestScStreamEnable() {
   if (elapsedSince(lastScStreamRequest) < 600000) return;
   lastScStreamRequest = Date.now();
   enqueueJob('sc_stream-enable', runScStreamEnable);
}
/** One request; a GET is repeated once if the connection was closed by the gateway (stale keep-alive connection). */
async function requestWithRetry(method, options, log_msg, debug) {
   const run = () => (method === 'POST' ? httpsRequestAsyncPost(options) : httpsRequestAsyncGet(options));
   try {
      return await run();
   } catch (error) {
      if (method === 'GET' && error && (error.code === 'ECONNRESET' || error.code === 'EPIPE' || /socket hang up/i.test(error.message || ''))) {
         if (debug > 1) log(log_msg + 'connection was closed by the gateway - repeating the request once', 'info');
         return await run();
      }
      throw error;
   }
}

// one request to the local envoy (GET, or POST for the livedata stream); the parsed answer is stored in http_resp_data
async function envoyRequest(method, envoy_ip, envoy_path, bearer_token, log_msg, debug = 0) {
   lastFailureCounts = true;
   lastRequestStatus = 0;
   http_resp_data = null;
   if (authFailedInJob) {
      lastFailureCounts = false;
      if (debug > 1) log(log_msg + 'skipped: the gateway rejected the token in this cycle', 'info');
      return false;
   }
   const holdUntil = Math.max(endpointPausedUntil.get(envoy_path) || 0, endpointBackoffUntil.get(envoy_path) || 0);
   // (a hold that is longer than the longest possible pause means that the system clock was set back: ignored)
   if (holdUntil > Date.now() && holdUntil - Date.now() <= ENDPOINT_PAUSE_MS + 60000) {
      lastFailureCounts = false;
      if (debug > 1) log(log_msg + 'skipped: endpoint ' + envoy_path + ' is paused', 'info');
      return false;
   }
   // Set up HTTPS request options for local Envoy
   const options = {
      hostname: envoy_ip,
      port: 443,
      path: envoy_path,
      method: method,
      rejectUnauthorized: false, // Ignore invalid certificate
      agent: envoyAgent,
      headers: { Authorization: `Bearer ${bearer_token}` },
   };
   if (method === 'POST') {
      options.headers['Content-Type'] = 'application/json';
      options.headers['Content-Length'] = Buffer.byteLength(SC_STREAM_ENABLE_BODY);
   } else {
      options.headers.Accept = 'application/json'; // Request JSON response
   }

   if (debug > 0) log(log_msg + '...started', 'info');
   if (debug > 1) log('Query local Envoy IP: ' + envoy_ip + ' ...process started', 'info');
   jobStats.sent++;
   let jsonData;

   // start request and check for errors
   try {
      const response = await requestWithRetry(method, options, log_msg, debug);
      if (debug > 1) log('Query local Envoy IP: ' + envoy_ip, 'info');
      if (debug > 2) log('Response from local Envoy: ' + response, 'info');
      if (isHtmlError(response)) {
         jobStats.failed++;
         log('Error querying local Envoy at IP ' + envoy_ip + ' (' + envoy_path + '): response is HTML error page - not JSON', 'error');
         log('Response (first 200 characters): ' + shortText(response), 'error');
         if (response.toLowerCase().includes('unauthorized')) {
            handleUnauthorized(envoy_ip, envoy_path);
         } else {
            authRejectsInJob = 0; // the gateway answered (no 401)
            noteEndpointFailure(envoy_path);
         }
         return false; // an error page is a failed request
      } else {
         jsonData = JSON.parse(response);
      }
   } catch (error) {
      const status = error && error.httpStatus ? error.httpStatus : 0;
      lastRequestStatus = status;
      let tokenProblem = false;
      if (error && error.unauthorized) tokenProblem = handleUnauthorized(envoy_ip, envoy_path);
      else if (status > 0) authRejectsInJob = 0; // the gateway answered with another HTTP status
      if ((status === 403 || status === 404) && envoy_path !== ivp_livedata) {
         lastFailureCounts = false; // not a cycle error
         const n = (endpointRejects.get(envoy_path) || 0) + 1;
         endpointRejects.set(envoy_path, n);
         if (n >= ENDPOINT_REJECT_LIMIT) {
            endpointPausedUntil.set(envoy_path, Date.now() + ENDPOINT_PAUSE_MS);
            log('⚠️ Gateway ' + envoy_ip + ' answered HTTP ' + status + ' for ' + envoy_path + ' ' + n + ' times in a row - the endpoint is not available on this gateway/firmware and is paused for ' + ENDPOINT_PAUSE_MS / 3600000 + ' h (not counted as error)', 'warn');
         } else if (debug > 0) {
            log('Gateway ' + envoy_ip + ' answered HTTP ' + status + ' for ' + envoy_path + ' (' + n + ' of ' + ENDPOINT_REJECT_LIMIT + ') - not counted as error, the endpoint is paused after ' + ENDPOINT_REJECT_LIMIT + ' such answers in a row', 'info');
         }
         return false;
      }
      jobStats.failed++;
      if (!(error && error.unauthorized)) noteEndpointFailure(envoy_path); // counts for the backoff of this endpoint (network errors too)
      // State management (consecutiveErrors, gatewayOffline) is handled at cycle level by updateGatewayState()
      if (!gatewayOffline && !(error && error.unauthorized && !tokenProblem)) {
         log('⚠️ Error querying gateway at IP ' + envoy_ip + ' (' + envoy_path + '): ' + (error instanceof Error ? error.message : String(error)), 'error');
      }
      return false;
   }

   try {
      authRejectsInJob = 0;
      tokenAccepted(); // valid JSON response = token accepted by the gateway
      noteEndpointSuccess(envoy_path);
      http_resp_data = jsonData;
      if (debug > 2) log('JSON data to be processed: ' + JSON.stringify(jsonData), 'info');
      if (debug > 1) log(log_msg + 'ok', 'info');
      return true;
   } catch (error) {
      if (!gatewayOffline) log(log_msg + (error instanceof Error ? error.message : String(error)), 'error');
      return false;
   }
}
// get envoy data from local envoy
async function GetEnvoyData(envoy_ip, envoy_path, bearer_token, log_msg, debug = 0) {
   return envoyRequest('GET', envoy_ip, envoy_path, bearer_token, log_msg, debug);
}
//get lifedata stream from local envoy
async function PostEnvoyData(envoy_ip, envoy_path, bearer_token, log_msg, debug = 0) {
   return envoyRequest('POST', envoy_ip, envoy_path, bearer_token, log_msg, debug);
}

// -------------------------------------------------------------------------------------------------------------------
// single and cyclic program loop
// -------------------------------------------------------------------------------------------------------------------
// This section sets up a scheduled cyclic loop to periodically fetch photovoltaic (PV) data from the
// local Envoy device. The loop runs at a configurable interval and attempts to retrieve multiple types
// of data (production, consumption, meter readings, etc.). If errors occur during data retrieval, the
// error count is incremented and polling is slowed down to avoid repeated failures. The loop also updates
// or creates corresponding states in ioBroker for each data type fetched.
// -------------------------------------------------------------------------------------------------------------------
/**
 * Updates gateway state after a complete polling cycle.
 * Must be called once per cycle with the total number of failed requests in that cycle.
 * Recovery and offline detection are tracked at cycle level (not per-request) to avoid
 * false recoveries when only the first of several requests in a cycle succeeds.
 * @param {number} cycleErrors - Number of failed GetEnvoyData calls in this cycle.
 */
function updateGatewayState(cycleErrors) {
   lastCycleErrors = cycleErrors; // for the status datapoints
   // The gateway counts as failed only if ALL requests of the cycle failed. A single endpoint that hangs or fails while the
   // gateway answers the other requests is handled per endpoint (backoff) and is no reason for 'offline'.
   const gatewayFailed = cycleErrors > 0 && jobStats.sent > 0 && jobStats.failed >= jobStats.sent;
   if (!gatewayFailed) {
      // The gateway answered (entire cycle succeeded or only single endpoints failed)
      if (consecutiveErrors > 0) {
         if (gatewayOffline) {
            log('✅ Gateway ' + envoy_ip + ' is back online after ' + consecutiveErrors + ' cycle(s) with errors.', 'info');
         }
         consecutiveErrors = 0;
         gatewayOffline = false;
         skipHighCycles = 0;
      }
   } else {
      // all requests of this cycle failed
      consecutiveErrors++;
      skipHighCycles = 1; // the next high cycle is skipped
      clearEndpointBackoffs();
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS && !gatewayOffline) {
         gatewayOffline = true;
         if (tokenRenewalAttempts > 0) {
            log('⚠️ Gateway ' + envoy_ip + ' rejects the token (HTTP 401) – polling paused, the token renewal continues (self-healing), error logging suppressed until recovery.', 'warn');
         } else {
            log('⚠️ Gateway ' + envoy_ip + ' appears to be offline or rebooting – error logging suppressed until recovery.', 'warn');
         }
      }
   }
}
/**
 * Sends a single lightweight HTTP request to check if the gateway SERVICE is responding.
 * Used as recovery probe when gatewayOffline=true instead of running all endpoints.
 * Note: Network reachability alone is not sufficient – the gateway service may still be booting
 * after a reboot even when the host is ping-reachable.
 * @returns {Promise<boolean>} - true if gateway responds with valid JSON, false otherwise.
 */
let probeAuthRejects = 0; // probe answers in a row with HTTP 401
/** A probe answer with HTTP 401: only AUTH_REJECT_LIMIT in a row count as rejected token (sporadic 401 of some firmware versions). */
function probeUnauthorized() {
   probeAuthRejects++;
   if (probeAuthRejects >= AUTH_REJECT_LIMIT) {
      probeAuthRejects = 0;
      requestTokenRenewal('probe ' + ivp_production_v1);
   } else if (debug > 0) {
      log('Gateway probe answered HTTP 401 (' + probeAuthRejects + ' of ' + AUTH_REJECT_LIMIT + ' in a row) - the token is treated as rejected after ' + AUTH_REJECT_LIMIT, 'info');
   }
}
async function probeGateway() {
   const options = {
      hostname: envoy_ip,
      port: 443,
      path: ivp_production_v1, // lightweight endpoint for service probe
      method: 'GET',
      rejectUnauthorized: false,
      agent: envoyAgent,
      headers: {
         Authorization: `Bearer ${bearer_token}`,
         Accept: 'application/json',
      },
   };
   try {
      const response = await httpsRequestAsyncGet(options);
      const responseStr = String(response);
      if (isHtmlError(responseStr)) {
         // A 401/Unauthorized HTML response may indicate an expired token rather than an
         // offline gateway -> common token self-healing (cooldown, restart instruction)
         if (responseStr.toLowerCase().includes('unauthorized') || responseStr.toLowerCase().includes('401')) {
            probeUnauthorized();
         } else {
            probeAuthRejects = 0;
         }
         return false;
      }
      JSON.parse(responseStr); // Valid JSON = service is up and responding
      probeAuthRejects = 0;
      tokenAccepted();
      return true;
   } catch (error) {
      if (error && error.unauthorized) probeUnauthorized(); // HTTP 401
      else if (error && error.httpStatus) probeAuthRejects = 0; // the gateway answered with another HTTP status
      if (error && (error.httpStatus === 403 || error.httpStatus === 404)) return true; // the service answers
      return false; // Service still not responding
   }
}
// -------------------------------------------------------------------------------------------------------------------
// token self-healing (V3.5.3a)
// -------------------------------------------------------------------------------------------------------------------
// A request answered with HTTP 401 (or an "unauthorized" error page) starts a token renewal at the Enphase cloud.
// The renewal runs outside the dispatcher: it does not use the connection to the gateway (OneConnect) and does not
// block the gateway jobs. The new token is used from the next request on. If the gateway still rejects the token
// after TOKEN_RENEWAL_MAX_ATTEMPTS renewals, the user gets an error message with the restart instruction.
// -------------------------------------------------------------------------------------------------------------------
/** Records a token request at the Enphase cloud (for the limit per hour). */
function noteTokenRequest() {
   tokenRequestTimes.push(Date.now());
}
/** True if another token request is allowed (at most TOKEN_REQUESTS_PER_HOUR in the last hour). */
function tokenRequestAllowed() {
   tokenRequestTimes = tokenRequestTimes.filter((t) => elapsedSince(t) < 3600000);
   if (tokenRequestTimes.length < TOKEN_REQUESTS_PER_HOUR) return true;
   if (elapsedSince(lastTokenLimitLog) > 3600000) {
      lastTokenLimitLog = Date.now();
      log('⚠️ Token requests are limited to ' + TOKEN_REQUESTS_PER_HOUR + ' per hour (to protect your Enphase account) - the next request is possible later', 'warn');
   }
   return false;
}
/** The Enphase login rejected user name or password: error message and stop (repeated logins could lock the account). */
function stopOnInvalidLogin() {
   if (loginStopped) return;
   loginStopped = true;
   log('❌ The Enphase login was rejected: invalid user name or password' + (tokenLoginMessage ? ' (answer of Enphase: "' + tokenLoginMessage + '")' : '') + '. The script is stopped to avoid repeated login attempts. ' +
       'Please correct username and password in ' + dpCredentialsPath + ' and start the script again.', 'error');
   stopMyScript();
}
/**
 * Requests a token renewal after a 401 (at most once per TOKEN_RENEWAL_COOLDOWN_MS).
 * @param {string} source - endpoint that answered with 401 (for the log)
 */
function requestTokenRenewal(source) {
   if (!tokenRenewalRunning && tokenRenewalAttempts >= TOKEN_RENEWAL_MAX_ATTEMPTS) logTokenFailure(source);
   if (tokenRenewalRunning || elapsedSince(lastTokenRenewal) < TOKEN_RENEWAL_COOLDOWN_MS) return;
   if (!tokenRequestAllowed()) return;
   tokenRenewalRunning = true;
   lastTokenRenewal = Date.now();
   noteTokenRequest();
   tokenRenewalAttempts++;
   const attemptText =
      tokenRenewalAttempts <= TOKEN_RENEWAL_MAX_ATTEMPTS
         ? 'attempt ' + tokenRenewalAttempts + ' of ' + TOKEN_RENEWAL_MAX_ATTEMPTS
         : 'attempt ' + tokenRenewalAttempts + ', self-healing failed so far - see the error message';
   log('⚠️ Gateway rejected the token (HTTP 401 at ' + source + ') – requesting a new token from the Enphase cloud (' + attemptText + ')', 'warn');
   renewEnvoyToken(envoy_username, envoy_password, envoy_serial_no, debug)
      .then((newToken) => {
         lastTokenRenewalOk = !!newToken;
         if (!newToken && tokenLoginInvalid) {
            stopOnInvalidLogin();
         } else if (newToken) {
            bearer_token = newToken;
            clearEndpointHolds(); // a new token lifts the pauses of endpoints
            log('✅ New token received from the Enphase cloud – it is used from the next request on', 'info');
         } else {
            log('⚠️ Token renewal failed – next attempt in ' + TOKEN_RENEWAL_COOLDOWN_MS / 60000 + ' min at the earliest (at most ' + TOKEN_REQUESTS_PER_HOUR + ' per hour)', 'warn');
         }
      })
      .catch((err) => {
         lastTokenRenewalOk = false;
         log('⚠️ Token renewal failed: ' + (err instanceof Error ? err.message : String(err)), 'warn');
      })
      .finally(() => {
         tokenRenewalRunning = false;
      });
}
/**
 * Retry of a missing token (no token at the script start, e.g. the Enphase cloud was not reachable yet). Runs every
 * TOKEN_RENEWAL_COOLDOWN_MS until a token is available. Does not count as an attempt of the 401 self-healing.
 */
async function retryMissingToken() {
   if (bearer_token !== '') {
      if (tokenRetryTimer) clearInterval(tokenRetryTimer);
      tokenRetryTimer = null;
      return;
   }
   if (tokenRenewalRunning || !tokenRequestAllowed()) return;
   tokenRenewalRunning = true;
   try {
      noteTokenRequest();
      const newToken = await renewEnvoyToken(envoy_username, envoy_password, envoy_serial_no, debug);
      lastTokenRenewal = Date.now();
      lastTokenRenewalOk = !!newToken;
      if (newToken) {
         bearer_token = newToken;
         clearEndpointHolds();
         if (tokenRetryTimer) clearInterval(tokenRetryTimer);
         tokenRetryTimer = null;
         log('✅ Token received from the Enphase cloud – it is used from the next request on', 'info');
      } else if (tokenLoginInvalid) {
         stopOnInvalidLogin();
      }
   } finally {
      tokenRenewalRunning = false;
   }
}
/** Called after every response accepted by the gateway: ends the self-healing. */
function tokenAccepted() {
   if (tokenRenewalAttempts === 0) return;
   log('✅ Gateway ' + envoy_ip + ' accepts the token again – token self-healing successful', 'info');
   tokenRenewalAttempts = 0;
   lastTokenErrorLog = 0;
}
/**
 * Error message if the self-healing failed: what the user should check and that the script has to be restarted.
 * Repeated at most once per TOKEN_ERROR_REPEAT_MS.
 * @param {string} source - endpoint that answered with 401
 */
function logTokenFailure(source) {
   if (elapsedSince(lastTokenErrorLog) < TOKEN_ERROR_REPEAT_MS) return;
   lastTokenErrorLog = Date.now();
   const cause =
      lastTokenRenewalOk === false
         ? 'Cause: the last token renewal at the Enphase cloud failed (see the messages "Error token renewal" above).'
         : 'Cause: the Enphase cloud issued a new token, but the gateway rejects it as well (wrong serial number or gateway not linked to this account?).';
   log(
      [
         '❌ Token self-healing failed: the gateway ' + envoy_ip + ' still rejects the token (HTTP 401 at ' + source + ') after ' +
            tokenRenewalAttempts + ' automatic renewals.',
         cause,
         'Please do the following:',
         '1. Check the credentials in ' + dpCredentialsPath + ' (username, password, serial_no = 12 digit serial number of THIS gateway, gateway_ip).',
         '2. Check that you can log in at https://enlighten.enphaseenergy.com - the Enphase cloud may be disturbed.',
         '3. STOP and START this script in the JavaScript editor. The credentials are only read at the start, and at the start the',
         '   script requests a new token. If bearer_token is set to a fixed token in the section USER INPUT, set it to \'\' first.',
         'Until then the script keeps trying (at most ' + TOKEN_REQUESTS_PER_HOUR + ' token requests per hour); this message is repeated at most once per hour.',
      ].join('\n'),
      'error'
   );
}
// single requests of data (job "startup-eh_devs" of the dispatcher, runs once as the first job)
// If the gateway is not reachable at the script start (e.g. ioBroker and gateway restart after a power cut) the read is repeated
// every STARTUP_RETRY_MS, at most STARTUP_RETRY_MAX times (same rule as the system list in enphase_cloud.js).
const STARTUP_RETRY_MS = 10 * 60 * 1000;
const STARTUP_RETRY_MAX = 4;
let startupRetries = 0;
async function runStartup() {
   // 1. Get PV EH DEVS
   if (await GetEnvoyData(envoy_ip, ivp_eh_devs, bearer_token, 'Get EH DEVS data : ', debug)) {
      if (debug > 1) log('Processing eh devs data', 'info');
      const ehDevsData = http_resp_data;
      await IObSetState(dpPrefix + 'eh_devs', ehDevsData);
      if (startupRetries > 0) log('✅ ' + ivp_eh_devs + ' read successfully after ' + startupRetries + ' retry(ies)', 'info');
      startupRetries = 0;
   } else if (startupRetries < STARTUP_RETRY_MAX) {
      startupRetries++;
      if (startupRetries === 1) {
         log('⚠️ ' + ivp_eh_devs + ' could not be read - trying again every ' + STARTUP_RETRY_MS / 60000 + ' minutes (up to ' + STARTUP_RETRY_MAX + ' times)', 'warn');
      }
      startupRetryTimer = setTimeout(() => enqueueJob('startup-eh_devs', runStartup), STARTUP_RETRY_MS);
   } else {
      log('⚠️ ' + ivp_eh_devs + ' could not be read after ' + STARTUP_RETRY_MAX + ' retries - the datapoints ' + dpPrefix + 'eh_devs are not updated until the script is restarted', 'warn');
   }
}
// Cycle functions: the dispatcher (below) calls them one after another, never in parallel.
// Main cyclic program loop low frequency
async function runLowCycle() {
   try {
      if (gatewayOffline) return; // High-freq cycle handles probe – skip low-freq entirely
      if (debug > 0)
         log('Cyclic polling started (low). Polling interval: ' + lowPollingIntervalSec + ' s', 'info');
      if (debug > 1) log('Fetching data from local Envoy IP: ' + envoy_ip + ' ...process started', 'info');
      let cycleErrors = 0;
      // A. Get PV DEVICE LIST
      if (await GetEnvoyData(envoy_ip, ivp_device_list, bearer_token, 'Get DEVICE LIST data : ', debug)) {
         if (debug > 1) log('Processing device list data', 'info');
         const deviceListData = http_resp_data;
         await IObSetState(dpPrefix + 'device_list', deviceListData);
      } else { cycleErrors += failureWeight(); }
      // B. status meters
      if (await GetEnvoyData(envoy_ip, ivp_meters_status, bearer_token, 'Get Meters status data : ', debug)) {
         if (debug > 1) log('Processing meters status data', 'info');
         const metersStatusData = http_resp_data;
         await IObSetState(dpPrefix + 'meters.status', metersStatusData);
      } else { cycleErrors += failureWeight(); }
      updateGatewayState(cycleErrors);
   } catch (err) {
      log('Error in low freq. polling loop: ' + err.message, 'error');
   }
}
// Main cyclic program loop med frequency
async function runMedCycle() {
   try {
      if (gatewayOffline) return; // High-freq cycle handles probe – skip med-freq entirely
      if (debug > 0)
         log('Cyclic polling started (medium). Polling interval: ' + medPollingIntervalSec + ' s', 'info');
      if (debug > 1) log('Fetching data from local Envoy IP: ' + envoy_ip + ' ...process started', 'info');
      let cycleErrors = 0;
      // 1. Get PV METER PRODUCTION
      if (await GetEnvoyData(envoy_ip, ivp_prod, bearer_token, 'Get Prod. data: ', debug)) {
         if (debug > 1) log('Processing production data', 'info');
         const prodData = http_resp_data;
         await IObSetState(dpPrefix + 'production', prodData);
      } else { cycleErrors += failureWeight(); }
      // 2. Get PV METER CONSUMPTION
      if (await GetEnvoyData(envoy_ip, ivp_cons, bearer_token, 'Get Cons. data: ', debug)) {
         if (debug > 1) log('Processing consumption data', 'info');
         const consData = http_resp_data;
         await IObSetState(dpPrefix + 'consumption', consData);
      } else { cycleErrors += failureWeight(); }
      // 3. Get PV PRODUCTION.JSON
      if (await GetEnvoyData(envoy_ip, ivp_production, bearer_token, 'Get production.json data: ', debug)) {
         if (debug > 1) log('Processing production.json data', 'info');
         // Note: This URL is deprecated but still includes the "whToday" counter
         // which is not included in the new "/ivp/meters/reports/production" URL
         const prodStatData = http_resp_data;
         await IObSetState(dpPrefix + 'prod_stat', prodStatData);
      } else { cycleErrors += failureWeight(); }
      // 4. Get PV MICRO INVERTER
      if (await GetEnvoyData(envoy_ip, ivp_inverters, bearer_token, 'Get Inv. data : ', debug)) {
         if (debug > 1) log('Processing inverter data', 'info');
         const inverterData = http_resp_data;
         await IObSetState(dpPrefix + 'inverter', inverterData);
      } else { cycleErrors += failureWeight(); }
      // 5. Get PV INVENTORY
      if (await GetEnvoyData(envoy_ip, ivp_inventory, bearer_token, 'Get INVENTORY data : ', debug)) {
         if (debug > 1) log('Processing inventory data', 'info');
         const inventoryData = http_resp_data;
         await IObSetState(dpPrefix + 'inventory', inventoryData);
      } else { cycleErrors += failureWeight(); }
      // 6. Get PV PRODUCTION V1
      if (await GetEnvoyData(envoy_ip, ivp_production_v1, bearer_token, 'Get PRODUCTION V1 data : ', debug)) {
         if (debug > 1) log('Processing PRODUCTION V1 data', 'info');
         const productionV1Data = http_resp_data;
         await IObSetState(dpPrefix + 'production', productionV1Data);
      } else { cycleErrors += failureWeight(); }
      updateGatewayState(cycleErrors);
   } catch (err) {
      log('Error in mid freq. polling loop: ' + err.message, 'error');
   }
}
// Main cyclic program loop high frequency
async function runHighCycle() {
   try {
      if (gatewayOffline) {
         // Gateway is offline – send a single lightweight probe to detect service recovery
         if (debug > 0) log('Gateway offline – sending probe request to ' + envoy_ip, 'info');
         const recovered = await probeGateway();
         if (recovered) {
            log('✅ Gateway ' + envoy_ip + ' service is responding – resuming normal polling on next cycle.', 'info');
            gatewayOffline = false;
            consecutiveErrors = 0;
            skipHighCycles = 0;
         }
         return;
      }
      if (skipHighCycles <= 0) {
         if (debug > 0) log('High cyclic polling started. Polling interval: ' + highPollingIntervalSec + ' s', 'info');
         if (debug > 1) log('Fetching data from local Envoy IP: ' + envoy_ip + ' ...process started', 'info');
         let cycleErrors = 0;
         // 1. Get PV METER READINGS
         if (await GetEnvoyData(envoy_ip, ivp_read, bearer_token, 'Get Meter data: ', debug)) {
            if (debug > 1) log('Processing meter readings data', 'info');
            const meterData = http_resp_data;
            await IObSetState(dpPrefix + 'meters', meterData);
         } else { cycleErrors += failureWeight(); }
         // 2. Get PV LIVEDATA
         if (await GetEnvoyData(envoy_ip, ivp_livedata, bearer_token, 'Get LIVEDATA data : ', debug)) {
            if (debug > 1) log('Processing livedata data', 'info');
            const livedataData = http_resp_data;
            await IObSetState(dpPrefix + 'livedata', livedataData);
            markLivedataUpdated();
            // sc_stream retry: if stream is disabled in polling cycle, trigger POST to enable it
            // (complements the on()-handler which only fires on value changes)
            const scStreamState = existsState(dpPrefix + 'livedata.connection.sc_stream')
               ? getState(dpPrefix + 'livedata.connection.sc_stream')
               : null;
            if (!scStreamState || scStreamState.val === 'disabled') {
               if (debug > 0) log('SC stream is disabled in polling cycle. Attempting to enable it.', 'info');
               await PostEnvoyData(envoy_ip, ivp_livedata_stream, bearer_token, 'POST sc_stream (polling): ', debug);
            }
         } else {
            cycleErrors += failureWeight();
            // the livedata endpoint is never paused; HTTP 403/404 may mean that the stream is disabled -> enable it
            if (lastRequestStatus === 403 || lastRequestStatus === 404) requestScStreamEnable();
         }
         // 3. Get PV METER Grid Reading
         if (await GetEnvoyData(envoy_ip, ivp_grid_reading, bearer_token, 'Get Grid Reading data : ', debug)) {
            if (debug > 1) log('Processing grid reading data', 'info');
            const gridReadingData = http_resp_data;
            await IObSetState(dpPrefix + 'meters.gridReading', gridReadingData);
         } else { cycleErrors += failureWeight(); }
         // 4. Get PV METER PDM Energy
         if (await GetEnvoyData(envoy_ip, ivp_pdm_energy, bearer_token, 'Get PDM Energy data : ', debug)) {
            if (debug > 1) log('Processing PDM Energy data', 'info');
            const pdmEnergyData = http_resp_data;
            await IObSetState(dpPrefix + 'PDM.energy', pdmEnergyData);
         } else { cycleErrors += failureWeight(); }
         updateGatewayState(cycleErrors);
      } else {
         // Slow down polling in case of errors
         if (!gatewayOffline && debug > 0) log('Previous errors detected - skipping this high cycle', 'info');
         skipHighCycles -= 1;
      }
   } catch (err) {
      log('Error in high freq. polling loop: ' + err.message, 'error');
   }
}

// -------------------------------------------------------------------------------------------------------------------
// sc stream enable (event job)
// -------------------------------------------------------------------------------------------------------------------
/** Marks the end of a livedata update (all meter values are stored): trigger for enphase_summary.js. */
function markLivedataUpdated() {
   setStateC(dpStatusPath + 'lastUpdate.livedata', Date.now(), true);
}
async function runScStreamEnable() {
   if (debug > 0) log('SC stream is disabled. Attempting to enable it', 'info');
   const success = await PostEnvoyData(envoy_ip, ivp_livedata_stream, bearer_token, 'POST sc_stream data: ', debug);
   // Immediately re-read livedata so sc_stream reflects the new state without waiting for the next polling cycle
   if (success) {
      if (await GetEnvoyData(envoy_ip, ivp_livedata, bearer_token, 'Refresh LIVEDATA after sc_stream enable: ', debug)) {
         const livedataData = http_resp_data;
         await IObSetState(dpPrefix + 'livedata', livedataData);
         markLivedataUpdated();
      }
   }
}

// -------------------------------------------------------------------------------------------------------------------
// dispatcher: exactly one gateway job at a time (OneConnect)
// -------------------------------------------------------------------------------------------------------------------
// Jobs: one-time and event jobs (FIFO, always first), then the cycles high/med/low. If several cycles are due,
// the one with the earliest due time runs first (tie: high, med, low). If a cycle is delayed by a running job it
// starts afterwards (lag). Cycles keep a fixed grid without backlog: missed runs are not caught up.
// -------------------------------------------------------------------------------------------------------------------
const dispatcherStart = Date.now();
const cycleRunners = { high: runHighCycle, med: runMedCycle, low: runLowCycle };
const cycleIntervalSec = { high: highPollingIntervalSec, med: medPollingIntervalSec, low: lowPollingIntervalSec };
/** cyclic jobs in priority order (high, med, low) */
const cycleJobs = POLLING_LEVELS.map((level) => ({
   name: level,
   every: cycleIntervalSec[level] * 1000,
   due: dispatcherStart + START_OFFSET_SEC[level] * 1000,
   run: cycleRunners[level],
}));
/** one-time and event jobs (FIFO) */
const jobQueue = [{ name: 'startup-eh_devs', run: runStartup }];
let dispatcherRunning = false;
const statusCache = {}; // last written status values - only changes are written

/** Adds a one-time/event job to the queue, a job with the same name that is already waiting is not added twice. */
function enqueueJob(name, run) {
   if (jobQueue.some((job) => job.name === name)) {
      if (debug > 1) log('Job ' + name + ' is already waiting', 'info');
      return;
   }
   jobQueue.push({ name: name, run: run });
}
/** Returns the due cycle with the earliest due time (tie: order high, med, low) or null. */
function dueCycle() {
   const now = Date.now();
   let best = null;
   for (const job of cycleJobs) {
      if (job.due - now > 2 * job.every + 60000) {
         // the system clock was set back: restart the schedule of this cycle instead of waiting for the clock to catch up
         log('⚠️ The system clock was set back - the schedule of the ' + job.name + ' cycle is restarted', 'warn');
         job.due = now + START_OFFSET_SEC[job.name] * 1000;
      } else if (now - job.due > 10 * job.every + 60000) {
         // long pause (e.g. an aborted job) or the system clock jumped forward: restart the grid, no 'started late' warning
         if (debug > 0) log('The schedule of the ' + job.name + ' cycle is restarted (long pause or jump of the system clock)', 'info');
         job.due = now;
      }
      if (job.due <= now && (best === null || job.due < best.due)) best = job;
   }
   return best;
}
/** Writes a status value only if it changed (keeps the number of setState calls low). */
function setStatus(name, value) {
   if (statusCache[name] === value) return;
   statusCache[name] = value;
   setStateC(dpStatusPath + name, value, true);
}
/** Writes the status datapoints after a job. */
function writeStatus(job, startedAt, durationMs, lagMs, errors) {
   if (job.every) {
      setStatus(job.name + '.lastStart', startedAt);
      setStatus(job.name + '.lastDurationMs', durationMs);
      setStatus(job.name + '.lastLagMs', lagMs);
      if (errors !== undefined) setStatus(job.name + '.lastErrors', errors);
   }
   setStatus('gatewayOffline', gatewayOffline);
   setStatus('consecutiveErrors', consecutiveErrors);
   setStatus('tokenRenewalAttempts', tokenRenewalAttempts);
   setStatus('tokenMissing', bearer_token === '');
   setStatus('pendingJobs', jobQueue.length);
}
async function dispatcherTick() {
   if (dispatcherRunning) return; // exactly one job at a time
   if (abandonedJob) {
      // a job was aborted by the watchdog: wait until it has ended (never two jobs on the connection), at most ABANDON_WAIT_MS
      if (abandonedJob.state.settled || Date.now() >= abandonedJob.until || abandonedJob.until - Date.now() > ABANDON_WAIT_MS) abandonedJob = null;
      else return;
   }
   if (bearer_token === '') {
      // no token: no requests to the gateway (they would only be answered with HTTP 401); the cycles keep their grid
      const nowMs = Date.now();
      for (const c of cycleJobs) while (c.due <= nowMs) c.due += c.every;
      setStatus('tokenMissing', true);
      return;
   }
   const job = jobQueue.shift() || dueCycle(); // event/one-time job first, otherwise a due cycle
   if (!job) return;
   dispatcherRunning = true;
   const startedAt = Date.now();
   const lagMs = job.every ? Math.max(0, startedAt - job.due) : 0;
   lastCycleErrors = undefined;
   authFailedInJob = false;
   authRejectsInJob = 0;
   jobStats.sent = 0;
   jobStats.failed = 0;
   let watchdogTimer = null;
   const jobState = { settled: false };
   try {
      // watchdog: a job that does not finish is aborted, the connection to the gateway is closed
      const watchdog = new Promise((resolve, reject) => {
         watchdogTimer = setTimeout(() => {
            abandonedJob = { state: jobState, until: Date.now() + ABANDON_WAIT_MS };
            try {
               envoyAgent.destroy();
            } catch (e) {}
            reject(new Error('job did not finish within ' + JOB_WATCHDOG_MS / 1000 + ' s - aborted, connection to the gateway closed'));
         }, JOB_WATCHDOG_MS);
      });
      const runPromise = Promise.resolve().then(() => job.run());
      runPromise.then(
         () => { jobState.settled = true; },
         () => { jobState.settled = true; }
      );
      await Promise.race([runPromise, watchdog]);
   } catch (err) {
      log('Dispatcher: error in job ' + job.name + ': ' + (err instanceof Error ? err.message : String(err)), 'error');
   } finally {
      if (watchdogTimer) clearTimeout(watchdogTimer);
      dispatcherRunning = false;
      if (job.every) {
         // fixed grid without backlog
         while (job.due <= Date.now()) job.due += job.every;
      }
   }
   try {
      const durationMs = Date.now() - startedAt;
      if (job.every && lagMs > job.every) {
         log('Dispatcher: cycle ' + job.name + ' started ' + Math.round(lagMs / 1000) + ' s late (interval ' + job.every / 1000 + ' s). Intervals too short for the response time of the gateway?', 'warn');
      }
      if (debug > 1) log('Dispatcher: job ' + job.name + ' finished (duration ' + durationMs + ' ms, lag ' + lagMs + ' ms)', 'info');
      if (job.every && lastCycleErrors !== undefined) {
         cycleStats[job.name][lastCycleErrors > 0 ? 'err' : 'ok']++;
         if (!firstResults[job.name]) {
            firstResults[job.name] = lastCycleErrors > 0 ? 'with errors' : 'ok';
            if (POLLING_LEVELS.every((l) => firstResults[l])) {
               log('Initial data fetched: ' + POLLING_LEVELS.map((l) => l + ' ' + firstResults[l]).join(' | '), 'info');
            }
         }
      }
      writeStatus(job, startedAt, durationMs, lagMs, lastCycleErrors);
   } catch (err) {
      log('Dispatcher: error writing status: ' + (err instanceof Error ? err.message : String(err)), 'error');
   }
}
// log level 0: one info line per hour shows that the cycles are running (a line per cycle would be too much)
const cycleStats = { high: { ok: 0, err: 0 }, med: { ok: 0, err: 0 }, low: { ok: 0, err: 0 } };
const CYCLE_SUMMARY_MS = 3600000;
const firstResults = {}; // result of the first run of each cycle (for the 'Initial data fetched' line)
function logCycleSummary() {
   const parts = [];
   for (const level of POLLING_LEVELS) {
      const c = cycleStats[level];
      if (c.ok + c.err > 0) parts.push(level + ' ' + c.ok + ' ok' + (c.err ? ', ' + c.err + ' with errors' : ''));
      c.ok = 0;
      c.err = 0;
   }
   const held = heldEndpointList();
   const heldText = held.length ? ' | paused endpoints: ' + held.join(', ') : '';
   if (parts.length === 0) {
      const reason = gatewayOffline ? ' (gateway offline)' : bearer_token === '' ? ' (waiting for a token)' : '';
      log('Cyclic data fetched: no cycle completed in the last hour' + reason + heldText, reason ? 'warn' : 'info');
   } else {
      log('Cyclic data fetched in the last hour: ' + parts.join(' | ') + heldText, 'info');
   }
}
const cycleSummaryTimer = setInterval(logCycleSummary, CYCLE_SUMMARY_MS);
dispatcherTimer = setInterval(dispatcherTick, DISPATCH_TICK_MS);

// -------------------------------------------------------------------------------------------------------------------
// setState rate monitor
// -------------------------------------------------------------------------------------------------------------------
// Writes the status datapoints and warns if the script gets close to maxSetStatePerMinute of the JavaScript adapter
// -------------------------------------------------------------------------------------------------------------------
async function setStateMonitorTick() {
   try {
      const obj = await getObjectAsync('system.adapter.javascript.' + instance);
      setStateLimit = parseInt(obj && obj.native && obj.native.maxSetStatePerMinute, 10) || 1000; // adapter default 1000
   } catch (err) {
      // keep the last known limit
   }
   const used = setStatesLastMinute();
   if (used > setStatePeak) setStatePeak = used;
   setStatus('setStatesLastMinute', used);
   setStatus('setStatesLastMinutePeak', setStatePeak);
   if (elapsedSince(setStateMonitorStart) < SETSTATE_GRACE_MS) return;
   if (used > setStateLimit * SETSTATE_WARN_RATIO && elapsedSince(setStateLastWarn) > SETSTATE_WARN_REPEAT_MS) {
      setStateLastWarn = Date.now();
      const recommended = Math.ceil((setStatePeak * 1.5) / 500) * 500;
      log(
         '⚠️ ' + used + ' setState calls in the last 60 s, the limit of the JavaScript adapter is ' + setStateLimit +
            '. If the limit is exceeded in 2 consecutive minutes the adapter stops this script. ' +
            'Please increase maxSetStatePerMinute in the settings of the instance javascript.' + instance +
            ' (suggestion: ' + recommended + ').',
         'warn'
      );
   }
}
setStateMonitorTimer = setInterval(setStateMonitorTick, SETSTATE_CHECK_MS);

// -------------------------------------------------------------------------------------------------------------------
// automatic sc stream update
// -------------------------------------------------------------------------------------------------------------------
// sc stream update after state change in ioBroker to disabled: the POST is executed as a job of the dispatcher
// -------------------------------------------------------------------------------------------------------------------
on({ id: dpPrefix + 'livedata.connection.sc_stream', change: 'ne' }, (obj) => {
   if ((obj.state ? obj.state.val : 'disabled') == 'disabled') {
      enqueueJob('sc_stream-enable', runScStreamEnable);
   }
});

// -------------------------------------------------------------------------------------------------------------------
// change of the polling configuration while the script is running
// -------------------------------------------------------------------------------------------------------------------
// Changes by the user (ack = false) are NOT applied. Once per script run an info is logged: restart required.
// The values are checked at the next start (validatePollingConfig).
// -------------------------------------------------------------------------------------------------------------------
let pollingChangeInfoShown = false;
on(
   { id: POLLING_LEVELS.map((level) => dpPollingPath + pollingStateName(level)), change: 'ne', ack: false },
   (obj) => {
      if (pollingChangeInfoShown) return;
      pollingChangeInfoShown = true;
      const name = String(obj.id).substring(String(obj.id).lastIndexOf('.') + 1);
      const oldVal = obj.oldState ? obj.oldState.val : '?';
      const newVal = obj.state ? obj.state.val : '?';
      log(
         'ℹ️ Polling configuration changed (' + name + ': ' + oldVal + ' -> ' + newVal + ').\n' +
            'The new values are not applied while the script is running.\n' +
            'Please restart the script to apply them. The values are checked at startup.',
         'info'
      );
   }
);

// -------------------------------------------------------------------------------------------------------------------
// automatic token renewal
// -------------------------------------------------------------------------------------------------------------------
// Periodic token renewal. Default: Daily around midnight (random offset of -2 ... +2 minutes). Adjust as needed.
// -------------------------------------------------------------------------------------------------------------------
const TOKEN_RENEWAL_OFFSET_MIN = Math.floor(Math.random() * 5) - 2; // -2 ... +2 minutes around midnight (chosen once per script start)
const tokenRenewalSchedule = schedule('0 ' + ((TOKEN_RENEWAL_OFFSET_MIN + 60) % 60) + ' ' + (TOKEN_RENEWAL_OFFSET_MIN < 0 ? 23 : 0) + ' * * *', async () => {
   if (tokenRenewalRunning) return; // a renewal after a 401 is already running
   if (debug > 0) log('Automatic token renewal started', 'info');
   tokenRenewalRunning = true;
   try {
      noteTokenRequest();
      const newToken = await renewEnvoyToken(envoy_username, envoy_password, envoy_serial_no, debug);
      lastTokenRenewal = Date.now();
      lastTokenRenewalOk = !!newToken;
      if (!newToken && tokenLoginInvalid) {
         stopOnInvalidLogin();
      } else if (newToken) {
         bearer_token = newToken;
         clearEndpointHolds(); // a new token lifts the pauses of endpoints
         if (debug > 0) log('Token renewal successful.', 'info');
      } else {
         log('⚠️ Token renewal failed – keeping existing token. Will retry at next scheduled renewal.', 'warn');
      }
   } finally {
      tokenRenewalRunning = false;
   }
});
if (debug > 0) {
   log('Daily token renewal at ' + String(TOKEN_RENEWAL_OFFSET_MIN < 0 ? 23 : 0).padStart(2, '0') + ':' + String((TOKEN_RENEWAL_OFFSET_MIN + 60) % 60).padStart(2, '0') + ' (random offset ' + TOKEN_RENEWAL_OFFSET_MIN + ' min)', 'info');
}

// -------------------------------------------------------------------------------------------------------------------
// script stop: close the keep-alive connection to the gateway (otherwise a restart would open a second connection)
// -------------------------------------------------------------------------------------------------------------------
onStop(() => {
   try {
      if (dispatcherTimer) clearInterval(dispatcherTimer);
      clearInterval(cycleSummaryTimer);
      if (setStateMonitorTimer) clearInterval(setStateMonitorTimer);
      if (tokenRetryTimer) clearInterval(tokenRetryTimer);
      if (startupRetryTimer) clearTimeout(startupRetryTimer);
   } catch (e) {}
   try {
      envoyAgent.destroy();
   } catch (e) {}
}, 1000);
