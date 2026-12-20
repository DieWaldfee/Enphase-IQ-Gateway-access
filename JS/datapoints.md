# Documentation of datapoints

Standard datapoint and basic path is `0_userdata.0.enphase.`

&nbsp;&nbsp;&nbsp;&nbsp; <img width="120" height="135" alt="grafik" src="https://github.com/user-attachments/assets/b9f7ee03-9f1c-4a66-bda0-8c3478a2b073" />

- datapoint `local`: all datapoint of enphase_local.js
- datapoint `cloud`: all datapoints of enphase_cloud.js
- datapoint `config`: configuration datapoints of enphase_local.js, enphase_cloud.js and enphase_summary.js (more details in [Readme.md](https://github.com/DieWaldfee/Enphase-IQ-Gateway-access/blob/developement/JS/README.md))
- datapoint `status`: health of the polling of enphase_local.js (`status.local.*`: gateway offline, token missing, certificate changed, errors, duration of the cycles, setState rate, `lastUpdate.livedata` = time of the last livedata reading in ms, trigger of enphase_summary.js)
- datapoints `summary`: all datapoints calculated from the database of enphase_local.js in `local` and enphase_cloud.js in `cloud`.


## Overview

```
0_userdata.0.enphase.
├── config.local.credentials.*       user name, password, serial number, gateway IP (a fixed IPv4 address, no host name)  (you fill this)
├── config.local.polling.*           polling intervals of enphase_local.js (seconds)
├── config.local.config.debug_level  log level of enphase_local.js (0-3)
├── config.local.config.tls_fingerprint  SHA-256 fingerprint of the gateway certificate (stored at the first contact, clear it to accept a new certificate)
├── config.cloud.credentials.*       Client_ID, Client_Secret, Api_Key, tokens
├── config.cloud.config.*            Port, server_URI, devices_interval_hours, debug_level, api_monthly_limit
├── config.summary.minSoC            minimum state of charge for the battery calculation  (enphase_summary.js)
├── local.*                          data of the local gateway                             (enphase_local.js)
├── status.local.*                   health of the local polling                           (enphase_local.js)
├── cloud.*                          data of the Enphase cloud                             (enphase_cloud.js)
└── summary.*                        combined data                                         (enphase_summary.js)
```

## Datapoints in enphase_local.js and enphase_cloud.js

The datapoints below `local`, `status` and `cloud` are created from the answers of the gateway or the cloud; the names follow the
answer. Datapoints are never deleted: a value that is missing in a later answer keeps its old value, and the timestamp of the
datapoint shows that it is not updated any more. For every value that looks like a unix timestamp an additional datapoint
`<name>_str` with a readable date is created. They are described in
[Readme.md](https://github.com/DieWaldfee/Enphase-IQ-Gateway-access/blob/developement/JS/README.md) (what is queried, what the data contain, status
datapoints, configuration datapoints).

### Datapoint config.summary.minSoC

- datapoint `config.summary.minSoC`: [%] lowest state of charge of your batteries that is used to calculate `battery.timeToFullDischarge_*`.
  The script creates it with 30 % and lowers it by itself when it sees a lower SoC while the batteries are discharging (LED status 13).
  You can also set it manually.

## Datapoint in enphase_summary.js

&nbsp;&nbsp;&nbsp;&nbsp; <img width="875" height="225" alt="grafik" src="https://github.com/user-attachments/assets/d2132ab1-f6d4-493f-a15a-1e15793bb538" />

- datapoint folder `battery`: summary data of installed batteries, if available
- datapoint folder `gateway`: summary data of gateway information
- datapoint folder `grid`: summary data of grid information (calculation from mW to W)
- datapoint folder `inverters`: list of inverters and for each inverter the status and production; `<serial>.stale` = true if the local data of the inverter were not updated for more than 1 hour (production is then 0)
- datapoint folder `load`: summary data of load information (calculation from mW to W)
- datapoint folder `maxValues`: max. production values for each inverter an in total of the system. maxPower and maxPower_yesterday in [W]
- datapoint folder `powerflow`: actual values of the power distribution in the system in [W]
- datapoint folder `pv`: summary data of pv production information (calculation from mW to W)
- datapoint folder `storage`: summary data of storage/battery informations (calculation from mW to W) in available 
- datapoint folder `sumValues`: summary energy values. production an consumption from gateway meters and selfcalculated from `powerflow`-values and the timestamp (from actual enphase_local.js interval)
- datapoint `SoC`: [%] total SoC of all batteries in your system - if battery stack if available (`local.livedata.meters.soc`)
- datapoint `lifedataState`: [true/false] status of the livedata stream (sc_stream) converted to boolean (true = livedata is running, false = livedata is stopped)
- datapoint `lastUpdate`: [ms] unix time of the last power update of the summary

### Datapoint .battery

The battery datapoint are only present, if you have enphase batteries in your system.

For each battery in your system:
- datapoint folder `1234567` (serial number of the battery): contains a summary of your single battery. If you have more than one battery you will see for every single battery such a folder.
- datapoint `1234567.active`: [true/false] status of your battery
- datapoint `1234567.capacity`: [Wh] capacity of your single battery
- datapoint `1234567.id`: [1] enphase-ID of your battery (from the cloud data)
- datapoint `1234567.led_status`: [1] internal colour code of the system. indicates the operation state of your battery as eg. charging and discharging
- datapoint `1234567.percentFull`: [%] actual SoC of your single battery (SoC = state of charge)
- datapoint `1234567.serialNumber`: [1] your serial number of the battery
- datapoint `1234567.status`: [true/false] battery operating status: true = normal operation, false = error
- datapoint `1234567.statusText`: [string] battery operation status as a string
- datapoint `1234567.systemID`: [1] enphase-ID of the system the battery is connected to
- datapoint `1234567.temperature`: [°C] battery temperature inside
- datapoint `1234567.stale`: [true/false] true = the local data of this battery were not updated for more than 1 hour; such a battery is not part of `total_capacity_Wh`

Now additional folders may follow in the same configuration. the picture below contains tree batteries in on system.

total summary of all batteries in your system:
- datapoint `battery_list`: [json] list of all battery serial numbers in your system (JSON array) to be able to iterate over all batteries
- datapoint `timeToFullCharge_at`: [time] calculated time on the clock, when the batteries are fully charged with the actual power (N/A if not charging)
- datapoint `timeToFullCharge_h`: [h] calculated time in hours, when the batteries are fully charged with the actual power
- datapoint `timeToFullCharge_h_min`: [h:min] calculated time in hours and minutes, when the batteries are fully charged with the actual power
- datapoint `timeToFullCharge_min`: [min] calculated time in minutes, when the batteries are fully charged with the actual power
- datapoint `timeToFullCharge_ts`: [timestamp] calculated time on the clock as timestamp, when the batteries are fully charged with the actual power (0 if not charging)
- datapoint `timeToFullDischarge_at`: [time] calculated time on the clock, when the batteries are fully discharged with the actual power (N/A if not discharging)
- datapoint `timeToFullDischarge_h`: [h] calculated time in hours, when the batteries are fully discharged with the actual power
- datapoint `timeToFullDischarge_h_min`: [h:min] calculated time in hours and minutes, when the batteries are fully discharged with the actual power
- datapoint `timeToFullDischarge_min`: [min] calculated time in minutes, when the batteries are fully discharged with the actual power
- datapoint `timeToFullDischarge_ts`: [timestamp] calculated time on the clock as timestamp, when the batteries are fully discharged with the actual power (0 if not discharging)
- datapoint `total_capacity_Wh`: [Wh] summary of the battery capacities in your system

&nbsp;&nbsp;&nbsp;&nbsp; <img width="865" height="520" alt="grafik" src="https://github.com/user-attachments/assets/c6ca790c-1d1f-4968-b29e-99200672454a" />

### Datapoint .gateway

- datapoint folder `2345678` (serial number of the gateway): contains a summary of your gateway. If you have more than one gateway you will see for every single gateway such a folder. Normally you have only one gateway.
- datapoint `2345678.active`: [true/false] status of your gateway
- datapoint `2345678.id`: [1] enphase-ID of your gateway (from the cloud data)
- datapoint `2345678.serialNumber`: [1] your serial number of the gateway
- datapoint `2345678.status`: [true/false] gateway operating status: true = normal operation, false = error
- datapoint `2345678.statusText`: [string] gateway operation status as a string
- datapoint `2345678.systemID`: [1] enphase-ID of the system the gateway is connected to

&nbsp;&nbsp;&nbsp;&nbsp; <img width="915" height="120" alt="grafik" src="https://github.com/user-attachments/assets/26fb4528-42c4-48cd-a5d2-102f18bd46c5" />

### Datapoint .grid

`.grid` represents the consumption or feedIn from / into the grid your are connected to.

- datapoint folder `L1`: contains power values for the first phase of the grid your are connected to.
- datapoint `L1.activePower_L1`: [W] active power flowing from/to the grid over first phase. (+ = consumption, - = feedIn)
- datapoint `L1.apparentPower_L1`: [VA] apparent power flowing from/to the grid over first phase. (+ = consumption, - = feedIn)
- datapoint `L1.reactivePower_L1`: [VAR] reactive power flowing from/to the grid over first phase. (+ = consumption, - = feedIn)
- datapoint folder `L2`: contains power values for the second phase of the grid your are connected to.
- datapoint `L2.activePower_L2`: [W] active power flowing from/to the grid over second phase. (+ = consumption, - = feedIn)
- datapoint `L2.apparentPower_L2`: [VA] apparent power flowing from/to the grid over second phase. (+ = consumption, - = feedIn)
- datapoint `L2.reactivePower_L2`: [VAR] reactive power flowing from/to the grid over second phase. (+ = consumption, - = feedIn)
- datapoint folder `L3`: contains power values for the third phase of the grid your are connected to.
- datapoint `L3.activePower_L3`: [W] active power flowing from/to the grid over third phase. (+ = consumption, - = feedIn)
- datapoint `L3.apparentPower_L3`: [VA] apparent power flowing from/to the grid over third phase. (+ = consumption, - = feedIn)
- datapoint `L3.reactivePower_L3`: [VAR] reactive power flowing from/to the grid over third phase. (+ = consumption, - = feedIn)
- datapoint folder `total`: contains power values for the all phases in total of the grid your are connected to.
- datapoint `total.activePower_total`: [W] active power flowing from/to the grid over all phases. (+ = consumption, - = feedIn)
- datapoint `total.apparentPower_total`: [VA] apparent power flowing from/to the grid over all phases. (+ = consumption, - = feedIn)
- datapoint `total.reactivePower_total`: [VAR] reactive power flowing from/to the grid over all phases. (+ = consumption, - = feedIn)

&nbsp;&nbsp;&nbsp;&nbsp; <img width="870" height="328" alt="grafik" src="https://github.com/user-attachments/assets/d22e290f-0666-459b-bb8b-cf4d98f84e11" />

### Datapoint .histValues

The values in `.histValues` are direct orientated to the values of powerflow exept the autarky. All values are described in detail in the chapter "Datapoint .powerflow" - please check there, if you have questions. Calculated is the energy resulting from actual measured power and the time interval these data are refreshed. (`actual Power * time interval between last value and actual value`)

In these history values you find the summary interval of the energy in the interval of 15 minutes and 1 hour to use these values for e.g. an history chart in vis. Every 15 minutes the datapoint will be set to 0Wh. Every hour the hourly datapoints will also set 0 Wh. To get the intervals in accordance to the clock this is done every 0, 15, 30, 45 minutes in an hour with an schedule. The result of this datapoints is the 15 minutes energy and 1 hour energy slice of your energy flow.
Note that the positive and negative values can occur in the interval. Maybe the result turns negativ and the come back to 0 Wh in e.g. an hour interval. You can see this perhaps on the batteries in winter. 

- datapoint `consumptionEnergy_15min`: [Wh] actual consumption energy 15 minutes interval
- datapoint `consumptionEnergy_1h`: [Wh] actual consumption energy 1 hour interval
- datapoint `feedInEnergy_15min`: [Wh] actual energy feed (sold) into grid 15 minutes interval
- datapoint `feedInEnergy_1h`: [Wh] actual energy feed (sold) into grid 1 hour interval
- datapoint `gridChargeEnergy_15min`: [Wh] actual energy from grid to charge your batteries 15 minutes interval
- datapoint `gridChargeEnergy_1h`: [Wh] actual energy from grid to charge your batteries 1 hour interval
- datapoint `gridConsumptionEnergy_15min`: [Wh] actual energy consumption from grid 15 minutes interval
- datapoint `gridConsumptionEnergy_1h`: [Wh] actual energy consumption from grid 1 hour interval
- datapoint `gridEnergy_15min`: [Wh] actual grid energy 15 minutes interval
- datapoint `gridEnergy_1h`: [Wh] actual grid energy 1 hour interval
- datapoint `productionEnergy_15min`: [Wh] actual production energy 15 minutes interval
- datapoint `productionEnergy_1h`: [Wh] actual production energy 1 hour interval
- datapoint `purchasedEnergy_15min`: [Wh] actual energy consumption from grid you pay for 15 minutes interval
- datapoint `purchasedEnergy_1h`: [Wh] actual energy consumption from grid you pay for 1 hour interval
- datapoint `selfConsumptionEnergy_15min`: [Wh] actual production energy you use yourself 15 minutes interval
- datapoint `selfConsumptionEnergy_1h`: [Wh] actual production energy you use yourself 1 hour interval
- datapoint `solarChargeEnergy_15min`: [Wh] actual energy from your PV system to charge your enphase batteries 15 minutes interval
- datapoint `solarChargeEnergy_1h`: [Wh] actual energy from your PV system to charge your enphase batteries 1 hour interval
- datapoint `storageChargeEnergy_15min`: [Wh] actual charging energy to charge your enphase battery 15 minutes interval
- datapoint `storageChargeEnergy_1h`: [Wh] actual charging energy to charge your enphase battery 1 hour interval
- datapoint `storageConsumptionEnergy_15min`: [Wh] actual consumption energy from your enphase batteries 15 minutes interval
- datapoint `storageConsumptionEnergy_1h`: [Wh] actual consumption energy from your enphase batteries 1 hour interval
- datapoint `storageEnergy_15min`: [Wh] actual storage energy (batteries) 15 minutes interval
- datapoint `storageEnergy_1h`: [Wh] actual storage energy (batteries) 1 hour interval

&nbsp;&nbsp;&nbsp;&nbsp; <img width="860" height="445" alt="grafik" src="https://github.com/user-attachments/assets/731e68d3-27a0-4b94-b848-3d14ef04fc07" />


### Datapoint .inverters

Each inverter has its own folder named by its serial number. In total you get the list of all your inverters to iterate over them, if needed.

For each inverter in your system:
- datapoint folder `3456789` (serial number of the inverter): contains a summary of your inverter.
- datapoint `3456789.active`: [true/false] status of your inverter
- datapoint `3456789.id`: [1] enphase-ID of your inverter (from the cloud data)
- datapoint `3456789.production`: [W] actual production of your single inverter
- datapoint `3456789.serialNumber`: [1] your serial number of the inverter
- datapoint `3456789.status`: [true/false] inverter operating status: true = normal operation, false = error
- datapoint `3456789.statusText`: [string] inverter operation status as a string
- datapoint `3456789.systemID`: [1] enphase-ID of the system the inverter is connected to

For all inverters in your system:
- datapoint `inverter_list`: [json] list of all inverter serial numbers in your system (JSON array) to be able to iterate over all inverters

&nbsp;&nbsp;&nbsp;&nbsp; <img width="800" height="222" alt="grafik" src="https://github.com/user-attachments/assets/4a9d9f29-3707-4b2d-8edd-aba3c9b79028" />
&nbsp;&nbsp;&nbsp;&nbsp; <img width="850" height="75" alt="grafik" src="https://github.com/user-attachments/assets/668e698f-01e2-49ac-bfa0-26470e2231a6" />

### Datapoint .load

`.load` represents the consumption in your home.

- datapoint folder `L1`: contains power values for the first phase of the consumption.
- datapoint `L1.activePower_L1`: [W] active power consumption over first phase.
- datapoint `L1.apparentPower_L1`: [VA] apparent power consumption over first phase. 
- datapoint `L1.reactivePower_L1`: [VAR] reactive power consumption over first phase.
- datapoint folder `L2`: contains power values for the second phase of the consumption.
- datapoint `L2.activePower_L2`: [W] active power consumption over second phase.
- datapoint `L2.apparentPower_L2`: [VA] apparent power consumption over second phase.
- datapoint `L2.reactivePower_L2`: [VAR] reactive power consumption over second phase.
- datapoint folder `L3`: contains power values for the third phase of the consumption.
- datapoint `L3.activePower_L3`: [W] active power consumption over third phase.
- datapoint `L3.apparentPower_L3`: [VA] apparent power consumption over third phase. 
- datapoint `L3.reactivePower_L3`: [VAR] reactive power consumption over third phase. 
- datapoint folder `total`: contains power values for the all phases in total of the consumption.
- datapoint `total.activePower_total`: [W] active power consumption over all phases.
- datapoint `total.apparentPower_total`: [VA] apparent power consumption over all phases.
- datapoint `total.reactivePower_total`: [VAR] reactive power consumption over all phases. 

&nbsp;&nbsp;&nbsp;&nbsp; <img width="890" height="333" alt="grafik" src="https://github.com/user-attachments/assets/cfbf3a2c-8889-49c3-97e8-26e6f5ec5e3e" />

### Datapoint .maxValues

In `.maxValues` is the daily maximum power stored from the actual day an from yesterday. The actual day is checked on every change of the underlying datapoint and updated if needed.
Every inverter has his own folder with the max. power of the day / yesterday. The total power maximum is listed below the inverters folders. Be aware of the power losses between your roof and the meter in your gateway. Therefore the summary of all inverters power is higher than the total power measured in your gateway.

For all power values in `maxValues`:
- datapoint folder `power`: contains the max. power values.
- datapoint folder `power.inverters`: contains the max. power values of the single inverters.

For each inverter in your system:
- datapoint folder `power.inverters.3456789` (serial number of the inverter): contains the max. power values of your inverter.
- datapoint `power.inverters.3456789.maxProductionPower`: [W] max. power value of the actual day (measured in your inverter)
- datapoint `power.inverters.3456789.maxProductionPower_yesterday`: [W] max. power value from yesterday (measured in your inverter)

For your whole system:
- datapoint `power.maxProductionPower`: [W] max. power value of the actual day in total (measured in your gateway)
- datapoint `power.maxProductionPower_yesterday`: [W] max. power value from yesterday (measured in your gateway)

&nbsp;&nbsp;&nbsp;&nbsp; <img width="955" height="212" alt="grafik" src="https://github.com/user-attachments/assets/f098eb07-22be-405d-bc39-2083fb1cf6da" />
&nbsp;&nbsp;&nbsp;&nbsp; <img width="955" height="76" alt="grafik" src="https://github.com/user-attachments/assets/b2622473-ca9f-4428-b3d0-5f8f29f127fe" />

### Datapoint .powerflow

in `.powerflow` the measured power values (measurepoint is the gateway) are split into named partes to visualize what these values means. 
Measures are `load` -> `consumptionPower`, `grid` -> `gridPower` , `pv` -> `productionPower` and `storage` -> `storagePower`. All other values are calculated based on these four values to get visualized what is going on in your pv-system. The values are power values an represents the actual powerflow. To get the whole actual day see `.sumValues`.

**Battery balance (since enphase_summary.js V1.2.1):** the PV power that charges the battery is not self consumption of the house. The self consumption is limited to the consumption, and the energy that comes out of the battery later is counted once, as `storageConsumptionPower`. Example: 4000 W PV, 1000 W consumption, 3000 W into the battery: `selfConsumptionPower` 1000 W, `solarChargePower` 3000 W, autarky 100 %. Before V1.2.1 the self consumption was 4000 W and the autarky 400 %; the values `selfConsumption*` and `autarky*` that were summed up before V1.2.1 on days with battery charging are too high.

While calculation the autarky the consumption from the batteries is taken in account even if you have done gridcharging before. The script does not track which part of the stored energy comes from the sun: without grid charging the autarky is exact, with grid charging it is higher than the PV share (see `gridCharging`, `gridChargePower` and `energy.gridChargeEnergyEstimated`). I suggest, the you get green power from grid so the autarky represents the autarky from fossil energy.

Note also, that the power fractions appear sometimes with the same values - this is correct and you can check the consistency. If you have no grid charging from grid - these values are nearby 0W. If you see values about +-15W or less - this is about the measurement accuracy in your gateway and means you have something about 0W...

- datapoint `autarky`: [%] actual autarky, limited to 100%. <br> if consumptionPower = 0 it is defined as 100% <br> `min(100, ((selfConsumptionPower + storageConsumptionPower) / consumptionPower) * 100)`
- datapoint `consumptionPower`: [W] actual consumption. <br> if consumption < 0W it is defined as 0W <br> data source is `load` from your gateway 
- datapoint `feedInPower`: [W] actual power feed (sold) into grid. <br> if gridPower > 0W it is defined as 0W, else it is the grid power <br> data source is `grid` from your gateway 
- datapoint `gridChargePower`: [W] actual power from grid to charge your batteries. <br> if purchasedPower =< gridConsumptionPower it is defined as 0W <br> `gridChargePower = purchasedPower - gridConsumptionPower`
- datapoint `gridCharging`: [true/false] indicator, that the battery is charged from the grid now (since V1.2.2 also set to false by a job every 5 minutes if no new livedata arrive, e.g. gateway outage). It is an estimate from the power balance (`gridChargePower`), not a value of the gateway. <br> true after two calculations in a row with `storageChargePower > 0` and `gridChargePower >= 50 W`; false again below 20 W (hysteresis), as soon as the battery does not charge or when the livedata are older than `max(5 min, 2.5 x highPollingIntervalSec)`. <br> With PV power at the same time the split is an assumption: the PV supplies the house first, the rest of the purchased power is counted as grid charge.
- datapoint `gridConsumptionPower`: [W] actual power consumption from grid <br> if selfConsumptionPower equal consumptionPower it is defiend as 0W <br> if selfConsumptionPower plus storageConsumptionPower fits your need it is defined also as 0W <br> `gridConsumptionPower = consumptionPower - selfConsumptionPower - storageConsumptionPower`
- datapoint `gridPower`: [W] actual grid power. data source is `grid` from your gateway 
- datapoint `productionPower`: [W] actual production power. data source is `pv` from your gateway  
- datapoint `purchasedPower`: [W] actual power consumption from grid you pay for. <br> if gridPower < 0W it is defined as 0W <br> `purchasedPower = gridPower`
- datapoint `selfConsumptionPower`: [W] actual production power you use yourself. <br> if production power = 0W it is defined as 0W <br> `selfConsumptionPower = min(consumptionPower, max(0, productionPower - feedInPower))`
- datapoint `solarChargePower`: [W] actual power from your PV system to charge your enphase batteries. <br> if storageChargePower <= gridChargePower it is defined as 0W <br> `solarChargePower = storageChargePower - gridChargePower`
- datapoint `storageChargePower`: [W] actual charging power to charge your enphase battery. <br> if storagePower >= 0W it is defined as 0W <br> `storageChargePower = Math.abs(storagePower)`
- datapoint `storageConsumptionPower`: [W] actual consumption power from your enphase batteries. <br> if storagePower < 0W it is defined as 0W <br> `storageConsumptionPower = storagePower`
- datapoint `storagePower`: [W] actual storage power (batteries). data source is `storage` from your gateway 

&nbsp;&nbsp;&nbsp;&nbsp; <img width="750" height="227" alt="grafik" src="https://github.com/user-attachments/assets/cd5f7cb7-6665-4cd9-9ce7-10891902cbc8" />

### Datapoint .pv

`.pv` represents the production from your roof.

- datapoint folder `L1`: contains power values for the first phase of the production.
- datapoint `L1.activePower_L1`: [W] active power production over first phase.
- datapoint `L1.apparentPower_L1`: [VA] apparent power production over first phase. 
- datapoint `L1.reactivePower_L1`: [VAR] reactive power production over first phase.
- datapoint `L1.activePower_L1_mod`: [W] modified active power over first phase: the active power if it is above 10 W, otherwise 0 W (hides the standby consumption of the inverters at night).
- datapoint folder `L2`: contains power values for the second phase of the production.
- datapoint `L2.activePower_L2`: [W] active power production over second phase.
- datapoint `L2.apparentPower_L2`: [VA] apparent power production over second phase.
- datapoint `L2.reactivePower_L2`: [VAR] reactive power production over second phase.
- datapoint `L2.activePower_L2_mod`: [W] modified active power over second phase: the active power if it is above 10 W, otherwise 0 W (hides the standby consumption of the inverters at night).
- datapoint folder `L3`: contains power values for the third phase of the production.
- datapoint `L3.activePower_L3`: [W] active power production over third phase.
- datapoint `L3.apparentPower_L3`: [VA] apparent power production over third phase. 
- datapoint `L3.reactivePower_L3`: [VAR] reactive power production over third phase. 
- datapoint `L3.activePower_L3_mod`: [W] modified active power over third phase: the active power if it is above 10 W, otherwise 0 W (hides the standby consumption of the inverters at night).
- datapoint folder `total`: contains power values for the all phases in total of the production.
- datapoint `total.activePower_total`: [W] active power production over all phases.
- datapoint `total.apparentPower_total`: [VA] apparent power production over all phases.
- datapoint `total.reactivePower_total`: [VAR] reactive power production over all phases. 
- datapoint `total.activePower_total_mod`: [W] modified active power over all phases: the active power if it is above 10 W, otherwise 0 W (hides the standby consumption of the inverters at night).

&nbsp;&nbsp;&nbsp;&nbsp; <img width="775" height="405" alt="grafik" src="https://github.com/user-attachments/assets/e8446c14-7137-4359-92d2-352c5facf404" />

### Datapoint .storage

`.storage` represents the power from an to your batteries if available in your system.

- datapoint folder `L1`: contains power values for the first phase of the batteries.
- datapoint `L1.activePower_L1`: [W] active power batteries over first phase.
- datapoint `L1.apparentPower_L1`: [VA] apparent power batteries over first phase. 
- datapoint `L1.reactivePower_L1`: [VAR] reactive power batteries over first phase.
- datapoint folder `L2`: contains power values for the second phase of the batteries.
- datapoint `L2.activePower_L2`: [W] active power batteries over second phase.
- datapoint `L2.apparentPower_L2`: [VA] apparent power batteries over second phase.
- datapoint `L2.reactivePower_L2`: [VAR] reactive power batteries over second phase.
- datapoint folder `L3`: contains power values for the third phase of the batteries.
- datapoint `L3.activePower_L3`: [W] active power batteries over third phase.
- datapoint `L3.apparentPower_L3`: [VA] apparent power batteries over third phase. 
- datapoint `L3.reactivePower_L3`: [VAR] reactive power batteries over third phase. 
- datapoint folder `total`: contains power values for the all phases in total of the batteries.
- datapoint `total.activePower_total`: [W] active power batteries over all phases.
- datapoint `total.apparentPower_total`: [VA] apparent power batteries over all phases.
- datapoint `total.reactivePower_total`: [VAR] reactive power batteries over all phases. 

&nbsp;&nbsp;&nbsp;&nbsp; <img width="875" height="330" alt="grafik" src="https://github.com/user-attachments/assets/3f9b41cf-de36-4d2d-8c1a-a59780b51000" />

### Datapoint .sumValues

`sumValues` represents a set of energy values from daily over monthly to yearly. 

The daily interval is accumulated over the day from the small values changing in the polling interval. This procedure is an estimation to the real or physical energy summary because the changes in between this interval are ignored. In an environment without high volatility it doesn´t matter, but in high frequency changes the error gets high. Normally you don´t have realy high changing power consumption and production at home, so the error is acceptable.

For the consumption and production the enphase gateway has its own meters that predict the physical correct energy flow in high accuracy. Therefore the estimation is not needed for this components of your enery flows. The daily autarky is calculated form the estimated energies. For the description of the underlaying power calculation please see the details in the chaper "Datapoint `.powerflow`. 

For all summarized energies:
- datapoint folder `energy`: contains all summarized energy values.

For monthly summarized energies (`energy.lastYear.month` contains the monthly values of last year):
- datapoint folder `energy.month`: contains all monthly summarized energy values.
- datapoint `energy.month.ProductionEnergy_month_01`: [Wh] contains summarized production energy in january this year
- datapoint `energy.lastYear.month.ProductionEnergy_month_01_lastYear`: [Wh] contains summarized production energy in january last year
- ...
- datapoint `energy.month.ProductionEnergy_month_12`: [Wh] contains summarized production energy in december this year
- datapoint `energy.lastYear.month.ProductionEnergy_month_12_lastYear`: [Wh] contains summarized production energy in december last year

The datapoints ending with `_lastYear` are written on January 1st at 00:00. If you start the script in may, the first datapoint will be from may.

For yearly summarized energy values:
- datapoint folder `energy.year`: contains yearly summarized energy values.
- datapoint `energy.year.ProductionEnergy_year`: [Wh] contains summarized production energy this year since start of the script.
- datapoint `energy.year.ProductionEnergy_lastyear`: [Wh] contains summarized production energy last year.

The datapoints ending with `_lastYear` are written on January 1st at 00:00; the current monthly and yearly values are set to 0 afterwards.

The daily values are stored as `_yesterday` and reset at 23:55 (not at 00:00): at midnight no solar yield is to be expected, and the shifted time spreads the write operations. Energy between 23:55 and 00:00 counts for the next day. A gap between two updates longer than 5 minutes (script restart, gateway outage) is not added to the estimated energies.

Daily summarized energy values:
- datapoint `energy.ProductionEnergy`: [Wh] production energy of the actual day. (data from meter in gateway; the gateway starts the day at 00:00, the script stores `_yesterday` and sets the value to 0 at 23:55)
- datapoint `energy.ProductionEnergy_yesterday`: [Wh] production energy from yesterday. (data from meter in gateway)
- datapoint `energy.autarkyEnergyEstimated`: [%] autarky calculated from the actual estimates energies this day, limited to 100%. The estimated energies of this chapter and of `.histValues` are stored with a resolution of 0.001 Wh (before V1.2.4: 0.1 Wh)
- datapoint `energy.autarkyEnergyEstimated_yesterday`: [%] autarky calculated from the estimates energies yesterday
- datapoint `energy.consumptionEnergyEstimated`: [Wh] consumption of the actual day (reset at 23:55)
- datapoint `energy.consumptionEnergyEstimated_yesterday`: [Wh]  consumption from yesterday
- datapoint `energy.feedInEnergyEstimated`: [Wh] energy feed (sold) into grid of the actual day (reset at 23:55)
- datapoint `energy.feedInEnergyEstimated_yesterday`: [Wh] energy feed (sold) into grid from yesterday
- datapoint `energy.gridChargeEnergyEstimated`: [Wh] energy from grid to charge your batteries of the actual day (reset at 23:55)
- datapoint `energy.gridChargeEnergyEstimated_yesterday`: [Wh] energy from grid to charge your batteries from yesterday
- datapoint `energy.gridConsumptionEnergyEstimated`: [Wh] energy consumption from grid of the actual day (reset at 23:55)
- datapoint `energy.gridConsumptionEnergyEstimated_yesterday`: [Wh] energy consumption from grid from yesterday
- datapoint `energy.gridEnergyEstimated`: [Wh] grid energy of the actual day (reset at 23:55)
- datapoint `energy.gridEnergyEstimated_yesterday`: [Wh] grid energy from yesterday
- datapoint `energy.productionEnergyEstimated`: [Wh] production energy of the actual day (reset at 23:55) <br> Compare this value with `energy.ProductionEnergy` to get an idea of the error while estimation
- datapoint `energy.productionEnergyEstimated_yesterday`: [Wh] production energy from yesterday
- datapoint `energy.purchasedEnergyEstimated`: [Wh] energy consumption from grid you pay for of the actual day (reset at 23:55)
- datapoint `energy.purchasedEnergyEstimated_yesterday`: [Wh] energy consumption from grid you pay for from yesterday
- datapoint `energy.selfConsumptionEnergyEstimated`: [Wh] production energy you use yourself of the actual day (reset at 23:55)
- datapoint `energy.selfConsumptionEnergyEstimated_yesterday`: [Wh] production energy you use yourself from yesterday
- datapoint `energy.storageChargeEnergyEstimated`: [Wh] charging energy to charge your enphase battery of the actual day (reset at 23:55)
- datapoint `energy.storageChargeEnergyEstimated_yesterday`: [Wh] charging energy to charge your enphase battery from yesterday
- datapoint `energy.storageConsumptionEnergyEstimated`: [Wh] consumption energy from your enphase batteries of the actual day (reset at 23:55)
- datapoint `energy.storageConsumptionEnergyEstimated_yesterday`: [Wh] consumption energy from your enphase batteries from yesterday
- datapoint `energy.storageEnergyEstimated`: [Wh] storage energy (batteries) of the actual day (reset at 23:55)
- datapoint `energy.storageEnergyEstimated_yesterday`: [Wh] storage energy (batteries) from yesterday
- datapoint `energy.solarChargeEnergyEstimated`: [Wh] energy from your PV system to charge your enphase batteries, accumulated from the powerflow value `solarChargePower` (reset daily at 23:55)
- datapoint `energy.solarChargeEnergyEstimated_yesterday`: [Wh] energy from your PV system to charge your enphase batteries from yesterday

&nbsp;&nbsp;&nbsp;&nbsp; <img width="790" height="555" alt="grafik" src="https://github.com/user-attachments/assets/0524f678-0514-4906-9b1a-080627b60624" />
