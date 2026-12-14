import 'dotenv/config';
import express from 'express';
import http from 'http';
import mqtt from 'mqtt';
import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 3001;
const MQTT_URL = process.env.MQTT_URL || 'mqtt://localhost:1883';

// Offline-raja. Simuloidut laitteet lähettävät sijainnin kerran sekunnissa (2 s riittää).
// CNC-laitteet (Juhon Pigeon) lähettävät sijainnin vain liikkeessä, mutta tilan sykkeenä 60 s välein
// ja ONLINE-viestin (myös LWT, kun yhteys katkeaa). Niille raja on pidempi.
const OFFLINE_MS = Number(process.env.OFFLINE_MS || 2000);
const OFFLINE_MS_CNC = Number(process.env.OFFLINE_MS_CNC || 90000);

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
});

const devices = new Map();

console.log('Starting backend...');
console.log(`MQTT broker: ${MQTT_URL}`);

// --------------------------------------------------
// WebSocket
// --------------------------------------------------

function broadcast(message) {
  const data = JSON.stringify(message);

  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(data);
    }
  }
}

wss.on('connection', (ws) => {
  console.log('Frontend connected via WebSocket');

  // Lähetetään heti nykyiset laitteet
  ws.send(
    JSON.stringify({
      type: 'devices',
      devices: Array.from(devices.values()),
    })
  );

  ws.on('close', () => {
    console.log('Frontend disconnected');
  });
});

// --------------------------------------------------
// Laitteet
// --------------------------------------------------

function getDevice(deviceId) {
  let device = devices.get(deviceId);

  if (!device) {
    device = {
      id: deviceId,
      state: 'OFFLINE',      // IDLE, MOVING, ERROR tai OFFLINE (frontendin tilat)
      x: null,
      y: null,
      z: null,               // CNC-laitteilla
      timestamp: null,
      lastSeen: null,
      // --- CNC-laitteet (evt-viestit, docs/mqtt-aiheet.md) ---
      kind: 'simple',        // 'cnc', kun laite lähettää evt-viestejä
      cnc: null,
    };

    devices.set(deviceId, device);
  }

  return device;
}

function cncInfo(device) {
  if (!device.cnc) {
    device.kind = 'cnc';
    device.cnc = {
      online: null,          // laitteen oma ilmoitus (ONLINE-viesti, LWT)
      state: null,           // IDLE, VALIDATE, RUN, BLOCKED, DONE, ERROR, PAUSED, COMPLETE
      mode: null,            // AUTO, SINGLE, MANUAL
      program: null,
      batch: null,
      row: null,
      alarm: null,           // { code, text, severity, row, since }
      lastProgram: null,     // { batch, name, result, parts, ms }
      parts: 0,              // valmiit kappaleet tässä ajossa
      runStart: null,        // ajon alkuhetki (ms), null = ei ajossa
      estimateMs: null,      // arvioitu kesto: saman ohjelman edellinen onnistunut ajo
      durations: {},         // ohjelma -> viimeisimmän onnistuneen ajon kesto (ms), vain muistissa
      info: null,            // INFO: valmistaja, malli, ohjelmisto
      seq: 0,
    };
  }

  return device.cnc;
}

// CNC-tila frontendin tilaksi
function frontendState(cnc) {
  if (cnc.online === 0) return 'OFFLINE';
  if (cnc.alarm || cnc.state === 'ERROR') return 'ERROR';
  if (['VALIDATE', 'RUN', 'DONE'].includes(cnc.state)) return 'MOVING';
  return 'IDLE';   // IDLE, COMPLETE, BLOCKED (odottaa ehtoa), PAUSED (tauko)
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Sijainti: { x, y, timestamp } tai CNC:llä { x, y, z, timestamp }
function handlePosition(device, payload) {
  if (!isNumber(payload.x) || !isNumber(payload.y) || !isNumber(payload.timestamp)) {
    return false;
  }

  device.x = payload.x;
  device.y = payload.y;
  if (isNumber(payload.z)) device.z = payload.z;
  device.timestamp = payload.timestamp;

  // Simuloitu laite: telemetria tarkoittaa, että laite on yhteydessä.
  // CNC-laitteen tila tulee STATE-viesteistä.
  if (device.kind !== 'cnc' && device.state === 'OFFLINE') {
    device.state = 'IDLE';
  }

  return true;
}

// CNC-tapahtuma: { evt, seq, ts, timestamp, ... }
function handleEvent(device, payload) {
  const cnc = cncInfo(device);

  // seq kasvaa jokaisessa tapahtumassa. Pienempi tai sama = kaksoiskappale tai vanha viesti
  // (yhteyden palatessa). Iso hyppy alaspäin = laitteen laskuri on nollattu, hyväksytään.
  if (isNumber(payload.seq) && payload.seq <= cnc.seq && cnc.seq - payload.seq < 1000) {
    return true;
  }

  switch (payload.evt) {
    case 'ONLINE':
      cnc.online = payload.online ? 1 : 0;
      break;

    case 'INFO':
      cnc.info = {
        name: payload.name ?? null,   // näyttönimi, esim. Juho-laite (LAITE_NIMI)
        vendor: payload.vendor ?? null,
        device: payload.device ?? null,
        runtime: payload.runtime ?? null,
        app: payload.app ?? null,
      };
      break;

    case 'STATE':
      if (typeof payload.state !== 'string') return false;
      cnc.state = payload.state;
      cnc.mode = payload.mode ?? null;
      cnc.program = payload.program ?? null;
      cnc.batch = payload.batch ?? null;
      cnc.row = payload.id ?? null;
      cnc.online = 1;
      if (['IDLE', 'COMPLETE'].includes(payload.state)) {
        cnc.runStart = null;
      } else if (isNumber(payload.runMs)) {
        // runMs = ajon kesto tähän asti: toimii, vaikka backend käynnistyisi kesken ajon
        cnc.runStart = (payload.timestamp ?? Date.now()) - payload.runMs;
      }
      cnc.estimateMs = cnc.program ? cnc.durations[cnc.program] ?? null : null;
      break;

    case 'ALARM':
      cnc.alarm = {
        code: payload.code ?? null,
        text: payload.text ?? null,
        severity: payload.severity ?? 'error',
        row: payload.id ?? null,
        since: payload.timestamp ?? Date.now(),
      };
      break;

    case 'ALARM_ACK':
      cnc.alarm = null;
      break;

    case 'PROGRAM_START':
      cnc.batch = payload.batch ?? null;
      cnc.program = payload.name ?? cnc.program;
      cnc.parts = 0;
      cnc.runStart = payload.timestamp ?? Date.now();
      cnc.estimateMs = cnc.program ? cnc.durations[cnc.program] ?? null : null;
      break;

    case 'PART_DONE':
      if (isNumber(payload.count)) cnc.parts = payload.count;
      break;

    case 'PROGRAM_END':
      cnc.lastProgram = {
        batch: payload.batch ?? null,
        name: cnc.program,
        result: payload.result ?? null,
        parts: payload.parts ?? cnc.parts,
        ms: payload.ms ?? null,
      };
      if (payload.result === 'ok' && isNumber(payload.ms) && cnc.program) {
        cnc.durations[cnc.program] = payload.ms;
      }
      cnc.runStart = null;
      break;

    case 'DONE':
      break;

    default:
      return false;  // tuntematon evt
  }

  if (isNumber(payload.seq)) cnc.seq = payload.seq;
  if (isNumber(payload.timestamp)) device.timestamp = payload.timestamp;
  device.state = frontendState(cnc);
  return true;
}

// --------------------------------------------------
// MQTT
// --------------------------------------------------

const mqttClient = mqtt.connect(MQTT_URL, {
  username: process.env.MQTT_USERNAME,
  password: process.env.MQTT_PASSWORD,
  reconnectPeriod: 1000,
  connectTimeout: 30000,
});

mqttClient.on('connect', () => {
  console.log('Connected to MQTT broker');

  mqttClient.subscribe('devices/+/telemetry', (err) => {
    if (err) {
      console.error('Telemetry subscription failed:', err);
      return;
    }

    console.log('Subscribed to device telemetry');
  });
});

mqttClient.on('error', (err) => {
  console.error('MQTT error:', err.message);
});

mqttClient.on('message', (topic, message) => {
  let payload;

  try {
    payload = JSON.parse(message.toString());
  } catch (err) {
    console.error(
      `Invalid JSON from MQTT topic ${topic}:`,
      message.toString()
    );

    return;
  }

  if (payload === null || typeof payload !== 'object') {
    console.log(`Invalid message from MQTT topic ${topic}`);
    return;
  }

  const parts = topic.split('/');

  // devices/{deviceId}/status
  // devices/{deviceId}/telemetry

  const deviceId = parts[1];
  const messageType = parts[2];

  const device = getDevice(deviceId);

  if (messageType === 'status') {
    if (!['IDLE', 'MOVING', 'ERROR'].includes(payload.state)) {
      console.log(`Invalid state from ${deviceId}:`, payload.state);
      return;
    }

    device.state = payload.state;
  }

  if (messageType === 'telemetry') {
    // CNC-laitteen tapahtuma (evt-kenttä) tai sijainti (x, y, timestamp)
    const ok = typeof payload.evt === 'string'
      ? handleEvent(device, payload)
      : handlePosition(device, payload);

    if (!ok) {
      console.log(`Invalid telemetry from ${deviceId}:`, payload);
      return;
    }

    device.lastSeen = Date.now();

    // LWT: laite ilmoitti katkenneen yhteyden
    if (device.kind === 'cnc' && device.cnc.online === 0) {
      device.state = 'OFFLINE';
    }
  }

  // Sijaintiviestejä tulee sekunnin välein: lokiin vain tapahtumat
  if (typeof payload.evt === 'string' || device.kind !== 'cnc') {
    console.log(
      `[${deviceId}] ${messageType}`,
      payload
    );
  }

  broadcast({
    type: 'device_update',
    device,
  });
});

// --------------------------------------------------
// Offline detection
// --------------------------------------------------

setInterval(() => {
  const now = Date.now();

  for (const device of devices.values()) {
    const limit = device.kind === 'cnc' ? OFFLINE_MS_CNC : OFFLINE_MS;

    if (
      device.lastSeen !== null &&
      now - device.lastSeen > limit &&
      device.state !== 'OFFLINE'
    ) {
      device.state = 'OFFLINE';

      console.log(`Device ${device.id} is OFFLINE`);

      broadcast({
        type: 'device_update',
        device,
      });
    }
  }
}, 1000);

// --------------------------------------------------
// HTTP API
// --------------------------------------------------

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    mqtt: mqttClient.connected,
  });
});

app.get('/api/devices', (req, res) => {
  res.json(Array.from(devices.values()));
});

// --------------------------------------------------
// Start server
// --------------------------------------------------

server.listen(PORT, () => {
  console.log(`Backend running on http://localhost:${PORT}`);
  console.log(`WebSocket running on ws://localhost:${PORT}/ws`);
});
