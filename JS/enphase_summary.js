/**
 * Enphase Summary Script
 *
 * This script aggregates and synchronizes Enphase solar system data for ioBroker.
 *
 * Main functions:
 * - Monitors and transfers battery State of Charge (SoC) and livedata connection status to summary states.
 * - Collects production and status data from local and cloud inverters, matches them, and writes summary info.
 * - Aggregates power data (active, apparent, reactive) for load, storage, grid, and PV across all phases.
 * - Updates summary states automatically when relevant source states change.
 *
 * Designed for ioBroker automation, using async state creation and event-driven updates.
 * Debug logging is available at multiple verbosity levels.
 */

// ---------------------------------------------------------------------------------------------------
// Version history
// Version 1.1.0 - corrections of wrong values
//               - year change: the monthly values of the current year are now reset after they were copied to last year
//                 (before: the wrong datapoint ..._lastYear below sumValues.energy.month was set to 0, so the monthly values of
//                 the new year were added to the values of the old year)
//               - histValues.solarChargeEnergy_15min / _1h are reset like the other history values (before: growing forever)
//               - sumValues.energy.solarChargeEnergyEstimated gets a daily reset and the value ..._yesterday
//               - time differences between two updates that are longer than 5 minutes (script restart, gateway outage) or not
//                 known are no longer used to calculate energies (before: current power x outage time)
//               - self consumption power can no longer become negative (battery feeds into the grid)
//               - start values of summary.SoC (was NaN) and summary.lifedataState (was always false) corrected
//               - variables declared (no implicit global variables)
// Version 1.2.0 - robustness
//               - several systems: the search of the cloud devices (inverters, batteries, gateways) started with the wrong index
//                 for the second and every further system
//               - missing phase values (single phase system): 0 is used and reported once instead of an error at every update
//               - unknown devices: no NaN in number datapoints (id, systemID), battery 'active' is a boolean
//               - old devices: local inverters/batteries that were not updated for 1 h are marked (<serial>.stale), their
//                 production is 0 and a battery is no longer part of total_capacity_Wh; new datapoint summary.lastUpdate
//               - powerSummary writes a datapoint only if its value changed or after 5 minutes at the latest (less setState load)
//               - the charge/discharge time handler and the device triggers also work at the first start; every 5 minutes the
//                 devices are searched again (new devices need no restart)
//               - summary functions run one after the other (no parallel read-modify-write of sums)
// Version 1.2.1 - battery and power flow
//               - self consumption power is limited to the consumption (before: the PV power that charged the battery was
//                 counted as self consumption, autarky up to 400 %); autarky is limited to 100 %. Values of selfConsumption*
//                 and autarky* that were summed up before this version on days with battery charging are too high
//               - new datapoint powerflow.gridCharging (true while the battery is charged from the grid, see powerflow.gridChargePower)
//               - the warning "device not updated" is logged once per device (and an info when the device is updated again)
// Version 1.2.2 - coupling to the reading of the local script (needs enphase_local.js V3.6.8)
//               - the power flow is calculated when the local script has stored all livedata (datapoint
//                 status.local.lastUpdate.livedata) and not when the grid meter value is written; the time between two
//                 calculations is the difference of this trigger. Without the datapoint (older local script) the grid meter is
//                 used as before
//               - limit for a time gap (outage) and for old meter values: max(5 min, 2.5 x highPollingIntervalSec) instead of
//                 a fixed 5 minutes (before: no energies at all with an interval above 5 min)
//               - limit for old devices (stale): max(1 h, 2 x lowPollingIntervalSec)
//               - powerflow.gridCharging is set to false by the 5-minute job if no new livedata arrives (gateway outage)
// Version 1.2.4 - accuracy of the energy sums
//               - the estimated energies (sumValues.energy.*Estimated) and histValues.*_15min / _1h are stored with 0.001 Wh
//                 instead of 0.1 Wh: every step was rounded and the rest was lost (-4 % at 100 W, -10 % at 40 W, -0.4 % at 1 kW);
//                 sums of earlier days stay as they are
//               - the daily autarky (sumValues.energy.autarkyEnergyEstimated) is limited to 100 %
// Version 1.2.5 - the limit for old devices (stale) is max(1 h, 2 x medPollingIntervalSec): the inverter and battery data are
//                 read in the med cycle of the local script (V1.2.2 used the low interval by mistake)
// Daily jobs run at 23:55 and not at 00:00: at midnight no solar yield is to be expected, and the shifted time spreads the
// write operations (daily reset of the energy values, monthly and yearly sums) away from the jobs at 00:00 (max. values,
// history values, new year). Energy that is produced between 23:55 and 00:00 counts for the next day.
// ---------------------------------------------------------------------------------------------------
const SCRIPT_VERSION = 'V1.2.5';

//---------------------------------------------------------------------------------------------------
// Configuration
//---------------------------------------------------------------------------------------------------
let debug = 0; // Debug level (0=none, 1=info, 2=advanced, 3=debug)
//treshold for production to consider inverter active
const production_active_threshold = 10; //in Watts - below this value activePowerMod is zeroed to zero
//basic path
const rss_base_path = '0_userdata.0.enphase.';
const rss_local = rss_base_path + 'local.';
const rss_cloud = rss_base_path + 'cloud.';
const dst_summary = rss_base_path + 'summary.';
// resource path
const rss_SoC = rss_local + 'livedata.meters.soc';
const rss_sc_stream = rss_local + 'livedata.connection.sc_stream';
const rss_inverter = rss_local + 'inverter';
const rss_systems_cloud = rss_cloud + 'Systems';
const rss_livedata = rss_local + 'livedata';
const rss_dbSystemIDs = rss_cloud + 'SystemIDs'; // datapoint path to store system IDs found by FetchSystems
let rss_inverter_trigger = ''; //will be set later to inverter.0
const rss_power_trigger = rss_livedata + '.meters.grid.agg_p_mw'; //trigger for power data update
const rss_battery = rss_local + 'inventory.0.devices';
let rss_battery_trigger = ''; //will be set later to battery.0
let rss_gateway_trigger = ''; //will be set later to gateway.0
let minSoC_initialValue = 30; // initial minSoC value in % if not set yet
const rss_minSoC = rss_base_path + 'config.summary.minSoC'; // path to store minSoC value
const rss_PDM_p_totalEnergy = rss_local + 'PDM.energy.production.eim.wattHoursToday'; // energy meter data production
const rss_PDM_c_totalEnergy = rss_local + 'PDM.energy.consumption.eim.wattHoursToday'; // energy meter data consumption
// destination path
const dst_sc_stream = dst_summary + 'lifedataState';
const dst_SoC = dst_summary + 'SoC';
const dst_inverter = dst_summary + 'inverters';
let dst_inverter_trigger = ''; //will be set later to summary.inverters.<first inverter>.production
const dst_battery = dst_summary + 'battery';
const dst_gateway = dst_summary + 'gateway';
const MAX_INTERVAL_MS = 300000; // minimum of the limit for time differences between two updates (5 min), see maxIntervalMs()
const rss_poll = rss_base_path + 'config.local.polling.';
const rss_lastUpdate = rss_base_path + 'status.local.lastUpdate.livedata'; // trigger of enphase_local.js V3.6.8: livedata stored
/** Reads a polling interval (s) of the local script; 0 if unknown. */
function pollSec(level) {
   const id = rss_poll + level + 'PollingIntervalSec';
   const v = existsState(id) ? Number(getState(id).val) : 0;
   return Number.isFinite(v) && v > 0 ? v : 0;
}
/** Time differences above this value (script restart, gateway outage) are not used for energies: max(5 min, 2.5 x high interval). */
function maxIntervalMs() {
   return Math.max(MAX_INTERVAL_MS, 2.5 * pollSec('high') * 1000);
}
log('Enphase Summary script ' + SCRIPT_VERSION + ' started', 'info');

const STALE_MS = 3600000; // minimum of the time after which local devices (inverter, battery) are marked as stale (1 h), see staleMs()
/** Stale limit: max(1 h, 2 x med interval of the local script) - inverter and battery data are read in the med cycle. */
function staleMs() {
   return Math.max(STALE_MS, 2 * pollSec('med') * 1000);
}
const staleLogged = new Set(); // devices for which the stale warning was already logged
/** Logs a stale device once (warn) and its return (info); key = device type + serial number. */
function logStaleOnce(key, stale, textStale, textBack) {
   if (stale) {
      if (!staleLogged.has(key)) {
         staleLogged.add(key);
         log(textStale, 'warn');
      }
   } else if (staleLogged.delete(key)) {
      log(textBack, 'info');
   }
}
/** Rounds an energy sum to 0.001 Wh. The sums are read back from the datapoint and added up, so a coarser rounding (0.1 Wh) loses
 *  the part of every step that is below the resolution (-4 % at 100 W, -10 % at 40 W with a 30 s interval). */
function round3(x) {
   return Math.round(x * 1000) / 1000;
}
const UNCHANGED_REFRESH_MS = 300000; // powerSummary: an unchanged value is written again after this time (5 min)
/** Runs functions one after the other (no parallel read-modify-write of the sums). */
const sumLock = {
   chain: Promise.resolve(),
   run(fn) {
      const p = this.chain.then(fn);
      this.chain = p.catch((e) => log('Error in summary job: ' + (e instanceof Error ? e.message : String(e)), 'error'));
      return this.chain;
   },
};
/** Wraps an async function: a call during a run is not parallel, it repeats the run once after it. */
function serialized(fn) {
   let running = false;
   let again = false;
   return async function () {
      if (running) {
         again = true;
         return;
      }
      running = true;
      try {
         do {
            again = false;
            try {
               await fn();
            } catch (e) {
               log('Error in ' + fn.name + ': ' + (e instanceof Error ? e.message : String(e)), 'error');
            }
         } while (again);
      } finally {
         running = false;
      }
   };
}
const missingReported = new Set();
/** Number of a state; 0 (and one info) if the state is missing, e.g. phases of a single phase system. */
function readNum(id) {
   if (!existsState(id)) {
      if (!missingReported.has(id)) {
         missingReported.add(id);
         log(`State ${id} not found - 0 is used (e.g. single phase system)`, 'info');
      }
      return 0;
   }
   return numOrZero(getState(id).val);
}
/** Like ensureStateAsync, but an unchanged value is not written again before UNCHANGED_REFRESH_MS. */
async function ensureStateChanged(id, value, options) {
   if (existsState(id) && !id.endsWith('storage.total.activePower_total')) {
      // (storage.total.activePower_total triggers the charge/discharge time: written at every update)
      const st = getState(id);
      if (st && st.val === value && Date.now() - st.ts < UNCHANGED_REFRESH_MS) return;
   }
   return ensureStateAsync(id, value, options);
}
/** Number or 0 (NaN, null, text such as 'unknown'). */
function numOrZero(v) {
   const n = Number(v);
   return Number.isFinite(n) ? n : 0;
}
/**
 * Time (ms) between the two last values of a state change. 0 if the previous value is unknown or if the time is longer than
 * MAX_INTERVAL_MS (script restart, gateway outage): the power of now must not be multiplied with the outage time.
 */
function intervalMs(obj) {
   let act = 0;
   let old = 0;
   if (obj && obj.id === rss_lastUpdate) {
      // trigger of the local script: the value is the time of the reading
      act = Number(obj.state ? obj.state.val : 0);
      old = Number(obj.oldState ? obj.oldState.val : 0);
   } else {
      act = obj && obj.state ? obj.state.ts : 0;
      old = obj && obj.oldState ? obj.oldState.ts : 0;
   }
   const diff = act - old;
   const limit = maxIntervalMs();
   if (!(old > 0) || !(diff > 0) || diff > limit) {
      if (debug > 0) log(`Time difference ${diff} ms is not used to calculate energies (unknown or longer than ${limit / 1000} s)`, 'info');
      return 0;
   }
   return diff;
}

// ---------------------------------------------------------------------------------------------------
// Ensure summary base path exists - helper functions
//---------------------------------------------------------------------------------------------------
/**
 * Ensures that a state with the given ID exists and is initialized.
 * - If the state does not exist, it creates it asynchronously with the provided value and options.
 * - If the state already exists, it simply updates its value.
 * - Useful for managing state objects in a consistent way, especially when states may be created dynamically.
 * - Logs actions when debug level is high.
 *
 * @param {string} id - The unique identifier for the state.
 * @param {*} value - The initial value to set for the state.
 * @param {object} options - Configuration for the state (e.g., read/write permissions, type).
 */
async function ensureStateAsync(id, value, options = { read: true, write: true }) {
   if (!existsState(id)) {
      await createStateAsync(id, value, options);
      if (debug > 1)
         log(
            `State ${id} created with initial value: ${JSON.stringify(value)} and options: ${JSON.stringify(options)}`,
            'info'
         );
   } else {
      if (debug > 1) log(`State ${id} already exists - updating value`, 'info');
      setState(id, value, true);
   }
}
// ---------------------------------------------------------------------------------------------------
// get SOC state and transfer to summary & calculate minSoC
//---------------------------------------------------------------------------------------------------
/**
 * Retrieves the LED status from the first battery module, if available.
 *
 * Reads the state `<rss_battery>.0.led_status` and returns its current value.
 * Used primarily to detect whether the battery is charging, discharging, or idle.
 * If the state does not exist, the function returns `null`.
 *
 * @async
 * @function getFirstLedStatus
 * @returns {Promise<number|null>} The numeric LED status code of the first battery, or `null` if unavailable.
 *
 * @example
 * const ledStatus = await getFirstLedStatus();
 * if (ledStatus === 13) log('Battery is discharging', 'info');
 *
 * @remarks
 * - Requires the global variable `rss_battery` to be defined.
 * - Produces debug log output when `debug > 1`.
 */
async function getFirstLedStatus() {
   if (existsState(rss_battery + '.0.led_status')) {
      let led_status = getState(rss_battery + '.0.led_status').val;
      if (debug > 1) log(`First battery LED status: ${led_status}`, 'info');
      return led_status;
   }
   return null;
}
/**
 * Monitors the main battery State of Charge (SoC), synchronizes it to a summary state,
 * and dynamically updates the minimum SoC value based on discharging behavior.
 *
 * When the source SoC state (`rss_SoC`) changes, the handler:
 * - Mirrors its value into the summary state (`dst_SoC`).
 * - Checks if the battery is discharging (based on LED status).
 * - Updates or initializes the minimum SoC (`rss_minSoC`) when a new lower SoC is detected.
 *
 * @listens {ioBroker.StateChange} rss_SoC - Triggered when the SoC value changes.
 * @async
 * @callback onSoCChange
 * @param {object} obj - ioBroker object containing the updated state.
 * @param {ioBroker.State} obj.state - The new state information.
 * @param {number} obj.state.val - The updated SoC value (0–100 %).
 *
 * @example
 * // Automatically mirrors and tracks SoC:
 * on({ id: rss_SoC, change: 'any' }, onSoCChange);
 *
 * @remarks
 * - Uses {@link ensureStateAsync} to safely create and update target states.
 * - Automatically initializes `rss_minSoC` with `minSoC_initialValue` if not yet defined.
 * - Relies on {@link getFirstLedStatus} to verify the discharging condition.
 * - Generates detailed debug logs depending on the global `debug` level.
 */
if (existsState(rss_SoC)) {
   ensureStateAsync(dst_SoC, numOrZero(getState(rss_SoC).val), {
      read: true,
      write: false,
      type: 'number',
      role: 'value.battery',
      unit: '%',
      min: 0,
      max: 100,
      def: 0,
      desc: 'State of Charge (SoC) of the battery in %',
   });
   if (debug > 1) log(`Monitoring SoC state at ${rss_SoC} and updating ${dst_SoC} now`, 'info');
   on({ id: rss_SoC, change: 'any' }, async function (obj) {
      setState(dst_SoC, obj.state.val, true);
      if (debug > 2) log(`SoC updated: ${obj.state.val}%`, 'info');
      // auto identify minSoC for battery based on discharging behavior
      if (existsState(rss_minSoC)) {
         let ledStatus = await getFirstLedStatus();
         if (debug > 2) log(`Current battery LED status: ${ledStatus}`, 'info');
         if (ledStatus == 13) {
            // battery is discharging - SoC valid for minSoC check
            let currentMinSoC = getState(rss_minSoC).val;
            if (obj.state.val < currentMinSoC) {
               ensureStateAsync(rss_minSoC, Number(obj.state.val), {
                  read: true,
                  write: true,
                  type: 'number',
                  role: 'value.battery',
                  unit: '%',
                  min: 0,
                  max: 100,
                  def: minSoC_initialValue,
                  desc: 'Minimum State of Charge (SoC) of the battery in %',
               });
               if (debug > 2) log(`minSoC updated: ${obj.state.val}%`, 'info');
            }
         }
      } else {
         // minSoC not set yet - initialize it
         ensureStateAsync(rss_minSoC, minSoC_initialValue, {
            read: true,
            write: true,
            type: 'number',
            role: 'value.battery',
            unit: '%',
            min: 0,
            max: 100,
            def: minSoC_initialValue,
            desc: 'Minimum State of Charge (SoC) of the battery in %',
         });
         if (debug > 2) log(`minSoC initialized to ${minSoC_initialValue}%`, 'info');
      }
   });
}

//---------------------------------------------------------------------------------------------------
// get sc_stream state and transfer to summary
//---------------------------------------------------------------------------------------------------
/**
 * Monitors the live data connection status (sc_stream) and mirrors it to a summary state.
 * - Checks if the source state (rss_sc_stream) exists.
 * - If it exists, ensures that the target summary state (dst_sc_stream) is created or updated as a boolean switch.
 * - Converts the source string value ("enabled"/other) into a boolean representation (true/false).
 * - Keeps the summary state synchronized automatically whenever the source changes.
 * - Generates debug logs depending on the configured debug level.
 *
 * @constant {string} rss_sc_stream - ID of the source state providing the live data connection status.
 * @constant {string} dst_sc_stream - ID of the target summary state that mirrors the connection status.
 */
if (existsState(rss_sc_stream)) {
   ensureStateAsync(dst_sc_stream, getState(rss_sc_stream).val == 'enabled', {
      read: true,
      write: true,
      type: 'boolean',
      role: 'switch',
      def: false,
      desc: 'Status of livedata connection (sc_stream) as switch',
   });
   if (debug > 1) log(`Monitoring sc_stream state at ${rss_sc_stream} and updating ${dst_sc_stream} now`, 'info');
   on({ id: rss_sc_stream, change: 'any' }, function (obj) {
      if (obj.state.val == 'enabled') {
         setState(dst_sc_stream, true, true);
      } else {
         setState(dst_sc_stream, false, true);
      }
      if (debug > 2) log(`sc_stream updated: ${obj.state.val}`, 'info');
   });
}

//---------------------------------------------------------------------------------------------------
// get inverter production and status and transfer to summary
//---------------------------------------------------------------------------------------------------
// get inverter production from local and micro inverter state from cloud if available
// read production of all micro inverters and store in array
/**
 * Asynchronously waits until a specific ioBroker state exists.
 * - Repeatedly checks whether the state with the given ID has been created.
 * - Waits for the defined interval between checks, up to a maximum number of attempts.
 * - Logs progress and warnings when debug mode is active.
 * - Useful for ensuring dependent states are available before accessing or linking them.
 *
 * @async
 * @function waitForState
 * @param {string} id - The ID of the state to wait for.
 * @param {number} [interval=500] - The interval (in ms) between existence checks.
 * @param {number} [maxAttempts=20] - The maximum number of attempts before giving up.
 * @returns {Promise<void>} Resolves when the state exists or when the maximum attempts are reached.
 */
async function waitForState(id, interval = 500, maxAttempts = 20) {
   let attempts = 0;
   // Check if id ends with a point
   if (id.endsWith('.')) {
      log(`State id "${id}" ends with a point. This may cause issues`, 'warn');
   }
   while (!existsState(id) && attempts < maxAttempts) {
      if (debug > 1) log(`Waiting until state ${id} is created`, 'info');
      await new Promise((resolve) => setTimeout(resolve, interval));
      attempts++;
   }
   if (!existsState(id)) {
      log(`State ${id} was not created after waiting`, 'info');
   }
}
/**
 * Collects and merges inverter data from local (Envoy) and cloud sources into a unified summary.
 * - Scans for all locally reported inverters and their last known production values.
 * - Retrieves inverter status information from the cloud (for all known system IDs).
 * - Matches local production data with cloud status data using the inverter serial number.
 * - Creates or updates corresponding summary datapoints under the inverter summary path in ioBroker.
 * - Produces detailed debug logs depending on the configured debug level.
 *
 * @async
 * @function inverterSummary
 * @returns {Promise<void>} Resolves when all inverter data has been processed and summary states created.
 */
async function inverterSummaryRun() {
   let micro_production = [];
   let inverter = [];
   let notDoneYet = true;
   let i = 0;
   let serial;
   do {
      if (existsState(rss_inverter + '.' + i + '.serialNumber')) {
         try {
            if (i == 0) {
               rss_inverter_trigger = rss_inverter + '.' + i + '.lastReportWatts';
               if (debug > 1) log(`Inverter trigger set to ${rss_inverter_trigger} now`, 'info');
            }
            serial = getState(rss_inverter + '.' + i + '.serialNumber').val;
            let lastReportWatts = 0;
            if (existsState(rss_inverter + '.' + i + '.lastReportWatts')) {
               lastReportWatts = getState(rss_inverter + '.' + i + '.lastReportWatts').val;
            } else {
               if (debug > 1)
                  log(`Inverter ID ${i} serial number state exists but lastReportWatts state is missing`, 'info');
            }
            const tsState = existsState(rss_inverter + '.' + i + '.lastReportWatts')
               ? getState(rss_inverter + '.' + i + '.lastReportWatts')
               : getState(rss_inverter + '.' + i + '.serialNumber');
            const stale = !tsState || !(Date.now() - tsState.ts < staleMs());
            logStaleOnce(
               'inv:' + serial,
               stale,
               `Inverter ${serial} was not updated for more than ${Math.round(staleMs() / 60000)} min - production 0, marked as stale`,
               `Inverter ${serial} is updated again`
            );
            micro_production.push({ serialNumber: serial, lastReportWatts: numOrZero(lastReportWatts), stale: stale });
            inverter.push(serial);
            if (debug > 2)
               log(`Inverter ID ${i} has serial number ${serial}, lastReportWatts: ${lastReportWatts}`, 'info');
         } catch {
            log(`Inverter ID ${i} does exist but serial number state is invalid or missing`, 'error');
         }
      } else {
         notDoneYet = false;
         if (debug > 1) log(`No more inverters found after ID ${i - 1}. Stopping search`, 'info');
      }
      i++;
   } while (notDoneYet);
   if (debug > 2) log(`Found ${micro_production.length} inverters: ${JSON.stringify(micro_production)}`, 'info');
   if (debug > 2) log(`List of inverters: ${inverter}`, 'info');
   // read state of summary inverter and store it in array
   let status_inverter = [];
   notDoneYet = true;
   let systems = [];
   i = 0;
   try {
      const rawSystems = getState(rss_dbSystemIDs).val;
      systems = [];
      if (rawSystems == null || rawSystems === '') {
         systems = [];
         if (debug > 0) log(`No systems found in ${rss_dbSystemIDs}. Value is null or empty`, 'info');
      } else if (Array.isArray(rawSystems)) {
         systems = rawSystems;
         if (debug > 1) log(`Found systems in ${rss_dbSystemIDs}: ${JSON.stringify(systems)}`, 'info');
      } else if (typeof rawSystems === 'string') {
         const s = rawSystems.trim();
         try {
            const parsed = JSON.parse(s); // try JSON array first
            systems = Array.isArray(parsed) ? parsed : [String(parsed)];
            if (debug > 1) log(`Found systems in ${rss_dbSystemIDs}: ${JSON.stringify(systems)}`, 'info');
         } catch (e) {
            // fallback to comma separated
            systems = s.length
               ? s
                    .split(',')
                    .map((x) => x.trim())
                    .filter(Boolean)
               : [];
            if (debug > 1)
               log(`Found systems in ${rss_dbSystemIDs} (comma separated): ${JSON.stringify(systems)}`, 'info');
         }
      } else {
         systems = [String(rawSystems)];
         if (debug > 1) log(`Found single system in ${rss_dbSystemIDs}: ${JSON.stringify(systems)}`, 'info');
      }
   } catch {
      systems = [];
      if (debug > 0) log(`No systems found in ${rss_dbSystemIDs}. Please run FetchSystems first`, 'info');
   }
   if (debug > 1) log('Systems known from Array: ' + JSON.stringify(systems), 'info');
   for (let system in systems) {
      i = 0; // every system starts with the first device
      notDoneYet = true;
      if (debug > 2) log('System ID:' + systems[system], 'info');
      if (existsState(rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.micros.0.status')) {
         if (debug > 1) log(`Inverters found for system ${systems[system]}`, 'info');
         //search for all inverters in the system and store status in array
         do {
            if (
               existsState(rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.micros.' + i + '.status')
            ) {
               try {
                  let inv_status = getState(
                     rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.micros.' + i + '.status'
                  ).val;
                  let inv_serial = getState(
                     rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.micros.' + i + '.serial_number'
                  ).val;
                  let inv_active = getState(
                     rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.micros.' + i + '.active'
                  ).val;
                  let inv_id = getState(
                     rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.micros.' + i + '.id'
                  ).val;
                  status_inverter.push({
                     serialNumber: inv_serial,
                     status: inv_status,
                     active: inv_active,
                     id: inv_id,
                     systemID: systems[system],
                  });
                  if (debug > 2)
                     log(`System ${systems[system]} owns inverter ${i} with serial number: ${inv_serial}`, 'info');
                  i++;
               } catch {
                  if (debug > 1) log(`Error while processing inverter ${i} for system ${systems[system]}`, 'info');
                  notDoneYet = false;
               }
               if (i > 40) notDoneYet = false; //safety exit
            } else {
               notDoneYet = false;
               if (debug > 1)
                  log(
                     `No more inverters found for system ${systems[system]} after ID ${i - 1}. Stopping search`,
                     'info'
                  );
            }
         } while (notDoneYet);
      } else {
         if (debug > 1) log(`No inverter found for system ${systems[system]}`, 'info');
      }
   }
   if (status_inverter.length == 0) {
      if (debug > 0) log(`No inverter status found in any system. Please check cloud data`, 'info');
   } else {
      if (debug > 2) log(`Inverter status found: ${JSON.stringify(status_inverter)}`, 'info');
   }
   //sort arrays by serial number to ensure matching order
   micro_production.sort((a, b) => a.serialNumber.localeCompare(b.serialNumber));
   if (debug > 2) log(`micro production after sort: ${JSON.stringify(micro_production)}`, 'info');
   inverter.sort((a, b) => a.localeCompare(b));
   if (debug > 2) log(`inverter list after sort: ${JSON.stringify(inverter)}`, 'info');
   status_inverter.sort((a, b) => a.serialNumber.localeCompare(b.serialNumber));
   if (debug > 2) log(`inverter status after sort: ${JSON.stringify(status_inverter)}`, 'info');
   //match production and status of each inverter and write to summary
   let summary_inverter = [];
   for (let inv in micro_production) {
      let prod = micro_production[inv];
      let status = status_inverter.find((s) => s.serialNumber === prod.serialNumber);
      if (status) {
         // If status is found, write to summary
         summary_inverter.push({
            serialNumber: prod.serialNumber,
            production: prod.stale ? 0 : prod.lastReportWatts,
            stale: prod.stale,
            status: status.status,
            active: status.active,
            id: status.id,
            systemID: status.systemID,
         });
      } else {
         summary_inverter.push({
            serialNumber: prod.serialNumber,
            production: prod.stale ? 0 : prod.lastReportWatts,
            stale: prod.stale,
            status: 'unknown',
            active: false,
            id: 'unknown',
            systemID: 'unknown',
         });
      }
   }
   if (debug > 2) log(`Summary inverter data: ${JSON.stringify(summary_inverter)}`, 'info');
   // write summary inverter data to ioBroker datapoints
   //list of inverters in summary
   await ensureStateAsync(dst_inverter + '.inverter_list', JSON.stringify(inverter), {
      read: true,
      write: false,
      type: 'string',
      role: 'json',
      def: '',
      desc: 'List of inverter serial numbers found (may include local and cloud sources, JSON string)',
   });
   //data for each inverter in summary
   for (let inv of summary_inverter) {
      //serial number
      await ensureStateAsync(dst_inverter + '.' + inv.serialNumber + '.serialNumber', String(inv.serialNumber), {
         read: true,
         write: false,
         type: 'string',
         role: 'value',
         def: '',
         desc: 'serial number of the inverter',
      });
      //production data
      await ensureStateAsync(dst_inverter + '.' + inv.serialNumber + '.production', numOrZero(inv.production), {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         unit: 'W',
         def: 0,
         desc: 'production data of the inverter',
      });
      // active state
      await ensureStateAsync(dst_inverter + '.' + inv.serialNumber + '.active', inv.active, {
         read: true,
         write: false,
         type: 'boolean',
         role: 'value',
         def: false,
         desc: 'active state of the inverter',
      });
      // inverters id
      await ensureStateAsync(dst_inverter + '.' + inv.serialNumber + '.id', numOrZero(inv.id), {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         desc: 'id of the inverter',
      });
      // system owns the inverter
      await ensureStateAsync(dst_inverter + '.' + inv.serialNumber + '.systemID', numOrZero(inv.systemID), {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         desc: 'id of the system owning the inverter',
      });
      // status of the inverter - status switch
      let switchState;
      if (inv.status == 'normal') {
         switchState = true;
      } else {
         switchState = false;
      }
      await ensureStateAsync(dst_inverter + '.' + inv.serialNumber + '.status', switchState, {
         read: true,
         write: true,
         type: 'boolean',
         role: 'switch',
         def: false,
         desc: 'Status switch of the inverter (true=normal, false=error)',
      });
      await ensureStateAsync(dst_inverter + '.' + inv.serialNumber + '.stale', inv.stale === true, {
         read: true,
         write: false,
         type: 'boolean',
         role: 'indicator',
         def: false,
         desc: 'true: the local data of this inverter were not updated for more than 1 h (production is set to 0)',
      });
      await ensureStateAsync(dst_inverter + '.' + inv.serialNumber + '.statusText', inv.status, {
         read: true,
         write: false,
         type: 'string',
         role: 'value',
         def: 'unknown',
         desc: 'Status switch of the inverter (true=normal, false=error)',
      });
   }
}
/**
 * Sets up automatic monitoring for inverter production data.
 * - Executes an initial inverter summary generation at startup.
 * - Checks if at least one inverter serial number exists to validate readiness.
 * - Subscribes to changes of the defined inverter trigger state (rss_inverter_trigger).
 * - On any change, waits briefly (500 ms) to allow all inverter states to update,
 *   then re-runs the inverter summary function to refresh aggregated data.
 * - Produces debug logs according to the configured debug level.
 *
 * @async
 * @function monitorInverterProduction
 * @returns {Promise<void>} Resolves after the initial inverter summary is created and monitoring is active.
 */
const inverterSummary = serialized(inverterSummaryRun);
await inverterSummary(); //initial run
if (existsState(rss_inverter + '.0.serialNumber')) {
   if (debug > 1) log(`Monitoring inverter production at ${rss_inverter} and updating ${dst_inverter} now`, 'info');
   if (debug > 2) log(`Using event trigger ${rss_inverter_trigger} to refresh inverter data`, 'info');
   on({ id: rss_inverter_trigger, change: 'any' }, function (obj) {
      //timeout 500ms to ensure all inverters are updated
      setTimeout(() => {
         inverterSummary();
      }, 500);
      if (debug > 2) log(`Inverter production updated`, 'info');
   });
}

// ---------------------------------------------------------------------------------------------------
// Read and summarize power data for storage, production, and consumption
// ---------------------------------------------------------------------------------------------------
/**
 * Reads live power data for a given device ID from Enphase livedata and writes summarized values to ioBroker states.
 * - Retrieves total and per-phase (L1–L3) active, apparent, and reactive power values.
 * - Converts Enphase values (MW, MVA) into standard units (W, VA, VAR).
 * - Calculates reactive power from apparent and active power, with safeguards against rounding errors.
 * - Writes results to summary states using ensureStateAsync().
 * - Handles missing data and logs detailed information according to debug level.
 *
 * @async
 * @function powerSummary
 * @param {string|number} id - Identifier of the meter or storage device to process.
 * @returns {Promise<void>} Resolves when all summary states have been updated or exits on error.
 */
async function powerSummary(id) {
   if (debug > 1) log(`Reading data for id ${id}`, 'info');
   if (debug > 2)
      log(`Data ressource: ${JSON.stringify(rss_livedata + '.meters.' + String(id) + '.agg_p_mw')} `, 'info');
   try {
      if (existsState(rss_livedata + '.meters.' + String(id) + '.agg_p_mw')) {
         //total: read and calculate data and convert to W, VA, VAR
         //total: read and calculate data and convert to W, VA, VAR
         let activePower = readNum(rss_livedata + '.meters.' + String(id) + '.agg_p_mw') / 1000;
         let apparentPower = readNum(rss_livedata + '.meters.' + String(id) + '.agg_s_mva') / 1000;
         let reactivePower = apparentPower * apparentPower - activePower * activePower;
         if (reactivePower >= 0) {
            reactivePower = Math.sqrt(reactivePower);
         } else {
            reactivePower = 0; // to avoid NaN in case of negative value due to rounding errors
         }
         let activePowerMod = 0; // is activePower if above threshold, else zero
         if (id == 'pv') {
            if (activePower < 0) {
               activePowerMod = 0;
            } else {
               if (activePower > production_active_threshold) {
                  activePowerMod = activePower;
               } else {
                  activePowerMod = 0;
               }
            }
         }
         //total: write data to summary
         ensureStateChanged(dst_summary + String(id) + '.total.activePower_total', Math.round(activePower * 10) / 10, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            unit: 'W',
            def: 0,
            desc: 'Active Power (P) in W',
         });
         if (id == 'pv') {
            ensureStateChanged(
               dst_summary + String(id) + '.total.activePower_total_mod',
               Math.round(activePowerMod * 10) / 10,
               {
                  read: true,
                  write: false,
                  type: 'number',
                  role: 'value',
                  unit: 'W',
                  def: 0,
                  desc: 'Modified Active Power (P) in W',
               }
            );
         }
         ensureStateChanged(
            dst_summary + String(id) + '.total.apparentPower_total',
            Math.round(apparentPower * 10) / 10,
            {
               read: true,
               write: false,
               type: 'number',
               role: 'value',
               unit: 'VA',
               def: 0,
               desc: 'Apparent Power (S) in VA',
            }
         );
         ensureStateChanged(
            dst_summary + String(id) + '.total.reactivePower_total',
            Math.round(reactivePower * 10) / 10,
            {
               read: true,
               write: false,
               type: 'number',
               role: 'value',
               unit: 'VAR',
               def: 0,
               desc: 'Reactive Power (Q) in VAR',
            }
         );
         // L1 (Phase A): read and calculate data and convert to W, VA, VAR
         activePower = readNum(rss_livedata + '.meters.' + String(id) + '.agg_p_ph_a_mw') / 1000;
         apparentPower = readNum(rss_livedata + '.meters.' + String(id) + '.agg_s_ph_a_mva') / 1000;
         reactivePower = apparentPower * apparentPower - activePower * activePower;
         if (reactivePower >= 0) {
            reactivePower = Math.sqrt(reactivePower);
         } else {
            reactivePower = 0; // to avoid NaN in case of negative value due to rounding errors
         }
         if (id == 'pv') {
            if (activePower < 0) {
               activePowerMod = 0;
            } else {
               if (activePower > production_active_threshold) {
                  activePowerMod = activePower;
               } else {
                  activePowerMod = 0;
               }
            }
         }
         //L1 (Phase A): write data to summary
         ensureStateChanged(dst_summary + String(id) + '.L1.activePower_L1', Math.round(activePower * 10) / 10, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            unit: 'W',
            def: 0,
            desc: 'Active Power (P) in W',
         });
         if (id == 'pv') {
            ensureStateChanged(
               dst_summary + String(id) + '.L1.activePower_L1_mod',
               Math.round(activePowerMod * 10) / 10,
               {
                  read: true,
                  write: false,
                  type: 'number',
                  role: 'value',
                  unit: 'W',
                  def: 0,
                  desc: 'Modified Active Power (P) in W',
               }
            );
         }
         ensureStateChanged(dst_summary + String(id) + '.L1.apparentPower_L1', Math.round(apparentPower * 10) / 10, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            unit: 'VA',
            def: 0,
            desc: 'Apparent Power (S) in VA',
         });
         ensureStateChanged(dst_summary + String(id) + '.L1.reactivePower_L1', Math.round(reactivePower * 10) / 10, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            unit: 'VAR',
            def: 0,
            desc: 'Reactive Power (Q) in VAR',
         });
         // L2 (Phase B): read and calculate data and convert to W, VA, VAR
         activePower = readNum(rss_livedata + '.meters.' + String(id) + '.agg_p_ph_b_mw') / 1000;
         apparentPower = readNum(rss_livedata + '.meters.' + String(id) + '.agg_s_ph_b_mva') / 1000;
         reactivePower = apparentPower * apparentPower - activePower * activePower;
         if (reactivePower >= 0) {
            reactivePower = Math.sqrt(reactivePower);
         } else {
            reactivePower = 0; // to avoid NaN in case of negative value due to rounding errors
         }
         if (id == 'pv') {
            if (activePower < 0) {
               activePowerMod = 0;
            } else {
               if (activePower > production_active_threshold) {
                  activePowerMod = activePower;
               } else {
                  activePowerMod = 0;
               }
            }
         }
         //L2 (Phase B): write data to summary
         ensureStateChanged(dst_summary + String(id) + '.L2.activePower_L2', Math.round(activePower * 10) / 10, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            unit: 'W',
            def: 0,
            desc: 'Active Power (P) in W',
         });
         if (id == 'pv') {
            ensureStateChanged(
               dst_summary + String(id) + '.L2.activePower_L2_mod',
               Math.round(activePowerMod * 10) / 10,
               {
                  read: true,
                  write: false,
                  type: 'number',
                  role: 'value',
                  unit: 'W',
                  def: 0,
                  desc: 'Modified Active Power (P) in W',
               }
            );
         }
         ensureStateChanged(dst_summary + String(id) + '.L2.apparentPower_L2', Math.round(apparentPower * 10) / 10, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            unit: 'VA',
            def: 0,
            desc: 'Apparent Power (S) in VA',
         });
         ensureStateChanged(dst_summary + String(id) + '.L2.reactivePower_L2', Math.round(reactivePower * 10) / 10, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            unit: 'VAR',
            def: 0,
            desc: 'Reactive Power (Q) in VAR',
         });
         // L3 (Phase C): read and calculate data and convert to W, VA, VAR
         activePower = readNum(rss_livedata + '.meters.' + String(id) + '.agg_p_ph_c_mw') / 1000;
         apparentPower = readNum(rss_livedata + '.meters.' + String(id) + '.agg_s_ph_c_mva') / 1000;
         reactivePower = apparentPower * apparentPower - activePower * activePower;
         if (reactivePower >= 0) {
            reactivePower = Math.sqrt(reactivePower);
         } else {
            reactivePower = 0; // to avoid NaN in case of negative value due to rounding errors
         }
         if (id == 'pv') {
            if (activePower < 0) {
               activePowerMod = 0;
            } else {
               if (activePower > production_active_threshold) {
                  activePowerMod = activePower;
               } else {
                  activePowerMod = 0;
               }
            }
         }
         //L3 (Phase C): write data to summary
         ensureStateChanged(dst_summary + String(id) + '.L3.activePower_L3', Math.round(activePower * 10) / 10, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            unit: 'W',
            def: 0,
            desc: 'Active Power (P) in W',
         });
         if (id == 'pv') {
            ensureStateChanged(
               dst_summary + String(id) + '.L3.activePower_L3_mod',
               Math.round(activePowerMod * 10) / 10,
               {
                  read: true,
                  write: false,
                  type: 'number',
                  role: 'value',
                  unit: 'W',
                  def: 0,
                  desc: 'Modified Active Power (P) in W',
               }
            );
         }
         ensureStateChanged(dst_summary + String(id) + '.L3.apparentPower_L3', Math.round(apparentPower * 10) / 10, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            unit: 'VA',
            def: 0,
            desc: 'Apparent Power (S) in VA',
         });
         ensureStateChanged(dst_summary + String(id) + '.L3.reactivePower_L3', Math.round(reactivePower * 10) / 10, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            unit: 'VAR',
            def: 0,
            desc: 'Reactive Power (Q) in VAR',
         });
      } else {
         if (debug > 0) log(`No data found in local livedata. Please check local data`, 'info');
         return;
      }
   } catch {
      log(`Error while accessing data for id ${id}`, 'error');
      return;
   }
}

//---------------------------------------------------------------------------------------------------
// monitoring power data
//---------------------------------------------------------------------------------------------------
// monitoring power data and updating summary based on trigger state
if (existsState(rss_power_trigger)) {
   if (debug > 1) log(`Monitoring power measures at ${rss_power_trigger} now`, 'info');
   on({ id: rss_power_trigger, change: 'any' }, function (obj) {
      //timeout 500ms to ensure all power data states are updated before summary calculation
      setTimeout(async () => {
         powerSummary('load');
         powerSummary('storage');
         powerSummary('grid');
         powerSummary('pv');
         ensureStateAsync(dst_summary + 'lastUpdate', Date.now(), {
            read: true,
            write: false,
            type: 'number',
            role: 'value.time',
            def: 0,
            desc: 'Time of the last power update of the summary (unix time in ms)',
         });
      }, 500);
      if (debug > 2) log(`Power updated for ids: load, storage, grid, pv`, 'info');
   });
}

// ---------------------------------------------------------------------------------------------------
// Read and summarize battery data for all batteries
// ---------------------------------------------------------------------------------------------------
// read data of all batteries and store in array
/**
 * Reads all available local and cloud battery data, summarizes it, and updates the corresponding summary states.
 * - Scans through all locally available batteries via RSS states.
 * - Reads battery details such as serial number, temperature, charge level, and LED status.
 * - Retrieves additional cloud data (status, activity, system mapping).
 * - Merges local and cloud data into a combined summary array.
 * - Writes results to ioBroker summary datapoints for further processing or display.
 *
 * Features:
 * - Dynamically discovers all batteries by iterating over sequential IDs until no more are found.
 * - Supports systems retrieved from cloud data via `rss_dbSystemIDs`.
 * - Logs detailed progress and debug information depending on the debug level.
 * - Automatically creates missing summary states asynchronously using `ensureStateAsync`.
 *
 * @async
 * @function batterySummary
 * @returns {Promise<void>} Resolves when all summary states have been updated.
 *
 */
async function batterySummaryRun() {
   let battery = [];
   let battery_sn = [];
   let notDoneYet = true;
   let i = 0;
   let serial;
   let totalBatteryCapacity = 0;
   do {
      if (existsState(rss_battery + '.' + i + '.serial_num')) {
         try {
            if (i == 0) {
               rss_battery_trigger = rss_battery + '.' + i + '.percentFull';
               if (debug > 1) log(`Battery trigger set to ${rss_battery_trigger} now`, 'info');
            }
            serial = getState(rss_battery + '.' + i + '.serial_num').val;
            let percentFull = 0;
            if (existsState(rss_battery + '.' + i + '.percentFull')) {
               percentFull = getState(rss_battery + '.' + i + '.percentFull').val;
            } else {
               if (debug > 1)
                  log(`Battery ID ${i} serial number state exists but percentFull state is missing`, 'info');
            }
            let temperature = 0;
            if (existsState(rss_battery + '.' + i + '.temperature')) {
               temperature = getState(rss_battery + '.' + i + '.temperature').val;
            } else {
               if (debug > 1)
                  log(`Battery ID ${i} serial number state exists but temperature state is missing`, 'info');
            }
            let encharge_capacity = 0;
            if (existsState(rss_battery + '.' + i + '.encharge_capacity')) {
               encharge_capacity = getState(rss_battery + '.' + i + '.encharge_capacity').val;
            } else {
               encharge_capacity = 0;
               if (debug > 1)
                  log(`Battery ID ${i} serial number state exists but encharge_capacity state is missing`, 'info');
            }
            const tsBat = existsState(rss_battery + '.' + i + '.percentFull')
               ? getState(rss_battery + '.' + i + '.percentFull')
               : getState(rss_battery + '.' + i + '.serial_num');
            const stale = !tsBat || !(Date.now() - tsBat.ts < staleMs());
            logStaleOnce(
               'bat:' + serial,
               stale,
               `Battery ${serial} was not updated for more than ${Math.round(staleMs() / 60000)} min - marked as stale, not part of the total capacity`,
               `Battery ${serial} is updated again`
            );
            if (!stale) totalBatteryCapacity += numOrZero(encharge_capacity);
            let led_status = 0;
            if (existsState(rss_battery + '.' + i + '.led_status')) {
               led_status = getState(rss_battery + '.' + i + '.led_status').val;
            } else {
               if (debug > 1) log(`Battery ID ${i} serial number state exists but led_status state is missing`, 'info');
            }
            battery.push({
               serialNumber: serial,
               percentFull: percentFull,
               temperature: temperature,
               encharge_capacity: encharge_capacity,
               led_status: led_status,
               stale: stale,
            });
            battery_sn.push(serial);
            if (debug > 2)
               log(
                  `Battery ID ${i} has serial number ${serial}, percentFull: ${percentFull}, temperature: ${temperature}, encharge_capacity: ${encharge_capacity}, led_status: ${led_status}`,
                  'info'
               );
         } catch {
            log(`Battery ID ${i} does exist but serial number state is invalid or missing`, 'error');
         }
      } else {
         notDoneYet = false;
         if (debug > 1) log(`No more batteries found after ID ${i - 1}. Stopping search`, 'info');
      }
      i++;
   } while (notDoneYet);
   if (debug > 2) log(`Found ${battery.length} batteries: ${JSON.stringify(battery)}`, 'info');
   if (debug > 2) log(`List of batteries: ${battery_sn}`, 'info');
   // read state of summary inverter and store it in array
   let status_battery = [];
   notDoneYet = true;
   let systems = [];
   i = 0;
   try {
      const rawSystems = getState(rss_dbSystemIDs).val;
      systems = [];
      if (rawSystems == null || rawSystems === '') {
         systems = [];
         if (debug > 0) log(`No systems found in ${rss_dbSystemIDs}. Value is null or empty`, 'info');
      } else if (Array.isArray(rawSystems)) {
         systems = rawSystems;
         if (debug > 1) log(`Found systems in ${rss_dbSystemIDs}: ${JSON.stringify(systems)}`, 'info');
      } else if (typeof rawSystems === 'string') {
         const s = rawSystems.trim();
         try {
            const parsed = JSON.parse(s); // try JSON array first
            systems = Array.isArray(parsed) ? parsed : [String(parsed)];
            if (debug > 1) log(`Found systems in ${rss_dbSystemIDs}: ${JSON.stringify(systems)}`, 'info');
         } catch (e) {
            // fallback to comma separated
            systems = s.length
               ? s
                    .split(',')
                    .map((x) => x.trim())
                    .filter(Boolean)
               : [];
            if (debug > 1)
               log(`Found systems in ${rss_dbSystemIDs} (comma separated): ${JSON.stringify(systems)}`, 'info');
         }
      } else {
         systems = [String(rawSystems)];
         if (debug > 1) log(`Found single system in ${rss_dbSystemIDs}: ${JSON.stringify(systems)}`, 'info');
      }
   } catch {
      systems = [];
      if (debug > 0) log(`No systems found in ${rss_dbSystemIDs}. Please run FetchSystems first`, 'info');
   }
   if (debug > 1) log('Systems known from Array: ' + JSON.stringify(systems), 'info');
   for (let system in systems) {
      i = 0; // every system starts with the first device
      notDoneYet = true;
      if (debug > 2) log('System ID:' + systems[system], 'info');
      if (existsState(rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.encharges.0.status')) {
         if (debug > 1) log(`Battery found for system ${systems[system]}`, 'info');
         //search for all batteries in the system and store status in array
         do {
            if (
               existsState(
                  rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.encharges.' + i + '.status'
               )
            ) {
               try {
                  let inv_status = getState(
                     rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.encharges.' + i + '.status'
                  ).val;
                  let inv_serial = getState(
                     rss_cloud +
                        'Systems.System_' +
                        systems[system] +
                        '.devices.devices.encharges.' +
                        i +
                        '.serial_number'
                  ).val;
                  let inv_active = getState(
                     rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.encharges.' + i + '.active'
                  ).val;
                  let inv_id = getState(
                     rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.encharges.' + i + '.id'
                  ).val;
                  status_battery.push({
                     serialNumber: inv_serial,
                     status: inv_status,
                     active: inv_active,
                     id: inv_id,
                     systemID: systems[system],
                  });
                  if (debug > 2)
                     log(`System ${systems[system]} owns battery ${i} with serial number: ${inv_serial}`, 'info');
                  i++;
               } catch {
                  if (debug > 1) log(`Error while processing battery ${i} for system ${systems[system]}`, 'info');
                  notDoneYet = false;
               }
               if (i > 40) notDoneYet = false; //safety exit
            } else {
               notDoneYet = false;
               if (debug > 1)
                  log(
                     `No more batteries found for system ${systems[system]} after ID ${i - 1}. Stopping search`,
                     'info'
                  );
            }
         } while (notDoneYet);
      } else {
         if (debug > 1) log(`No battery found for system ${systems[system]}`, 'info');
      }
   }
   if (status_battery.length == 0) {
      if (debug > 0) log(`No battery status found in any system. Please check cloud data`, 'info');
   } else {
      if (debug > 2) log(`Battery status found: ${JSON.stringify(status_battery)}`, 'info');
   }
   //sort arrays by serial number to ensure matching order
   battery.sort((a, b) => a.serialNumber.localeCompare(b.serialNumber));
   if (debug > 2) log(`battery after sort: ${JSON.stringify(battery)}`, 'info');
   battery_sn.sort((a, b) => a.localeCompare(b));
   if (debug > 2) log(`battery list after sort: ${JSON.stringify(battery_sn)}`, 'info');
   status_battery.sort((a, b) => a.serialNumber.localeCompare(b.serialNumber));
   if (debug > 2) log(`battery status after sort: ${JSON.stringify(status_battery)}`, 'info');
   //match production and status of each battery and write to summary
   let summary_battery = [];
   for (let inv in battery) {
      let prod = battery[inv];
      let status = status_battery.find((s) => s.serialNumber === prod.serialNumber);
      if (status) {
         // If status is found, write to summary
         summary_battery.push({
            serialNumber: prod.serialNumber,
            percentFull: prod.percentFull,
            temperature: prod.temperature,
            capacity: prod.encharge_capacity,
            led_status: prod.led_status,
            stale: prod.stale,
            status: status.status,
            active: status.active,
            id: status.id,
            systemID: status.systemID,
         });
      } else {
         summary_battery.push({
            serialNumber: prod.serialNumber,
            percentFull: prod.percentFull,
            temperature: prod.temperature,
            capacity: prod.encharge_capacity,
            led_status: prod.led_status,
            stale: prod.stale,
            status: 'unknown',
            active: false,
            id: 'unknown',
            systemID: 'unknown',
         });
      }
   }
   if (debug > 2) log(`Summary battery data: ${JSON.stringify(summary_battery)}`, 'info');
   // write summary battery data to ioBroker datapoints
   //list of batteries in summary
   await ensureStateAsync(dst_battery + '.battery_list', JSON.stringify(battery_sn), {
      read: true,
      write: false,
      type: 'string',
      role: 'json',
      def: '',
      desc: 'List of battery serial numbers found (may include local and cloud sources, JSON string)',
   });
   //total capacity of all batteries
   await ensureStateAsync(dst_battery + '.total_capacity_Wh', Number(totalBatteryCapacity), {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      unit: 'Wh',
      def: 0,
      desc: 'Total capacity of all batteries',
   });
   //data for each battery in summary
   for (let bat of summary_battery) {
      //serial number
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.serialNumber', String(bat.serialNumber), {
         read: true,
         write: false,
         type: 'string',
         role: 'value',
         def: '',
         desc: 'serial number of the battery',
      });
      //temperature data
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.temperature', numOrZero(bat.temperature), {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         unit: '°C',
         def: 0,
         desc: 'temperature data of the battery',
      });
      //capacity data
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.capacity', numOrZero(bat.capacity), {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         unit: 'Wh',
         def: 0,
         desc: 'capacity data of the battery',
      });
      //led status data
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.led_status', String(bat.led_status), {
         read: true,
         write: false,
         type: 'string',
         role: 'value',
         def: '',
         desc: 'LED status of the battery',
      });
      //percent full data
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.percentFull', numOrZero(bat.percentFull), {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         unit: '%',
         def: 0,
         desc: 'percent full data of the battery',
      });
      // active state
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.active', bat.active, {
         read: true,
         write: false,
         type: 'boolean',
         role: 'value',
         def: false,
         desc: 'active state of the battery',
      });
      // inverters id
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.id', numOrZero(bat.id), {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         desc: 'id of the battery',
      });
      // system owns the battery
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.systemID', numOrZero(bat.systemID), {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         desc: 'id of the system owning the battery',
      });
      // status of the battery - status switch
      let switchState;
      if (bat.status == 'normal') {
         switchState = true;
      } else {
         switchState = false;
      }
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.status', switchState, {
         read: true,
         write: true,
         type: 'boolean',
         role: 'switch',
         def: false,
         desc: 'Status switch of the battery (true=normal, false=error)',
      });
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.stale', bat.stale === true, {
         read: true,
         write: false,
         type: 'boolean',
         role: 'indicator',
         def: false,
         desc: 'true: the local data of this battery were not updated for more than 1 h (not part of total_capacity_Wh)',
      });
      await ensureStateAsync(dst_battery + '.' + bat.serialNumber + '.statusText', bat.status, {
         read: true,
         write: false,
         type: 'string',
         role: 'value',
         def: 'unknown',
         desc: 'Status switch of the battery (true=normal, false=error)',
      });
   }
}
/**
 * Monitors battery production data and triggers updates of the battery summary.
 * - Performs an initial summary update on script start.
 * - If battery data exists, sets up an event listener on the defined trigger state.
 * - Ensures delayed execution (500 ms) to allow all battery states to update before recalculating the summary.
 * - Logs monitoring and trigger setup actions.
 */
const batterySummary = serialized(batterySummaryRun);
await batterySummary(); //initial run
if (existsState(rss_battery + '.0.serial_num')) {
   if (debug > 1) log(`Monitoring battery production at ${rss_battery} and updating ${dst_battery} now`, 'info');
   if (debug > 2) log(`Using event trigger ${rss_battery_trigger} to refresh battery data`, 'info');
   on({ id: rss_battery_trigger, change: 'any' }, function (obj) {
      //timeout 500ms to ensure all batteries are updated
      setTimeout(() => {
         batterySummary();
      }, 500);
      if (debug > 2) log(`Battery production updated`, 'info');
   });
}

//---------------------------------------------------------------------------------------------------
// read gateway data and summarize
//---------------------------------------------------------------------------------------------------
/**
 * Reads and summarizes gateway information from all systems available in ioBroker.
 * - Collects gateway status, activity state, and system associations from Enphase cloud data.
 * - Iterates through all configured systems and retrieves gateway details dynamically.
 * - Sorts data by serial number for consistent ordering.
 * - Writes structured gateway summary data to ioBroker datapoints.
 * - Logs detailed progress and errors depending on debug level.
 *
 * @async
 * @function gatewaySummary
 */
async function gatewaySummaryRun() {
   let notDoneYet = true;
   let i = 0;
   let status_gateway = [];
   notDoneYet = true;
   let systems = [];
   i = 0;
   try {
      const rawSystems = getState(rss_dbSystemIDs).val;
      systems = [];
      if (rawSystems == null || rawSystems === '') {
         systems = [];
         if (debug > 0) log(`No systems found in ${rss_dbSystemIDs}. Value is null or empty`, 'info');
      } else if (Array.isArray(rawSystems)) {
         systems = rawSystems;
         if (debug > 1) log(`Found systems in ${rss_dbSystemIDs}: ${JSON.stringify(systems)}`, 'info');
      } else if (typeof rawSystems === 'string') {
         const s = rawSystems.trim();
         try {
            const parsed = JSON.parse(s); // try JSON array first
            systems = Array.isArray(parsed) ? parsed : [String(parsed)];
            if (debug > 1) log(`Found systems in ${rss_dbSystemIDs}: ${JSON.stringify(systems)}`, 'info');
         } catch (e) {
            // fallback to comma separated
            systems = s.length
               ? s
                    .split(',')
                    .map((x) => x.trim())
                    .filter(Boolean)
               : [];
            if (debug > 1)
               log(`Found systems in ${rss_dbSystemIDs} (comma separated): ${JSON.stringify(systems)}`, 'info');
         }
      } else {
         systems = [String(rawSystems)];
         if (debug > 1) log(`Found single system in ${rss_dbSystemIDs}: ${JSON.stringify(systems)}`, 'info');
      }
   } catch {
      systems = [];
      if (debug > 0) log(`No systems found in ${rss_dbSystemIDs}. Please run FetchSystems first`, 'info');
   }
   if (debug > 1) log('Systems known from Array: ' + JSON.stringify(systems), 'info');
   for (let system in systems) {
      i = 0; // every system starts with the first device
      notDoneYet = true;
      if (debug > 2) log('System ID:' + systems[system], 'info');
      if (existsState(rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.gateways.0.status')) {
         if (debug > 1) log(`Gateway found for system ${systems[system]}`, 'info');
         //search for all gateways in the system and store status in array
         rss_gateway_trigger = rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.gateways.0.status';
         do {
            if (
               existsState(
                  rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.gateways.' + i + '.status'
               )
            ) {
               try {
                  let inv_status = getState(
                     rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.gateways.' + i + '.status'
                  ).val;
                  let inv_serial = getState(
                     rss_cloud +
                        'Systems.System_' +
                        systems[system] +
                        '.devices.devices.gateways.' +
                        i +
                        '.serial_number'
                  ).val;
                  let inv_active = getState(
                     rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.gateways.' + i + '.active'
                  ).val;
                  let inv_id = getState(
                     rss_cloud + 'Systems.System_' + systems[system] + '.devices.devices.gateways.' + i + '.id'
                  ).val;
                  status_gateway.push({
                     serialNumber: inv_serial,
                     status: inv_status,
                     active: inv_active,
                     id: inv_id,
                     systemID: systems[system],
                  });
                  if (debug > 2)
                     log(`System ${systems[system]} owns gateways ${i} with serial number: ${inv_serial}`, 'info');
                  i++;
               } catch {
                  if (debug > 1) log(`Error while processing gateway ${i} for system ${systems[system]}`, 'info');
                  notDoneYet = false;
               }
               if (i > 40) notDoneYet = false; //safety exit
            } else {
               notDoneYet = false;
               if (debug > 1)
                  log(
                     `No more gateways found for system ${systems[system]} after ID ${i - 1}. Stopping search`,
                     'info'
                  );
            }
         } while (notDoneYet);
      } else {
         if (debug > 1) log(`No gateways found for system ${systems[system]}`, 'info');
      }
   }
   if (status_gateway.length == 0) {
      if (debug > 0) log(`No gateway status found in any system. Please check cloud data`, 'info');
   } else {
      if (debug > 2) log(`Gateway status found: ${JSON.stringify(status_gateway)}`, 'info');
   }
   //sort arrays by serial number to ensure matching order
   status_gateway.sort((a, b) => a.serialNumber.localeCompare(b.serialNumber));
   if (debug > 2) log(`gateway status after sort: ${JSON.stringify(status_gateway)}`, 'info');
   // write status gateway data to ioBroker datapoints
   //data for each gateway in summary
   for (let gw of status_gateway) {
      //serial number
      await ensureStateAsync(dst_gateway + '.' + gw.serialNumber + '.serialNumber', String(gw.serialNumber), {
         read: true,
         write: false,
         type: 'string',
         role: 'value',
         def: '',
         desc: 'serial number of the gateway',
      });
      // active state
      await ensureStateAsync(dst_gateway + '.' + gw.serialNumber + '.active', gw.active, {
         read: true,
         write: false,
         type: 'boolean',
         role: 'value',
         def: false,
         desc: 'active state of the gateway',
      });
      // gateway id
      await ensureStateAsync(dst_gateway + '.' + gw.serialNumber + '.id', numOrZero(gw.id), {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         desc: 'id of the gateway',
      });
      // system owns the gateway
      await ensureStateAsync(dst_gateway + '.' + gw.serialNumber + '.systemID', numOrZero(gw.systemID), {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         desc: 'id of the system owning the gateway',
      });
      // status of the gateway - status switch
      let switchState;
      if (gw.status == 'normal') {
         switchState = true;
      } else {
         switchState = false;
      }
      await ensureStateAsync(dst_gateway + '.' + gw.serialNumber + '.status', switchState, {
         read: true,
         write: true,
         type: 'boolean',
         role: 'switch',
         def: false,
         desc: 'Status switch of the gateway (true=normal, false=error)',
      });
      await ensureStateAsync(dst_gateway + '.' + gw.serialNumber + '.statusText', gw.status, {
         read: true,
         write: false,
         type: 'string',
         role: 'value',
         def: 'unknown',
         desc: 'Status switch of the gateway (true=normal, false=error)',
      });
   }
}
/**
 * Monitors gateway status updates and triggers summary recalculation.
 * - Performs an initial summary update on script start.
 * - Sets up an event listener on the defined gateway trigger state.
 * - Ensures delayed execution (500 ms) to allow all gateway states to update before recalculating.
 * - Logs monitoring actions and trigger events based on debug level.
 */
const gatewaySummary = serialized(gatewaySummaryRun);
await gatewaySummary(); //initial run
if (existsState(rss_gateway_trigger)) {
   if (debug > 1) log(`Monitoring gateway and updating ${dst_gateway} now`, 'info');
   if (debug > 2) log(`Using event trigger ${rss_gateway_trigger} to refresh gateway data`, 'info');
   on({ id: rss_gateway_trigger, change: 'any' }, function (obj) {
      //timeout 500ms to ensure all gateways are updated
      setTimeout(() => {
         gatewaySummary();
      }, 500);
      if (debug > 2) log(`Gateway status updated`, 'info');
   });
}

//---------------------------------------------------------------------------------------------------
// Calculate battery charging to 100% or down to lowest SoC
//---------------------------------------------------------------------------------------------------
/**
 * Calculates the remaining battery charging time until 100% SoC is reached.
 *
 * Reads the current battery capacity and SoC from ioBroker data points,
 * checks the provided charging power, and calculates the time until the battery is fully charged.
 *
 * @async
 * @function calcBatteryChargeTime
 * @param {number} loadPower - Current charging power in watts (W). Values ≤ 0 are ignored.
 * @returns {Promise<number>} Estimated charging time in hours (h). Returns `0` if calculation is not possible.
 *
 * @example
 * const timeToFull = await calcBatteryChargeTime(2500);
 * log(`Battery will be fully charged in ${timeToFull.toFixed(2)} hours.`);
 *
 * @throws {Error} If an ioBroker state cannot be read (internally caught and logged).
 */
async function calcBatteryChargeTime(loadPower) {
   // get total battery capacity
   let totalBatteryCapacity_Wh = 0;
   try {
      totalBatteryCapacity_Wh = getState(dst_battery + '.total_capacity_Wh').val;
      if (debug > 2) log(`Current battery capacity: ${totalBatteryCapacity_Wh} Wh`, 'info');
   } catch (error) {
      totalBatteryCapacity_Wh = 0;
      log(`Error in calcBatteryChargeTime getting totalBatteryCapacity_Wh: ${error}`, 'error');
   }
   // get SoC of all batteries
   let totalSoC_percent = 0;
   try {
      totalSoC_percent = getState(dst_SoC).val;
      if (debug > 2) log(`Current total SoC: ${totalSoC_percent} %`, 'info');
   } catch (error) {
      totalSoC_percent = 0;
      log(`Error in calcBatteryChargeTime getting SoC: ${error}`, 'error');
   }
   // check loadPower
   if (loadPower == null || loadPower == '') {
      // Intentionally left blank: no action needed if loadPower is null or empty
      if (debug > 0) log('loadPower is null or empty in calcBatteryChargeTime', 'warn');
      loadPower = 0;
   }
   if (loadPower < 0) {
      loadPower = 0;
      if (debug > 0) log('loadPower is negative in calcBatteryChargeTime -> set to 0', 'warn');
   }
   // calculate time to full charge
   let timeToFullCharge = 0;
   if (totalBatteryCapacity_Wh > 0 && totalSoC_percent < 100 && loadPower > 0) {
      const remainingCapacity = totalBatteryCapacity_Wh * (1 - totalSoC_percent / 100);
      timeToFullCharge = remainingCapacity / loadPower; // time in hours
   }
   if (debug > 2) log(`Time to full charge: ${timeToFullCharge} hours`, 'info');
   return timeToFullCharge;
}
/**
 * Calculates the remaining battery discharge time until the minimum SoC (State of Charge) is reached.
 *
 * Reads the current battery capacity, the SoC, and the minimum SoC from ioBroker data points,
 * checks the provided discharge power, and calculates the time until the battery is fully discharged.
 *
 * @async
 * @function calcBatteryDischargeTime
 * @param {number} loadPower - Current discharge power in watts (W). Must be negative; otherwise, it is set to `0`.
 * @returns {Promise<number>} Estimated discharge time in hours (h). Returns `0` if calculation is not possible.
 *
 * @example
 * const timeToEmpty = await calcBatteryDischargeTime(-1800);
 * log(`Battery will be empty in ${timeToEmpty.toFixed(2)} hours.`);
 *
 * @throws {Error} If an ioBroker state cannot be read (internally caught and logged).
 */
async function calcBatteryDischargeTime(loadPower) {
   // set lowest SoC the discharge power is used for calculation
   let lowestSoC;
   if (existsState(rss_minSoC)) {
      lowestSoC = getState(rss_minSoC).val;
   } else {
      lowestSoC = minSoC_initialValue; // default lowest SoC if not defined
   }
   // get total battery capacity
   let totalBatteryCapacity_Wh = 0;
   try {
      totalBatteryCapacity_Wh = getState(dst_battery + '.total_capacity_Wh').val;
      if (debug > 2) log(`Current battery capacity: ${totalBatteryCapacity_Wh} Wh`, 'info');
   } catch (error) {
      totalBatteryCapacity_Wh = 0;
      log(`Error in calcBatteryDischargeTime getting totalBatteryCapacity_Wh: ${error}`, 'error');
   }
   // get SoC of all batteries
   let totalSoC_percent = 0;
   try {
      totalSoC_percent = getState(dst_SoC).val;
      if (debug > 2) log(`Current total SoC: ${totalSoC_percent} %`, 'info');
   } catch (error) {
      totalSoC_percent = 0;
      log(`Error in calcBatteryDischargeTime getting SoC: ${error}`, 'error');
   }
   // check loadPower
   if (loadPower == null || loadPower == '') {
      // Intentionally left blank: no action needed if loadPower is null or empty
      if (debug > 0) log('loadPower is null or empty in calcBatteryDischargeTime', 'warn');
      loadPower = 0;
   }
   if (loadPower > 0) {
      loadPower = 0;
      if (debug > 0) log('loadPower is positive in calcBatteryDischargeTime -> set to 0', 'warn');
   }
   // calculate time to full discharge
   let timeToFullDischarge = 0;
   if (totalBatteryCapacity_Wh > 0 && totalSoC_percent > lowestSoC && loadPower < 0) {
      const remainingCapacity = totalBatteryCapacity_Wh * (totalSoC_percent / 100 - lowestSoC / 100);
      timeToFullDischarge = (remainingCapacity / loadPower) * -1; // time in hours
   }
   if (debug > 2) log(`Time to full discharge: ${timeToFullDischarge} hours`, 'info');
   return timeToFullDischarge;
}
/**
 * Event handler for recalculating battery charge and discharge times when power changes.
 *
 * Monitors the data point `storage.total.activePower_total` and automatically recalculates
 * the remaining time until the battery is full or empty whenever the charging or discharging
 * power changes. Results are written to the corresponding ioBroker data points under
 * `dst_summary + 'battery.*'`.
 *
 * **Functionality:**
 * - Positive power → Calls {@link calcBatteryChargeTime}
 * - Negative power → Calls {@link calcBatteryDischargeTime}
 * - Power = 0 → All time values are set to 0 or “N/A”
 *
 * @listens {ioBroker.StateChange} dst_summary + 'storage.total.activePower_total'
 * @async
 * @callback onLoadPowerChange
 * @param {object} obj - ioBroker object containing the new state value.
 * @param {ioBroker.State} obj.state - Current state of the monitored data point.
 * @param {number} obj.state.val - Current power value in watts (W). Negative values indicate charging.
 *
 * @example
 * // Automatically triggered when the battery power changes:
 * on({ id: dst_summary + 'storage.total.activePower_total', change: 'any' }, onLoadPowerChange);
 *
 * @remarks
 * - Updates the following states:
 *   - `battery.timeToFullCharge_*`
 *   - `battery.timeToFullDischarge_*`
 * - Uses {@link ensureStateAsync} for safe creation and updating of states.
 * - Outputs debug messages depending on the global `debug` level.
 */
{
   if (debug > 1) log(`Monitoring load power to recalculate battery charge/discharge time`, 'info');
   if (debug > 2) log(`Using event trigger ${dst_summary + 'storage.total.activePower_total'}`, 'info');
   on({ id: dst_summary + 'storage.total.activePower_total', change: 'any' }, async (obj) => {
      let loadPower = obj.state.val * -1; // load power is negative in storage summary when charging
      if (loadPower > 0) {
         if (debug > 2) log(`Load power for battery charging: ${loadPower} W`, 'info');
         // Recalculate battery charge time
         let timeToFullCharge = await calcBatteryChargeTime(loadPower);
         let timeToFullCharge_min = timeToFullCharge * 60;
         let now = new Date();
         let fullChargeTime;
         let fullChargeTime_str;
         let fullChargeTime_h_min;
         if (timeToFullCharge > 0) {
            fullChargeTime = new Date(now.getTime() + timeToFullCharge * 60 * 60 * 1000);
            fullChargeTime_str = fullChargeTime.toLocaleString('de-DE', {
               hour: '2-digit',
               minute: '2-digit',
               second: '2-digit',
            });
            const hours = Math.floor(timeToFullCharge);
            const minutes = Math.round((timeToFullCharge - hours) * 60);
            fullChargeTime_h_min = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`;
         } else {
            fullChargeTime = new Date(0);
            fullChargeTime_str = 'N/A';
            fullChargeTime_h_min = '00:00';
         }
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_h', Math.round(timeToFullCharge * 100) / 100, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'h',
            desc: 'Time to full charge in hours',
         });
         await ensureStateAsync(
            dst_summary + 'battery.timeToFullCharge_min',
            Math.round(timeToFullCharge_min * 100) / 100,
            {
               read: true,
               write: false,
               type: 'number',
               role: 'value',
               def: 0,
               unit: 'min',
               desc: 'Time to full charge in minutes',
            }
         );
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_h_min', fullChargeTime_h_min, {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            def: '00:00',
            desc: 'Time to full charge in hours and minutes',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_at', fullChargeTime_str, {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            desc: 'Local time when battery will be full',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_ts', fullChargeTime.getTime(), {
            read: true,
            write: false,
            type: 'number',
            role: 'value.time',
            desc: 'Unix timestamp when battery will be full',
         });
         // zero discharge time states
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_h', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'h',
            desc: 'Time to full discharge in hours',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_min', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'min',
            desc: 'Time to full discharge in minutes',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_h_min', '00:00', {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            def: '00:00',
            desc: 'Time to full charge in hours and minutes',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_at', 'N/A', {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            desc: 'Local time when battery will be empty',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_ts', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value.time',
            desc: 'Unix timestamp when battery will be empty',
         });
      } else if (loadPower < 0) {
         // Handle negative load power (discharging)
         if (debug > 2) log(`Load power for battery discharging: ${loadPower} W`, 'info');
         // Recalculate battery charge time
         let timeToFullDischarge = await calcBatteryDischargeTime(loadPower);
         let timeToFullDischarge_min = timeToFullDischarge * 60;
         let now = new Date();
         let fullDischargeTime;
         let fullDischargeTime_str;
         let fullDischargeTime_h_min;
         if (timeToFullDischarge > 0) {
            fullDischargeTime = new Date(now.getTime() + timeToFullDischarge * 60 * 60 * 1000);
            fullDischargeTime_str = fullDischargeTime.toLocaleString('de-DE', {
               hour: '2-digit',
               minute: '2-digit',
               second: '2-digit',
            });
            const hours = Math.floor(timeToFullDischarge);
            const minutes = Math.round((timeToFullDischarge - hours) * 60);
            fullDischargeTime_h_min = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`;
         } else {
            fullDischargeTime = new Date(0);
            fullDischargeTime_str = 'N/A';
            fullDischargeTime_h_min = '00:00';
         }
         await ensureStateAsync(
            dst_summary + 'battery.timeToFullDischarge_h',
            Math.round(timeToFullDischarge * 100) / 100,
            {
               read: true,
               write: false,
               type: 'number',
               role: 'value',
               def: 0,
               unit: 'h',
               desc: 'Time to full discharge in hours',
            }
         );
         await ensureStateAsync(
            dst_summary + 'battery.timeToFullDischarge_min',
            Math.round(timeToFullDischarge_min * 100) / 100,
            {
               read: true,
               write: false,
               type: 'number',
               role: 'value',
               def: 0,
               unit: 'min',
               desc: 'Time to full discharge in minutes',
            }
         );
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_h_min', fullDischargeTime_h_min, {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            def: '00:00',
            desc: 'Time to full charge in hours and minutes',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_at', fullDischargeTime_str, {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            desc: 'Local time when battery will be empty',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_ts', fullDischargeTime.getTime(), {
            read: true,
            write: false,
            type: 'number',
            role: 'value.time',
            desc: 'Unix timestamp when battery will be empty',
         });
         // zero charge time states
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_h', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'h',
            desc: 'Time to full charge in hours',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_min', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'min',
            desc: 'Time to full charge in minutes',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_h_min', '00:00', {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            def: '00:00',
            desc: 'Time to full charge in hours and minutes',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_at', 'N/A', {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            desc: 'Local time when battery will be full',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_ts', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value.time',
            desc: 'Unix timestamp when battery will be full',
         });
      } else {
         if (debug > 2)
            log(`Load power is zero, no charge/discharge time calculation needed - values set to 0`, 'info');
         // zero charge time states
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_h', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'h',
            desc: 'Time to full charge in hours',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_min', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'min',
            desc: 'Time to full charge in minutes',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_h_min', '00:00', {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            def: '00:00',
            desc: 'Time to full charge in hours and minutes',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_at', 'N/A', {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            desc: 'Local time when battery will be full',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullCharge_ts', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value.time',
            desc: 'Unix timestamp when battery will be full',
         });
         // zero discharge time states
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_h', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'h',
            desc: 'Time to full discharge in hours',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_min', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'min',
            desc: 'Time to full discharge in minutes',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_h_min', '00:00', {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            def: '00:00',
            desc: 'Time to full charge in hours and minutes',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_at', 'N/A', {
            read: true,
            write: false,
            type: 'string',
            role: 'text',
            desc: 'Local time when battery will be empty',
         });
         await ensureStateAsync(dst_summary + 'battery.timeToFullDischarge_ts', 0, {
            read: true,
            write: false,
            type: 'number',
            role: 'value.time',
            desc: 'Unix timestamp when battery will be empty',
         });
      }
   });
}

//---------------------------------------------------------------------------------------------------
// max. values (actual and previous day) for total production power
//---------------------------------------------------------------------------------------------------
/**
 * Determines the maximum total PV production power
 * and updates it in the data point `maxValues.power.maxProductionPower`.
 *
 * Procedure:
 * 1. Reads the current PV total production power (if available).
 * 2. Reads the previously stored maximum value.
 * 3. Compares both values and determines the new maximum.
 * 4. Writes the new value into the target data point (read-only).
 *
 * @async
 * @returns {Promise<void>} No return value; updates ioBroker data points.
 */
async function maxTotalProductionPower() {
   let maxTotalPower = 0;
   let actualTotalPower = 0;
   if (existsState(rss_livedata + '.meters.pv.agg_p_mw')) {
      actualTotalPower = Math.round(getState(rss_livedata + '.meters.pv.agg_p_mw').val / 1000);
   } else {
      actualTotalPower = 0;
   }
   if (debug > 1) log(`Actual total production power: ${actualTotalPower} W`, 'info');
   let lastTotalPower = 0;
   if (existsState(dst_summary + 'maxValues.power.maxProductionPower')) {
      lastTotalPower = getState(dst_summary + 'maxValues.power.maxProductionPower').val;
   } else {
      lastTotalPower = 0;
   }
   if (debug > 1) log(`Last max total production power: ${lastTotalPower} W`, 'info');
   maxTotalPower = Math.max(actualTotalPower, lastTotalPower);
   if (debug > 1) log(`New max total production power: ${maxTotalPower} W`, 'info');
   await ensureStateAsync(dst_summary + 'maxValues.power.maxProductionPower', maxTotalPower, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Max. total production power in W',
   });
}
/**
 * Determines the maximum production power for each individual inverter
 * and updates it in the corresponding data points under
 * `maxValues.power.inverters.<inverterID>.maxProductionPower`.
 *
 * Behavior:
 * 1. Reads the inverter ID list from `inverter_list` (supports array, JSON, or comma-separated string).
 * 2. Iterates through all detected inverters.
 * 3. Reads the current inverter production value (if available).
 * 4. Reads the previously stored maximum for that inverter.
 * 5. Compares both values and determines the new maximum.
 * 6. Stores the updated maximum value in its dedicated data point (read-only).
 *
 * @async
 * @returns {Promise<void>} No return value; updates ioBroker states.
 */
async function maxInverterPower() {
   // identify all inverters in dst_inverter
   let inverterIDs = [];
   // Try to get inverter IDs from the summary inverter_list state using getState
   if (existsState(dst_inverter + '.inverter_list')) {
      try {
         const raw = getState(dst_inverter + '.inverter_list').val;
         if (raw) {
            if (Array.isArray(raw)) {
               inverterIDs = raw;
            } else if (typeof raw === 'string') {
               // try JSON first, fallback to comma separated
               try {
                  inverterIDs = JSON.parse(raw);
                  if (!Array.isArray(inverterIDs)) inverterIDs = [String(inverterIDs)];
               } catch {
                  inverterIDs = raw
                     .split(',')
                     .map((s) => s.trim())
                     .filter(Boolean);
               }
            } else {
               inverterIDs = [String(raw)];
            }
         }
      } catch (e) {
         log(`Error reading inverter_list: ${e}`, 'error');
      }
   } else {
      // no inverter_list state available
      inverterIDs = [];
   }
   if (debug > 1) log(`Inverter IDs found: ${JSON.stringify(inverterIDs)}`, 'info');
   // Now you have all inverter IDs in the inverterIDs array
   for (const inverterID of inverterIDs) {
      let maxInverterPower = 0;
      let actualInverterPower = 0;
      if (existsState(dst_summary + 'inverters.' + inverterID + '.production')) {
         actualInverterPower = Math.round(getState(dst_summary + 'inverters.' + inverterID + '.production').val);
      } else {
         actualInverterPower = 0;
      }
      if (debug > 1) log(`Actual inverter production power (${inverterID}): ${actualInverterPower} W`, 'info');
      let lastInverterPower = 0;
      if (existsState(dst_summary + 'maxValues.power.inverters.' + inverterID + '.maxProductionPower')) {
         lastInverterPower = getState(
            dst_summary + 'maxValues.power.inverters.' + inverterID + '.maxProductionPower'
         ).val;
      } else {
         lastInverterPower = 0;
      }
      if (debug > 1) log(`Last max inverter production power (${inverterID}): ${lastInverterPower} W`, 'info');
      maxInverterPower = Math.max(actualInverterPower, lastInverterPower);
      if (debug > 1) log(`New max inverter production power (${inverterID}): ${maxInverterPower} W`, 'info');
      await ensureStateAsync(
         dst_summary + 'maxValues.power.inverters.' + inverterID + '.maxProductionPower',
         maxInverterPower,
         {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'W',
            desc: 'Max. inverter production power in W',
         }
      );
   }
}
/**
 * Event listener for changes in the total PV production value (`agg_p_mw`).
 *
 * Behavior:
 * 1. Listens for any update of the state `<rss_livedata>.meters.pv.agg_p_mw`.
 * 2. Waits 500 ms to ensure all related values are updated.
 * 3. Calls {@link maxTotalProductionPower} to recalculate the maximum total production power.
 * 4. Logs a debug message when debug level > 2.
 *
 * @listens stateChange
 */
on({ id: rss_livedata + '.meters.pv.agg_p_mw', change: 'any' }, function (obj) {
   //timeout 500ms to ensure all values are updated
   setTimeout(() => {
      maxTotalProductionPower();
   }, 500);
   if (debug > 2) log(`Total production power updated`, 'info');
});
/**
 * Initializes inverter maximum power tracking and sets up an event listener
 * to update maximum inverter production values whenever the inverter trigger changes.
 *
 * Behavior:
 * 1. Performs an initial execution of {@link maxInverterPower}.
 * 2. Verifies that the inverter trigger state exists.
 * 3. Logs debug information depending on the configured debug level.
 * 4. Subscribes to changes on `rss_inverter_trigger`.
 * 5. Waits 500 ms after each trigger to ensure all inverter values have updated.
 * 6. Re-runs {@link maxInverterPower} to refresh maximum inverter production power values.
 *
 * @async
 * @returns {Promise<void>} No return value; sets up the event listener and runs the initial calculation.
 */
await maxInverterPower(); //initial run
if (existsState(rss_inverter_trigger)) {
   if (debug > 1) log(`Monitoring inverter to identify max production power now`, 'info');
   if (debug > 2) log(`Using event trigger ${rss_inverter_trigger} to refresh inverter max power data`, 'info');
   on({ id: rss_inverter_trigger, change: 'any' }, function (obj) {
      //timeout 500ms to ensure all inverters are updated
      setTimeout(() => {
         maxInverterPower();
      }, 500);
      if (debug > 2) log(`Inverter max production power updated`, 'info');
   });
}
/**
 * Transfers the current day's maximum total production power into the
 * "yesterday" data point and resets the daily maximum for the new day.
 *
 * Behavior:
 * 1. Reads today's maximum total production power (if available).
 * 2. Logs the value depending on debug settings.
 * 3. Writes the value into `maxProductionPower_yesterday`.
 * 4. Resets `maxProductionPower` to 0 for the next daily cycle.
 *
 * @async
 * @returns {Promise<void>} No return value; updates ioBroker states.
 */
async function pushTotalMaxProductionYesterday() {
   let yesterdayMaxPower;
   if (existsState(dst_summary + 'maxValues.power.maxProductionPower')) {
      yesterdayMaxPower = getState(dst_summary + 'maxValues.power.maxProductionPower').val;
   } else {
      yesterdayMaxPower = 0;
   }
   if (debug > 1) log(`Max total production power: ${yesterdayMaxPower} W`, 'info');
   await ensureStateAsync(dst_summary + 'maxValues.power.maxProductionPower_yesterday', yesterdayMaxPower, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Max. total production power yesterday in W',
   });
   await ensureStateAsync(dst_summary + 'maxValues.power.maxProductionPower', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Max. total production power in W',
   });
}
/**
 * Transfers the current day's maximum production power for each inverter
 * into its corresponding "yesterday" data point and resets the daily values.
 *
 * Behavior:
 * 1. Reads the inverter list from `inverter_list` (supports array, JSON, or comma-separated string).
 * 2. Iterates over each inverter ID found.
 * 3. Reads today's maximum production power for each inverter (if available).
 * 4. Logs the value depending on the debug level.
 * 5. Writes the value to a dedicated `maxProductionPower_yesterday` state.
 * 6. Resets today's `maxProductionPower` state to 0 for the next cycle.
 *
 * @async
 * @returns {Promise<void>} No return value; updates ioBroker states.
 */
async function pushInverterMaxProductionYesterday() {
   // identify all inverters in dst_inverter
   let inverterIDs = [];
   // Try to get inverter IDs from the summary inverter_list state using getState
   if (existsState(dst_inverter + '.inverter_list')) {
      try {
         const raw = getState(dst_inverter + '.inverter_list').val;
         if (raw) {
            if (Array.isArray(raw)) {
               inverterIDs = raw;
            } else if (typeof raw === 'string') {
               // try JSON first, fallback to comma separated
               try {
                  inverterIDs = JSON.parse(raw);
                  if (!Array.isArray(inverterIDs)) inverterIDs = [String(inverterIDs)];
               } catch {
                  inverterIDs = raw
                     .split(',')
                     .map((s) => s.trim())
                     .filter(Boolean);
               }
            } else {
               inverterIDs = [String(raw)];
            }
         }
      } catch (e) {
         log(`Error reading inverter_list: ${e}`, 'error');
      }
   } else {
      // no inverter_list state available
      inverterIDs = [];
   }
   if (debug > 1) log(`Inverter IDs found: ${JSON.stringify(inverterIDs)}`, 'info');
   for (const inverterID of inverterIDs) {
      let yesterdayMaxPower;
      if (existsState(dst_summary + 'maxValues.power.inverters.' + inverterID + '.maxProductionPower')) {
         yesterdayMaxPower = getState(
            dst_summary + 'maxValues.power.inverters.' + inverterID + '.maxProductionPower'
         ).val;
      } else {
         yesterdayMaxPower = 0;
      }
      if (debug > 1) log(`Inverter ${inverterID} - max production power: ${yesterdayMaxPower} W`, 'info');
      await ensureStateAsync(
         dst_summary + 'maxValues.power.inverters.' + inverterID + '.maxProductionPower_yesterday',
         yesterdayMaxPower,
         {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'W',
            desc: 'Max. inverter production power yesterday in W',
         }
      );
      await ensureStateAsync(dst_summary + 'maxValues.power.inverters.' + inverterID + '.maxProductionPower', 0, {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'W',
         desc: 'Max. inverter production power in W',
      });
   }
}
/**
 * Daily midnight scheduler that stores yesterday's maximum production power
 * (total + per inverter) and resets the daily max values for the new day.
 *
 * Behavior:
 * 1. Runs every day at 00:00 (midnight).
 * 2. Logs a debug message depending on the debug level.
 * 3. Calls {@link pushTotalMaxProductionYesterday} to store/reset total max values.
 * 4. Calls {@link pushInverterMaxProductionYesterday} to store/reset per-inverter max values.
 *
 * @schedule 0 0 * * *
 */
schedule('0 0 * * *', async function () {
   await sumLock.run(async () => {
   if (debug > 1) log('Midnight reached - store yesterday max production power and reset max production power', 'info');
   await pushTotalMaxProductionYesterday();
   await pushInverterMaxProductionYesterday();
   });
});

//---------------------------------------------------------------------------------------------------
// max. values (actual and previous day, monthly, year) for total and inverters production energy
//---------------------------------------------------------------------------------------------------
/**
 * Reads the current total production energy for today and stores it
 * in the summary state `sumValues.energy.ProductionEnergy`.
 *
 * Behavior:
 * 1. Reads the total production energy from `rss_PDM_p_totalEnergy` (if available).
 * 2. Logs the value depending on the debug level.
 * 3. Writes the value to the summary data point.
 *
 * @async
 * @returns {Promise<void>} No return value; updates the ioBroker summary state.
 */
async function maxTotalProductionEnergy() {
   let TotalEnergy = 0;
   if (existsState(rss_PDM_p_totalEnergy)) {
      TotalEnergy = getState(rss_PDM_p_totalEnergy).val;
   } else {
      TotalEnergy = 0;
   }
   if (debug > 1) log(`Actual total production energy today: ${TotalEnergy} Wh`, 'info');
   await ensureStateAsync(dst_summary + 'sumValues.energy.ProductionEnergy', TotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Actual production energy in Wh',
   });
}
/**
 * Event listener for updates of the total production energy value.
 *
 * Behavior:
 * 1. Listens for any change of the state `rss_PDM_p_totalEnergy`.
 * 2. Waits 500 ms to ensure all related energy values are fully updated.
 * 3. Calls {@link maxTotalProductionEnergy} to refresh the stored summary energy value.
 * 4. Logs a debug message when debug level > 2.
 *
 * @listens stateChange
 */
on({ id: rss_PDM_p_totalEnergy, change: 'any' }, function (obj) {
   //timeout 500ms to ensure all values are updated
   setTimeout(() => {
      maxTotalProductionEnergy();
   }, 500);
   if (debug > 2) log(`Total production energy updated`, 'info');
});
/**
 * Daily 23:55 job: archive today's production and update aggregates.
 * - Reads {dst_summary}sumValues.energy.ProductionEnergy (Wh)
 * - Writes {dst_summary}sumValues.energy.ProductionEnergy_yesterday = today's value
 * - Resets {dst_summary}sumValues.energy.ProductionEnergy = 0
 * - Updates monthly {…energy.month.ProductionEnergy_month_MM} += yesterday
 * - Updates yearly  {…energy.year.ProductionEnergy_year}    += yesterday
 *
 * @async
 * @description Runs once per day at 23:55. Uses existsState/getState to read values and
 * ensureStateAsync to create/update number states (Wh). Month is derived from current date.
 * Controlled by global debug and dst_summary.
 */
schedule('55 23 * * *', async function () {
   await sumLock.run(async () => {
   if (debug > 1) log('23:55 reached - store yesterday production energy and reset production energy', 'info');
   let yesterdayTotalEnergy;
   if (existsState(dst_summary + 'sumValues.energy.ProductionEnergy')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.ProductionEnergy').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.ProductionEnergy_yesterday', yesterdayTotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Max. total production energy yesterday in Wh',
   });
   await ensureStateAsync(dst_summary + 'sumValues.energy.ProductionEnergy', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Max. total production energy in Wh',
   });
   // monthly max production energy
   let now = new Date();
   let month = now.getMonth() + 1; //months from 1-12
   let storedMonthEnergy = 0;
   if (
      existsState(dst_summary + 'sumValues.energy.month.ProductionEnergy_month_' + month.toString().padStart(2, '0'))
   ) {
      storedMonthEnergy = getState(
         dst_summary + 'sumValues.energy.month.ProductionEnergy_month_' + month.toString().padStart(2, '0')
      ).val;
   } else {
      storedMonthEnergy = 0;
   }
   const maxMonthTotalEnergy = storedMonthEnergy + yesterdayTotalEnergy;
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.month.ProductionEnergy_month_' + month.toString().padStart(2, '0'),
      maxMonthTotalEnergy,
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Max. total production energy in Wh for month ' + month.toString().padStart(2, '0'),
      }
   );
   // yearly max production energy
   let storedYearEnergy = 0;
   if (existsState(dst_summary + 'sumValues.energy.year.ProductionEnergy_year')) {
      storedYearEnergy = getState(dst_summary + 'sumValues.energy.year.ProductionEnergy_year').val;
   } else {
      storedYearEnergy = 0;
   }
   const maxYearTotalEnergy = storedYearEnergy + yesterdayTotalEnergy;
   await ensureStateAsync(dst_summary + 'sumValues.energy.year.ProductionEnergy_year', maxYearTotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Max. total production energy in Wh for year',
   });
   });
});

//---------------------------------------------------------------------------------------------------
// actual self-consumtion and autarky calculation, feedInPower and purchasedPower
//---------------------------------------------------------------------------------------------------
const GRID_CHARGE_ON_W = 50; // powerflow.gridCharging: switched on from this grid charge power (W) ...
const GRID_CHARGE_OFF_W = 20; // ... and switched off below this value (hysteresis)
let gridChargingActive = false;
let gridChargingHits = 0; // number of calculations in a row above GRID_CHARGE_ON_W
/**
 * true if the livedata are current: with the trigger of the local script its value (time of the last reading) is not older than
 * maxIntervalMs(); without it all four meter values (pv, load, grid, storage) exist and are not older than that.
 */
function metersFresh() {
   const limit = maxIntervalMs();
   if (useLastUpdate) {
      const t = existsState(rss_lastUpdate) ? Number(getState(rss_lastUpdate).val) : 0;
      return t > 0 && Date.now() - t < limit;
   }
   for (const m of ['pv', 'load', 'grid', 'storage']) {
      const st = existsState(rss_livedata + '.meters.' + m + '.agg_p_mw') ? getState(rss_livedata + '.meters.' + m + '.agg_p_mw') : null;
      if (!st || !(Date.now() - st.ts < limit)) return false;
   }
   return true;
}
/** Writes powerflow.gridCharging. */
async function writeGridCharging(value) {
   await ensureStateAsync(dst_summary + 'powerflow.gridCharging', value === true, {
      read: true,
      write: false,
      type: 'boolean',
      role: 'indicator',
      def: false,
      desc: 'true while the battery is charged from the grid (estimated from the power balance)',
   });
}
// trigger of the power flow: the local script writes status.local.lastUpdate.livedata after it has stored all livedata
// (enphase_local.js V3.6.8); without this datapoint the grid meter value is the trigger as before
const useLastUpdate = existsState(rss_lastUpdate);
log(useLastUpdate ? 'Power flow is calculated after each livedata reading of the local script' : 'Datapoint status.local.lastUpdate.livedata not found (enphase_local.js older than V3.6.8): the grid meter is the trigger of the power flow', 'info');
/**
 * Calculates current power flows and accumulates estimated energies, then writes results to summary states.
 *
 * Reads live power from rss_livedata (pv/load/grid/storage), derives:
 * - feed-in vs. purchased (from grid sign),
 * - self-consumption, grid consumption, grid charge,
 * - storage discharge/charge,
 * - autarky (%),
 * and computes per-interval energy estimates using timeDiff.
 *
 * Power is rounded to 0.1 W, energy to 0.1 Wh. Negative PV/Load are clamped to 0. Grid < 0 = feed-in.
 * Autarky avoids division by zero (consumption = 0 → 100%).
 *
 * Writes (dst_summary):
 * - powerflow.*: productionPower, consumptionPower, gridPower, storagePower, feedInPower, purchasedPower,
 *   selfConsumptionPower, gridConsumptionPower, gridChargePower, storageConsumptionPower, storageChargePower, autarky
 * - sumValues.energy.* (estimated): production/consumption/grid/storage/feedIn/purchased/selfConsumption/
 *   gridConsumption/gridCharge/storageConsumption/storageCharge + autarkyEnergyEstimated
 *
 * Dependencies: existsState, getState, ensureStateAsync; globals: rss_livedata, dst_summary, debug.
 *
 * @async
 * @function calcActualPowerflow
 * @param {number} [timeDiff=0] Elapsed time in milliseconds since previous sample (converted to hours internally).
 * @returns {Promise<void>} Resolves after states are updated.
 */
async function calcActualPowerflow(timeDiff = 0) {
   let productionPower = 0; // from lifedata: positive: production power
   let consumptionPower = 0; // from lifedata: positive: consumption power
   let gridPower = 0; // from lifedata: positive: purchased power, negative: feed-in power
   let storagePower = 0; // from lifedata: positive: discharge power, negative: charge power
   //calculated values
   let feedInPower = 0;
   let purchasedPower = 0;
   let selfConsumptionPower = 0;
   let gridConsumptionPower = 0;
   let gridChargePower = 0;
   let storageConsumptionPower = 0;
   let storageChargePower = 0;
   let solarChargePower = 0;
   let autarky = 0;
   // time difference in hours between current and last measurement
   let timeDiffHours = timeDiff / 3600000; // convert timeDiff from milliseconds to hours
   if (debug > 2) log(`timeDiff: ${timeDiff}`, 'info');
   //calculated estimated energy values based on power and time difference timeDiffHours
   let productionEnergyEstimated = 0;
   let consumptionEnergyEstimated = 0;
   let gridEnergyEstimated = 0;
   let storageEnergyEstimated = 0;
   let feedInEnergyEstimated = 0;
   let purchasedEnergyEstimated = 0;
   let selfConsumptionEnergyEstimated = 0;
   let gridConsumptionEnergyEstimated = 0;
   let gridChargeEnergyEstimated = 0;
   let storageConsumptionEnergyEstimated = 0;
   let storageChargeEnergyEstimated = 0;
   let autarkyEnergyEstimated = 0;
   let solarChargeEnergyEstimated = 0;
   if (existsState(rss_livedata + '.meters.pv.agg_p_mw')) {
      productionPower = getState(rss_livedata + '.meters.pv.agg_p_mw').val / 1000;
   }
   if (productionPower < 0) {
      productionPower = 0;
   }
   if (debug > 1) log(`Production Power: ${productionPower} W`, 'info');
   if (existsState(rss_livedata + '.meters.load.agg_p_mw')) {
      consumptionPower = getState(rss_livedata + '.meters.load.agg_p_mw').val / 1000;
   }
   if (consumptionPower < 0) {
      consumptionPower = 0;
   }
   if (debug > 1) log(`Consumption Power: ${consumptionPower} W`, 'info');
   if (existsState(rss_livedata + '.meters.grid.agg_p_mw')) {
      gridPower = getState(rss_livedata + '.meters.grid.agg_p_mw').val / 1000;
   }
   if (debug > 1) log(`Grid Power: ${gridPower} W`, 'info');
   if (existsState(rss_livedata + '.meters.storage.agg_p_mw')) {
      storagePower = getState(rss_livedata + '.meters.storage.agg_p_mw').val / 1000;
   }
   if (debug > 1) log(`Storage Power: ${storagePower} W`, 'info');
   // calculate feed-in and purchased power
   if (gridPower < 0) {
      feedInPower = Math.abs(gridPower);
      purchasedPower = 0;
   } else {
      feedInPower = 0;
      purchasedPower = gridPower;
   }
   if (debug > 1) log(`Feed-in Power: ${feedInPower} W`, 'info');
   if (debug > 1) log(`Purchased Power: ${purchasedPower} W`, 'info');
   // storgae consumption and charge power
   if (storagePower < 0) {
      storageChargePower = Math.abs(storagePower);
      storageConsumptionPower = 0;
   } else {
      storageChargePower = 0;
      storageConsumptionPower = storagePower;
   }
   if (debug > 1) log(`Storage Consumption Power: ${storageConsumptionPower} W`, 'info');
   if (debug > 1) log(`Storage Charge Power: ${storageChargePower} W`, 'info');
   // calculate self-consumption
   // (feed-in can be larger than the production when the battery feeds into the grid: never negative;
   // the PV power that charges the battery is not self consumption of the house: never more than the consumption)
   selfConsumptionPower = Math.min(consumptionPower, Math.max(0, productionPower - feedInPower));
   if (debug > 1) log(`Self-Consumption Power: ${selfConsumptionPower} W`, 'info');
   // calculate grid consumption power
   if (consumptionPower == selfConsumptionPower) {
      gridConsumptionPower = 0;
   } else {
      gridConsumptionPower = consumptionPower - selfConsumptionPower - storageConsumptionPower;
      if (gridConsumptionPower < 0) {
         gridConsumptionPower = 0;
      }
   }
   if (debug > 1) log(`Grid Consumption Power: ${gridConsumptionPower} W`, 'info');
   // calculate grid charge power
   if (purchasedPower > gridConsumptionPower) {
      gridChargePower = purchasedPower - gridConsumptionPower;
   } else {
      gridChargePower = 0;
   }
   if (debug > 1) log(`Grid Charge Power: ${gridChargePower} W`, 'info');
   // calculate solar charge power
   if (storageChargePower > gridChargePower) {
      solarChargePower = storageChargePower - gridChargePower;
   } else {
      solarChargePower = 0;
   }
   if (debug > 1) log(`Solar Charge Power: ${solarChargePower} W`, 'info');
   // grid charging indicator: on from GRID_CHARGE_ON_W in two calculations in a row, off below GRID_CHARGE_OFF_W;
   // always off if the battery does not charge or a meter value is missing/old
   if (!metersFresh() || storageChargePower <= 0) {
      gridChargingActive = false;
      gridChargingHits = 0;
   } else if (gridChargingActive) {
      if (gridChargePower < GRID_CHARGE_OFF_W) {
         gridChargingActive = false;
         gridChargingHits = 0;
      }
   } else if (gridChargePower >= GRID_CHARGE_ON_W) {
      gridChargingHits++;
      if (gridChargingHits >= 2) gridChargingActive = true;
   } else {
      gridChargingHits = 0;
   }
   if (debug > 1) log(`Grid Charging: ${gridChargingActive}`, 'info');
   // calculate autarky
   if (consumptionPower == 0) {
      autarky = 100; // no consumption -> autarky 100%; avoid division by zero
   } else {
      autarky = Math.min(100, ((selfConsumptionPower + storageConsumptionPower) / consumptionPower) * 100);
   }
   if (debug > 1) log(`Autarky: ${autarky} %`, 'info');
   // calculation of estimated energy values based on power and time difference timeDiffHours
   productionEnergyEstimated = productionPower * timeDiffHours;
   consumptionEnergyEstimated = consumptionPower * timeDiffHours;
   gridEnergyEstimated = gridPower * timeDiffHours;
   storageEnergyEstimated = storagePower * timeDiffHours;
   feedInEnergyEstimated = feedInPower * timeDiffHours;
   purchasedEnergyEstimated = purchasedPower * timeDiffHours;
   selfConsumptionEnergyEstimated = selfConsumptionPower * timeDiffHours;
   gridConsumptionEnergyEstimated = gridConsumptionPower * timeDiffHours;
   gridChargeEnergyEstimated = gridChargePower * timeDiffHours;
   storageConsumptionEnergyEstimated = storageConsumptionPower * timeDiffHours;
   storageChargeEnergyEstimated = storageChargePower * timeDiffHours;
   solarChargeEnergyEstimated = solarChargePower * timeDiffHours;
   if (debug > 1) log(`productionEnergyEstimated: ${productionEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`consumptionEnergyEstimated: ${consumptionEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`gridEnergyEstimated: ${gridEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`storageEnergyEstimated: ${storageEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`feedInEnergyEstimated: ${feedInEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`purchasedEnergyEstimated: ${purchasedEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`selfConsumptionEnergyEstimated: ${selfConsumptionEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`gridConsumptionEnergyEstimated: ${gridConsumptionEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`gridChargeEnergyEstimated: ${gridChargeEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`storageConsumptionEnergyEstimated: ${storageConsumptionEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`storageChargeEnergyEstimated: ${storageChargeEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`solarChargeEnergyEstimated: ${solarChargeEnergyEstimated} Wh`, 'info');
   autarkyEnergyEstimated = 0;
   let totalselfConsumptionEnergyEstimated = 0;
   let totalstorageConsumptionEnergyEstimated = 0;
   let totalconsumptionEnergyEstimated = 0;
   // write power values to states
   await ensureStateAsync(dst_summary + 'powerflow.productionPower', Math.round(productionPower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'PV Production Power in W',
   });
   await ensureStateAsync(dst_summary + 'powerflow.consumptionPower', Math.round(consumptionPower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Consumption Power in W',
   });
   await ensureStateAsync(dst_summary + 'powerflow.gridPower', Math.round(gridPower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Grid Power in W',
   });
   await ensureStateAsync(dst_summary + 'powerflow.storagePower', Math.round(storagePower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Storage Power in W',
   });
   await ensureStateAsync(dst_summary + 'powerflow.feedInPower', Math.round(feedInPower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Feed-in Power in W',
   });
   await ensureStateAsync(dst_summary + 'powerflow.purchasedPower', Math.round(purchasedPower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Purchased Power in W',
   });
   await ensureStateAsync(dst_summary + 'powerflow.selfConsumptionPower', Math.round(selfConsumptionPower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Self-Consumption Power in W',
   });
   await ensureStateAsync(dst_summary + 'powerflow.gridConsumptionPower', Math.round(gridConsumptionPower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Grid Consumption Power in W',
   });
   await ensureStateAsync(dst_summary + 'powerflow.gridChargePower', Math.round(gridChargePower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Grid Charge Power in W',
   });
   await ensureStateAsync(
      dst_summary + 'powerflow.storageConsumptionPower',
      Math.round(storageConsumptionPower * 10) / 10,
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'W',
         desc: 'Storage Consumption Power in W',
      }
   );
   await ensureStateAsync(dst_summary + 'powerflow.storageChargePower', Math.round(storageChargePower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Storage Charge Power in W',
   });
   await ensureStateAsync(dst_summary + 'powerflow.solarChargePower', Math.round(solarChargePower * 10) / 10, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'W',
      desc: 'Solar Charge Power in W',
   });
   await writeGridCharging(gridChargingActive);
   await ensureStateAsync(dst_summary + 'powerflow.autarky', Math.round(autarky), {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: '%',
      desc: 'Autarky in %',
   });
   // write energy values to states
   let tempEnergy = 0;
   if (existsState(dst_summary + 'sumValues.energy.productionEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.productionEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   tempEnergy = tempEnergy + productionEnergyEstimated;
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.productionEnergyEstimated',
      round3(tempEnergy),
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'PV Production Energy in Wh based on time difference',
      }
   );
   if (existsState(dst_summary + 'sumValues.energy.consumptionEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.consumptionEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   totalconsumptionEnergyEstimated = tempEnergy;
   tempEnergy = tempEnergy + consumptionEnergyEstimated;
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.consumptionEnergyEstimated',
      round3(tempEnergy),
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Consumption Energy in Wh based on time difference',
      }
   );
   if (existsState(dst_summary + 'sumValues.energy.gridEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.gridEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   tempEnergy = tempEnergy + gridEnergyEstimated;
   await ensureStateAsync(dst_summary + 'sumValues.energy.gridEnergyEstimated', round3(tempEnergy), {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Grid Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.storageEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.storageEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   tempEnergy = tempEnergy + storageEnergyEstimated;
   await ensureStateAsync(dst_summary + 'sumValues.energy.storageEnergyEstimated', round3(tempEnergy), {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Storage Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.feedInEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.feedInEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   tempEnergy = tempEnergy + feedInEnergyEstimated;
   await ensureStateAsync(dst_summary + 'sumValues.energy.feedInEnergyEstimated', round3(tempEnergy), {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Feed-In Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.purchasedEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.purchasedEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   tempEnergy = tempEnergy + purchasedEnergyEstimated;
   await ensureStateAsync(dst_summary + 'sumValues.energy.purchasedEnergyEstimated', round3(tempEnergy), {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Purchased Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.selfConsumptionEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.selfConsumptionEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   totalselfConsumptionEnergyEstimated = tempEnergy;
   tempEnergy = tempEnergy + selfConsumptionEnergyEstimated;
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.selfConsumptionEnergyEstimated',
      round3(tempEnergy),
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Self-Consumption Energy in Wh based on time difference',
      }
   );
   if (existsState(dst_summary + 'sumValues.energy.gridConsumptionEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.gridConsumptionEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   tempEnergy = tempEnergy + gridConsumptionEnergyEstimated;
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.gridConsumptionEnergyEstimated',
      round3(tempEnergy),
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Grid Consumption Energy in Wh based on time difference',
      }
   );
   if (existsState(dst_summary + 'sumValues.energy.gridChargeEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.gridChargeEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   tempEnergy = tempEnergy + gridChargeEnergyEstimated;
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.gridChargeEnergyEstimated',
      round3(tempEnergy),
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Grid Charge Energy in Wh based on time difference',
      }
   );
   if (existsState(dst_summary + 'sumValues.energy.storageConsumptionEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.storageConsumptionEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   totalstorageConsumptionEnergyEstimated = tempEnergy;
   tempEnergy = tempEnergy + storageConsumptionEnergyEstimated;
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.storageConsumptionEnergyEstimated',
      round3(tempEnergy),
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Storage Consumption Energy in Wh based on time difference',
      }
   );
   if (existsState(dst_summary + 'sumValues.energy.storageChargeEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.storageChargeEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   tempEnergy = tempEnergy + storageChargeEnergyEstimated;
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.storageChargeEnergyEstimated',
      round3(tempEnergy),
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Storage Charge Energy in Wh based on time difference',
      }
   );
   if (existsState(dst_summary + 'sumValues.energy.solarChargeEnergyEstimated')) {
      tempEnergy = getState(dst_summary + 'sumValues.energy.solarChargeEnergyEstimated').val;
   } else {
      tempEnergy = 0;
   }
   tempEnergy = tempEnergy + solarChargeEnergyEstimated;
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.solarChargeEnergyEstimated',
      round3(tempEnergy),
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Solar Charge Energy in Wh based on time difference',
      }
   );
   // calculate autarky based on energy data
   if (debug > 1) log(`totalconsumptionEnergyEstimated: ${totalconsumptionEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`totalselfConsumptionEnergyEstimated: ${totalselfConsumptionEnergyEstimated} Wh`, 'info');
   if (debug > 1) log(`totalstorageConsumptionEnergyEstimated: ${totalstorageConsumptionEnergyEstimated} Wh`, 'info');
   if (totalconsumptionEnergyEstimated == 0) {
      autarkyEnergyEstimated = 100; // no consumption -> autarky 100%; avoid division by zero
   } else {
      // limited to 100 %: the energy of a battery that feeds into the grid is part of the storage consumption as well
      autarkyEnergyEstimated = Math.min(
         100,
         ((totalselfConsumptionEnergyEstimated + totalstorageConsumptionEnergyEstimated) /
            totalconsumptionEnergyEstimated) *
            100
      );
   }
   if (debug > 1) log(`Autarky (Energy Estimated): ${autarkyEnergyEstimated} %`, 'info');
   await ensureStateAsync(dst_summary + 'sumValues.energy.autarkyEnergyEstimated', Math.round(autarkyEnergyEstimated), {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: '%',
      desc: 'Autarky in % based on estimated energy values',
   });
}
/**
 * Event handler: refreshes powerflow when grid power changes.
 * - Subscribes to <rss_livedata>.meters.grid.agg_p_mw
 * - Computes elapsed time (ms) from state timestamps (obj.state.ts - obj.oldState.ts)
 * - Delays 500 ms to let related meters update, then calls calcActualPowerflow(timeDiff)
 * - Logs when debug > 2
 *
 * @listens {ioBroker.StateChange}
 * @callback onGridPowerChange
 * @param {object} obj - State change payload.
 * @param {ioBroker.State} obj.state - New state (uses ts).
 * @param {ioBroker.State} [obj.oldState] - Previous state (uses ts).
 * @requires calcActualPowerflow
 */
on({ id: useLastUpdate ? rss_lastUpdate : rss_livedata + '.meters.grid.agg_p_mw', change: 'any' }, function (obj) {
   // short delay: the meter values were written before the trigger; the grid meter alone (fallback) needs more time for the others
   let timeDiff = intervalMs(obj);
   setTimeout(() => {
      sumLock.run(() => calcActualPowerflow(timeDiff));
   }, useLastUpdate ? 200 : 500);
   if (debug > 2) log(`Powerflow updated`, 'info');
});
/**
 * Daily 23:55 job: archive estimated energies and reset daily estimates.
 * - For each sumValues.energy.*Estimated: copy today → *_yesterday, then reset today to 0
 *   (production, consumption, grid, storage, feedIn, purchased, selfConsumption,
 *    gridConsumption, gridCharge, storageConsumption, storageCharge, autarkyEnergyEstimated).
 *
 * @async
 * @fires schedule 55 23 * * *
 * @description Runs daily at 23:55; reads with existsState/getState, upserts with ensureStateAsync.
 * @dependsOn existsState, getState, ensureStateAsync
 * @globals dst_summary, debug
 */
schedule('55 23 * * *', async function () {
   await sumLock.run(async () => {
   if (debug > 1)
      log(
         '23:55 reached - store yesterday estimated energies and reset the estimated energies',
         'info'
      );
   let yesterdayTotalEnergy = 0;
   if (existsState(dst_summary + 'sumValues.energy.productionEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.productionEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.productionEnergyEstimated_yesterday', yesterdayTotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'PV Production Energy in Wh based on time difference for yesterday',
   });
   await ensureStateAsync(dst_summary + 'sumValues.energy.productionEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'PV Production Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.consumptionEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.consumptionEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.consumptionEnergyEstimated_yesterday', yesterdayTotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Consumption Energy in Wh based on time difference for yesterday',
   });
   await ensureStateAsync(dst_summary + 'sumValues.energy.consumptionEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Consumption Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.gridEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.gridEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.gridEnergyEstimated_yesterday', yesterdayTotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Grid Energy in Wh based on time difference for yesterday',
   });
   await ensureStateAsync(dst_summary + 'sumValues.energy.gridEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Grid Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.storageEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.storageEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.storageEnergyEstimated_yesterday', yesterdayTotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Storage Energy in Wh based on time difference for yesterday',
   });
   await ensureStateAsync(dst_summary + 'sumValues.energy.storageEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Storage Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.feedInEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.feedInEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.feedInEnergyEstimated_yesterday', yesterdayTotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Feed In Energy in Wh based on time difference for yesterday',
   });
   await ensureStateAsync(dst_summary + 'sumValues.energy.feedInEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Feed In Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.purchasedEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.purchasedEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.purchasedEnergyEstimated_yesterday', yesterdayTotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Purchased Energy in Wh based on time difference for yesterday',
   });
   await ensureStateAsync(dst_summary + 'sumValues.energy.purchasedEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Purchased Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.selfConsumptionEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.selfConsumptionEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.selfConsumptionEnergyEstimated_yesterday',
      yesterdayTotalEnergy,
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Self Consumption Energy in Wh based on time difference for yesterday',
      }
   );
   await ensureStateAsync(dst_summary + 'sumValues.energy.selfConsumptionEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Self Consumption Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.gridConsumptionEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.gridConsumptionEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.gridConsumptionEnergyEstimated_yesterday',
      yesterdayTotalEnergy,
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Grid Consumption Energy in Wh based on time difference for yesterday',
      }
   );
   await ensureStateAsync(dst_summary + 'sumValues.energy.gridConsumptionEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Grid Consumption Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.gridChargeEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.gridChargeEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.gridChargeEnergyEstimated_yesterday', yesterdayTotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Grid Charge Energy in Wh based on time difference for yesterday',
   });
   await ensureStateAsync(dst_summary + 'sumValues.energy.gridChargeEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Grid Charge Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.storageConsumptionEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.storageConsumptionEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.storageConsumptionEnergyEstimated_yesterday',
      yesterdayTotalEnergy,
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Storage Consumption Energy in Wh based on time difference for yesterday',
      }
   );
   await ensureStateAsync(dst_summary + 'sumValues.energy.storageConsumptionEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Storage Consumption Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.storageChargeEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.storageChargeEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(
      dst_summary + 'sumValues.energy.storageChargeEnergyEstimated_yesterday',
      yesterdayTotalEnergy,
      {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Storage Charge Energy in Wh based on time difference for yesterday',
      }
   );
   await ensureStateAsync(dst_summary + 'sumValues.energy.storageChargeEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Storage Charge Energy in Wh based on time difference',
   });
   if (existsState(dst_summary + 'sumValues.energy.solarChargeEnergyEstimated')) {
      yesterdayTotalEnergy = getState(dst_summary + 'sumValues.energy.solarChargeEnergyEstimated').val;
   } else {
      yesterdayTotalEnergy = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.solarChargeEnergyEstimated_yesterday', yesterdayTotalEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Solar Charge Energy in Wh based on time difference for yesterday',
   });
   await ensureStateAsync(dst_summary + 'sumValues.energy.solarChargeEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Solar Charge Energy in Wh based on time difference',
   });
   let yesterdayAutarky = 0;
   if (existsState(dst_summary + 'sumValues.energy.autarkyEnergyEstimated')) {
      yesterdayAutarky = getState(dst_summary + 'sumValues.energy.autarkyEnergyEstimated').val;
   } else {
      yesterdayAutarky = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.autarkyEnergyEstimated_yesterday', yesterdayAutarky, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: '%',
      desc: 'Autarky in % based on estimated energy values for yesterday',
   });
   await ensureStateAsync(dst_summary + 'sumValues.energy.autarkyEnergyEstimated', 0, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: '%',
      desc: 'Autarky in % based on estimated energy values',
   });
   });
});

//---------------------------------------------------------------------------------------------------
// Copy yearly data: current year -> previous year
//---------------------------------------------------------------------------------------------------
/**
 * Copies current year's monthly and yearly production energy into the "lastYear" namespace
 * and optionally resets the current-year values.
 * - Months 01..12:
 *   sumValues.energy.month.ProductionEnergy_month_MM
 *   → sumValues.energy.lastYear.month.ProductionEnergy_month_MM_lastYear
 * - Year total:
 *   sumValues.energy.year.ProductionEnergy_year
 *   → sumValues.energy.year.ProductionEnergy_lastyear
 *
 * @async
 * @function CopyEnergyToLastYear
 * @param {boolean} [deleteAfterCopy=false] When true, sets the current-year month/year sources to 0 after copying.
 * @dependsOn existsState, getState, ensureStateAsync
 * @globals dst_summary
 * @returns {Promise<void>}
 */
async function CopyEnergyToLastYear(deleteAfterCopy = false) {
   //copy monthly data
   let month = 0;
   for (month = 1; month <= 12; month++) {
      let storedMonthEnergy = 0;
      if (
         existsState(dst_summary + 'sumValues.energy.month.ProductionEnergy_month_' + month.toString().padStart(2, '0'))
      ) {
         storedMonthEnergy = getState(
            dst_summary + 'sumValues.energy.month.ProductionEnergy_month_' + month.toString().padStart(2, '0')
         ).val;
      } else {
         storedMonthEnergy = 0;
      }
      await ensureStateAsync(
         dst_summary +
            'sumValues.energy.lastYear.month.ProductionEnergy_month_' +
            month.toString().padStart(2, '0') +
            '_lastYear',
         storedMonthEnergy,
         {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'Wh',
            desc: 'Maximum production energy for month ' + month + ' last year',
         }
      );
      if (deleteAfterCopy) {
         await ensureStateAsync(
            dst_summary +
               'sumValues.energy.month.ProductionEnergy_month_' +
               month.toString().padStart(2, '0'),
            0,
            {
               read: true,
               write: false,
               type: 'number',
               role: 'value',
               def: 0,
               unit: 'Wh',
               desc: 'Max. total production energy in Wh for month ' + month.toString().padStart(2, '0'),
            }
         );
      }
   }
   //copy yearly data
   let storedYearEnergy = 0;
   if (existsState(dst_summary + 'sumValues.energy.year.ProductionEnergy_year')) {
      storedYearEnergy = getState(dst_summary + 'sumValues.energy.year.ProductionEnergy_year').val;
   } else {
      storedYearEnergy = 0;
   }
   await ensureStateAsync(dst_summary + 'sumValues.energy.year.ProductionEnergy_lastyear', storedYearEnergy, {
      read: true,
      write: false,
      type: 'number',
      role: 'value',
      def: 0,
      unit: 'Wh',
      desc: 'Max. total production energy in Wh for last year',
   });
   if (deleteAfterCopy) {
      await ensureStateAsync(dst_summary + 'sumValues.energy.year.ProductionEnergy_year', 0, {
         read: true,
         write: false,
         type: 'number',
         role: 'value',
         def: 0,
         unit: 'Wh',
         desc: 'Max. total production energy in Wh for year',
      });
   }
}
/**
 * Yearly 01-01 00:00 job: copy current-year energy to lastYear and reset current year.
 * - Copies monthly (01..12) and yearly totals to lastYear namespace.
 * - Resets current-year values after copy.
 *
 * @async
 * @fires schedule 0 0 1 1 *
 * @requires CopyEnergyToLastYear
 */
schedule('0 0 1 1 *', async function () {
   await sumLock.run(async () => {
   if (debug > 1) log('New Year reached - copy yearly energy data to last year', 'info');
   await CopyEnergyToLastYear(true);
   });
});

//---------------------------------------------------------------------------------------------------
// history values for powerflow
//---------------------------------------------------------------------------------------------------
/**
 * Accumulates interval energy history for a powerflow datapoint and stores 15‑minute and 1‑hour totals.
 *
 * Logic:
 * - Validates input (datapoint required).
 * - Derives elapsed hours from timeDiff (ms → h).
 * - Reads current instantaneous power value from dst_summary + 'powerflow.<datapoint>'.
 * - Reads existing accumulated Wh values from histValues.<datapoint>_{15min|1h}.
 * - Adds (power * elapsedHours) to each accumulator, rounds to 0.1 Wh, and writes back.
 *
 * Behavior:
 * - Skips silently if source powerflow state is absent.
 * - Creates target history states if missing via ensureStateAsync.
 * - Falls back to empty tag if none provided.
 *
 * @async
 * @function createHistoryDatapoint
 * @param {string} datapoint Name of the powerflow field (e.g. 'consumptionPower', 'productionPower').
 * @param {string} tag Human readable label prefix for state description (optional, default '').
 * @param {number} timeDiff Elapsed time in milliseconds between samples (used to integrate power to energy).
 * @returns {Promise<void>} Resolves after history states are updated or exits early on invalid input.
 *
 * @example
 * // Integrate 5 seconds (5000 ms) for productionPower
 * await createHistoryDatapoint('productionPower', 'Production energy in interval', 5000);
 *
 * @remarks
 * - Uses globals: dst_summary, debug.
 * - Units stored: Wh (estimated).
 * - Rounding: Math.round(x * 10) / 10 → 0.1 Wh resolution.
 */
async function createHistoryDatapoint(datapoint, datapointTarget, tag, timeDiff) {
   // time difference in hours between current and last measurement
   let timeDiffHours = timeDiff / 3600000; // convert timeDiff from milliseconds to hours
   if (debug > 2) log(`timeDiff: ${timeDiff}`, 'info');
   if (datapoint == null || datapoint === undefined || datapoint === '') {
      log('No datapoint provided for history creation', 'warn');
      return;
   }
   if (tag == null || tag === undefined || tag === '') {
      tag = '';
   }
   let historyData = 0;
   let historyData_15min = 0;
   let historyData_1hour = 0;
   // create history for powerflow values
   if (existsState(dst_summary + 'powerflow.' + datapoint)) {
      historyData = getState(dst_summary + 'powerflow.' + datapoint).val;
      if (debug > 2) log('Current ' + datapoint + ' value: ' + historyData, 'info');
      if (existsState(dst_summary + 'histValues.' + datapointTarget + '_15min')) {
         historyData_15min = getState(dst_summary + 'histValues.' + datapointTarget + '_15min').val;
      } else {
         historyData_15min = 0;
      }
      if (existsState(dst_summary + 'histValues.' + datapointTarget + '_1h')) {
         historyData_1hour = getState(dst_summary + 'histValues.' + datapointTarget + '_1h').val;
      } else {
         historyData_1hour = 0;
      }
      historyData_15min = historyData_15min + historyData * timeDiffHours;
      historyData_1hour = historyData_1hour + historyData * timeDiffHours;
      if (debug > 1)
         log(
            'Updated ' +
               datapointTarget +
               ' historyData_15min: ' +
               historyData_15min +
               ', historyData_1hour: ' +
               historyData_1hour,
            'info'
         );
      await ensureStateAsync(
         dst_summary + 'histValues.' + datapointTarget + '_15min',
         round3(historyData_15min),
         {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'Wh',
            desc: tag + ' 15 minutes',
         }
      );
      await ensureStateAsync(
         dst_summary + 'histValues.' + datapointTarget + '_1h',
         round3(historyData_1hour),
         {
            read: true,
            write: false,
            type: 'number',
            role: 'value',
            def: 0,
            unit: 'Wh',
            desc: tag + ' 1 hour',
         }
      );
   }
}
/**
 * Aggregates interval energy history for all powerflow datapoints.
 * Delegates to createHistoryDatapoint with labels for: consumption, feed-in, grid (charge/consumption/total),
 * production, purchased, self-consumption, storage (total/charge/discharge).
 *
 * @async
 * @function createPowerflowHistory
 * @param {number} timeDiff Elapsed time in milliseconds since previous sample.
 * @returns {Promise<void>}
 * @dependsOn createHistoryDatapoint
 */
async function createPowerflowHistory(timeDiff) {
   await createHistoryDatapoint('consumptionPower', 'consumptionEnergy', 'Consumption energy in interval', timeDiff);
   await createHistoryDatapoint('feedInPower', 'feedInEnergy', 'FeedIn energy in interval', timeDiff);
   await createHistoryDatapoint('gridChargePower', 'gridChargeEnergy', 'Grid charge energy in interval', timeDiff);
   await createHistoryDatapoint(
      'gridConsumptionPower',
      'gridConsumptionEnergy',
      'Grid consumption energy in interval',
      timeDiff
   );
   await createHistoryDatapoint('gridPower', 'gridEnergy', 'Grid energy in interval', timeDiff);
   await createHistoryDatapoint('productionPower', 'productionEnergy', 'Production energy in interval', timeDiff);
   await createHistoryDatapoint('purchasedPower', 'purchasedEnergy', 'Purchased energy in interval', timeDiff);
   await createHistoryDatapoint(
      'selfConsumptionPower',
      'selfConsumptionEnergy',
      'Self consumption energy in interval',
      timeDiff
   );
   await createHistoryDatapoint('storagePower', 'storageEnergy', 'Storage energy in interval', timeDiff);
   await createHistoryDatapoint(
      'storageChargePower',
      'storageChargeEnergy',
      'Storage charge energy in interval',
      timeDiff
   );
   await createHistoryDatapoint('solarChargePower', 'solarChargeEnergy', 'Solar charge energy in interval', timeDiff);
   await createHistoryDatapoint(
      'storageConsumptionPower',
      'storageConsumptionEnergy',
      'Storage consumption energy in interval',
      timeDiff
   );
}
/**
 * Event handler updating powerflow interval history when consumption power changes.
 * - Subscribes to summary powerflow.consumptionPower.
 * - Computes elapsed time (ms) from new vs. old state timestamps.
 * - Delays 500 ms to allow related powerflow states to settle.
 * - Calls createPowerflowHistory(timeDiff) to integrate all datapoints.
 * - Logs progress when debug > 2.
 *
 * @listens {ioBroker.StateChange}
 * @callback onConsumptionPowerChange
 * @param {object} obj State change payload.
 * @param {ioBroker.State} obj.state New state (uses ts for timestamp).
 * @param {ioBroker.State} [obj.oldState] Previous state (uses ts for timestamp).
 * @requires createPowerflowHistory
 */
on({ id: dst_summary + 'powerflow.consumptionPower', change: 'any' }, function (obj) {
   //timeout 500ms to ensure all values are updated
   let timeDiff = intervalMs(obj);
   setTimeout(() => {
      sumLock.run(() => createPowerflowHistory(timeDiff));
   }, 500);
   if (debug > 2) log(`Powerflow histValues updated`, 'info');
});
/**
 * Quarterly (every 00/15/30/45 min) reset of 15‑minute powerflow history accumulators.
 * - Iterates predefined powerflow datapoints and zeroes histValues.<datapoint>_15min if it exists.
 *
 * @async
 * @fires schedule 0,15,30,45 * * * *
 * @returns {Promise<void>}
 * @dependsOn existsState, ensureStateAsync
 * @globals dst_summary, debug
 */
schedule('0,15,30,45 * * * *', async function () {
   await sumLock.run(async () => {
   if (debug > 1) log('Reset 15 minutes history datapoints for powerflow', 'info');
   let datapoint = '';
   let datapoints = [
      'consumptionEnergy',
      'feedInEnergy',
      'gridChargeEnergy',
      'gridConsumptionEnergy',
      'gridEnergy',
      'productionEnergy',
      'purchasedEnergy',
      'selfConsumptionEnergy',
      'storageEnergy',
      'storageChargeEnergy',
      'storageConsumptionEnergy',
      'solarChargeEnergy',
   ];
   for (let i = 0; i < datapoints.length; i++) {
      datapoint = datapoints[i];
      if (existsState(dst_summary + 'histValues.' + datapoint + '_15min')) {
         await ensureStateAsync(dst_summary + 'histValues.' + datapoint + '_15min', 0, {});
      }
   }
   });
});
/**
 * Hourly (minute 00) reset of 1‑hour powerflow history accumulators.
 * - For each predefined powerflow datapoint: if histValues.<datapoint>_1h exists, set it to 0.
 *
 * @async
 * @fires schedule 0 * * * *
 * @returns {Promise<void>}
 * @dependsOn existsState, ensureStateAsync
 * @globals dst_summary, debug
 */
schedule('0 * * * *', async function () {
   await sumLock.run(async () => {
   if (debug > 1) log('Reset 1 hour history datapoints for powerflow', 'info');
   let datapoint = '';
   let datapoints = [
      'consumptionEnergy',
      'feedInEnergy',
      'gridChargeEnergy',
      'gridConsumptionEnergy',
      'gridEnergy',
      'productionEnergy',
      'purchasedEnergy',
      'selfConsumptionEnergy',
      'storageEnergy',
      'storageChargeEnergy',
      'storageConsumptionEnergy',
      'solarChargeEnergy',
   ];
   for (let i = 0; i < datapoints.length; i++) {
      datapoint = datapoints[i];
      if (existsState(dst_summary + 'histValues.' + datapoint + '_1h')) {
         await ensureStateAsync(dst_summary + 'histValues.' + datapoint + '_1h', 0, {});
      }
   }
   });
});
/**
 * Every 5 minutes: search the devices again (new inverters, batteries, gateways need no script restart; the summary also
 * refreshes if the event triggers of the devices did not exist at the script start).
 */
schedule('*/5 * * * *', async function () {
   // no new livedata (gateway or local script stopped): the grid charging indicator must not stay true
   await sumLock.run(async () => {
      if (gridChargingActive && !metersFresh()) {
         gridChargingActive = false;
         gridChargingHits = 0;
         log('No current livedata - powerflow.gridCharging set to false', 'warn');
         await writeGridCharging(false);
      }
   });
   await inverterSummary();
   await batterySummary();
   await gatewaySummary();
});
