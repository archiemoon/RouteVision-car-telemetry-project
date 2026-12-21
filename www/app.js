const Preferences = window.Capacitor?.Plugins?.Preferences ?? {
    get: async ({ key }) => ({ value: localStorage.getItem(key) }),
    set: async ({ key, value }) => localStorage.setItem(key, value),
    remove: async ({ key }) => localStorage.removeItem(key),
    clear: async () => localStorage.clear(),
};

async function setStatusBarColor(isDark) {
    const StatusBar = window.Capacitor?.Plugins?.StatusBar;
    if (!StatusBar) return;
    await StatusBar.setBackgroundColor({ color: isDark ? '#212121' : '#F9F8F8' });
    await StatusBar.setStyle({ style: isDark ? 'DARK' : 'LIGHT' });
}

renderHomePage()

const appState = { 
    mode: "idle",
    paused: false
};

////////////////////////
// Initialization
////////////////////////

let liveDrive = null;
let timeInterval = null;

async function init() {
    const savedTheme = (await Preferences.get({ key: 'theme' })).value
    const isDark = savedTheme === "dark";
    if (isDark) document.body.classList.add("dark");
    await setStatusBarColor(isDark);
    updateThemeIcon();

    const savedFuelType = (await Preferences.get({ key: "fuelType" })).value || "E10";
    const fuelIcon = document.getElementById("fuel-icon");
    if (fuelIcon) fuelIcon.style.backgroundImage = savedFuelType === "B7"
        ? "url(images/B7-fuel-label.png)"
        : "url(images/E10-fuel-label.png)";
    
    if (savedFuelType === "B7") {
        // Diesel adjustments
        OBD_AFR = 14.5;
        OBD_FUEL_DENSITY = 840;
    } else {
        // Petrol defaults
        OBD_AFR = 14.1;
        OBD_FUEL_DENSITY = 750;
    }
}

////////////////////////
// Data Tracking Logic
////////////////////////


// -------------------- Tunable constants --------------------
let OBD_AFR = 14.1; // Air-Fuel Ratio (14.7:1 for petrol, ~14.5:1 for diesel)
let OBD_FUEL_DENSITY = 750; // g/L (typical for petrol, ~840 for diesel)

// Calibrate MPG output to your car
const MPG_CALIBRATION = 1;
const DEFAULT_FUEL_PRICE = 135; // pence per litre (used if API price unavailable)


function startDrive() {
    const now = Date.now();

    liveDrive = {
        startTime: now,
        lastSpeedKph: 0,      // still needed: OBD fuel-cut check uses it
        altitudeSamples: [],
        lastGpsTime: null,
        activeSeconds: 0,
        distanceKm: 0,
        fuelUsedLitres: 0,
        obdDisconnects: 0
    };

    lastOBDTime = now;
    startActiveTimer();
}

function startActiveTimer() {
    if (timeInterval) return;

    timeInterval = setInterval(() => {
        if (!liveDrive) return;
        if (appState.paused) return;

        liveDrive.activeSeconds += 1;
    }, 1000);
}

function stopActiveTimer() {
    clearInterval(timeInterval);
    timeInterval = null;
}

function updateDistance(speedKph, deltaSeconds) {
    const kmPerSecond = speedKph / 3600;
    liveDrive.distanceKm += kmPerSecond * deltaSeconds;
}

function getAverageSpeed() {
    if (!liveDrive || liveDrive.activeSeconds === 0) return 0;
    const hours = liveDrive.activeSeconds / 3600;
    return liveDrive.distanceKm / hours; // kph
}

// -------------------- MPG calc --------------------

function calculateMPG(distanceKm, fuelLitres) {
    if (fuelLitres === 0) return 0;

    const miles = distanceKm * 0.621371;
    const gallons = fuelLitres * 0.219969;

    const rawMpg = miles / gallons;
    return rawMpg * MPG_CALIBRATION;
}

// -------------------- Stop + save --------------------

async function stopDrive() {
    stopActiveTimer();
    appState.paused = false;

    const iso = new Date().toISOString().split("T")[0];
    const [y, m, d] = iso.split("-");
    const formattedDate = `${d}/${m}/${y}`;

    const fuelPricePerL = Number((await Preferences.get({ key: 'fuelPrice' })).value) || DEFAULT_FUEL_PRICE;
    const fuelCost = liveDrive.fuelUsedLitres * (fuelPricePerL / 100);

    const driveSummary = {
        date: formattedDate,
        startTime: liveDrive.startTime,
        durationSeconds: Math.floor(liveDrive.activeSeconds),
        distanceMiles: (liveDrive.distanceKm * 0.621371).toFixed(1),
        averageSpeedMPH: (getAverageSpeed() * 0.621371).toFixed(1),
        fuelUsedLitres: liveDrive.fuelUsedLitres.toFixed(3),
        fuelCost: Number.isFinite(fuelCost) ? fuelCost : 0,
        estimatedMPG: calculateMPG(liveDrive.distanceKm, liveDrive.fuelUsedLitres).toFixed(1),
        obdDisconnects: liveDrive.obdDisconnects,
        altitudeSamples: liveDrive.altitudeSamples
    };

    
    const drives = JSON.parse((await Preferences.get({ key: "drives" })).value || "[]");
    drives.push(driveSummary);
    await Preferences.set({ 
        key: 'drives', 
        value: JSON.stringify(drives) 
    });

    liveDrive = null;
}

// ============================================================
// GPS logic
// ============================================================

navigator.geolocation.getCurrentPosition(
    () => console.log("GPS allowed"),
    err => console.error(err),
    { enableHighAccuracy: true }
);

let geoWatchId = null;

function startGPS() {
    if (geoWatchId !== null) return;

    geoWatchId = navigator.geolocation.watchPosition(
        handlePositionUpdate,
        handleGPSError,
        {
            enableHighAccuracy: true,
            maximumAge: 1000,
            timeout: 10000
        }
    );
}

function handleGPSError(error) {
    console.error("GPS error:", error);

    switch (error.code) {
        case error.PERMISSION_DENIED:
            console.error("User denied GPS permission");
            break;
        case error.POSITION_UNAVAILABLE:
            console.error("Position unavailable");
            break;
        case error.TIMEOUT:
            console.error("GPS timeout");
            break;
        default:
            console.error("Unknown GPS error");
    }
}

function stopGPS() {
    if (geoWatchId !== null) {
        navigator.geolocation.clearWatch(geoWatchId);
        geoWatchId = null;
    }
}

function handlePositionUpdate(position) {
    if (!liveDrive) return;
    if (appState.paused) return;

    const speedMps = position.coords.speed;
    // iOS reports -1 when speed is invalid
    if (speedMps === null || speedMps < 0) return;

    const speedKph = speedMps * 3.6;
    liveDrive.lastSpeedKph = speedKph;
    updateSpeedUI(speedMps);

    const alt = position.coords.altitude;
    if (alt !== null && Number.isFinite(alt)) {
        liveDrive.altitudeSamples.push(Math.round(alt));
    }

    const now = position.timestamp;

    if (!liveDrive.lastGpsTime) {
        liveDrive.lastGpsTime = now;
        return;
    }

    const deltaSeconds = (now - liveDrive.lastGpsTime) / 1000;
    liveDrive.lastGpsTime = now;

    // Distance still comes from GPS (fuel comes from OBD)
    if (deltaSeconds > 0 && speedKph >= 2) {
        updateDistance(speedKph, deltaSeconds);
    }
}

// ============================================================
// OBD-II Bluetooth (Veepeak BLE)
// ============================================================

const BLE_SERVICE     = '0000fff0-0000-1000-8000-00805f9b34fb';
const BLE_NOTIFY_CHAR = '0000fff1-0000-1000-8000-00805f9b34fb';
const BLE_WRITE_CHAR  = '0000fff2-0000-1000-8000-00805f9b34fb';

let bleDeviceId = null;
let obdListener = null;
let obdConnected = false;
let responseBuffer = '';
let useDirectFuelRate = false;

function getBLE() {
    return window.Capacitor?.Plugins?.BluetoothLe ?? null;
}

async function connectOBD(silent = false) {
    const BLE = getBLE();
    if (!BLE) {
        console.warn("BLE plugin not available");
        if (!silent) alert("Bluetooth is not available on this device.");
        return;
    }

    try {
        await BLE.initialize();

        const savedId = (await Preferences.get({ key: 'obdDeviceId' })).value;
        let deviceId = null;

        if (savedId) {
            try {
                console.log("Scanning for saved OBD device...");

                // Scan briefly to populate the plugin's device registry
                await new Promise((resolve) => {
                    BLE.requestLEScan(
                        { services: [BLE_SERVICE] },
                        (result) => {
                            if (result.device.deviceId === savedId) {
                                BLE.stopLEScan();
                                resolve();
                            }
                        }
                    );
                    // Stop scan after 3 seconds regardless
                    setTimeout(() => {
                        BLE.stopLEScan();
                        resolve();
                    }, 3000);
                });

                await BLE.connect({ 
                    deviceId: savedId, 
                    timeout: 5000,
                    onDisconnected: handleOBDDisconnect
                });
                await BLE.discoverServices({ deviceId: savedId });
                await delay(500);
                deviceId = savedId;
                console.log("Reconnected to saved device");
            } catch (e) {
                console.warn("Saved device not available, scanning...");
                deviceId = null;
            }
        }

        if (!deviceId) {
            if (silent) {
                console.log("OBD scanner not found");
                return;
            }
            const result = await BLE.requestDevice({ services: [BLE_SERVICE] });
            deviceId = result.deviceId;
            console.log("OBD device found:", result.name, deviceId);
            await BLE.connect({ 
                deviceId,
                onDisconnected: handleOBDDisconnect
            });
            await BLE.discoverServices({ deviceId });
            await delay(500);
            await Preferences.set({ key: 'obdDeviceId', value: deviceId });
        }

        bleDeviceId = deviceId;
        obdConnected = true;

        await delay(300);

        
        await BLE.startNotifications({
            deviceId: bleDeviceId,
            service: BLE_SERVICE,
            characteristic: BLE_NOTIFY_CHAR,
        });

        const listenerKey = `notification|${bleDeviceId}|${BLE_SERVICE}|${BLE_NOTIFY_CHAR}`;
        if (obdListener) await obdListener.remove();
        responseBuffer = '';
        obdListener = await BLE.addListener(listenerKey, (result) => {
        let chunk;
        if (typeof result.value === 'string') {
            const bytes = result.value.match(/.{1,2}/g)?.map(h => parseInt(h, 16)) ?? [];
            chunk = new TextDecoder().decode(new Uint8Array(bytes));
        } else {
            chunk = new TextDecoder().decode(new Uint8Array(Object.values(result.value)));
        }
        responseBuffer += chunk;
        processOBDBuffer();
        });


        console.log("Initialising ELM327...");
        await sendOBDAndWait('ATZ', 3000);
        await sendOBDAndWait('ATE0');
        await sendOBDAndWait('ATL0');
        await sendOBDAndWait('ATS0');
        await sendOBDAndWait('ATH0');
        await sendOBDAndWait('ATSP0');
        console.log("ELM327 init complete");

        // One time calls
        await detectFuelRateSupport();
        referenceTorqueNm = decodeReferenceTorque(await queryPID('63'));
        await updateFuelDisplay();

        updateOBDStatus(true);
        startOBDPolling();

    } catch (err) {
        console.error("OBD connect failed:", err);
        obdConnected = false;
        updateOBDStatus(false);
        if (!silent) {
            alert("Could not connect to OBD scanner: " + err.message);
        }
    }
}

async function detectFuelRateSupport() {
    const response = await queryPID('5E');
    if (response && response.startsWith('415E')) {
        console.log("PID 5E supported — using direct fuel rate");
        useDirectFuelRate = true;
    } else {
        console.log("PID 5E not supported — falling back to MAF");
        useDirectFuelRate = false;
    }
}

async function syncFuelLevel() {
    const response = await queryPID('2F');
    //alert("Raw OBD output: " + response);
    const level = decodeFuelLevel(response);
    if (level === null) {
        console.log("Fuel level sync failed");
        return null;
    }
    console.log("Synced fuel level");
    //alert("Decoded OBD output (%): " + level);
    return level;
}

let manualDisconnect = false;
let reconnecting = false;

function handleOBDDisconnect() {
    obdConnected = false;
    bleDeviceId = null;
    stopOBDPolling();
    updateOBDStatus(false);

    if (manualDisconnect) return; // we asked for this (stop button / OBD button)

    console.warn("OBD disconnected unexpectedly");
    if (liveDrive) {
        liveDrive.obdDisconnects++;
        tryReconnectOBD();
    }
}

async function tryReconnectOBD(attempts = 5) {
    if (reconnecting) return;
    reconnecting = true;
    try {
        for (let i = 0; i < attempts && liveDrive && !obdConnected; i++) {
            await delay(3000);
            if (!liveDrive || obdConnected) break;
            console.log(`OBD reconnect attempt ${i + 1}/${attempts}`);
            await connectOBD(true);
        }
        if (liveDrive && !obdConnected) {
            alert("OBD connection lost - fuel is not being recorded. Reconnect using the OBD button.");
        }
    } finally {
        reconnecting = false;
    }
}

async function disconnectOBD() {
    const BLE = getBLE();
    if (!BLE || !bleDeviceId) return;
    manualDisconnect = true;

    clearInterval(obdPollInterval);
    obdPollInterval = null;
    while (obdPolling) await delay(50);  
    stopOBDPolling();
    await updateFuelDisplay();

    try {
        await BLE.stopNotifications({
            deviceId: bleDeviceId,
            service: BLE_SERVICE,
            characteristic: BLE_NOTIFY_CHAR,
        });
        await BLE.disconnect({ deviceId: bleDeviceId });
    } catch (err) {
        console.warn("OBD disconnect error:", err);
    }

    if (obdListener) {
        await obdListener.remove();
        obdListener = null;
    }

    bleDeviceId = null;
    obdConnected = false;
    updateOBDStatus(false);
    manualDisconnect = false;
    console.log("OBD disconnected");
}

function sendOBD(cmd) {
    const BLE = getBLE();
    if (!BLE || !bleDeviceId) return Promise.resolve();

    const encoded = new TextEncoder().encode(cmd + '\r');
    const hex = Array.from(encoded)
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');

    return BLE.writeWithoutResponse({
        deviceId: bleDeviceId,
        service: BLE_SERVICE,
        characteristic: BLE_WRITE_CHAR,
        value: hex
    }).catch(err => console.warn("OBD write error:", err));
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ---- Response parsing ----

const pendingResolvers = {};
let currentPID = null;
let pendingInitResolve = null;

async function sendOBDAndWait(cmd, timeoutMs = 2000) {
    return new Promise((resolve) => {
        const cleanup = setTimeout(() => resolve(null), timeoutMs);
        pendingInitResolve = (response) => {
            clearTimeout(cleanup);
            resolve(response);
        };
        sendOBD(cmd);
    });
}

function processOBDBuffer() {
    if (!responseBuffer.includes('>')) return;

    const parts = responseBuffer.split('>');
    responseBuffer = parts.pop();

    for (const raw of parts) {
        const cleaned = raw.trim().replace(/\s/g, '').replace(/SEARCHING\.\.\./g, '');

        if (pendingInitResolve) {
            const resolve = pendingInitResolve;
            pendingInitResolve = null;
            resolve(cleaned);
            continue;
        }

        if (!cleaned || cleaned === 'OK' || cleaned.startsWith('AT')) continue;

        if (currentPID && pendingResolvers[currentPID]) {
            pendingResolvers[currentPID].resolve(cleaned);
            delete pendingResolvers[currentPID];
            currentPID = null;
        }
    }
}

let querySeq = 0;

function queryPID(pid) {
    return new Promise((resolve) => {
        const seq = ++querySeq;
        currentPID = pid;
        pendingResolvers[pid] = { resolve, seq };
        sendOBD('01' + pid);

        setTimeout(() => {
            if (pendingResolvers[pid]?.seq === seq) {
                delete pendingResolvers[pid];
                currentPID = null;
                resolve(null);
            }
        }, 2000);
    });
}

// ---- PID decoders ----

function decodeMAF(response) {
    if (!response || !response.startsWith('4110') || response.length < 8) return null;
    const aa = parseInt(response.substring(4, 6), 16);
    const bb = parseInt(response.substring(6, 8), 16);
    if (isNaN(aa) || isNaN(bb)) return null;
    return (aa * 256 + bb) / 100; // g/s
}

function decodeSpeed(response) {
    if (!response || response.length < 6) return null;
    const aa = parseInt(response.substring(4, 6), 16);
    if (isNaN(aa)) return null;
    return aa; // km/h
}

function decodeFuelRate(response) {
    // PID 5E: engine fuel rate → (AA*256 + BB) / 20 L/hour
    if (!response || !response.startsWith('415E') || response.length < 8) return null;
    const aa = parseInt(response.substring(4, 6), 16);
    const bb = parseInt(response.substring(6, 8), 16);
    if (isNaN(aa) || isNaN(bb)) return null;
    return (aa * 256 + bb) / 20; // L/hour
}

function decodeFuelLevel(response) {
    // PID 2F: fuel tank level → AA * 100 / 255 %
    if (!response || !response.startsWith('412F') || response.length < 6) return null;
    const aa = parseInt(response.substring(4, 6), 16);
    if (isNaN(aa)) return null;
    return aa * 100 / 255; // %
}

// ---- Polling loop ----

let obdPollInterval = null;

function startOBDPolling() {
    if (obdPollInterval) return;
    lastOBDTime = Date.now();
    obdPollInterval = setInterval(pollOBD, 1000);
}

function stopOBDPolling() {
    clearInterval(obdPollInterval);
    obdPollInterval = null;
    lastOBDTime = null;
    lastKnownFuelFlowLPerS = null;
    lastThrottlePct = null;
    fuelCutActive = false;
    obdDropoutCount = 0;
    obdPolling = false;
    useDirectFuelRate = false;
    obdLive = { rpm: null, coolantC: null, oilC: null, torqueNm: null, gear: null };
    obdPollCount = 0;
}

let lastOBDTime = null;
let obdPolling = false;
let obdDropoutCount = 0;
let lastThrottlePct = null;
let fuelCutActive = false;
let lastKnownFuelFlowLPerS = null;
let fuelLevelLitres = null;

async function pollOBD() {
    if (!obdConnected || !liveDrive) return;
    if (appState.paused) {
        // Don't count fuel while paused, and don't let the pause look like a dropout
        lastOBDTime = Date.now();
        return;
    }
    if (obdPolling) return;
    obdPolling = true;

    try {
        let fuelFlowLPerS = null;

        if (useDirectFuelRate) {
            const fuelRateRaw = await queryPID('5E');
            const fuelRateLPerH = decodeFuelRate(fuelRateRaw);
            if (fuelRateLPerH !== null) fuelFlowLPerS = fuelRateLPerH / 3600;
        }

        if (fuelFlowLPerS === null) {
            const mafRaw = await queryPID('10');
            const mafGs = decodeMAF(mafRaw);
            if (mafGs !== null){
                fuelFlowLPerS = mafGs / (OBD_AFR * OBD_FUEL_DENSITY);
                lastKnownFuelFlowLPerS = fuelFlowLPerS;
            }
        }

        if (fuelFlowLPerS === null && lastKnownFuelFlowLPerS !== null) {
            fuelFlowLPerS = lastKnownFuelFlowLPerS;
            console.log("MAF unavailable, using last known value");
        }

        const throttleRaw = await queryPID('11');
        const throttleByte = throttleRaw?.startsWith('4111') ? parseInt(throttleRaw.substring(4, 6), 16) : NaN;
        const throttlePct = isNaN(throttleByte) ? null : throttleByte / 2.55;
        lastThrottlePct = throttlePct;
        // Only guess fuel cut in MAF mode - PID 5E is the ECU's own fuel rate
        // and already reads ~0 during fuel cut
        if (!useDirectFuelRate && throttlePct !== null && throttlePct <= 15 && liveDrive.lastSpeedKph > 30) {
            fuelFlowLPerS = 0;
            fuelCutActive = true;
            console.log("Fuel cut detected — zeroing fuel flow");
        } else {
            fuelCutActive = false;
        }

        if (fuelFlowLPerS !== null) {
            const now = Date.now();
            const deltaSeconds = lastOBDTime ? (now - lastOBDTime) / 1000 : 0;
            lastOBDTime = now;

            if (deltaSeconds > 0 && deltaSeconds <= 12) {
                liveDrive.fuelUsedLitres += fuelFlowLPerS * deltaSeconds;
            } else if (deltaSeconds > 12) {
                obdDropoutCount++;
                console.warn(`Poll gap too large: ${deltaSeconds.toFixed(1)}s — fuel dropped`);
            }
        }
        obdPollCount++;

        const rpm = decodeRPM(await queryPID('0C'));
        if (rpm !== null) {
            obdLive.rpm = rpm;
            updateRevsUI(rpm);                        // "asap"
            obdLive.gear = estimateGear(rpm, liveDrive.lastSpeedKph);
        }

        if (referenceTorqueNm !== null) {
            const pct = decodeActualTorquePct(await queryPID('62'));
            if (pct !== null) obdLive.torqueNm = Math.max(0, pct / 100 * referenceTorqueNm);
        }

        if (obdPollCount % 10 === 0) {                // temps change slowly
            const c = decodeCoolantTemp(await queryPID('05'));
            if (c !== null) obdLive.coolantC = c;
            const o = decodeOilTemp(await queryPID('5C'));
            if (o !== null) obdLive.oilC = o;
        }

    } finally {
        obdPolling = false;
    }
}
// ---- UI status ----

function updateOBDStatus(connected) {
    const btn = document.getElementById("obd-connect-btn");
    const dot = document.getElementById("obd-status-dot");
    if (!btn) return;

    if (dot) {
        dot.classList.toggle("connected", connected);
    }
}

// ============================================================
// Driving mode UI
// ============================================================

// Cached elements so we're not calling getElementById every second
const dm = {};

function cacheDrivingUI() {
    dm.time     = document.getElementById("dbg-time");
    dm.speed    = document.getElementById("dbg-speed");
    dm.distance = document.getElementById("dbg-distance");
    dm.avgSpeed = document.getElementById("dbg-avg-speed");
    dm.fuel     = document.getElementById("dbg-fuel");
    dm.mpg      = document.getElementById("dbg-mpg");
    dm.range    = document.getElementById("dm-range");
    dm.weather  = document.getElementById("dm-weather");
    dm.gear     = document.getElementById("dm-gear");
    dm.revs     = document.querySelectorAll("#dm-revs span");
    dm.coolant  = document.getElementById("dm-coolant");
    dm.oil      = document.getElementById("dm-oil");
    dm.torque   = document.getElementById("dm-torque");
}

// Only touch the DOM when the text actually changes
function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
}

let drivingUIInterval = null;
let drivingUITick = 0;
const WEATHER_EVERY_S = 600;

function startDrivingUI() {
    cacheDrivingUI();
    resetDrivingUI();
    drivingUITick = 0;

    updateUIEvery1s();
    updateUIEvery10s();
    updateWeatherUI();

    if (drivingUIInterval) clearInterval(drivingUIInterval);
    drivingUIInterval = setInterval(drivingUILoop, 1000);
}

function stopDrivingUI() {
    clearInterval(drivingUIInterval);
    drivingUIInterval = null;
}

function drivingUILoop() {
    if (!liveDrive) return;
    drivingUITick++;

    updateUIEvery1s();
    if (drivingUITick % 10 === 0) updateUIEvery10s();
    if (drivingUITick % WEATHER_EVERY_S === 0) updateWeatherUI();
}

// Clear the previous drive's numbers (and the placeholder values in the HTML)
function resetDrivingUI() {
    setText(dm.time, "0:00");
    setText(dm.speed, "0");
    setText(dm.distance, "0.0");
    setText(dm.avgSpeed, "0.0");
    setText(dm.fuel, "0.00");
    setText(dm.mpg, "0.0");
    setText(dm.range, "—");
    setText(dm.weather, "—");
    setText(dm.gear, "—");
    setText(dm.coolant, "—");
    setText(dm.oil, "—");
    setText(dm.torque, "—");
    setRevBar(0);
    setTempColour(dm.coolant, null, COOLANT_BANDS);
    setTempColour(dm.oil, null, OIL_BANDS);
}

// ---------- every GPS fix ----------

function updateSpeedUI(speedMps) {
    setText(dm.speed, Math.round(speedMps * 2.23694).toString());
}

// ---------- every 1s ----------

function updateUIEvery1s() {
    setText(dm.time, formatDriveTime(liveDrive.activeSeconds));
    setText(dm.mpg, calculateMPG(liveDrive.distanceKm, liveDrive.fuelUsedLitres).toFixed(1));

    if (obdLive.gear !== null) setText(dm.gear, obdLive.gear.toString());
    if (obdLive.torqueNm !== null) setText(dm.torque, Math.round(obdLive.torqueNm).toString());
}

// ---------- every 10s ----------

function updateUIEvery10s() {
    setText(dm.distance, (liveDrive.distanceKm * 0.621371).toFixed(1));
    setText(dm.avgSpeed, (getAverageSpeed() * 0.621371).toFixed(1));
    setText(dm.fuel, liveDrive.fuelUsedLitres.toFixed(2));
    setText(dm.range, getRangeText());

    if (obdLive.coolantC !== null) setText(dm.coolant, Math.round(obdLive.coolantC).toString());
    if (obdLive.oilC !== null) setText(dm.oil, Math.round(obdLive.oilC).toString());
    setTempColour(dm.coolant, obdLive.coolantC, COOLANT_BANDS);
    setTempColour(dm.oil, obdLive.oilC, OIL_BANDS);
}

// ---------- helpers ----------

const FUEL_RESERVE_VAL_L = 8

// 653 -> "10:53", 3725 -> "1:02:05"
function formatDriveTime(totalSeconds) {
    const s = Math.floor(totalSeconds);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = (s % 60).toString().padStart(2, "0");
    return h > 0
        ? `${h}:${m.toString().padStart(2, "0")}:${sec}`
        : `${m}:${sec}`;
}

const COOLANT_BANDS = [60, 80, 110, 118];
const OIL_BANDS     = [70, 90, 130, 140];
const TEMP_CLASSES  = ["t-cold", "t-warm", "t-ok", "t-hot", "t-crit"];

function setTempColour(valueEl, tempC, bands) {
    const box = valueEl?.parentElement;
    if (!box) return;

    let cls = null;
    if (tempC !== null) {
        const [cold, warming, normal, hot] = bands;
        if (tempC < cold)          cls = "t-cold";
        else if (tempC < warming)  cls = "t-warm";
        else if (tempC <= normal)  cls = "t-ok";
        else if (tempC <= hot)     cls = "t-hot";
        else                       cls = "t-crit";
    }

    box.classList.remove(...TEMP_CLASSES);
    if (cls) box.classList.add(cls);
}


// Range = fuel left in the tank x this drive's mpg.
// fuelLevelLitres is set by updateFuelDisplay() when the OBD connects.
function getRangeText() {
    if (fuelLevelLitres === null) return "—";
    if (liveDrive.distanceKm < 2) return "—";   // mpg is meaningless in the first couple of km

    const litresLeft = Math.max(0, fuelLevelLitres + FUEL_RESERVE_VAL_L - liveDrive.fuelUsedLitres);
    const mpg = calculateMPG(liveDrive.distanceKm, liveDrive.fuelUsedLitres);
    if (!Number.isFinite(mpg) || mpg <= 0) return "—";

    const milesPerLitre = mpg / 4.54609;
    return Math.round(litresLeft * milesPerLitre).toString();
}

// Light 0-9 segments of the rev bar
function setRevBar(segmentsLit) {
    if (!dm.revs) return;
    dm.revs.forEach((seg, i) => seg.classList.toggle("on", i < segmentsLit));
}


let obdLive = {
    rpm: null,
    coolantC: null,
    oilC: null,
    torqueNm: null,
    gear: null
};
let obdPollCount = 0;
let referenceTorqueNm = null; // read once on connect (PID 63)

// ---- decoders ----

function decodeRPM(response) {
    // PID 0C: (A*256 + B) / 4
    if (!response || !response.startsWith('410C') || response.length < 8) return null;
    const a = parseInt(response.substring(4, 6), 16);
    const b = parseInt(response.substring(6, 8), 16);
    return (isNaN(a) || isNaN(b)) ? null : (a * 256 + b) / 4;
}

function decodeCoolantTemp(response) {
    // PID 05: A - 40 (°C)
    if (!response || !response.startsWith('4105') || response.length < 6) return null;
    const a = parseInt(response.substring(4, 6), 16);
    return isNaN(a) ? null : a - 40;
}

function decodeOilTemp(response) {
    // PID 5C: A - 40 (°C)  - many cars don't support this one
    if (!response || !response.startsWith('415C') || response.length < 6) return null;
    const a = parseInt(response.substring(4, 6), 16);
    return isNaN(a) ? null : a - 40;
}

function decodeActualTorquePct(response) {
    // PID 62: A - 125 (% of reference torque)
    if (!response || !response.startsWith('4162') || response.length < 6) return null;
    const a = parseInt(response.substring(4, 6), 16);
    return isNaN(a) ? null : a - 125;
}

function decodeReferenceTorque(response) {
    // PID 63: A*256 + B (Nm)
    if (!response || !response.startsWith('4163') || response.length < 8) return null;
    const a = parseInt(response.substring(4, 6), 16);
    const b = parseInt(response.substring(6, 8), 16);
    return (isNaN(a) || isNaN(b)) ? null : a * 256 + b;
}

// ---- gear estimate ----
const GEAR_RATIOS = [
    { gear: 1, rpmPerKph: 106 },
    { gear: 2, rpmPerKph: 57 },
    { gear: 3, rpmPerKph: 36 },
    { gear: 4, rpmPerKph: 28 },
    { gear: 5, rpmPerKph: 24 },
    { gear: 6, rpmPerKph: 20 },
];

function estimateGear(rpm, speedKph) {
    if (!rpm || speedKph < 5 || GEAR_RATIOS.length === 0) return null;
    const ratio = rpm / speedKph;
    let best = null, bestDiff = Infinity;
    for (const g of GEAR_RATIOS) {
        const diff = Math.abs(g.rpmPerKph - ratio);
        if (diff < bestDiff) { bestDiff = diff; best = g.gear; }
    }
    return bestDiff / ratio < 0.15 ? best : null; // clutch in / between gears -> null
}

// ---- rev bar ----
const REDLINE_RPM = 3000;

function updateRevsUI(rpm) {
    const lit = Math.round(Math.min(rpm / REDLINE_RPM, 1) * 9);
    setRevBar(lit);
}

// ============================================================
// weather (every 1 min)
// ============================================================
//
// Open-Meteo is free and needs no API key.

async function updateWeatherUI() {
    try {
        const pos = await new Promise((resolve, reject) =>
            navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 10000 })
        );
        const { latitude, longitude } = pos.coords;
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=temperature_2m,weather_code`;
        const data = await (await fetch(url)).json();
        setText(dm.weather, Math.round(data.current.temperature_2m).toString());
        // data.current.weather_code -> swap the fa-cloud icon (0 = clear, 1-3 = cloud, 61+ = rain...)
    } catch (err) {
        console.warn("Weather fetch failed", err);
    }
}

////////////////////////
// Start/Stop/Pause button logic
////////////////////////

function enterDrivingMode() {
    appState.mode = "driving";
    document.getElementById("driving-mode").classList.remove("hidden");
}

function exitDrivingMode() {
    appState.mode = "idle";
    document.getElementById("driving-mode").classList.add("hidden");
}

function updatePauseIcon() {
    const icon = document.querySelector("#pause-btn i");

    if (appState.paused) {
        icon.classList.remove("fa-pause");
        icon.classList.add("fa-play");
    } else {
        icon.classList.remove("fa-play");
        icon.classList.add("fa-pause");
    }
}

function resetPauseIcon() {
    const icon = document.querySelector("#pause-btn i");

    if (icon.classList.contains("fa-play")) {
        icon.classList.remove("fa-play");
        icon.classList.add("fa-pause");
    }
}

const startBtn = document.getElementById("top-bar-start-btn");
const stopBtn = document.getElementById("stop-btn");
const pauseBtn = document.getElementById("pause-btn");

startBtn.addEventListener("click", async () => {
    startBtn.disabled = true;
    try {
        // OBD is now required
        if (!obdConnected){
            alert("Please connect to OBD device")
            return;
        }

        enterDrivingMode();
        startDrive();
        startDrivingUI();
        startGPS();

        if (!obdConnected) connectOBD(true);
    } finally {
        startBtn.disabled = false;
    }
});
stopBtn.addEventListener("click", async () => {
    if (!liveDrive || stopBtn.disabled) return;
    stopBtn.disabled = true;
    try {
        stopDrivingUI();
        stopGPS();
        await disconnectOBD();
        await stopDrive();
        resetPauseIcon();
        exitDrivingMode();
        await refreshPages();
    } finally {
        stopBtn.disabled = false;
    }
});
pauseBtn.addEventListener("click", () => {
    appState.paused = !appState.paused;

    if (appState.paused) {
        stopGPS();
    } else {
        // Forget the pre-pause GPS timestamp, otherwise the first fix after
        // resuming adds (pause length x current speed) of phantom distance
        if (liveDrive) liveDrive.lastGpsTime = null;
        startGPS();
    }

    updatePauseIcon();
});


////////////////////////
// Dark/Light mode logic
////////////////////////

function updateThemeIcon() {
    const icon = document.querySelector("#top-bar-mode-btn i");

    if (!icon) return;
    if (document.body.classList.contains("dark")) {
        icon.classList.remove("fa-moon");
        icon.classList.add("fa-sun");
    } else {
        icon.classList.remove("fa-sun");
        icon.classList.add("fa-moon");
    }
}

async function toggleDarkMode() {
    document.body.classList.toggle("dark");
    const isDark = document.body.classList.contains("dark");
    await setStatusBarColor(isDark);
    await Preferences.set({
        key: 'theme',
        value: isDark ? "dark" : "light"
    });
    updateThemeIcon();
}

const switcherBtn = document.getElementById("top-bar-mode-btn");
switcherBtn.addEventListener("click", toggleDarkMode);

////////////////////////
// Profile picture / Button
////////////////////////

const profileBtn = document.getElementById("top-bar-icon");
profileBtn.addEventListener("click", () => {
    showPage("profile-page");
    updateProfileStats();
    setActiveNav("profile-btn");
});

const editProfileBtn = document.getElementById("edit-profile-btn");
const profileEditPanel = document.getElementById("profile-edit-panel");

editProfileBtn.addEventListener("click", async () => {
    loadProfilePhoto();
    const cell = document.createElement("div");
        cell.style.position = "fixed";
        cell.style.height = "430px";
        cell.style.width = "310px";
        cell.style.borderRadius = "30px";
        cell.style.backgroundColor = "var(--bg-panel)";
        cell.style.top = "46%";
        cell.style.left = "50%";
        cell.style.transform = "translate(-50%, -50%)";
        cell.style.zIndex = "8";

    const cellProfileImage = document.createElement("div");
        cellProfileImage.id = "profile-edit-image";
        cellProfileImage.style.position = "fixed";
        cellProfileImage.style.height = "100px";
        cellProfileImage.style.width = "100px";
        cellProfileImage.style.borderRadius = "50%";
        cellProfileImage.style.border = "1px solid rgb(249, 248, 248)";
        cellProfileImage.style.top = "17%";
        cellProfileImage.style.left = "50%";
        cellProfileImage.style.transform = "translate(-50%, -50%)";
        cellProfileImage.style.backgroundImage = `url("${(await Preferences.get({ key: "profileImage" })).value}")`;
        cellProfileImage.style.backgroundSize = "cover";
        cellProfileImage.style.backgroundPosition = "center";
        cellProfileImage.style.zIndex = "9";

    const cellProfileImageBtn = document.createElement("button");
        cellProfileImageBtn.style.position = "fixed";
        cellProfileImageBtn.className = "fa-solid fa-arrow-rotate-right";
        cellProfileImageBtn.style.fontSize = "16px";
        cellProfileImageBtn.style.height = "30px";
        cellProfileImageBtn.style.width = "30px";
        cellProfileImageBtn.style.borderRadius = "50px";
        cellProfileImageBtn.style.border = "1px solid rgb(249, 248, 248)";
        cellProfileImageBtn.style.backgroundColor = "var(--bg-panel)";
        cellProfileImageBtn.style.color = "var(--btn-icon)";
        cellProfileImageBtn.style.top = "28%";
        cellProfileImageBtn.style.left = "50%";
        cellProfileImageBtn.style.boxShadow = "0 0 15px 0 var(--shadow)";
        cellProfileImageBtn.style.transform = "translate(-50%, -50%)";
        cellProfileImageBtn.style.zIndex = "10";

        cellProfileImageBtn.onclick = async () => {
            cycleProfilePhoto();
        };

    const cellUsernameInput = document.createElement("input"); 
        cellUsernameInput.type = "text";
        cellUsernameInput.maxLength = 12;
        cellUsernameInput.id = "profile-username-input";
        cellUsernameInput.value = 
            (await Preferences.get({ key: "username" })).value;
        cellUsernameInput.style.position = "absolute";
        cellUsernameInput.style.top = "40%";
        cellUsernameInput.style.left = "50%";
        cellUsernameInput.style.transform = "translate(-50%, -50%)";
        cellUsernameInput.style.width = "80%";
        cellUsernameInput.style.height = "40px";
        cellUsernameInput.style.borderRadius = "10px";
        cellUsernameInput.style.backgroundColor = "var(--internal-container)";
        cellUsernameInput.style.boxShadow = "0 0px 4px 0 var(--shadow)";
        cellUsernameInput.style.border = "1px solid var(--border)";
        cellUsernameInput.style.paddingLeft = "10px";
        cellUsernameInput.style.fontSize = "16px";
        cellUsernameInput.style.color = "var(--text-main)";
        cellUsernameInput.style.resize = "none";

    const cellBioInput = document.createElement("textarea");
        cellBioInput.id = "profile-bio-input";
        cellBioInput.addEventListener("input", () => {
            const cursorPos = cellBioInput.selectionStart;
            const original = cellBioInput.value;

            const lines = original
                .split("\n")
                .slice(0, 4)
                .map(line => line.slice(0, 30));

            const updated = lines.join("\n");

            if (updated !== original) {
                const removedBeforeCursor = original.slice(0, cursorPos).length - updated.slice(0, cursorPos).length;
                cellBioInput.value = updated;
                cellBioInput.selectionStart = cellBioInput.selectionEnd = cursorPos - removedBeforeCursor;
            }
        });
        cellBioInput.value = 
            (await Preferences.get({ key: "ProfileBiography" })).value;
        cellBioInput.style.whiteSpace = "pre-wrap";
        cellBioInput.style.position = "absolute";
        cellBioInput.style.top = "65%";
        cellBioInput.style.left = "50%";
        cellBioInput.style.transform = "translate(-50%, -50%)";
        cellBioInput.style.width = "80%";
        cellBioInput.style.height = "100px";
        cellBioInput.style.borderRadius = "10px";
        cellBioInput.style.backgroundColor = "var(--internal-container)";
        cellBioInput.style.boxShadow = "0 0px 4px 0 var(--shadow)";
        cellBioInput.style.border = "1px solid var(--border)";
        cellBioInput.style.paddingLeft = "10px";
        cellBioInput.style.paddingTop = "10px";
        cellBioInput.style.fontSize = "16px";
        cellBioInput.style.resize = "none";
        cellBioInput.style.color = "var(--text-main)";
        cellBioInput.style.fontFamily = "var(--font-family)";

    const cellExitBtn = document.createElement("button");
        cellExitBtn.style.position = "fixed";
        cellExitBtn.className = "fa-solid fa-x";
        cellExitBtn.style.fontSize = "20px";
        cellExitBtn.style.height = "40px";
        cellExitBtn.style.width = "40px";
        cellExitBtn.style.borderRadius = "50px";
        cellExitBtn.style.backgroundColor = "var(--bg-panel)";
        cellExitBtn.style.color = "var(--red-accent)";
        cellExitBtn.style.top = "93%";
        cellExitBtn.style.left = "40%";
        cellExitBtn.style.border = "none";
        cellExitBtn.style.boxShadow = "0 0 15px 0 var(--shadow)";
        cellExitBtn.style.transform = "translate(-50%, -50%)";
        cellExitBtn.style.zIndex = "-1";

        cellExitBtn.onclick = () => {
            cell.remove();
        };

    const cellSaveBtn = document.createElement("button");
        cellSaveBtn.style.position = "fixed";
        cellSaveBtn.className = "fa-solid fa-floppy-disk";
        cellSaveBtn.style.fontSize = "20px";
        cellSaveBtn.style.height = "40px";
        cellSaveBtn.style.width = "40px";
        cellSaveBtn.style.borderRadius = "50px";
        cellSaveBtn.style.backgroundColor = "var(--bg-panel)";
        cellSaveBtn.style.color = "var(--btn-icon)";
        cellSaveBtn.style.top = "93%";
        cellSaveBtn.style.left = "60%";
        cellSaveBtn.style.border = "none";
        cellSaveBtn.style.boxShadow = "0 0 15px 0 var(--shadow)";
        cellSaveBtn.style.transform = "translate(-50%, -50%)";
        cellSaveBtn.style.zIndex = "-1";

        cellSaveBtn.onclick = () => {
            if (cellUsernameInput.value.trim() === "") {
                alert("Please enter a valid name.");
                return;
            }
            if (cellBioInput.value.trim() === "") {
                alert("Please enter a valid bio.");
                return;
            }
            updateProfileName(cellUsernameInput.value);
            updateProfileBio(cellBioInput.value);
            cell.remove();
        };

        cell.appendChild(cellProfileImageBtn);
        cell.appendChild(cellProfileImage);
        cell.appendChild(cellUsernameInput);
        cell.appendChild(cellBioInput);
        cell.appendChild(cellExitBtn);
        cell.appendChild(cellSaveBtn);
        profileEditPanel.appendChild(cell);
});

async function updateProfileName(name) {
    const topBarUsername = document.getElementById("top-bar-username");
    const profileUsername = document.getElementById("profile-name");

    topBarUsername.textContent = name;
    profileUsername.textContent = name;

    await Preferences.set({ key: "username", value: name.toString() });
}

async function loadUsername(){
    const storedName = (await Preferences.get({ key: "username" })).value;
    if (storedName) {
        const topBarUsername = document.getElementById("top-bar-username");
        const profileUsername = document.getElementById("profile-name");

        topBarUsername.textContent = storedName;
        profileUsername.textContent = storedName;
    }
    else {
        await updateProfileName("Archie Moon");
    }
}

async function updateProfileBio(content) {
    const profileInfo = document.getElementById("profile-info");

    profileInfo.textContent = content;

    await Preferences.set({ key: "ProfileBiography", value: content.toString() });
}

async function loadProfileInfo(){
    const storedInfo = (await Preferences.get({ key: "ProfileBiography" })).value;
    if (storedInfo) {
        const profileInfo = document.getElementById("profile-info");

        profileInfo.textContent = storedInfo;
    }
}

const profilePhotoOptions = [
    "images/profile-photo.png",
    "images/default-avatar-male.png",
    "images/default-avatar-female.png"
];

async function cycleProfilePhoto() {
    const storedIndex = (await Preferences.get({ key: "profileImageIndex" })).value;
    const currentIndex = storedIndex ? parseInt(storedIndex, 10) : 0;
    const nextIndex = (currentIndex + 1) % profilePhotoOptions.length;

    await Preferences.set({ key: "profileImageIndex", value: nextIndex.toString() });
    await Preferences.set({ key: "profileImage", value: profilePhotoOptions[nextIndex] });

    loadProfilePhoto();
}

async function loadProfilePhoto() {
    const storedPhoto = (await Preferences.get({ key: "profileImage" })).value;
    if (storedPhoto) {
        const profileImage = document.getElementById("top-bar-icon");
        const profileEditImage = document.getElementById("profile-photo");
        const profileEditImagePanel = document.getElementById("profile-edit-image");

        if (profileImage) profileImage.style.backgroundImage = `url("${storedPhoto}")`;
        if (profileEditImage) profileEditImage.style.backgroundImage = `url("${storedPhoto}")`;
        if (profileEditImagePanel) profileEditImagePanel.style.backgroundImage = `url("${storedPhoto}")`;
    }
    else{
        await Preferences.set({ key: "profileImage", value: profilePhotoOptions[0] });
        await Preferences.set({ key: "profileImageIndex", value: "0" });
        loadProfilePhoto();
    }
}

//////////////////////// Home Page ////////////////////////

async function updateFuelPrice() {
    const fuelPriceText = document.getElementById("fuel-price");
    if (!fuelPriceText) return;

    try {
        const locationJson = (await Preferences.get({ key: "location" })).value;
        const location = locationJson ? JSON.parse(locationJson) : null;
        const lat = location?.latitude ?? null;
        const lng = location?.longitude ?? null;

        const fuelType = (await Preferences.get({ key: "fuelType" })).value || "E10";

        const prices = await getFuelPrices(lat, lng);

        // Cache both prices locally
        if (Number.isFinite(prices.e10)) await Preferences.set({ key: "cachedE10", value: prices.e10.toString() });
        if (Number.isFinite(prices.b7))  await Preferences.set({ key: "cachedB7",  value: prices.b7.toString()  });

        const price = fuelType === "B7" ? prices.b7 : prices.e10;

        if (Number.isFinite(price)) {
            await Preferences.set({ key: "fuelPrice", value: price.toString() });
            fuelPriceText.textContent = price.toFixed(1);
            return;
        }
    } catch (err) {
        console.warn("Fuel price fetch failed, using fallback", err);
    }

    const stored = Number((await Preferences.get({ key: "fuelPrice" })).value);
    const fallback = Number.isFinite(stored) ? stored : DEFAULT_FUEL_PRICE;
    fuelPriceText.textContent = fallback.toFixed(1);
}

async function getFuelPrices(lat, lng) {
    const url = new URL("https://fuel-price-proxy.archie-moon04.workers.dev/");

    if (Number.isFinite(lat) && Number.isFinite(lng)) {
        url.searchParams.set("lat", lat);
        url.searchParams.set("lng", lng);
        url.searchParams.set("radius", 10);
    }

    const res = await fetch(url.toString());
    if (!res.ok) throw new Error("Worker failed");

    const data = await res.json();

    return {
        e10: Number.isFinite(data.avgE10PencePerLitre) ? data.avgE10PencePerLitre : null,
        b7:  Number.isFinite(data.avgB7PencePerLitre)  ? data.avgB7PencePerLitre  : null,
    };
}

const fuelTypeBtn = document.getElementById("fuel-price-box");
fuelTypeBtn.addEventListener("click", async () => {
    const currentType = (await Preferences.get({ key: "fuelType" })).value || "E10";
    const newType = currentType === "E10" ? "B7" : "E10";
    const newTypeName = currentType === "E10" ? "Diesel" : "Petrol";

    const confirmed = confirm(`Switch fuel to: ${newType} ${newTypeName}?`);
    if (!confirmed) return;

    await Preferences.set({ key: "fuelType", value: newType });

    // Update fuel icon
    const fuelIcon = document.getElementById("fuel-icon");
    if (fuelIcon) fuelIcon.style.backgroundImage = newType === "B7" 
        ? "url(images/B7-fuel-label.png)" 
        : "url(images/E10-fuel-label.png)";

    //update OBD MAF constants
    if (newType === "B7") {
        OBD_AFR = 14.5;
        OBD_FUEL_DENSITY = 840;
    } else {
        OBD_AFR = 14.1;
        OBD_FUEL_DENSITY = 750;
    }

    // Use cached prices instead of hitting the worker again
    const fuelPriceText = document.getElementById("fuel-price");
    const cacheKey = newType === "B7" ? "cachedB7" : "cachedE10";
    const cached = Number((await Preferences.get({ key: cacheKey })).value);

    if (Number.isFinite(cached) && cached > 0) {
        await Preferences.set({ key: "fuelPrice", value: cached.toString() });
        fuelPriceText.textContent = cached.toFixed(1);
    } else {
        // No cache yet, fall back to full fetch
        await updateFuelPrice();
    }
});

const obdBtn = document.getElementById("obd-connect-btn");
obdBtn.addEventListener("click", async () => {
    if (obdConnected) {
        await disconnectOBD();
    } else {
        await connectOBD();
    }
});

////////////////////////
// Recent Trips 
////////////////////////

async function renderRecentTrips() {
    const recentTripsPanel =
        document.getElementById("recent-trips-overview-content");
    recentTripsPanel.innerHTML = "";

    let drives = [];
    try {
        drives = JSON.parse((await Preferences.get({ key: "drives" })).value || "[]");
    } catch {
        drives = [];
    }
    if (drives.length === 0) return;

    // How many trips to show (max 3)
    const count = Math.min(3, drives.length);

    for (let i = 0; i < count; i++) {
        const drive = drives[drives.length - 1 - i];

        // ---- create cell ----
        const cell = document.createElement("div");
        cell.style.position = "relative";
        cell.style.height = "35px";
        cell.style.borderRadius = "15px";
        cell.style.display = "flex";
        cell.style.alignItems = "center";
        cell.style.justifyContent = "center";
        cell.style.fontSize = "12px";
        cell.style.fontWeight = "700";
        cell.style.color = "var(--text-main)";
        cell.style.backgroundColor = "var(--internal-container)";
        cell.style.boxShadow = "0 0px 4px 0 var(--shadow)";
        cell.style.marginBottom = "8px";

        cell.textContent =
            drive.date + " @ " +
            await formatTime(i) + " | " +
            drive.distanceMiles + "mi | " +
            await formatDuration(i) + " | " +
            drive.estimatedMPG + "mpg";

        recentTripsPanel.appendChild(cell);
    }
}

async function formatDuration(i) {
    let drives = [];
    try {
        drives = JSON.parse((await Preferences.get({ key: "drives" })).value || "[]");
    } catch {
        drives = [];
    }
    if (drives.length === 0) return;

    const drive = drives[drives.length - 1 - i];

    // ---- duration formatting ----
    const duration = drive.durationSeconds;
    let formattedDuration;
    let suffix = "s";

    if (duration < 60) {
        formattedDuration = duration;
    } else if (duration < 3600) {
        formattedDuration = (duration / 60).toFixed(1);
        suffix = "min";
    } else {
        formattedDuration = (duration / 3600).toFixed(2);
        suffix = "hr";
    }
    return `${formattedDuration}${suffix}`;
}

async function formatTime(i) {
    let drives = [];
    try {
        drives = JSON.parse((await Preferences.get({ key: "drives" })).value || "[]");
    } catch {
        drives = [];
    }
    if (drives.length === 0) return;

    const drive = drives[drives.length - 1 - i];

    const startTime = new Date(drive.startTime);

    const hours = startTime.getHours().toString().padStart(2, "0");
    const minutes = startTime.getMinutes().toString().padStart(2, "0");

    return `${hours}:${minutes}`;
}

////////////////////////
// Fuel Panel
////////////////////////

const FUEL_TANK_SIZE_L = 40

const syncBtn = document.getElementById("sync-btn");

syncBtn.addEventListener("click", async () => {
    syncBtn.disabled = true;   
    try {
        await updateFuelDisplay();
    } finally {
        syncBtn.disabled = false;
    }
});

async function updateFuelDisplay() {
    let percent = obdConnected ? await syncFuelLevel() : null;
    if (percent === null) {
        const saved = parseFloat((await Preferences.get({ key: "fuelRemaining" })).value);
        percent = isNaN(saved) ? 100 : saved / FUEL_TANK_SIZE_L * 100;
    }

    const litres = percent / 100 * FUEL_TANK_SIZE_L;
    fuelLevelLitres = litres;
    await Preferences.set({ key: "fuelRemaining", value: litres.toFixed(1) });

    const fuelBar = document.getElementById("fuel-estimation-value");
    let fuel_reserve_percent = FUEL_RESERVE_VAL_L / FUEL_TANK_SIZE_L * 100
    fuelBar.style.width = Math.min(percent + fuel_reserve_percent, 100) + "%";

    // Low fuel warnings
    if (percent <= 20) {
        fuelBar.className = "low-fuel";
    } else if (percent <= 50) {
        fuelBar.className = "med-fuel";
    } else {
        fuelBar.className = "";
    }
}
//////////////////////// Trips Page ////////////////////////
function smoothSamples(samples, windowSize = 8) {
    return samples.map((_, i) => {
        const start = Math.max(0, i - Math.floor(windowSize / 2));
        const end = Math.min(samples.length, start + windowSize);
        const slice = samples.slice(start, end);
        return slice.reduce((a, b) => a + b, 0) / slice.length;
    });
}

function renderElevationChart(samples) {
    if (!samples || samples.length < 2) return "<p style='color:var(--text-accent);font-size:13px'>No elevation data recorded</p>";

    // Downsample to max 100 points for performance
    const maxPoints = 200;
    const step = Math.max(1, Math.floor(samples.length / maxPoints));
    const pts = samples.filter((_, i) => i % step === 0);

    // Smooth to reduce GPS altitude noise
    const smoothed = smoothSamples(pts, 8);

    const w = 300, h = 80, pad = 4;
    const min = Math.min(...smoothed);
    const max = Math.max(...smoothed);
    const range = max - min || 1;

    // Build SVG polyline points
    const points = smoothed.map((alt, i) => {
        const x = pad + (i / (smoothed.length - 1)) * (w - pad * 2);
        const y = h - pad - ((alt - min) / range) * (h - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');

    // Build filled area path
    const firstX = pad;
    const lastX = (w - pad).toFixed(1);
    const areaPoints = `${firstX},${h - pad} ${points} ${lastX},${h - pad}`;

    return `
        <div style="font-size:12px;color:var(--text-accent);margin-bottom:4px">
            Elevation: ${Math.round(min)}m – ${Math.round(max)}m &nbsp;|&nbsp; Gain: ${Math.round(max - min)}m
        </div>
        <svg width="100%" viewBox="0 0 ${w} ${h}" style="display:block">
            <defs>
                <linearGradient id="elev-grad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="var(--green-accent)" stop-opacity="0.5"/>
                    <stop offset="100%" stop-color="var(--green-accent)" stop-opacity="0.05"/>
                </linearGradient>
            </defs>
            <polygon points="${areaPoints}" fill="url(#elev-grad)"/>
            <polyline points="${points}" fill="none" stroke="var(--green-accent)" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>
        </svg>
    `;
}

async function renderAllTrips() {
    const tripsPage = document.getElementById("recent-trips-page-content");
    tripsPage.innerHTML = "";

    const drives = JSON.parse((await Preferences.get({ key: "drives" })).value || "[]");
    if (drives.length === 0) return;

    const count = Math.min(drives.length, 100);

    for (let i = 0; i < count; i++) {
        const drive = drives[drives.length - 1 - i];

        // ---- wrapper ----
        const wrapper = document.createElement("div");
        wrapper.style.marginBottom = "8px";

        const cell = document.createElement("div");
        cell.style.position = "relative";
        cell.style.height = "80px";
        cell.style.borderRadius = "15px";
        cell.style.display = "flex";
        cell.style.alignItems = "center";
        cell.style.justifyContent = "space-between";
        cell.style.fontSize = "12px";
        cell.style.fontWeight = "700";
        cell.style.backgroundColor = "var(--bg-panel)";
        cell.style.color = "var(--text-main)";
        cell.style.boxShadow = "0 0px 7px 1px var(--shadow)";
        cell.style.margin = "15px 10px 0 10px";
        cell.style.padding = "0 12px";

        // ---- text ----
        const text = document.createElement("div");
        text.style.display = "flex";
        text.style.flexDirection = "column";
        text.style.lineHeight = "1.2";

        // ---- line 1 ----
        const line1 = document.createElement("span");
        line1.textContent = `${drive.date} @ ${await formatTime(i)}`;
        line1.style.fontSize = "16px";
        line1.style.fontWeight = "700";

        // ---- line 2 ----
        const line2 = document.createElement("span");

        const price =
            Number.isFinite(drive.fuelCost)
                ? drive.fuelCost
                : (drive.fuelUsedLitres * (DEFAULT_FUEL_PRICE / 100));

        line2.style.whiteSpace = "pre-line";
        line2.textContent =
            `${await formatDuration(i)} | ${drive.distanceMiles}mi | ${drive.averageSpeedMPH}mph
            ${drive.estimatedMPG}mpg | ${drive.fuelUsedLitres}l | £${price.toFixed(2)}`;
        line2.style.fontSize = "15px";
        line2.style.fontWeight = "600";
        line2.style.color = "var(--text-accent)";

        // ---- more button ----
        const moreButton = document.createElement("button");
        moreButton.className = "fa-solid fa-caret-down";
        moreButton.style.borderRadius = "50%";
        moreButton.style.backgroundColor = "var(--bg-panel)";
        moreButton.style.boxShadow = "0 0px 6px 1px var(--shadow)";
        moreButton.style.color = "var(--text-accent)";
        moreButton.style.fontSize = "19px";
        moreButton.style.border = "none";
        moreButton.style.width = "30px";
        moreButton.style.height = "30px";
        moreButton.style.position = "absolute";
        moreButton.style.right = "55px";
        moreButton.style.top = "50%";
        moreButton.style.transform = "translateY(-50%)";

        let expanded = false;
        let elevationCell = null;

        moreButton.onclick = () => {
            if (expanded) {
                if (elevationCell) elevationCell.remove();
                elevationCell = null;
                expanded = false;
                moreButton.classList.remove("fa-caret-up");
                moreButton.classList.add("fa-caret-down");
            } else {
                elevationCell = document.createElement("div");
                elevationCell.style.borderRadius = "15px";
                elevationCell.style.backgroundColor = "var(--bg-panel)";
                elevationCell.style.boxShadow = "0 0px 6px 1px var(--shadow)";
                elevationCell.style.padding = "12px";
                elevationCell.style.margin = "6px 25px 0 25px";
                elevationCell.style.color = "var(--text-main)";
                elevationCell.style.fontSize = "15px";
                elevationCell.style.fontWeight = "600";

                elevationCell.innerHTML = `
                    <div style="margin-bottom:8px">Elevation Map:</div>
                    ${renderElevationChart(drive.altitudeSamples)}
                `;

                wrapper.appendChild(elevationCell);
                expanded = true;
                moreButton.classList.remove("fa-caret-down");
                moreButton.classList.add("fa-caret-up");
            }   
        };

        // ---- delete button ----
        const deleteButton = document.createElement("button");
        deleteButton.className = "fa-solid fa-trash-can";
        deleteButton.style.borderRadius = "50%";
        deleteButton.style.backgroundColor = "var(--red-accent)";
        deleteButton.style.boxShadow = "0 0px 5px 0 var(--red-accent)";
        deleteButton.style.color = "white";
        deleteButton.style.border = "none";
        deleteButton.style.width = "30px";
        deleteButton.style.height = "30px";
        deleteButton.style.cursor = "pointer";

        deleteButton.onclick = () => {
            deleteDriveByStartTime(drive.startTime);
            wrapper.remove(); // ← remove wrapper not just cell
        };

        text.appendChild(line1);
        text.appendChild(line2);
        cell.appendChild(text);
        cell.appendChild(moreButton);
        cell.appendChild(deleteButton);
        wrapper.appendChild(cell);
        tripsPage.appendChild(wrapper);
    }
}

async function deleteDriveByStartTime(startTime) {
    const drives = JSON.parse((await Preferences.get({ key: "drives" })).value || "[]");

    const updatedDrives = drives.filter(
        drive => drive.startTime !== startTime
    );

    await Preferences.set({ 
        key: 'drives', 
        value: JSON.stringify(updatedDrives) 
    });
}

//////////////////////// Stats Page ////////////////////////

function normalizeDrive(drive) {
    return {
        startTime: Number(drive.startTime),
        distanceMiles: Number(drive.distanceMiles),
        durationSeconds: Number(drive.durationSeconds),
        fuelUsedLitres: Number(drive.fuelUsedLitres),
        fuelCost: Number(drive.fuelCost),
        averageSpeedMPH: Number(drive.averageSpeedMPH),
        estimatedMPG: Number(drive.estimatedMPG)
    };
}

function getStartOfCurrentWeekMonday() {
    const now = new Date();
    const day = now.getDay();

    // Convert so Monday = 0, Sunday = 6
    const diffToMonday = (day + 6) % 7;

    const monday = new Date(now);
    monday.setDate(now.getDate() - diffToMonday);
    monday.setHours(0, 0, 0, 0);

    return monday.getTime();
}

async function getDrivesForPeriod(period) {
    const drives =
        (JSON.parse((await Preferences.get({ key: "drives" })).value || "[]"))
            .map(normalizeDrive);

    if (period === "lifetime") return drives;

    const now = Date.now();
    let cutoff;

    switch (period) {
        case "week":
            cutoff = getStartOfCurrentWeekMonday();
            break;
        case "month":
            cutoff = now - 30 * 24 * 60 * 60 * 1000;
            break;
        case "year":
            cutoff = now - 365 * 24 * 60 * 60 * 1000;
            break;
        default:
            return drives;
    }

    return drives.filter(d => d.startTime >= cutoff);
}

function calculateStats(drives) {
    if (drives.length === 0) {
        return {
            drives: 0,
            miles: 0,
            hours: 0,
            avgMPG: 0,
            avgSpeed: 0,
            fuelCost: 0
        };
    }

    let totalMiles = 0;
    let totalSeconds = 0;
    let totalFuelLitres = 0;
    let totalFuelCost = 0;

    drives.forEach(d => {
        const miles = Number(d.distanceMiles);
        const seconds = Number(d.durationSeconds);
        const litres = Number(d.fuelUsedLitres);
        const cost = Number(d.fuelCost);

        totalMiles += Number.isFinite(miles) ? miles : 0;
        totalSeconds += Number.isFinite(seconds) ? seconds : 0;
        totalFuelLitres += Number.isFinite(litres) ? litres : 0;
        totalFuelCost += Number.isFinite(cost) ? cost : 0;
    });

    const hours = totalSeconds / 3600;

    return {
        drives: drives.length,
        miles: totalMiles,
        hours,
        avgMPG:
            totalFuelLitres > 0
                ? (totalMiles / (totalFuelLitres * 0.219969)) * MPG_CALIBRATION
                : 0,
        avgSpeed:
            hours > 0 ? totalMiles / hours : 0,
        fuelCost: totalFuelCost
    };
}

async function getStats(period) {
    return calculateStats(await getDrivesForPeriod(period));
}

// ---------- UI helpers ----------

function createStatItem(label, value) {
    const item = document.createElement("div");
    item.style.display = "flex";
    item.style.flexDirection = "column";
    item.style.alignItems = "center";
    item.style.justifyContent = "center";

    const valueEl = document.createElement("div");
    valueEl.textContent = value;
    valueEl.style.fontSize = "18px";
    valueEl.style.fontWeight = "500";
    valueEl.style.color = "var(--text-accent)";

    const labelEl = document.createElement("div");
    labelEl.textContent = label;
    labelEl.style.fontSize = "18px";
    labelEl.style.fontWeight = "600";
    labelEl.style.color = "var(--text-main)";

    item.appendChild(valueEl);
    item.appendChild(labelEl);

    return item;
}

async function createStatsCard(period, titleText) {
    const stats = await getStats(period);

    const cell = document.createElement("div");
    cell.style.position = "relative";
    cell.style.height = "255px";
    cell.style.borderRadius = "15px";
    cell.style.display = "flex";
    cell.style.alignItems = "center";
    cell.style.backgroundColor = "var(--bg-panel)";
    cell.style.boxShadow = "0 0px 10px 0 var(--shadow)";
    cell.style.margin = "16px 2px";
    cell.style.padding = "0 12px";

    const title = document.createElement("div");
    title.textContent = titleText;
    title.style.position = "absolute";
    title.style.top = "13px";
    title.style.left = "50%";
    title.style.color = "var(--text-main)";
    title.style.transform = "translateX(-50%)";
    title.style.fontSize = "22px";
    title.style.fontWeight = "600";

    cell.appendChild(title);

    const innerCell = document.createElement("div");
    innerCell.style.height = "165px";
    innerCell.style.width = "100%";
    innerCell.style.borderRadius = "15px";
    innerCell.style.display = "grid";
    innerCell.style.gridTemplateColumns = "1fr 1fr";
    innerCell.style.gridTemplateRows = "1fr 1fr 1fr";
    innerCell.style.gap = "8px";
    innerCell.style.margin = "140px 2px 102px 2px";
    innerCell.style.backgroundColor = "var(--internal-container)";
    innerCell.style.boxShadow = "0 0px 4px 0 var(--shadow)";
    innerCell.style.padding = "12px";

    innerCell.appendChild(createStatItem("Drives", stats.drives));
    innerCell.appendChild(createStatItem("Miles", stats.miles.toFixed(1)));
    innerCell.appendChild(createStatItem("Hours", stats.hours.toFixed(2)));
    innerCell.appendChild(createStatItem("Avg Speed", stats.avgSpeed.toFixed(1) + " mph"));
    innerCell.appendChild(createStatItem("Avg MPG", stats.avgMPG.toFixed(1)));
    innerCell.appendChild(createStatItem("Fuel Cost", "£" + stats.fuelCost.toFixed(2)));

    cell.appendChild(innerCell);

    return cell;
}

// ---------- Main render ----------

async function renderStats() {
    const statsPage = document.getElementById("stats-page-content");
    statsPage.innerHTML = "";

    statsPage.style.paddingTop = "60px";
    statsPage.style.paddingBottom = "60px";

    statsPage.appendChild(await createStatsCard("week", "This Week"));
    statsPage.appendChild(await createStatsCard("month", "Last 30 days"));
    statsPage.appendChild(await createStatsCard("year", "Yearly Stats"));
    statsPage.appendChild(await createStatsCard("lifetime", "Lifetime Stats"));
}

//////////////////////// Profile Page ////////////////////////

async function updateProfileStats() {
    const drives = JSON.parse((await Preferences.get({ key: "drives" })).value || "[]");

    document.getElementById("total-drives").textContent = 0;
    document.getElementById("total-miles").textContent = 0;
    document.getElementById("total-hours").textContent = "0.00";

    if (drives.length === 0) return;

    const totalDrives = drives.length;

    const totalDrivestext = document.getElementById("total-drives")
    totalDrivestext.textContent = totalDrives;

    const totalMiles = drives.reduce(
        (sum, miles) => sum + Number(miles.distanceMiles),
        0
    );

    const totalMilestext = document.getElementById("total-miles")
    totalMilestext.textContent = totalMiles.toFixed(0);


    const totalDuration = drives.reduce(
        (sum, duration) => sum + duration.durationSeconds,
        0
    );

    const totalHoursText = document.getElementById("total-hours")

    const totalHours = totalDuration / 3600;

    if (totalHours < 0.01 && totalHours > 0){
        totalHoursText.textContent = 0.01;
    } else if (totalHours === 0){
        totalHoursText.textContent = 0.0;
    } else {
        totalHoursText.textContent = totalHours.toFixed(2);
    }
}

const versionBtn = document.getElementById("release-version-btn")
versionBtn.addEventListener("click", () => {
    const confirmed = confirm(
        "Current Release Version: v2.0.1"
    );

    if (!confirmed) return;
});

const setHomeBtn = document.getElementById("set-profile-home-btn");
setHomeBtn.addEventListener("click", async () => {
    const confirmed = confirm(
        "Are you sure you want to set your current location as your Home?\n\nThis is used to obtain your local fuel price.\n\nNo location will revert to national average price."
    );

    if (!confirmed) return;
    console.log("Attempting geolocation...");
    try {
        const position = await new Promise((resolve, reject) => {
            navigator.geolocation.getCurrentPosition(resolve, reject, { 
                enableHighAccuracy: true, 
                timeout: 10000 
            });
        });

        const location = {
            latitude: position.coords.latitude,
            longitude: position.coords.longitude
        };

        console.log("Location saved:", location);
        await Preferences.set({ key: "location", value: JSON.stringify(location) });
        await updateFuelPrice();
        await refreshPages();

    } catch (err) {
        console.error("Geolocation failed:", err);
        alert("Could not get location: " + err.message);
    }
});

const resetBtn = document.getElementById("reset-profile-btn")
resetBtn.addEventListener("click", async () => {
    const confirmed = confirm(
        "Are you sure you want to reset your profile?\n\nThis will delete all saved data."
    );

    if (!confirmed) return;

    await Preferences.clear();
    await updateFuelDisplay();
    await init();
    await refreshPages();

    const fuelPriceText = document.getElementById("fuel-price");
    if (fuelPriceText) {
        fuelPriceText.textContent = "000.0";
    }
});

async function updateProfileButtons() {
    const homeBtn = document.getElementById("set-profile-home-btn");
    const hasHome = !!(await Preferences.get({ key: "location" })).value;
    setButtonState(homeBtn, hasHome);
}

function setButtonState(button, isReady) {
    button.classList.remove("warning", "ready");
    button.classList.add(isReady ? "ready" : "warning");
}

updateProfileButtons();


////////////////////////
// Bottom Nav btns
////////////////////////

function setActiveNav(buttonId) {
    document.querySelectorAll(".nav-btn")
    .forEach(btn => btn.classList.remove("active"));

    document.getElementById(buttonId).classList.add("active");
}

function showPage(pageId) {
    const pages = document.querySelectorAll(".page");

    pages.forEach(page => {
        page.classList.remove("active");
    });

    document.getElementById(pageId).classList.add("active");
}

document.getElementById("home-btn")
.addEventListener("click", () => {
    showPage("home-page");
    renderHomePage();
    setActiveNav("home-btn");
});

document.getElementById("compass-btn")
.addEventListener("click", () => {
    showPage("recent-trips-page");
    renderAllTrips();
    setActiveNav("compass-btn");
});

document.getElementById("stats-btn")
.addEventListener("click", () => {
    showPage("statistics-page");
    renderStats();
    setActiveNav("stats-btn");
});

document.getElementById("profile-btn")
.addEventListener("click", () => {
    showPage("profile-page");
    updateProfileStats();
    setActiveNav("profile-btn");
});

async function refreshPages() {
    await renderRecentTrips();
    await renderAllTrips();
    await renderStats();
    await updateProfileStats();
    await updateProfileButtons();
}

function renderHomePage() {
    renderRecentTrips();
    loadUsername();
    loadProfileInfo();
    loadProfilePhoto();
}

updateFuelPrice();
updateFuelDisplay();
init();