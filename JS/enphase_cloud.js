// ioBroker Script: Enphase Cloud OAuth2 Flow
// This script starts a small web server in ioBroker
// to perform the Enphase Authorization Code Flow and
// store the Bearer token in ioBroker objects.
//
// -------------------------------------------------------------------------------------------------------------------
// Version 3.5.4 and earlier - no version history recorded in this header
// Version 3.5.5 - log output in 4 levels (0=normal, 1=info, 2=advanced, 3=debug); level 0 writes one info line per cyclic
//                 fetch, a warning if a fetch failed or no systems are known
//               - a failed cloud fetch no longer overwrites stored datapoints with null; API key and tokens are masked in
//                 the log (token answer only at level 3)
// Version 3.5.6 - secrets (API key, tokens) are masked in all log lines and in the callback page
//               - start with an expired access token: silent renewal with the stored refresh token; the login page is only
//                 offered if there is no refresh token or it was rejected
//               - concurrent token refreshes share one request; an API call waits for it
//               - robustness: the browser is not opened on a headless server, a port in use is logged instead of crashing,
//                 keep-alive connections are closed on script stop; invalid or empty answers never overwrite datapoints
// Version 3.5.7 - the system list is loaded automatically (after login, by the cyclic jobs, weekly on Sunday 03:30), all
//                 pages are read (before: only the first 10 systems); event types are loaded once with the first list
//               - a token answer without access_token no longer overwrites the stored tokens
//               - API limit handling: HTTP 429 pauses all calls until the end of the limit period
//               - new datapoint config.devices_interval_hours (1,2,3,4,6,8,12,24; 0 = off) to reduce the monthly API usage
//               - a failed cyclic fetch is repeated once after 5 minutes; HTTP 401 renews the token and repeats the call
//               - unused functions removed
// Version 3.5.8 - retry after 5 minutes only for temporary errors (network, timeout, HTTP 5xx/408, per-minute limit)
//               - per-minute limit (HTTP 429): wait up to 65 s and repeat instead of skipping the remaining systems
//               - events and alarms run at 00:05 (not together with the device fetch at the full hour)
//               - token refresh: HTTP 400 invalid_grant / invalid_token is recognised as a rejected refresh token;
//                 an HTTP 401 renews the token at most once per 10 minutes
//               - an incomplete system list (a page could not be read) no longer replaces a stored list; the first list
//                 load at start runs in the background
// Version 3.5.9 - log level as datapoint config.debug_level (0-3, default 0), effective immediately; the start line with
//                 script version and log level is also written at level 0
//               - tokens are also kept in memory (getState may still return the old value right after setState)
//               - the estimated monthly API usage is checked once the system list is known (warning at level 0)
//               - missing or invalid credentials / server settings: clear message listing the datapoints, script stops
//               - event types are only loaded after a successful system list; a token refresh is logged from level 1
// Version 3.6.0 - first start / first login: devices, events and alarms are fetched right away
//               - new datapoint config.api_monthly_limit (default 1000) for the usage warning
//               - missing node-fetch/express is reported with a hint; module 'open' is optional
//                 (requirements: npm modules node-fetch@2 and express in the JavaScript adapter settings)
//               - an endpoint rejected with HTTP 403/404 is paused for 24 h (lifted by a new login or a changed API key)
//               - a failed first attempt (network, timeout, HTTP 5xx, per-minute limit) is a warning, only a failed second
//                 attempt is an error
//               - a system that disappeared from the cloud is reported as warning, a new system as info
//               - cyclic jobs and retries run one after the other; server_URI with a trailing '/' is handled
// Version 3.6.1 - OAuth login: random, single-use 'state' (valid 10 minutes) checked in the callback; without a returned state
//                 the code is only accepted while no login exists or a login from the start page is pending
//               - tokens are no longer shown on the 'Token saved' page, error texts are HTML-escaped, token exchange errors go to
//                 the log (secrets masked); 15 s timeout for the token request
//               - start page: login only if no login exists, otherwise 'Already authenticated' with link /?relogin=1;
//                 pages are sent with Cache-Control: no-store and X-Frame-Options: DENY
// Version 3.6.2 - the system list is also kept in memory; manual edits of the SystemIDs datapoint are picked up
//               - the token check at start no longer depends on the OAuth server
//               - devices_interval_hours and api_monthly_limit take effect immediately, no restart needed
//               - less log noise (API limit once per cycle, 'not logged in' once per day, silent 6-hourly token refresh)
//               - a failed weekly reload of the system list is repeated (at least 10 minutes apart, at most 3 times)
//               - module 'open' also works as ESM namespace; the start page issues a new login state at most every 3 s
// Version 3.6.3 - cyclic fetches are shifted by a random offset of -2 ... +2 minutes (chosen once per script start); events and
//                 alarms 00:03 ... 00:07; the offset is logged from level 1
//               - level 3 starts with a warning: full cloud answers can contain name/address of the plant
//               - all log texts are English
// Version 3.6.4 - three remaining German log texts translated
//               - a single faulty datapoint no longer aborts a cycle: the attribute is skipped with one warning per path, a
//                 failing system is reported as failed, the other systems are still written
//               - 'no systems known' is warned once per day (every cycle from level 1)
//               - token refresh and login parse the answer tolerantly: an HTML error page (e.g. from a proxy) is reported with
//                 its HTTP status and never taken for a rejected token
//               - the start of the cloud access moved to the end of the script; the callback logs whether Enphase returned
//                 the 'state' parameter
// Version 3.6.5 - datapoints are never deleted; datapoints missing in an answer are kept with their old timestamp and reported
//                 at level 1 (only when the set changes)
//               - events and alarms are a snapshot: after a complete, error-free write all datapoints below System_X.events /
//                 System_X.alarms that are not part of the answer are removed
//               - new datapoints Systems.System_X.last_update.devices / events / alarms (ISO time of the last successful write)
//               - another type of an existing datapoint sets it to 'mixed' once (warning per path); attribute names that are
//                 equal after cleaning get the suffix _2
// Version 3.6.6 - fix: warning "getState ... api_monthly_limit not found" at the first start after an update; every datapoint
//                 gets its default value when it is created, checkBudget() reads the limit without a warning
// Version 3.6.7 - the additional readable date datapoint (<name>_str) is created only for values that look like a time stamp:
//                 value between 1,685,000,000 and 4,100,000,000 and a name that is no counter (energy, power, watt, hours, ...);
//                 names such as time, date, ts, _at, ...Ts, ...At are always accepted (same rule as enphase_local.js V3.6.6)
// -------------------------------------------------------------------------------------------------------------------
const SCRIPT_VERSION = 'V3.6.7';

// Loads a module without crashing the script: a missing module is reported with a hint instead of a stack trace.
function requireModule(name, hint) {
   try {
      return require(name);
   } catch (err) {
      log(`Module ${name} could not be loaded (${err instanceof Error ? err.message.split('\n')[0] : String(err)}) - ${hint}`, 'error');
      return null;
   }
}
const fetch = requireModule('node-fetch', 'please add "node-fetch@2" (version 2) under "Additional npm modules" in the settings of the JavaScript adapter');
const express = requireModule('express', 'please add "express" under "Additional npm modules" in the settings of the JavaScript adapter');
// 'open' is optional: it only opens the login page in a browser on the ioBroker host (not possible on a headless server)
let open = null;
try {
   open = require('open');
} catch (err) {
   open = null;
}
if (open && typeof open !== 'function' && typeof open.default === 'function') open = open.default; // ESM package loaded via require

// -------------------------------------------------------------------------------------------------------------------
// Check if required modules are loaded correctly (node-fetch, express, open)
// -------------------------------------------------------------------------------------------------------------------
if (typeof fetch !== 'function') {
   log('Module node-fetch is not loaded as a function (version 3 cannot be used with require - please install node-fetch@2) - Script stopped', 'error');
   stopMyScript();
   return;
}
// Check if express is loaded correctly
if (typeof express !== 'function') {
   log('Module express is not loaded as a function - Script stopped', 'error');
   stopMyScript();
   return;
}

// -------------------------------------------------------------------------------------------------------------------
// user configurable variables :: please adjust to your needs
// -------------------------------------------------------------------------------------------------------------------
// Debug level (log verbosity):
//   0 = normal   : one short info line per cyclic fetch ("Cyclic data fetched: ..."), plus warnings/errors
//   1 = info     : + process steps (start of each fetch, per-system results, token expiry, init checks)
//   2 = advanced : + API requests (API key masked), request parameters, timing per system, internal details
//   3 = debug    : + every datapoint write, full JSON payloads and API responses (tokens masked)
//                  Note: full cloud answers can contain the name/address of the plant - remove them before posting a log.
// The level is read from the datapoint config.debug_level (created with 0); a change takes effect immediately.
let debug = 0;
const dpBasicPath = '0_userdata.0.enphase.cloud.'; // datapoint path to store the values
const dpBasicConfigPath = '0_userdata.0.enphase.config.cloud.'; // datapoint path to store the values
const dpCredentialsPath = dpBasicConfigPath + 'credentials.'; // datapoint path to store user credentials
const dpConfigPath = dpBasicConfigPath + 'config.'; // datapoint path to store config variables
const dpAccess = dpCredentialsPath + 'access_token'; // datapoint path to store access token
const dpRefresh = dpCredentialsPath + 'refresh_token'; // datapoint path to store refresh token
const dpExpire = dpCredentialsPath + 'access_expires_at'; // datapoint path to store access token expiry time
const dpExpireTS = dpCredentialsPath + 'access_expires_at_ts'; // datapoint path to store access token expiry time as timestamp
const dpServerURI = dpConfigPath + 'server_URI'; // datapoint path to store server URI
const dpDebug = dpConfigPath + 'debug_level'; // datapoint path to store the log level (0-3)
const dpMonthlyLimit = dpConfigPath + 'api_monthly_limit'; // datapoint path to store the monthly API call limit of the plan
const dpApiKey = dpCredentialsPath + 'Api_Key'; // datapoint path to store Api Key
const dbSystemIDs = dpBasicPath + 'SystemIDs'; // datapoint path to store system IDs found by FetchSystems
// global constants for timestamp validation
const MIN_VALID_TIMESTAMP = 1685000000; // unix timestamp -> seconds since 1970-01-01 :: 1685000000 ≈ Juni 2023
const MAX_VALID_TIMESTAMP = 4100000000; // unix timestamp -> seconds since 1970-01-01 :: 4100000000 ≈ Januar 2100
const TIMESTAMP_NAME = /time|date|(^|[_.-])ts($|[_.-])|_at$|timestamp/i;
const TIMESTAMP_CAMEL = /[a-z0-9](Ts|At)$/; // e.g. readingTs, lastReportAt (case sensitive: 'Watts', 'Counts' do not match)
const COUNTER_NAME = /energy|lifetime|today|sevendays|counter|total|power|watt|hours|_mw|mwh|kwh|_wh|wh_/i;
/**
 * True if a number is a unix timestamp (seconds): valid range, and the attribute name does not look like a counter
 * (energy, power, ...): such values can be in the same range. A name that looks like a time is always accepted.
 */
function isTimestampValue(attr, value) {
   const n = Number(value);
   if (!(new Date(value).getTime() > 0 && n > MIN_VALID_TIMESTAMP && n < MAX_VALID_TIMESTAMP)) return false;
   const nameOnly = String(attr).replace(/lifetime/gi, ''); // ('lifetime' contains 'time')
   if (TIMESTAMP_NAME.test(nameOnly) || TIMESTAMP_CAMEL.test(nameOnly)) return true;
   return !COUNTER_NAME.test(attr);
}

// -----------------------------------------------------------------------------------------------------------------------------------
// check datapoints for user credentials
// -----------------------------------------------------------------------------------------------------------------------------------
// Create credentials states if not existing
// Helper to create state and wait for completion
// Create credentials states if not existing
async function ensureStateAsync(id, value, options = { read: true, write: true }) {
   if (!existsState(id)) {
      await createStateAsync(id, value, options);
   }
   // a datapoint that was just created (or exists without a value) may not have a state yet: set the default
   const st = await getStateAsync(id);
   if (!st || st.val === null || st.val === undefined) {
      await setStateAsync(id, value, true);
   }
}
await ensureStateAsync(dpCredentialsPath + 'Client_ID', '', { type: 'string', role: 'text', read: true, write: true });
await ensureStateAsync(dpCredentialsPath + 'Client_Secret', '', {
   type: 'string',
   role: 'text',
   read: true,
   write: true,
});
await ensureStateAsync(dpApiKey, '', { type: 'string', role: 'text', read: true, write: true });
await ensureStateAsync(dpConfigPath + 'Port', 3080, { type: 'number', role: 'value', read: true, write: true });
await ensureStateAsync(dpConfigPath + 'devices_interval_hours', 1, { type: 'number', role: 'value', read: true, write: true });
await ensureStateAsync(dpDebug, 0, { type: 'number', role: 'value', read: true, write: true });
await ensureStateAsync(dpMonthlyLimit, 1000, { type: 'number', role: 'value', read: true, write: true });
await ensureStateAsync(dpAccess, '', { type: 'string', role: 'text', read: true, write: true });
await ensureStateAsync(dpRefresh, '', { type: 'string', role: 'text', read: true, write: true });
await ensureStateAsync(dpExpire, '', { type: 'string', role: 'text', read: true, write: true });
await ensureStateAsync(dpExpireTS, 0, { type: 'number', role: 'value', read: true, write: true });
await ensureStateAsync(dbSystemIDs, '', { type: 'string', role: 'text', read: true, write: true });
await ensureStateAsync(dpServerURI, 'http://localhost', { type: 'string', role: 'text', read: true, write: true });
await setState(dpConfigPath + 'Port', getState(dpConfigPath + 'Port').val, true); // ensure acknowledgement is true without changing value
await setState(dpServerURI, getState(dpServerURI).val, true); // ensure acknowledgement is true without changing value
function toLogLevel(v) {
   const n = Number(v);
   return [0, 1, 2, 3].includes(n) ? n : 0;
}
debug = toLogLevel(getState(dpDebug).val);
function warnIfLevel3() {
   if (debug >= 3) {
      log('Log level 3: complete cloud answers are logged and can contain the name/address of the plant - remove them before posting a log in a forum', 'warn');
   }
}
if (typeof on === 'function') {
   on({ id: dpDebug, change: 'ne' }, (obj) => {
      const level = toLogLevel(obj && obj.state ? obj.state.val : 0);
      if (level !== debug) {
         debug = level;
         log('Log level changed to ' + level, 'info');
         warnIfLevel3();
      }
   });
}
if (debug > 0) log('datapoints checked/created', 'info');
log('Enphase Cloud script ' + SCRIPT_VERSION + ' started (log level ' + debug + ')', 'info');
warnIfLevel3();

// --------------------------------------------------
// Werte aus ioBroker States lesen
// --------------------------------------------------
let Client_ID = '';
let Client_Secret = '';
let Api_Key = '';
let Port = 3080;
let serverURI = '';
let redirect_URI = '';
// In-memory copy of the tokens: the script reads them from here (see storeAccess/storeRefresh below)
let memAccessToken = '';
let memRefreshToken = '';
let memExpireTS = 0;
let memSystemIdsRaw = ''; // content of the SystemIDs datapoint (comma separated list)
try {
   Client_ID = getState(dpCredentialsPath + 'Client_ID').val || '';
   Client_Secret = getState(dpCredentialsPath + 'Client_Secret').val || '';
   Api_Key = getState(dpApiKey).val || '';
   Port = getState(dpConfigPath + 'Port').val;
   serverURI = getState(dpServerURI).val;
   if (typeof serverURI === 'string') serverURI = serverURI.trim().replace(/\/+$/, ''); // no trailing '/' (redirect URL)
   redirect_URI = serverURI + ':' + Port + '/callback';
   memAccessToken = getState(dpAccess).val || '';
   memRefreshToken = getState(dpRefresh).val || '';
   memExpireTS = Number(getState(dpExpireTS).val) || 0;
   memSystemIdsRaw = getState(dbSystemIDs).val ?? '';
} catch (err) {
   log('Error reading states: ' + err.message, 'error');
}

// -------------------------------------------------------------------------------------------------------------------
// save stop script
// -------------------------------------------------------------------------------------------------------------------
function stopMyScript() {
   // Stop the script and clear schedules
   try {
      clearSchedule(tokenRenewalSchedule);
      clearSchedule(checkEventsAndAlarms);
      clearSchedule(fetchDevices);
   } catch (error) {}
   stopScript(); // stop script
}

// -------------------------------------------------------------------------------------------------------------------
// Validierung der Eingaben
// -------------------------------------------------------------------------------------------------------------------
// Überprüfen, ob alle erforderlichen Eingaben vorhanden sind
const configProblems = [];
if (!Client_ID) configProblems.push('Client_ID (' + dpCredentialsPath + 'Client_ID)');
if (!Client_Secret) configProblems.push('Client_Secret (' + dpCredentialsPath + 'Client_Secret)');
if (!Api_Key) configProblems.push('Api_Key (' + dpApiKey + ')');
if (!serverURI) configProblems.push('server_URI (' + dpServerURI + ')');
else if (!String(serverURI).startsWith('http://') && !String(serverURI).startsWith('https://')) {
   configProblems.push('server_URI must start with http:// or https:// (' + dpServerURI + ')');
}
if (typeof Port !== 'number' || Port < 1 || Port > 65535) {
   configProblems.push('Port must be a number between 1 and 65535 (' + dpConfigPath + 'Port)');
}
if (configProblems.length > 0) {
   log('Enphase Cloud script cannot start - please enter/correct: ' + configProblems.join('; ') + ' - then restart the script', 'error');
   stopMyScript();
   return;
}
if (debug > 0) log('Input validation passed', 'info');

// -------------------------------------------------------------------------------------------------------------------
// Enphase specific values and server setup
// -------------------------------------------------------------------------------------------------------------------
const AUTH_URL = 'https://api.enphaseenergy.com/oauth/authorize';
const TOKEN_URL = 'https://api.enphaseenergy.com/oauth/token';

// -------------------------------------------------------------------------------------------------------------------
// Express Webserver Setup :: startpage + callback to receive the authorization code
// -------------------------------------------------------------------------------------------------------------------
const app = express();
let server; // Reference to Express server for later shutdown
// HTML escaping for everything that is written into the answer pages
function escapeHtml(text) {
   return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
// Sends an answer page; never throws (an error while answering must not end as an unhandled error).
function sendPage(res, html, status) {
   try {
      if (res.headersSent) return;
      if (typeof res.set === 'function') {
         res.set('Cache-Control', 'no-store');
         res.set('X-Frame-Options', 'DENY');
      }
      if (status && typeof res.status === 'function') res.status(status);
      res.send(html);
   } catch (err) {
      log('Could not send the answer page: ' + maskSecrets(err instanceof Error ? err.message : String(err)), 'warn');
   }
}
// 'state' values of started logins: random, single use, valid for 10 minutes
const LOGIN_STATE_TTL_MS = 10 * 60 * 1000;
const LOGIN_PAGE_MIN_INTERVAL_MS = 3000; // the start page issues a new login state at most this often
let lastLoginPageAt = 0;
const pendingLogins = new Map(); // state -> epoch ms until which it is valid
function newLoginState() {
   const now = Date.now();
   for (const [key, until] of pendingLogins) if (until <= now) pendingLogins.delete(key);
   while (pendingLogins.size >= 20) pendingLogins.delete(pendingLogins.keys().next().value);
   let random;
   try {
      random = require('crypto').randomBytes(16).toString('hex');
   } catch (e) {
      random = Math.random().toString(36).slice(2) + now.toString(36);
   }
   const state = 'enphase_' + random;
   pendingLogins.set(state, now + LOGIN_STATE_TTL_MS);
   return state;
}
function consumeLoginState(state) {
   const until = pendingLogins.get(state);
   pendingLogins.delete(state);
   return typeof until === 'number' && until > Date.now();
}
function hasPendingLogin() {
   const now = Date.now();
   for (const until of pendingLogins.values()) if (until > now) return true;
   return false;
}

// Homepage: Link to Enphase login
app.get('/', (req, res) => {
   // already logged in: the login is only offered on request (?relogin=1)
   if (memAccessToken && !(req.query && req.query.relogin)) {
      const until = memExpireTS ? ' (access token valid until ' + escapeHtml(new Date(memExpireTS).toLocaleString()) + ')' : '';
      sendPage(
         res,
         `<h3>Enphase OAuth2</h3>
              <p>Already authenticated ✅${until}</p>
              <p><small>The token is renewed automatically. For a new login: <a href="/?relogin=1">start a new login</a></small></p>`
      );
      return;
   }
   const nowMs = Date.now();
   if (nowMs - lastLoginPageAt < LOGIN_PAGE_MIN_INTERVAL_MS) {
      sendPage(res, '<h3>Enphase OAuth2</h3><p>Please wait a few seconds and reload this page.</p>', 429);
      return;
   }
   lastLoginPageAt = nowMs;
   const loginUrl =
      AUTH_URL +
      '?response_type=code' +
      '&client_id=' +
      encodeURIComponent(Client_ID) +
      '&redirect_uri=' +
      encodeURIComponent(redirect_URI) +
      '&state=' +
      encodeURIComponent(newLoginState());

   sendPage(
      res,
      `<h3>Enphase OAuth2</h3>
              <p><a href="${escapeHtml(loginUrl)}">Login with Enphase</a></p><p>
              <small>After login, you will be redirected back to ioBroker.<br>
              The access token will be automatically saved in the ioBroker objects.</small></p>`
   );
});
if (debug >= 1) log('Express server homepage setup done', 'info');
// Callback: Enphase redirects here with ?code=...&state=...
app.get('/callback', async (req, res) => {
   const { code, state } = req.query || {};
   if (!code || typeof code !== 'string') {
      sendPage(res, 'No code received', 400);
      return;
   }
   // CSRF protection: the login has to be started on the start page of this script. If Enphase returns no state at all (e.g. a
   // link from the developer portal), the code is accepted only while no login exists or a started login is pending.
   log('Login callback received - state parameter ' + (typeof state === 'string' ? 'returned by Enphase' : 'missing'), 'info');
   const stateOk = typeof state === 'string' ? consumeLoginState(state) : state === undefined && (!memAccessToken || hasPendingLogin());
   if (!stateOk) {
      log(
         'Login callback rejected (' + (state === undefined ? 'no state while logged in' : 'unknown or expired state') + ') - please start the login again at ' + serverURI + ':' + Port + '/?relogin=1',
         'warn'
      );
      sendPage(
         res,
         `<h3>Login rejected ❌</h3>
               <p>The login was not started on this page or has expired.</p>
               <p><a href="/?relogin=1">Click here to start the login again</a></p>`,
         400
      );
      return;
   }
   pendingLogins.clear(); // one login at a time

   const basic = Buffer.from(`${Client_ID}:${Client_Secret}`).toString('base64');
   const tokenUrl = `${TOKEN_URL}?grant_type=authorization_code&code=${encodeURIComponent(
      code
   )}&redirect_uri=${encodeURIComponent(redirect_URI)}`;

   try {
      const resp = await fetch(tokenUrl, {
         method: 'POST',
         headers: {
            Authorization: `Basic ${basic}`,
            'Content-Type': 'application/x-www-form-urlencoded',
         },
         timeout: FETCH_TIMEOUT_MS,
      });
      const rawText = await resp.text();
      let data = null;
      try {
         data = rawText ? JSON.parse(rawText) : null;
      } catch (e) {
         data = null; // not JSON (e.g. an HTML error page of a proxy)
      }
      if (debug >= 1) log('token renew request finished', 'info');
      if (debug >= 3) log('token renew response: ' + JSON.stringify({ ...data, access_token: '***', refresh_token: '***' }), 'info');
      if (!resp.ok) {
         log('Token exchange failed: HTTP ' + resp.status + ' ' + maskSecrets(rawText).slice(0, 300), 'error');
         sendPage(
            res,
            `<h3>Token exchange failed ❌</h3>
               <p>HTTP ${escapeHtml(resp.status)} - details are in the ioBroker log.</p>
               <p><a href="/?relogin=1">Click here to retry authentication</a></p>`,
            502
         );
         return;
      }
      if (!data || !data.access_token || !data.refresh_token) {
         // never overwrite stored tokens with empty values
         log('Token response without access_token or refresh_token - nothing saved', 'error');
         sendPage(
            res,
            `<h3>Token exchange failed ❌</h3>
               <p>The response did not contain the expected tokens.</p>
               <p><a href="/?relogin=1">Click here to retry authentication</a></p>`,
            502
         );
         return;
      }
      // Save to ioBroker states (and to the in-memory copy)
      let expiryText = 'unknown';
      let expiryMs = 0;
      const expiresIn = Number(data.expires_in);
      if (expiresIn > 0) {
         expiryMs = Date.now() + expiresIn * 1000;
         expiryText = new Date(expiryMs).toLocaleString();
      }
      storeRefresh(data.refresh_token);
      storeAccess(data.access_token, expiryMs);
      endpointBlocked.clear(); // a new login lifts the pause of rejected endpoints
      if (debug >= 2) log('tokens saved to states', 'info');
      if (expiryMs) {
         if (debug > 0) log('Access token expires at: ' + expiryText, 'info');
      } else {
         log('No expires_in field in token response', 'warn');
      }
      log('Login at Enphase successful - tokens saved', 'info');

      // the tokens are not shown in the browser
      sendPage(
         res,
         `<h3>Token saved ✅</h3>
              <p>Access token expires at:<br><b>${escapeHtml(expiryText)}</b></p>
              <p>You can close this window. The script now loads the data.</p>`
      );
      // first login: load the system list and fetch the data once, so that the datapoints are filled right away
      loadSystemsAndFetch().catch((err) => log('Error while loading the system list: ' + maskSecrets(err instanceof Error ? err.message : String(err)), 'error'));
   } catch (e) {
      const msg = maskSecrets(e instanceof Error ? e.message : String(e));
      log('Error during token request: ' + msg, 'error');
      sendPage(
         res,
         `<h3>Token exchange failed ❌</h3>
               <p>${escapeHtml(msg)}</p>
               <p><a href="/?relogin=1">Click here to retry authentication</a></p>`,
         502
      );
   }
});
if (debug >= 1) log('Express server callback done', 'info');

// -------------------------------------------------------------------------------------------------------------------
// Token Refresh Funktion
// -------------------------------------------------------------------------------------------------------------------
const FETCH_TIMEOUT_MS = 15000; // 15 seconds — fetch timeout for all HTTP calls
let refreshInFlight = null;     // Guard: concurrent token refresh calls share one request (promise)
let rateLimitedUntil = 0;       // epoch ms: no API calls before this time (set after HTTP 429)
let rateLimitKind = '';         // 'minute' or 'month': period of the last HTTP 429
let refreshFailureTransient = true; // last failed token refresh: true = temporary problem, false = rejected / no token
let last401Refresh = 0;         // epoch ms of the last token refresh that an API call answered with HTTP 401 triggered
const RATE_WAIT_MAX_MS = 65000; // a per-minute API limit is waited out (up to this long); a longer pause skips the calls
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ENDPOINT_BLOCK_MS = 24 * 60 * 60 * 1000; // an endpoint rejected with HTTP 403/404 is not called again for this long
const endpointBlocked = new Map(); // endpoint -> epoch ms until which it is paused

// Token storage: the in-memory copy is updated immediately, the states are written for display and for the next start.
// (getState may still return the old value for a short time after setState.)
function storeAccess(access, expireMs) {
   memAccessToken = access;
   memExpireTS = expireMs || 0;
   setState(dpAccess, access, true);
   setState(dpExpire, expireMs ? new Date(expireMs).toISOString() : '', true);
   setState(dpExpireTS, expireMs || 0, true);
}
function storeRefresh(refresh) {
   memRefreshToken = refresh;
   setState(dpRefresh, refresh, true);
}
function clearTokens() {
   storeAccess('', 0);
   storeRefresh('');
}
function storeSystemIds(text) {
   memSystemIdsRaw = text;
   setState(dbSystemIDs, text, true);
}
// A token datapoint changed by hand (ack=false, e.g. in the admin UI) is taken over; the script's own writes use ack=true.
if (typeof on === 'function') {
   on({ id: dpAccess, change: 'ne', ack: false }, (o) => {
      memAccessToken = o && o.state && o.state.val ? String(o.state.val) : '';
   });
   on({ id: dpRefresh, change: 'ne', ack: false }, (o) => {
      memRefreshToken = o && o.state && o.state.val ? String(o.state.val) : '';
   });
   on({ id: dpExpireTS, change: 'ne', ack: false }, (o) => {
      memExpireTS = o && o.state ? Number(o.state.val) || 0 : 0;
   });
   // a corrected API key lifts the pause of rejected endpoints
   on({ id: dpApiKey, change: 'ne' }, () => {
      endpointBlocked.clear();
   });
   on({ id: dbSystemIDs, change: 'ne', ack: false }, (o) => {
      memSystemIdsRaw = o && o.state && o.state.val !== null && o.state.val !== undefined ? o.state.val : '';
   });
}

// Masks secrets in texts that are written to the log or sent to the browser. node-fetch error messages contain the
// complete request URL, i.e. also '?key=<API key>' or '&refresh_token=<token>'.
function maskSecrets(text) {
   return String(text).replace(/([?&](?:key|refresh_token|access_token|code|client_secret)=)[^&\s"')]+/gi, '$1***');
}

// Opens the authentication page in a browser. Never throws. On a headless ioBroker host there is no browser, so the
// URL is only logged; other errors are logged as warning instead of ending as unhandled errors.
function openBrowser(url) {
   if (typeof process !== 'undefined' && process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      log('No graphical session available - please open ' + url + ' in a browser to authenticate', 'warn');
      return;
   }
   if (typeof open !== 'function') {
      log('Opening a browser is not available (optional module "open" is not installed) - please open ' + url + ' in a browser to authenticate', 'warn');
      return;
   }
   const onError = (err) => {
      const msg = maskSecrets(err instanceof Error ? err.message : String(err));
      log('Could not open a browser automatically (' + msg + ') - please open ' + url + ' manually to authenticate', 'warn');
   };
   try {
      Promise.resolve(open(url))
         .then((child) => {
            if (child && typeof child.on === 'function') child.on('error', onError);
         })
         .catch(onError);
   } catch (err) {
      onError(err);
   }
}

// Refreshes the access token using the stored refresh token. Concurrent calls share one request.
// Returns true on success, false on failure. Temporary errors (network, timeout, HTTP 5xx, other HTTP 400) keep the tokens;
// a rejected refresh token (HTTP 401/403, or 400 invalid_grant / invalid_token) clears them and offers the login page.
// The next attempt is made by the 6h schedule or by the next API call.
function refreshToken() {
   if (refreshInFlight) {
      if (debug > 0) log('Token refresh already in progress - waiting for it to finish', 'info');
      return refreshInFlight;
   }
   refreshInFlight = performTokenRefresh().finally(() => {
      refreshInFlight = null;
   });
   return refreshInFlight;
}
async function performTokenRefresh() {
   const currentRefreshToken = memRefreshToken;
   if (!currentRefreshToken) {
      log('No refresh token available - Please re-authenticate', 'error');
      refreshFailureTransient = false;
      return false;
   }

   const basic = Buffer.from(`${Client_ID}:${Client_Secret}`).toString('base64');
   const url = `${TOKEN_URL}?grant_type=refresh_token&refresh_token=${encodeURIComponent(currentRefreshToken)}`;

   let resp, data, rawText = '';
   try {
      resp = await fetch(url, {
         method: 'POST',
         headers: { Authorization: `Basic ${basic}` },
         timeout: FETCH_TIMEOUT_MS,
      });
      rawText = await resp.text();
      try {
         data = rawText ? JSON.parse(rawText) : null;
      } catch (e) {
         data = null; // not JSON (e.g. an HTML error page of a proxy)
      }
   } catch (networkErr) {
      const msg = maskSecrets(networkErr instanceof Error ? networkErr.message : String(networkErr));
      log('Token refresh network/timeout error: ' + msg + ' - will retry at next scheduled refresh', 'warn');
      refreshFailureTransient = true;
      return false;
   }

   if (resp.ok) {
      if (!data || !data.access_token) {
         log('Token refresh response without access_token - keeping existing tokens - will retry at next scheduled refresh', 'warn');
         refreshFailureTransient = true;
         return false;
      }
      const expiresIn = Number(data.expires_in);
      const expiryMs = expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0;
      if (data.refresh_token) storeRefresh(data.refresh_token);
      else log('Token refresh response without refresh_token - keeping the stored one', 'warn');
      storeAccess(data.access_token, expiryMs);
      if (expiryMs) {
         if (debug > 0) log('Token successfully renewed - access token expires at: ' + new Date(expiryMs).toLocaleString(), 'info');
      } else {
         log('Token successfully renewed, but no expires_in field in token response', 'warn');
      }
      if (debug >= 2) log('token renew response: expiry ' + memExpireTS, 'info');
      return true;
   } else {
      // OAuth error code of the answer, e.g. 'invalid_grant' for an expired or already used refresh token (HTTP 400)
      const errCode = data && typeof data.error === 'string' ? data.error.toLowerCase().slice(0, 60) : '';
      // only a JSON answer can reject the tokens; an HTML error page (proxy, firewall) is a temporary problem
      const rejected =
         data !== null &&
         typeof data === 'object' &&
         (resp.status === 401 || resp.status === 403 || (resp.status === 400 && (errCode === 'invalid_grant' || errCode === 'invalid_token')));
      if (rejected) {
         // Token is genuinely invalid → clear tokens, keep server running, open browser for re-auth
         clearTokens();
         log('Token refresh rejected with HTTP ' + resp.status + (errCode ? ' (' + errCode + ')' : '') + ' - tokens cleared - re-authentication required', 'error');
         refreshFailureTransient = false;
         if (serverRunning) openBrowser(`${serverURI}:${Port}/`);
      } else {
         // Temporary server error (5xx etc.) → keep existing token, retry at next schedule
         log(
            'Token refresh HTTP error ' + resp.status + (errCode ? ' (' + errCode + ')' : '') + (data === null ? ' (answer is not JSON)' : '') + ' - keeping existing token - will retry at next scheduled refresh',
            'warn'
         );
         refreshFailureTransient = true;
      }
      return false;
   }
}

// -------------------------------------------------------------------------------------------------------------------
// Start Express server and schedule token refresh
// -------------------------------------------------------------------------------------------------------------------
// Try to refresh the token regularly (e.g. every 6 hours)
let tokenRenewalSchedule = schedule('0 */6 * * *', async () => {
   try {
      if (!memRefreshToken) {
         // not authenticated: nothing to renew (the cyclic jobs report the missing login)
         if (debug > 0) log('Token refresh skipped: no refresh token stored (not authenticated)', 'info');
         return;
      }
      await refreshToken();
   } catch (err) {
      log('Error in token refresh: ' + maskSecrets(err instanceof Error ? err.message : String(err)), 'error');
   }
});

// -------------------------------------------------------------------------------------------------------------------
// Start Express server
// -------------------------------------------------------------------------------------------------------------------
let serverRunning = false; // true once the OAuth server listens (the login page can only be opened then)
let startupCheckDone = false;
// Token check at start (independent of the OAuth server): valid token -> nothing to do; expired access token with a stored
// refresh token -> renew silently; nothing stored -> ask for the login. Runs once.
async function startupTokenCheck() {
   if (startupCheckDone) return;
   startupCheckDone = true;
   try {
      const existingToken = memAccessToken;
      const existingRefresh = memRefreshToken;
      const existingExpireTS = memExpireTS;
      const tokenIsValid = existingToken && existingExpireTS > Date.now();
      if (tokenIsValid) {
         if (debug > 0) log('Valid token already present - Skipping browser open', 'info');
      } else if (existingRefresh) {
         // access token missing/expired (e.g. after a longer downtime) but a refresh token exists -> renew silently.
         // refreshToken() offers the login page only if the refresh token is rejected.
         log('Access token missing or expired - trying to renew it with the stored refresh token', 'info');
         await refreshToken();
      } else {
         log('No valid token found - authentication required', 'info');
         if (serverRunning) openBrowser(`${serverURI}:${Port}/`);
      }
   } catch (err) {
      log('Error during startup token check: ' + maskSecrets(err instanceof Error ? err.message : String(err)), 'error');
   }
}
server = app.listen(Port, () => {
   serverRunning = true;
   log('Enphase OAuth server is running at ' + serverURI + ':' + Port, 'info');
   startupTokenCheck();
});
server.on('error', (err) => {
   const reason =
      err && err.code === 'EADDRINUSE' ? 'port ' + Port + ' is already in use' : err instanceof Error ? err.message : String(err);
   log('Enphase OAuth server error: ' + reason + ' - authentication page not available (token refresh and cyclic fetch continue)', 'error');
   serverRunning = false;
   startupTokenCheck(); // the token check does not need the server
});

// -------------------------------------------------------------------------------------------------------------------
// -------------------------------------------------------------------------------------------------------------------
// Clean shutdown of Express server on script stop
// -------------------------------------------------------------------------------------------------------------------
// When the script or adapter is stopped → cleanly shut down Express
onStop(
   (callback) => {
      try {
         if (server) {
            server.close(() => {
               log('Enphase OAuth server stopped', 'info');
               callback();
            });
            // do not wait for open keep-alive connections, otherwise the port stays in use for the restart
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
         } else {
            callback();
         }
      } catch (err) {
         log('Error stopping the server: ' + err.message, 'error');
         callback();
      }
   },
   2000 // 2 Sekunden Timeout
);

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
 * @param {number} [debug=0] - Debug level (0=normal, 1=info, 2=advanced, 3=debug).
 * @returns {Promise<void>} - Resolves when all states have been set or created.
 */
// logs a warning once per key (not at every cycle); the list is limited so it cannot grow without bound
const warnedKeys = new Set();
function warnOnce(key, text) {
   if (warnedKeys.has(key)) return;
   if (warnedKeys.size >= 200) warnedKeys.clear();
   warnedKeys.add(key);
   log(text, 'warn');
}

// All datapoints (ids) below a path, one scan
function listStates(root) {
   const ids = [];
   try {
      $(root + '.*').each((sid) => {
         ids.push(sid);
      });
   } catch (err) {
      /* selector failed - treated as 'nothing found' */
   }
   return ids;
}
// Type guard: if the cloud delivers another type than the existing datapoint has, the datapoint becomes 'mixed' (once)
function ensureStateType(sid, value) {
   try {
      if (typeof getObject !== 'function' || typeof extendObject !== 'function') return;
      const wanted = typeof value === 'string' || value instanceof String ? 'string' : typeof value === 'boolean' ? 'boolean' : 'number';
      const obj = getObject(sid);
      const current = obj && obj.common ? obj.common.type : null;
      if (current && current !== wanted && current !== 'mixed') {
         extendObject(sid, { common: { type: 'mixed' } });
         warnOnce('type:' + sid, `Datapoint ${sid}: the cloud now delivers ${wanted} instead of ${current} - the datapoint type was changed to mixed`);
      }
   } catch (err) {
      /* a failing type check must never stop the write */
   }
}
// Datapoints known below a request root (path -> {known, gone}); 'gone' = datapoints that were missing in the last answers
const writeHistory = new Map();
function relName(root, sid) {
   return sid.startsWith(root + '.') ? sid.slice(root.length + 1) : sid;
}
function nameList(root, ids) {
   const shown = ids.slice(0, 5).map((sid) => relName(root, sid));
   return shown.join(', ') + (ids.length > 5 ? `, +${ids.length - 5} more` : '');
}
// After a write of one request (system + devices/events/alarms): cleanup of events/alarms, report of missing datapoints
async function afterWrite(systemId, title, root, ctx) {
   const written = ctx.written;
   if (title === 'events' || title === 'alarms') {
      // events and alarms are a snapshot of the answer: everything that is not part of it is outdated
      if (ctx.errors > 0 || written.size === 0) {
         if (debug > 0) log(`System ${systemId} ${title}: outdated datapoints not removed (${ctx.errors > 0 ? 'errors while writing' : 'answer without data'})`, 'info');
         return;
      }
      const stale = listStates(root).filter((sid) => !written.has(sid));
      let removed = 0;
      for (const sid of stale) {
         try {
            await deleteStateAsync(sid);
            removed++;
         } catch (err) {
            warnOnce('del:' + sid, `Could not remove outdated datapoint ${sid}: ${err instanceof Error ? err.message : String(err)}`);
         }
      }
      if (removed > 0 && debug > 0) log(`System ${systemId} ${title}: ${removed} outdated datapoints removed (not part of the cloud answer)`, 'info');
      return;
   }
   // everything else is never deleted: report datapoints that are missing in the answer (once per change)
   let hist = writeHistory.get(root);
   const firstTime = !hist;
   if (!hist) {
      hist = { known: new Set(listStates(root)), gone: new Set() };
      writeHistory.set(root, hist);
   }
   const newlyGone = [];
   for (const sid of hist.known) if (!written.has(sid) && !hist.gone.has(sid)) newlyGone.push(sid);
   const back = [];
   for (const sid of hist.gone) if (written.has(sid)) back.push(sid);
   for (const sid of written) hist.known.add(sid);
   for (const sid of newlyGone) hist.gone.add(sid);
   for (const sid of back) hist.gone.delete(sid);
   // the first answer after a script start only sets the reference (old leftovers are not reported again at every start)
   if (!firstTime && debug > 0) {
      if (newlyGone.length > 0) {
         log(`System ${systemId} ${title}: ${newlyGone.length} datapoints were not in the cloud answer and are kept (old timestamp): ${nameList(root, newlyGone)}`, 'info');
      }
      if (back.length > 0) {
         log(`System ${systemId} ${title}: ${back.length} datapoints are in the cloud answer again: ${nameList(root, back)}`, 'info');
      }
   }
}
function setLastUpdate(systemId, title) {
   const sid = dpBasicPath + `Systems.System_${systemId}.last_update.${title}`;
   const value = new Date().toISOString();
   if (existsState(sid)) setState(sid, value, true);
   else createState(sid, value, false, { type: 'string', role: 'date', read: true, write: true });
}

async function IObSetState(id, obj, debug = 0, ctx = null) {
   // Null oder undefined auf oberster Ebene abfangen
   if (obj === null || obj === undefined) {
      if (debug > 2) log('Writing null/undefined object for id: ' + id, 'info');
      if (existsState(id)) {
         setState(id, null, true);
      } else {
         createState(id, null, false, { type: 'mixed', read: true, write: true });
      }
      if (ctx) ctx.written.add(id);
      return;
   }
   if (debug > 2) log('IObSetState called with id: ' + id + ' and obj: ' + JSON.stringify(obj), 'info');
   // Loop through all attributes of the given object
   const usedAttrs = new Set(); // attribute names of this object after cleaning
   for (const i of Object.keys(obj)) {
      try {
      const value = obj[i]; // Get value of current attribute
      let attr = i.replace(/[^a-zA-Z0-9._-]+/g, ''); // Clean attribute name to avoid issues in IOBroker
      if (!attr) {
         if (ctx) ctx.errors++;
         warnOnce(id + '.<' + i + '>', `Attribute name "${i}" below ${id} is empty after cleaning - skipped`);
         continue;
      }
      if (usedAttrs.has(attr)) {
         let n = 2;
         while (usedAttrs.has(attr + '_' + n)) n++;
         warnOnce(id + '.' + attr + '#dup', `Attribute names below ${id} are equal after cleaning ("${i}" -> "${attr}") - stored as ${attr}_${n}`);
         attr = attr + '_' + n;
      }
      usedAttrs.add(attr);

      if (typeof value == 'object') {
         // Nested object -> recursive call of IObSetState
         if (debug > 2)
            log('Nested object found for attribute: ' + attr + ' with value: ' + JSON.stringify(value), 'info');
         await IObSetState(id + '.' + attr, value, debug, ctx);
      } else {
         // Primitive value (string, number, date) -> create or update state in IOBroker
         if (existsState(id + '.' + attr)) {
            ensureStateType(id + '.' + attr, value);
            // Existing object => Update
            if (typeof value === 'string' || value instanceof String) {
               // value is a string
               if (debug > 2) log('Updating string state: ' + id + '.' + attr + ' with value: ' + value, 'info');
               setState(id + '.' + attr, value, true);
            } else if (typeof value === 'boolean') {
               // value is a boolean
               if (debug > 2) log('Updating boolean state: ' + id + '.' + attr + ' with value: ' + value, 'info');
               setState(id + '.' + attr, value, true);
            } else {
               // It is a number or date
               if (isTimestampValue(attr, value)) {
                  // value is a date
                  if (debug > 2) log('Updating date state: ' + id + '.' + attr + ' with value: ' + value, 'info');
                  if (debug > 2)
                     log(
                        'Updating additional human readable date state: ' +
                           id +
                           '.' +
                           attr +
                           '_str with value: ' +
                           formatDate(value, 'TT.MM.JJJJ SS:mm:ss'), 'info'
                     );
                  setState(id + '.' + attr, value, true); // unix timestamp
                  const strId = id + '.' + attr + '_str';
                  if (ctx) ctx.written.add(strId);
                  const strValue = formatDate(value, 'TT.MM.JJJJ SS:mm:ss'); // human readable date
                  if (existsState(strId)) {
                     setState(strId, strValue, true);
                  } else {
                     // field was null/number before -> additional datapoint does not exist yet
                     createState(strId, strValue, false, { type: 'string', read: true, write: true });
                  }
               } else {
                  // value is a number
                  if (debug > 2) log('Updating number state: ' + id + '.' + attr + ' with value: ' + value, 'info');
                  setState(id + '.' + attr, Number(value), true);
               }
            }
         } else {
            // New object => create
            if (typeof value === 'string' || value instanceof String) {
               // value is a string
               if (debug > 2) log('Creating string state: ' + id + '.' + attr + ' with value: ' + value, 'info');
               createState(id + '.' + attr, value, false, { type: 'string', read: true, write: true });
            } else if (typeof value === 'boolean') {
               // value is a boolean
               if (debug > 2) log('Creating boolean state: ' + id + '.' + attr + ' with value: ' + value, 'info');
               createState(id + '.' + attr, value, false, { type: 'boolean', read: true, write: true });
            } else {
               // It is a number or date
               if (isTimestampValue(attr, value)) {
                  // value is a date
                  if (debug > 2) log('Creating date state: ' + id + '.' + attr + ' with value: ' + value, 'info');
                  if (debug > 2)
                     log(
                        'Creating additional human readable date state: ' +
                           id +
                           '.' +
                           attr +
                           '_str with value: ' +
                           formatDate(value, 'TT.MM.JJJJ SS:mm:ss'), 'info'
                     );
                  createState(id + '.' + attr, value, false, { type: 'number', read: true, write: true });
                  if (ctx) ctx.written.add(id + '.' + attr + '_str');
                  createState(id + '.' + attr + '_str', formatDate(value, 'TT.MM.JJJJ SS:mm:ss'), false, {
                     type: 'string',
                     read: true,
                     write: true,
                  });
               } else {
                  // value is a number
                  if (debug > 2) log('Creating number state: ' + id + '.' + attr + ' with value: ' + value, 'info');
                  createState(id + '.' + attr, value, false, { type: 'number', read: true, write: true }); // type set to 'number'; change to 'mixed' if mixed types are expected
               }
            }
         }
      }
      if (ctx && typeof value !== 'object') ctx.written.add(id + '.' + attr); // only real datapoints, not the object/array nodes
      } catch (err) {
         if (ctx) ctx.errors++;
         warnOnce(id + '.' + i, `Could not write datapoint ${id}.${i}: ${err instanceof Error ? err.message : String(err)} - skipped`);
      }
   }
}

// -------------------------------------------------------------------------------------------------------------------
// Abfrage der verfügbaren Systeme
// -------------------------------------------------------------------------------------------------------------------
// help function to safely parse JSON
function safeParseJSON(jsonStr) {
   try {
      return JSON.parse(jsonStr);
   } catch (e) {
      log('Invalid JSON: ' + (e instanceof Error ? e.message : String(e)), 'warn');
      return null;
   }
}
// result is returned as json text
async function apiGet(endpoint, params = '') {
   return (await apiGetEx(endpoint, params)).text;
}
// Result: { text, transient }. text = response body or null on failure. transient tells whether a failure is worth
// repeating later (network error, timeout, HTTP 5xx/408, per-minute limit) or permanent (HTTP 403/404, no token, per-month limit).
async function apiGetEx(endpoint, params = '', _retried = false, _rateRetried = false) {
   const baseUrl = 'https://api.enphaseenergy.com/api/v4/';
   let accessToken = memAccessToken;
   const apiKey = getState(dpApiKey).val;
   const failed = (transient, skipped = '') => ({ text: null, transient, skipped }); // skipped: '' | 'endpoint' | 'limit'
   // check for access token and api key
   if (!accessToken) {
      log('❌ No access token available - please authenticate', 'error');
      return failed(false);
   }
   if (!apiKey) {
      log('❌ No API key available - please enter it in the credentials datapoint', 'error');
      return failed(false);
   }
   // endpoint rejected earlier with HTTP 403/404 (e.g. not part of the API plan): no new call until the pause is over
   const blockedUntil = endpointBlocked.get(endpoint);
   if (blockedUntil) {
      if (blockedUntil > Date.now()) return failed(false, 'endpoint');
      endpointBlocked.delete(endpoint);
   }
   // API limit pause: a short per-minute limit is waited out, a long pause (per-month limit) skips the call
   const pauseMs = rateLimitedUntil - Date.now();
   if (pauseMs > 0) {
      if (rateLimitKind === 'minute' && pauseMs <= RATE_WAIT_MAX_MS) {
         if (debug > 0) log(`API limit per minute reached - waiting ${Math.ceil(pauseMs / 1000)} s before ${endpoint}`, 'info');
         await sleep(pauseMs + 500);
      } else {
         if (debug > 0) log(`Enphase API limit reached - call ${endpoint} skipped, API calls paused until ${new Date(rateLimitedUntil).toLocaleString()}`, 'info');
         return failed(false, 'limit'); // the cycle reports it once
      }
   }
   // Check if the access token is still valid; refresh proactively if expired or expiring within 60 seconds
   const expireTS = memExpireTS;
   if (expireTS && Date.now() >= expireTS - 60000) {
      log('Access token expired or about to expire - Triggering refresh before API call', 'warn');
      const refreshed = await refreshToken(); // concurrent refreshes share one request
      accessToken = memAccessToken; // re-read token after refresh
      if (!refreshed && (!accessToken || Date.now() >= expireTS)) {
         log('Access token expired and could not be renewed - skipping API call ' + endpoint, 'warn');
         return failed(refreshFailureTransient);
      }
   }
   // constructing requestUrl
   const url = baseUrl + endpoint + `?key=${apiKey}` + params;
   if (debug >= 2) log(`🔍 GET ${endpoint} → URL: ${maskSecrets(url)}`, 'info');
   try {
      const response = await fetch(url, {
         method: 'GET',
         headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
         },
         timeout: FETCH_TIMEOUT_MS,
      });
      // check response status
      if (!response.ok) {
         const text = await response.text();
         if (response.status === 429) {
            // API limit (per minute or per month) reached
            let info = null;
            try {
               info = JSON.parse(text);
            } catch (e) {}
            const periodEnd = info && Number(info.period_end) > 0 ? Number(info.period_end) * 1000 : 0;
            const isMonth = !!info && info.period === 'month';
            rateLimitKind = isMonth ? 'month' : 'minute';
            rateLimitedUntil = periodEnd > Date.now() ? periodEnd : Date.now() + (isMonth ? 6 * 3600 * 1000 : 60 * 1000);
            const waitMs = rateLimitedUntil - Date.now();
            if (!isMonth && !_rateRetried && waitMs <= RATE_WAIT_MAX_MS) {
               log(`Enphase API limit per minute reached - waiting ${Math.ceil(waitMs / 1000)} s and trying ${endpoint} once more`, 'warn');
               await sleep(waitMs + 500);
               return await apiGetEx(endpoint, params, _retried, true);
            }
            log(`💥 Enphase API limit reached (${info && info.period ? info.period : 'unknown period'}) - API calls paused until ${new Date(rateLimitedUntil).toLocaleString()}: ${maskSecrets(text)}`, isMonth ? 'error' : 'warn');
            return failed(!isMonth);
         }
         if (response.status === 401 && !_retried) {
            // renew the token and repeat once; join a running refresh, otherwise at most one refresh per 10 minutes
            const joinRunning = !!refreshInFlight;
            if (joinRunning || Date.now() - last401Refresh > 10 * 60 * 1000) {
               if (!joinRunning) last401Refresh = Date.now();
               log(`API call ${endpoint} returned 401 - renewing the access token and trying once more`, 'warn');
               if (await refreshToken()) return await apiGetEx(endpoint, params, true, _rateRetried);
            }
         }
         const temporary = response.status >= 500 || response.status === 408;
         const pauseEndpoint = response.status === 403 || response.status === 404;
         if (pauseEndpoint) endpointBlocked.set(endpoint, Date.now() + ENDPOINT_BLOCK_MS);
         log(`💥 Error on GET ${endpoint} → status ${response.status}: ${maskSecrets(text)}` + (pauseEndpoint ? ' - this call is paused for 24 hours' : ''), temporary ? 'warn' : 'error');
         return failed(temporary);
      }
      // read body once into variable to avoid double-read bug
      const responseText = await response.text();
      if (debug >= 2) log(`✅ GET ${endpoint} successful`, 'info');
      if (debug >= 3) log(responseText, 'info');
      return { text: responseText, transient: false };
   } catch (err) {
      const msg = maskSecrets(err instanceof Error ? err.message : String(err));
      log(`💥 Exception on GET ${endpoint}: ${msg}`, 'warn');
      return failed(true);
   }
}

// -------------------------------------------------------------------------------------------------------------------
// Make sure the system list is available
// -------------------------------------------------------------------------------------------------------------------
// Loads the system list (and, together with the first list, the event types) if no system IDs are stored: first start, after
// the first login, or after a failed start. force=true reloads it anyway (weekly refresh). Concurrent calls share one run; a failed attempt is repeated at the
// earliest after 10 minutes. Returns true if system IDs are available afterwards.
const SYSTEMS_RETRY_MIN_MS = 10 * 60 * 1000;
let ensureSystemsInFlight = null;
let lastSystemsAttempt = 0;
let systemsReloadPending = false; // the last forced (weekly) reload failed or was incomplete
let systemsReloadTries = 0; // forced reload attempts since the last weekly start
// Converts the content of the SystemIDs datapoint (comma separated list, JSON array or single value) to an array of strings
function parseSystemIds(raw) {
   if (raw === null || raw === undefined || raw === '') return [];
   if (Array.isArray(raw)) return raw.map(String);
   if (typeof raw === 'string') {
      const text = raw.trim();
      if (!text) return [];
      try {
         const parsed = JSON.parse(text); // JSON array first
         return Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
      } catch (e) {
         return text.split(',').map((x) => x.trim()).filter(Boolean); // comma separated
      }
   }
   return [String(raw)];
}
function hasSystemIds() {
   const raw = memSystemIdsRaw;
   return raw !== null && raw !== undefined && String(raw).trim() !== '';
}
function ensureSystems(force = false) {
   if (ensureSystemsInFlight) return ensureSystemsInFlight;
   ensureSystemsInFlight = doEnsureSystems(force).finally(() => {
      ensureSystemsInFlight = null;
   });
   return ensureSystemsInFlight;
}
async function doEnsureSystems(force) {
   const missing = !hasSystemIds();
   if (!force && !missing) return true;
   if (!memAccessToken) return hasSystemIds(); // not authenticated yet
   if (!force && Date.now() - lastSystemsAttempt < SYSTEMS_RETRY_MIN_MS) return hasSystemIds();
   lastSystemsAttempt = Date.now();
   const firstRun = missing; // event types are loaded once, together with the first system list
   const before = String(memSystemIdsRaw ?? '');
   let fetched = false;
   if (debug > 0) log(force ? 'Reloading system list from cloud' : 'System list missing - loading it from cloud', 'info');
   try {
      fetched = await fetchSystems(1, 100, 'id'); // creates Fetch and Systems datapoints
      if (firstRun && hasSystemIds()) await getEventTypes(); // creates event type datapoints once (only after a successful list)
   } catch (err) {
      log('Error while loading the system list: ' + maskSecrets(err instanceof Error ? err.message : String(err)), 'error');
   }
   if (force) {
      systemsReloadTries++;
      systemsReloadPending = !fetched; // a failed (weekly) reload is repeated by the next cyclic jobs
   } else if (systemsReloadPending && fetched) {
      systemsReloadPending = false;
   }
   const after = String(memSystemIdsRaw ?? '');
   if (hasSystemIds() && after !== before) log('System list loaded: ' + after, 'info');
   if (hasSystemIds()) checkBudget();
   return hasSystemIds();
}
// Start / login path: loads the system list if it is missing and then fetches devices, events and alarms once (first start,
// first login), so the datapoints are filled right away instead of at the next full hour. The cyclic jobs do not use this
// (they fetch anyway). Never awaited inside ensureSystems (that would be a deadlock with getAndWrite).
async function loadSystemsAndFetch() {
   const firstRun = !hasSystemIds();
   const available = await ensureSystems();
   if (!firstRun || !available) return;
   const oneDayAgo = Math.floor(Date.now() / 1000) - 60 * 60 * 24;
   if (deviceIntervalHours > 0) await runCycle('initial fetch devices', () => getSystemsDevices());
   await runCycle('initial fetch events', () => getSystemsEvents(oneDayAgo));
   await runCycle('initial fetch alarms', () => getSystemsAlarms(oneDayAgo, null, true));
}

// -------------------------------------------------------------------------------------------------------------------
// Helper function to get data from Envoy cloud and write to the systems datapoint in ioBroker
// -------------------------------------------------------------------------------------------------------------------
async function getAndWrite(params, endPoint, title, debug = 0) {
   // loads the system list if it is missing (first run, after login, failed start); repeats a failed weekly reload (max. 3 times)
   const retryReload = systemsReloadPending && systemsReloadTries < 4 && Date.now() - lastSystemsAttempt >= SYSTEMS_RETRY_MIN_MS;
   await ensureSystems(retryReload);
   // get the systems array from IOBroker
   const rawSystems = memSystemIdsRaw;
   const systems = parseSystemIds(rawSystems);
   if (debug > 1) log('Systems known from Array: ' + JSON.stringify(systems), 'info');
   //interation through all systems found
   let ok = 0;
   let failed = 0;
   let transient = 0; // failed systems whose cause was temporary (worth a repetition)
   let skipReason = ''; // why the calls were skipped ('endpoint' or 'limit')
   let skipped = 0; // failed systems that were not called at all because their endpoint is paused (HTTP 403/404)
   for (const systemId of systems) {
      if (debug > 2) log('System ID:' + systemId, 'info');
      const t0 = Date.now();
      const api = await apiGetEx(`systems/${systemId}/${endPoint}`, params);
      const cloudData = api.text;
      const resp_json = cloudData === null || cloudData === undefined ? null : safeParseJSON(cloudData);
      if (resp_json === null || typeof resp_json !== 'object') {
         // fetch failed or response is not valid JSON (already logged) - keep last known values instead of overwriting them with null
         failed++;
         if (api.skipped) {
            skipped++;
            skipReason = api.skipped;
         }
         if (cloudData === null || cloudData === undefined ? api.transient : true) transient++; // invalid JSON counts as temporary
         if (debug > 0) log(`System ${systemId} ${title}: no valid data received - keeping previous values`, 'warn');
         continue;
      }
      ok++;
      if (debug > 2) log('Parsed JSON:' + JSON.stringify(resp_json, null, 2), 'info');
      const root = dpBasicPath + `Systems.System_${systemId}.${title}`;
      const ctx = { written: new Set(), errors: 0 };
      try {
         await IObSetState(root, resp_json, debug, ctx);
         await afterWrite(systemId, title, root, ctx);
         if (ctx.errors === 0) setLastUpdate(systemId, title);
      } catch (err) {
         ok--;
         failed++;
         log(`System ${systemId} ${title}: could not write the datapoints: ${err instanceof Error ? err.message : String(err)}`, 'warn');
         continue;
      }
      if (debug > 0) log(`System ${systemId} ${title} saved`, 'info');
      if (debug > 1) log(`System ${systemId} ${title}: ${Date.now() - t0} ms`, 'info');
   }
   return { ok, failed, transient, skipped, skipReason };
}

// -------------------------------------------------------------------------------------------------------------------
// Fetch systems from Enphase cloud and store in ioBroker
// -------------------------------------------------------------------------------------------------------------------
// Returns a list of systems for which the user can make API requests. By default, systems are returned in batches
// of 10. The maximum size is 100.
/**
 * Fetches systems from the Enphase cloud and stores them in ioBroker.
 *
 * This function:
 * - Calls the Enphase API to retrieve a list of systems.
 * - Parses and saves the full response to the 'Fetch' datapoint.
 * - For each system found, creates a system datapoint under 'Systems'.
 * - Reads all pages (up to 10) and stores the array of system IDs in ioBroker for further use.
 * - An incomplete list never replaces a stored one; systems that disappeared or appeared are logged.
 * - Logs debug information depending on the debug level.
 *
 * API parameters:
 * - page:    The page to be returned. Default=1, Min=1.
 * - size:    Maximum number of records per page. Default=10, Min=1, Max=100.
 * - sort_by: Field to sort by ('id', '-id'). Default='id'.
 *
 * @async
 * @function fetchSystems
 * @param {number} [page=1] - Page number to fetch.
 * @param {number} [size=10] - Number of records per page.
 * @param {string} [sort_by='id'] - Sort order.
 * @returns {Promise<boolean>} true if the complete system list was read and stored, otherwise false.
 */
async function fetchSystems(page = 1, size = 10, sort_by = 'id') {
   if (debug > 0) log('Fetch systems from cloud', 'info');
   // validate input parameters
   if (page < 1) page = 1; // min page = 1
   if (size < 1) size = 10; // min size = 1
   if (size > 100) size = 100; // max size = 100
   if (!sort_by) sort_by = 'id'; // default sort_by = id
   if (sort_by !== 'id' && sort_by !== '-id' && sort_by !== 'name' && sort_by !== '-name') {
      log(`Invalid sort_by value: ${sort_by}. Defaulting to 'id'`, 'warn');
      sort_by = 'id';
   }
   const params = `&page=${page}&size=${size}&sort_by=${encodeURIComponent(sort_by)}`;
   // fetch systems from Enphase cloud
   let listComplete = true;
   const systems = await apiGet('systems', params);
   if (systems) {
      if (debug > 0) log('Successfully fetched systems. Saving data to ioBroker', 'info');
      const resp_json = safeParseJSON(systems);
      if (!resp_json || typeof resp_json !== 'object') {
         log('fetchSystems: response is not valid JSON - nothing written', 'warn');
         return false;
      }
      // read further pages if the cloud has more systems than fit on this page
      if (Array.isArray(resp_json.systems)) {
         const allSystems = [...resp_json.systems];
         let currentPage = page;
         while (Number.isInteger(resp_json.total) && allSystems.length < resp_json.total && currentPage < page + 9) {
            currentPage++;
            const moreText = await apiGet('systems', `&page=${currentPage}&size=${size}&sort_by=${encodeURIComponent(sort_by)}`);
            const more = moreText ? safeParseJSON(moreText) : null;
            if (!more || !Array.isArray(more.systems) || more.systems.length === 0) break;
            allSystems.push(...more.systems);
         }
         if (Number.isInteger(resp_json.total) && allSystems.length < resp_json.total) {
            log(`fetchSystems: system list incomplete (${allSystems.length} of ${resp_json.total} systems read)`, 'warn');
            listComplete = false;
            if (hasSystemIds()) {
               log('fetchSystems: keeping the stored system list', 'warn');
               return false;
            }
         }
         resp_json.systems = allSystems;
      }
      if (debug > 2) log('Parsed JSON:' + JSON.stringify(resp_json, null, 2), 'info');
      await IObSetState(dpBasicPath + 'Fetch', resp_json, debug);
      if (debug > 0) log('Creating systems', 'info');
      if (resp_json.systems && Array.isArray(resp_json.systems)) {
         // create system datapoint for each system found
         const systemsObj = {};
         for (let i = 0; i < resp_json.systems.length; i++) {
            const systemId = resp_json.systems[i].system_id;
            if (debug > 2) log('System ID found:' + systemId, 'info');
            systemsObj[`System_${systemId}`] = { system_id: systemId };
         }
         if (debug > 1) log('Systems JSON string: ' + JSON.stringify(systemsObj), 'info');
         await IObSetState(dpBasicPath + 'Systems', systemsObj, debug);
         // create an iterable array of system IDs in ioBroker
         const systemIds = resp_json.systems.map((sys) => sys.system_id);
         if (debug > 1) log('System IDs array: ' + JSON.stringify(systemIds), 'info');
         const previousIds = parseSystemIds(memSystemIdsRaw);
         const newIds = systemIds.map(String);
         previousIds
            .filter((id) => !newIds.includes(id))
            .forEach((id) => log(`System ${id} is no longer present in the cloud - the datapoints under Systems.System_${id} are no longer updated`, 'warn'));
         if (previousIds.length > 0) newIds.filter((id) => !previousIds.includes(id)).forEach((id) => log(`New system ${id} found in the cloud`, 'info'));
         storeSystemIds(systemIds.join(','));
         if (debug > 0) log('Systems created', 'info');
      }
      return listComplete;
   } else {
      log('No systems found or resp_json.systems is undefined', 'warn');
      return false;
   }
}

// -------------------------------------------------------------------------------------------------------------------
// get systems devices
// -------------------------------------------------------------------------------------------------------------------
// Returns and stores an array of devices for each system found in the Enphase cloud in ioBroker.
// Each device includes id, name, and status. Data is fetched for all system IDs stored in ioBroker.
// Retrieves devices for a given system. Only devices that are active will be returned in the response.
/**
 * Retrieves devices for each system found in the Enphase cloud and stores them in ioBroker.
 *
 * This function:
 * - Reads the array of system IDs from ioBroker.
 * - Fetches the devices for each system using the Enphase API.
 * - Parses and saves the device data to ioBroker states.
 * - Logs warnings and skips systems if API calls fail or return invalid data.
 *
 * @async
 * @function getSystemsDevices
 * @returns {Promise<{ok:number, failed:number, transient:number}>} Number of systems fetched successfully / failed.
 */
async function getSystemsDevices() {
   if (debug > 0) log('Getting devices for each system in systemIDs', 'info');
   return await getAndWrite('', 'devices', 'devices', debug);
}

// -------------------------------------------------------------------------------------------------------------------
// get systems events from startTime to endTime (max. 7 days range)
// -------------------------------------------------------------------------------------------------------------------
// Returns an array of system events for each system found in Enphase cloud and stores them in ioBroker.
// Each event includes id, name, and status. The query range is defined by startTime and endTime (epoch seconds).
// This endpoint is used to retrieve the events for a site. start_time is mandatory and cannot be older than 9 months
// from the current time. Maximum 1 week of data can be retrieved in a single call.
// An Event is triggered when a site/device meets a pre-defined set of conditions. Each of these pre-defined set of
// conditions is called an “Event type”. These conditions are defined at both site and device level, therefore events
// can be triggered at both site and device level. Each event is associated with an event type.
// Most Event types (not all) further have pre-defined configurations. Whenever an Event of a given Event type meets
// these pre-defined configurations, then the Event triggers an Alarm. An example of pre-defined configuration for an
// event type is - Event status is “Open” beyond a certain time limit.
// Events are generated when a site or device meets specific, predefined conditions. These conditions are grouped into
// what we call “Event types.” Each event is always linked to an event type. For example, ‘Gateway not reporting’ is an
// event type and an event gets created on a site if the gateway stops reporting. Similarly, if a gateway on another
// site stops reporting, another event is created specific to that site with the same event type.
// Many event types (though not all) come with predefined escalation criteria for alarms. When an event meets these
// configurations, it can trigger an alarm. For example, a common configuration might specify that an event should
// trigger an alarm if its status remains “Open” beyond a certain time threshold.
/**
 * Retrieves events for each system found in the Enphase cloud and stores them in ioBroker.
 *
 * This function:
 * - Reads the array of system IDs from ioBroker.
 * - Fetches the events for each system using the Enphase API within the specified time range.
 * - Parses and saves the event data to ioBroker states.
 * - Validates input times and logs warnings for invalid parameters.
 *
 * @async
 * @function getSystemsEvents
 * @param {number} startTime - Required. Epoch time (seconds) for the start of the event query range.
 * @param {number} [endTime] - Optional. Epoch time (seconds) for the end of the event query range. Defaults to now.
 * @returns {Promise<{ok:number, failed:number, transient:number}|undefined>} Fetch result, or undefined if parameters were invalid.
 */
async function getSystemsEvents(startTime = null, endTime = null) {
   if (startTime) {
      if (debug > 0) log(`Getting systems events from startTime ${startTime} for each system in systemIDs`, 'info');
      // define endTime as now in epoch seconds
      if (!endTime) {
         endTime = Math.floor(Date.now() / 1000); // current time in epoch seconds
      } else {
         if (typeof endTime !== 'number' || endTime < MIN_VALID_TIMESTAMP || startTime > endTime) {
            log(`Invalid endTime: ${endTime}. Must be a valid epoch time number and greater than startTime ${startTime}. No action taken`, 'warn');
            return;
         }
      }
      if (debug > 0) log(`Using endTime ${endTime}`, 'info');
      // Check if startTime is a valid epoch time (number, > 0, reasonable range)
      if (typeof startTime !== 'number' || startTime < MIN_VALID_TIMESTAMP || startTime > endTime) {
         log(`Invalid startTime: ${startTime}. Must be a valid epoch time number and less than endTime ${endTime}. No action taken`, 'warn');
         return;
      }
      const params = `&start_time=${startTime}&end_time=${endTime}`;
      if (debug > 1) log(`Using params: ${params}`, 'info');
      // get events for each system and write to ioBroker
      return await getAndWrite(params, 'events', 'events', debug);
   } else {
      log('Called getSystemsEvents without startTime [Epoch time format] - no action taken', 'warn');
   }
}

// -------------------------------------------------------------------------------------------------------------------
// get systems alarms from startTime to endTime or now (max. 7 days range)
// -------------------------------------------------------------------------------------------------------------------
// returns an array of system alarms with id, name, and status for each system found
// in Enphase cloud stored in IOBroker
// This endpoint is used to retrieve the alarms for a site. start_time is mandatory and cannot be older than 9 months
// from the current time. Maximum 1 week of data can be retrieved in a single call.
// Many event types (though not all) come with predefined escalation criteria for alarms. When an event meets these
// configurations, it can trigger an alarm. For example, a common configuration might specify that an event should
// trigger an alarm if its status remains “Open” beyond a certain time threshold.
// An Alarm is always tied to an Event, and the relationship between them can be one-to-one or one-to-many. For
// instance, if a site has a single battery and its State of Charge (SOC) drops below a predefined threshold, an
// event is created. If the SOC remains below that threshold for a specified duration, an alarm is triggered for
// that battery. In another scenario, if a site has multiple batteries and all of them fall below the SOC threshold,
// individual events are created for each battery. If the low SOC condition persists across all batteries for the
// defined time period, a single alarm may be triggered for all of them.
// This means: (1) An alarm can be associated with multiple events (2) But an event can be associated with only
// one alarm.
/**
 * Retrieves alarms for each system found in the Enphase cloud and stores it in ioBroker.
 *
 * This function:
 * - Reads the array of system IDs from ioBroker.
 * - Fetches the alarms for each system using the Enphase API.
 * - Parses and saves the alarm data to ioBroker states.
 * - If `startTime` is not provided, logs a warning and returns without making API calls.
 *
 * @async
 * @function getSystemsAlarms
 * @param {number} startTime - Required. Epoch time (seconds) for the start of the alarm query range.
 * @param {number} [endTime] - Optional. Epoch time (seconds) for the end of the alarm query range. Defaults to now.
 * @param {boolean} [cleared=false] - Optional. Whether to include cleared alarms.
 * @returns {Promise<{ok:number, failed:number, transient:number}|undefined>} Fetch result, or undefined if parameters were invalid.
 */
async function getSystemsAlarms(startTime = null, endTime = null, cleared = false) {
   if (startTime) {
      if (debug > 0) log(`getting systems alarms until startTime ${startTime} for each system in systemIDs`, 'info');
      // define endTime as now in epoch seconds
      if (!endTime) {
         endTime = Math.floor(Date.now() / 1000); // current time in epoch seconds
      } else {
         if (typeof endTime !== 'number' || endTime < MIN_VALID_TIMESTAMP || startTime > endTime) {
            log(`Invalid endTime: ${endTime}. Must be a valid epoch time number and greater than startTime ${startTime}. No action taken`, 'warn');
            return;
         }
      }
      if (debug > 0) log(`using endTime ${endTime}`, 'info');
      // Check if startTime is a valid epoch time (number, > 0, reasonable range)
      if (typeof startTime !== 'number' || startTime < MIN_VALID_TIMESTAMP || startTime > endTime) {
         log(`Invalid startTime: ${startTime}. Must be a valid epoch time number and less than endTime ${endTime}. No action taken`, 'warn');
         return;
      }
      let clearedParam = 'false';
      if (cleared) {
         if (debug > 1) log('including cleared alarms', 'info');
         clearedParam = 'true';
      } else {
         if (debug > 1) log('only active alarms', 'info');
      }
      const params = `&start_time=${startTime}&end_time=${endTime}&cleared=${clearedParam}`;
      if (debug > 1) log(`using params: ${params}`, 'info');
      // get alarms for each system and write to ioBroker
      return await getAndWrite(params, 'alarms', 'alarms', debug);
   } else {
      log('called getSystemsAlarms without startTime [Epoch time format] - no action taken', 'warn');
   }
}

// -------------------------------------------------------------------------------------------------------------------
// get event_type list
// -------------------------------------------------------------------------------------------------------------------
// Fetches all available event types from the Enphase cloud and stores them in ioBroker.
// Each event type describes a possible event that can occur in a system.
// This endpoint is used to retrieve the list of all available event_types. The endpoint will return list of
// event_type_id along with the event_description and recommended_action. If an event_type_id is passed, this
// endpoint will return the detail of specific event_type
/**
 * Retrieves event types from the Enphase cloud and stores them in ioBroker.
 *
 * This function:
 * - Optionally filters by event_type_id if provided.
 * - Fetches the event types using the Enphase API.
 * - Parses and saves the event type data to ioBroker states.
 * - Logs debug information at various levels.
 *
 * @async
 * @function getEventTypes
 * @param {number|null} [event_type_id=null] - Optional. Specific event type ID to filter.
 * @returns {Promise<void>} Resolves when event types have been processed and stored.
 */
async function getEventTypes(event_type_id = null) {
   let params = '';
   if (event_type_id && Number.isInteger(event_type_id) && event_type_id > 0) {
      if (debug > 1) log(`event_type_id provided: ${event_type_id}`, 'info');
      params = `&event_type_id=${event_type_id}`;
   }
   if (debug > 0) log(`Fetching event types from Enphase cloud`, 'info');
   const eventType = await apiGet('systems/event_types', params);
   const resp_json = eventType ? safeParseJSON(eventType) : null;
   if (!resp_json || typeof resp_json !== 'object') {
      log('getEventTypes: no valid response - nothing written', 'warn');
      return;
   }
   if (debug > 2) log('Parsed JSON:' + JSON.stringify(resp_json, null, 2), 'info');
   await IObSetState(dpBasicPath + 'Systems', resp_json, debug);
   if (debug > 1) log(`Event types saved to ioBroker`, 'info');
}

// -------------------------------------------------------------------------------------------------------------------
// initialization - first run
// -------------------------------------------------------------------------------------------------------------------
// This block checks if the access token datapoint exists and is populated.
// If the access token is available, the system list is loaded in the background if it is missing (ensureSystems), so the
// schedules below start immediately. If the access token is missing, the user is asked to authenticate; the system list is
// then loaded automatically after the login.

// -------------------------------------------------------------------------------------------------------------------
// Loop area - cyclic execution of functions
// -------------------------------------------------------------------------------------------------------------------
// The following section is the cyclic execution area of the script. Functions can be called here to be executed
// at each cycle. The cycle times are defined by the schedule() calls below.
// Note: Be cautious with API rate limits when calling functions too frequently.
// Runs one cyclic fetch and writes the standard (level 0) info line when it is finished, so the log shows that and when
// data was retrieved. A fetch that failed for a temporary reason (network, timeout, HTTP 5xx, per-minute limit) is repeated
// once after 5 minutes; permanent errors (e.g. HTTP 403, per-month limit) are not repeated.
const CYCLE_RETRY_DELAY_MS = 5 * 60 * 1000;
// Random offset of -2 ... +2 minutes, chosen once per script start: the cyclic fetches of many installations do not hit the
// cloud at exactly the same second. Negative offsets move the fetch to the end of the previous hour (e.g. 11:58).
const FETCH_OFFSET_MIN = Math.floor(Math.random() * 5) - 2;
// cron expression for a fetch every n hours (n = 1, 2, 3, 4, 6, 8, 12, 24), starting at midnight, shifted by the offset
function deviceCron(n) {
   const hours = [];
   for (let h = 0; h < 24; h += n) hours.push(FETCH_OFFSET_MIN < 0 ? (h + 23) % 24 : h);
   hours.sort((a, b) => a - b);
   return `${(FETCH_OFFSET_MIN + 60) % 60} ${hours.join(',')} * * *`;
}
if (debug > 0) log(`Cyclic fetch times are shifted by ${FETCH_OFFSET_MIN > 0 ? '+' : ''}${FETCH_OFFSET_MIN} minutes (random offset -2 ... +2, chosen at script start)`, 'info');
// Cycles run one after the other (a queue), so the retry and the next job never hit the per-minute limit together. A cycle that
// is stuck for more than 20 minutes does not block the following ones forever.
let cycleQueue = Promise.resolve();
let lastNotLoggedInLog = 0; // epoch ms of the last 'not logged in' warning
let lastNoSystemsLog = 0; // epoch ms of the last 'no systems known' warning
const CYCLE_QUEUE_MAX_WAIT_MS = 20 * 60 * 1000;
function runCycle(title, fetchFn, attempt = 1) {
   const previous = cycleQueue;
   const run = (async () => {
      let timer;
      await Promise.race([
         previous,
         new Promise((resolve) => {
            timer = setTimeout(resolve, CYCLE_QUEUE_MAX_WAIT_MS);
         }),
      ]);
      clearTimeout(timer);
      return await doRunCycle(title, fetchFn, attempt);
   })();
   cycleQueue = run.catch(() => {});
   return run;
}
async function doRunCycle(title, fetchFn, attempt) {
   if (!memAccessToken) {
      // one warning per day (every cycle from level 1), otherwise the log is full of the same line while logged out
      const daily = Date.now() - lastNotLoggedInLog > 24 * 60 * 60 * 1000;
      if (daily || debug > 0) {
         log(`Cyclic fetch ${title} skipped: not logged in - please log in at ${serverURI}:${Port}/`, daily ? 'warn' : 'info');
         if (daily) lastNotLoggedInLog = Date.now();
      }
      return;
   }
   let res;
   try {
      res = await fetchFn();
   } catch (err) {
      log(`Error in cyclic fetch ${title}: ` + maskSecrets(err instanceof Error ? err.message : String(err)), 'error');
      res = { ok: 0, failed: 1, transient: 1 };
   }
   if (!res) return; // invalid parameters - warning has already been logged
   const total = res.ok + res.failed;
   if (total === 0) {
      const daily = Date.now() - lastNoSystemsLog > 24 * 60 * 60 * 1000;
      if (daily || debug > 0) {
         log(`Cyclic fetch ${title}: no systems known - nothing fetched`, daily ? 'warn' : 'info');
         if (daily) lastNoSystemsLog = Date.now();
      }
   } else if (res.failed > 0) {
      const skipped = res.skipped || 0;
      if (skipped >= res.failed && res.ok === 0) {
         // nothing was called: API limit reached (one line per cycle) or endpoint paused after HTTP 403/404 (logged once before)
         if (res.skipReason === 'limit') {
            log(`Cyclic fetch ${title} skipped: API limit reached - calls paused until ${new Date(rateLimitedUntil).toLocaleString()}`, 'warn');
         } else if (debug > 0) {
            log(`Cyclic fetch ${title} skipped: paused for 24 hours after an HTTP 403/404 error`, 'info');
         }
         return;
      }
      const canRetry = attempt === 1 && res.transient > 0;
      const finalTemporary = !canRetry && res.transient > 0; // second attempt failed as well
      log(
         `Cyclic fetch ${title} incomplete: ${res.failed} of ${total} systems failed${canRetry ? ' - trying again in 5 minutes' : ''}${finalTemporary ? ' (also after the 2nd attempt)' : ''}`,
         finalTemporary ? 'error' : 'warn'
      );
      if (canRetry) {
         setTimeout(() => {
            runCycle(title, fetchFn, 2).catch((err) => log(`Error in cyclic fetch ${title}: ` + maskSecrets(err instanceof Error ? err.message : String(err)), 'error'));
         }, CYCLE_RETRY_DELAY_MS);
      }
   } else {
      log(`Cyclic data fetched: ${title} (${total} ${total === 1 ? 'system' : 'systems'})${attempt > 1 ? ' [2nd attempt]' : ''}`, 'info');
   }
}
// get events and alarms every day at 00:05 for the last day (not at 00:00: the device fetch runs around the full hour, and the
// Watt plan allows only 10 API calls per minute)
// @31 days -> 62 calls per month and system
let checkEventsAndAlarms = schedule(`${(5 + FETCH_OFFSET_MIN + 60) % 60} 0 * * *`, async () => {
   const oneDayAgo = Math.floor(Date.now() / 1000) - 60 * 60 * 24; // 1 day ago — calculated fresh each run
   await runCycle('events', () => getSystemsEvents(oneDayAgo));
   await runCycle('alarms', () => getSystemsAlarms(oneDayAgo, null, true));
});
// Get devices every n hours (datapoint config.devices_interval_hours, changes take effect immediately)
// 1,2,3,4,6,8,12,24 = every n hours, 0 = off. Default 1 hour -> 744 calls per month and system.
// Mind the API plan: Watt plan = 1000 calls per month and 10 per minute in total (all functions, all systems).
const DEVICE_INTERVALS = [1, 2, 3, 4, 6, 8, 12, 24];
function parseDeviceInterval(raw) {
   const hours = raw === null || raw === undefined || raw === '' ? 1 : Number(raw);
   if (hours !== 0 && !DEVICE_INTERVALS.includes(hours)) {
      log(`Invalid value ${raw} in ${dpConfigPath}devices_interval_hours (allowed: 0, ${DEVICE_INTERVALS.join(', ')}) - using 1`, 'warn');
      return 1;
   }
   return hours;
}
let deviceIntervalHours = parseDeviceInterval(getState(dpConfigPath + 'devices_interval_hours').val);
// Estimated API calls per system and month: device fetch + events/alarms (62) + weekly system list (about 5)
function callsPerSystemAndMonth(hours) {
   return (hours ? Math.round((31 * 24) / hours) : 0) + 62 + 5;
}
const API_MONTH_LIMIT_WATT = 1000;
let lastBudgetKey = '';
function countSystems() {
   return parseSystemIds(memSystemIdsRaw).length;
}
// Checks the estimated monthly API usage of all systems against the limit of the plan (datapoint config.api_monthly_limit,
// default 1000 = Watt plan). Called as soon as the system list is known (start and after loading it). Warning at level 0,
// plain information at level 1 and above.
function checkBudget() {
   try {
      const n = countSystems();
      if (n === 0) return;
      const limitState = existsState(dpMonthlyLimit) ? getState(dpMonthlyLimit) : null;
      const configuredLimit = Number(limitState ? limitState.val : 0);
      const limit = configuredLimit > 0 ? configuredLimit : API_MONTH_LIMIT_WATT;
      const perSystem = callsPerSystemAndMonth(deviceIntervalHours);
      const total = perSystem * n;
      const key = n + ':' + deviceIntervalHours + ':' + limit;
      if (key === lastBudgetKey) return;
      lastBudgetKey = key;
      const what = `${n} ${n === 1 ? 'system' : 'systems'} x approx. ${perSystem} calls`;
      if (total > limit) {
         const fit = DEVICE_INTERVALS.find((h) => callsPerSystemAndMonth(h) * n <= limit);
         log(
            `Estimated API usage: approx. ${total} calls per month (${what}), the limit is ${limit} per month (datapoint ${dpMonthlyLimit}; Watt plan: ${API_MONTH_LIMIT_WATT}) - ` +
               (fit
                  ? `please set ${dpConfigPath}devices_interval_hours to ${fit} or higher (takes effect immediately)`
                  : 'even the largest interval is not enough; the systems would have to be spread over several API keys/plans'),
            'warn'
         );
      } else if (debug > 0) {
         log(`Device fetch ${deviceIntervalHours ? 'every ' + deviceIntervalHours + ' h' : 'off'} - about ${total} API calls per month (${what}, limit ${limit})`, 'info');
      }
   } catch (err) {
      /* never disturb the script because of this check */
   }
}

let fetchDevices = null;
function scheduleDevices() {
   if (fetchDevices) {
      try {
         clearSchedule(fetchDevices);
      } catch (err) {}
      fetchDevices = null;
   }
   if (deviceIntervalHours > 0) {
      fetchDevices = schedule(deviceCron(deviceIntervalHours), async () => {
         await runCycle('devices', () => getSystemsDevices());
      });
   }
}
scheduleDevices();
// a changed interval or limit takes effect immediately (new schedule, usage check)
if (typeof on === 'function') {
   on({ id: dpConfigPath + 'devices_interval_hours', change: 'ne' }, (obj) => {
      const hours = parseDeviceInterval(obj && obj.state ? obj.state.val : null);
      if (hours === deviceIntervalHours) return;
      deviceIntervalHours = hours;
      log(`Device fetch: ${hours ? 'every ' + hours + ' hours' : 'off'} (change applied)`, 'info');
      scheduleDevices();
      checkBudget();
   });
   on({ id: dpMonthlyLimit, change: 'ne' }, () => checkBudget());
}
// Reload the system list once a week (new or removed systems) -> about 5 calls per month
let refreshSystemsSchedule = schedule('30 3 * * 0', async () => {
   try {
      systemsReloadTries = 0;
      await ensureSystems(true);
   } catch (err) {
      log('Error while reloading the system list: ' + maskSecrets(err instanceof Error ? err.message : String(err)), 'error');
   }
});

// Check the estimated monthly API usage once at start (if the system list is already stored)
checkBudget();

// -------------------------------------------------------------------------------------------------------------------
// Start of the cloud access (at the end of the script: all functions and variables above are defined)
// -------------------------------------------------------------------------------------------------------------------
if (existsState(dpAccess)) {
   if (debug > 0) log('Access Token datapoint already exists', 'info');
   if (memAccessToken) {
      // Access token is available -> make sure the system list (SystemIDs, Systems datapoints, event types) exists
      loadSystemsAndFetch().catch((err) => {
         log('Error during initial cloud fetch: ' + maskSecrets(err instanceof Error ? err.message : String(err)), 'error');
      });
   } else {
      // Access token is empty, prompt user to authenticate
      log(
         'Access Token is empty. Please authenticate using ' +
            serverURI +
            ':' +
            Port +
            ' or modify Server URL in datapoint ' +
            dpServerURI +
            ', if you use another computer than the ioBroker to authenticate', 'warn'
      );
   }
}
