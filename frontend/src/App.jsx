import { useEffect, useState } from 'react';
import './App.css';

const BACKEND_WS = import.meta.env.VITE_BACKEND_WS || 'wss://vaski-projekti.onrender.com/ws';

// --------------------------------------------------
// Apufunktiot
// --------------------------------------------------

function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

function formatAgo(timestamp, now) {
  if (!timestamp) return '—';
  return `${formatDuration(now - timestamp)} ago`;
}

function formatClock(timestamp) {
  return timestamp
    ? new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '—';
}

function isCnc(device) {
  return device?.kind === 'cnc' && device.cnc;
}

// Backendin tila (IDLE, MOVING, ERROR, OFFLINE) näkyväksi tekstiksi
function stateLabel(device) {
  if (isCnc(device)) {
    return { MOVING: 'Running', IDLE: 'Idle', ERROR: 'Alarm', OFFLINE: 'Offline' }[device.state] ?? device.state;
  }
  return { MOVING: 'Moving', IDLE: 'Idle', ERROR: 'Error', OFFLINE: 'Offline' }[device.state] ?? device.state;
}

function deviceTitle(device) {
  const info = device.cnc?.info;
  if (info?.name) return info.name;
  if (info?.vendor) {
    return info.device && info.device !== 'tuntematon' ? `${info.vendor} ${info.device}` : info.vendor;
  }
  return device.id;
}

function shortId(id) {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

// Ajon kesto ja arvio jäljellä olevasta ajasta (arvio = saman ohjelman edellinen onnistunut ajo)
function runTiming(cnc, now) {
  if (!cnc?.runStart) return null;
  const elapsed = Math.max(0, now - cnc.runStart);
  const estimate = cnc.estimateMs;
  if (!estimate) return { elapsed, remaining: null, progress: null, over: false };
  return {
    elapsed,
    remaining: Math.max(0, estimate - elapsed),
    progress: Math.min(1, elapsed / estimate),
    over: elapsed > estimate,
  };
}

function remainingText(timing) {
  if (!timing || timing.remaining === null) return 'No estimate yet';
  if (timing.over) return 'Longer than last run';
  return `≈ ${formatDuration(timing.remaining)}`;
}

const RESULT_LABEL = { ok: 'Completed', error: 'Failed', stopped: 'Stopped' };

// --------------------------------------------------
// Pienet komponentit
// --------------------------------------------------

function StatusPill({ device, large }) {
  return (
    <span className={`pill pill-${device.state.toLowerCase()} ${large ? 'pill-large' : ''}`}>
      <span className="pill-dot" />
      {stateLabel(device)}
    </span>
  );
}

function Stat({ label, value, hint, tone }) {
  return (
    <div className={`stat ${tone ? `stat-${tone}` : ''}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value ?? '—'}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

function Field({ label, value, mono }) {
  return (
    <div className="field">
      <dt>{label}</dt>
      <dd className={mono ? 'mono' : ''}>{value ?? '—'}</dd>
    </div>
  );
}

// --------------------------------------------------
// CNC-laitteen näkymä (Juhon Pigeon / CNC-JSON)
// --------------------------------------------------

function CncView({ device, now }) {
  const cnc = device.cnc;
  const last = cnc.lastProgram;
  const info = cnc.info;
  const running = device.state === 'MOVING' || device.state === 'ERROR';
  const timing = runTiming(cnc, now);

  return (
    <>
      {cnc.alarm && (
        <div className="alarm" role="alert">
          <div className="alarm-icon">!</div>
          <div className="alarm-body">
            <div className="alarm-title">
              {cnc.alarm.code ?? 'Alarm'}
              {cnc.alarm.row && <span className="alarm-row">row {cnc.alarm.row}</span>}
            </div>
            {cnc.alarm.text && <div className="alarm-text">{cnc.alarm.text}</div>}
          </div>
          <div className="alarm-time">
            <div>{formatDuration(now - cnc.alarm.since)}</div>
            <div className="muted">since {formatClock(cnc.alarm.since)}</div>
          </div>
        </div>
      )}

      <div className="panel program-panel">
        <div className="program-head">
          <div>
            <div className="eyebrow">{running ? 'Running program' : 'Loaded program'}</div>
            <div className="program-name">{cnc.program ?? 'No program'}</div>
          </div>
          <div className="chips">
            {cnc.mode && <span className="chip">{cnc.mode}</span>}
            {cnc.state && <span className="chip chip-outline">{cnc.state}</span>}
          </div>
        </div>

        {timing && (
          <div className="run-progress">
            <div className="run-times">
              <div>
                <div className="stat-label">Run time</div>
                <div className="run-value">{formatDuration(timing.elapsed)}</div>
              </div>
              <div className="run-right">
                <div className="stat-label">Remaining</div>
                <div className={`run-value ${timing.over ? 'run-over' : ''}`}>{remainingText(timing)}</div>
              </div>
            </div>
            {timing.progress !== null && (
              <div className="bar">
                <div
                  className={`bar-fill ${timing.over ? 'bar-over' : ''} ${cnc.alarm ? 'bar-alarm' : ''}`}
                  style={{ width: `${Math.round(timing.progress * 100)}%` }}
                />
              </div>
            )}
            <div className="run-hint muted">
              {timing.remaining !== null
                ? `Estimate from last completed run (${formatDuration(cnc.estimateMs)})`
                : 'The estimate appears after the first completed run of this program'}
            </div>
          </div>
        )}

        <dl className="fields">
          <Field label="Current row" value={cnc.row} mono />
          <Field label="Batch" value={cnc.batch} mono />
          <Field label="Last update" value={formatAgo(device.lastSeen, now)} />
        </dl>
      </div>

      <div className="stats">
        <Stat label="Parts this run" value={cnc.parts} />
        <Stat
          label="Last run"
          value={last ? RESULT_LABEL[last.result] ?? last.result : '—'}
          hint={last?.name}
          tone={last ? (last.result === 'ok' ? 'good' : 'bad') : undefined}
        />
        <Stat label="Last run duration" value={last ? formatDuration(last.ms) : '—'} />
        <Stat label="Last run parts" value={last ? last.parts : '—'} />
      </div>

      <div className="panel device-panel">
        <div className="panel-title">Device</div>
        <dl className="fields">
          <Field label="Name" value={info?.name} />
          <Field label="Device ID" value={device.id} mono />
          <Field label="Vendor" value={info?.vendor} />
          <Field label="Model" value={info?.device} />
          <Field label="Runtime" value={info ? `${info.runtime ?? '—'} · ${info.app ?? '—'}` : null} />
        </dl>
      </div>
    </>
  );
}

// Muut laitteet (simuloidut): vain tila ja viimeisin viesti
function SimpleView({ device, now }) {
  return (
    <div className="panel">
      <dl className="fields">
        <Field label="Device ID" value={device.id} mono />
        <Field label="Last update" value={formatAgo(device.lastSeen, now)} />
      </dl>
    </div>
  );
}

// --------------------------------------------------
// Yleisnäkymä: kaikki laitteet kerralla, ongelmat ensin
// --------------------------------------------------

// vakavuus: alarm (punainen), warning (keltainen: tauko tai odottaa ehtoa), offline (harmaa), ok
function severity(device) {
  if (device.state === 'ERROR') return 'alarm';
  if (device.state === 'OFFLINE') return 'offline';
  if (['PAUSED', 'BLOCKED'].includes(device.cnc?.state)) return 'warning';
  return 'ok';
}

const SEVERITY_ORDER = { alarm: 0, warning: 1, offline: 2, ok: 3 };

function CloudIcon({ off }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <path
        d="M7 18h10.5a3.5 3.5 0 0 0 .4-7A5.5 5.5 0 0 0 7.4 9.6 4.2 4.2 0 0 0 7 18z"
        fill={off ? 'none' : 'currentColor'} stroke="currentColor" strokeWidth={off ? 1.6 : 0}
      />
      {off && <path d="M4 4l16 16" stroke="currentColor" strokeWidth="1.6" />}
    </svg>
  );
}

function SeverityIcon({ level }) {
  if (level === 'alarm') return <span className="sev-icon sev-alarm">!</span>;
  if (level === 'warning') return <span className="sev-icon sev-warning">!</span>;
  return <span className="sev-icon sev-none" />;
}

function DeviceRow({ device, now, onOpen }) {
  const cnc = device.cnc;
  const level = severity(device);
  const offline = device.state === 'OFFLINE';
  const timing = runTiming(cnc, now);

  let detail;
  if (cnc?.alarm) {
    detail = (
      <>
        <b>{cnc.alarm.code ?? 'Alarm'}</b>
        {cnc.alarm.row && ` · row ${cnc.alarm.row}`}
        {` · ${formatDuration(now - cnc.alarm.since)}`}
        {cnc.alarm.text && <div className="row-detail-sub">{cnc.alarm.text}</div>}
      </>
    );
  } else if (isCnc(device)) {
    detail = (
      <>
        <b>{cnc.program ?? 'No program'}</b>
        {cnc.row && ` · ${cnc.row}`}
        <div className="row-detail-sub">
          {timing
            ? `Running ${formatDuration(timing.elapsed)}${timing.remaining !== null ? ` · ${timing.over ? 'longer than last run' : `≈ ${formatDuration(timing.remaining)} left`}` : ''}`
            : cnc.lastProgram
            ? `Last run ${RESULT_LABEL[cnc.lastProgram.result] ?? cnc.lastProgram.result}, ${cnc.lastProgram.parts} parts, ${formatDuration(cnc.lastProgram.ms)}`
            : `Parts this run: ${cnc.parts}`}
        </div>
      </>
    );
  } else {
    detail = <span className="muted">Simulated device</span>;
  }

  return (
    <button className={`row row-${level}`} onClick={onOpen}>
      <SeverityIcon level={level} />

      <div className="row-conn">
        <CloudIcon off={offline} />
        <div>{offline ? formatAgo(device.lastSeen, now) : 'Online'}</div>
      </div>

      <div className="row-name">
        <div className="device-name">{deviceTitle(device)}</div>
        <div className="mono row-id">{device.id}</div>
      </div>

      <div className="row-detail">{detail}</div>

      <div className="row-right">
        <div className="tags">
          {isCnc(device) && <span className="tag">CNC</span>}
          {cnc?.mode && <span className="tag">{cnc.mode}</span>}
          {cnc?.state && <span className="tag">{cnc.state}</span>}
        </div>
        <div className="row-model">{cnc?.info?.runtime ?? ''}</div>
      </div>
    </button>
  );
}

function Overview({ devices, now, onOpen }) {
  const [search, setSearch] = useState('');
  const [onlyProblems, setOnlyProblems] = useState(false);

  const q = search.trim().toLowerCase();
  const shown = devices
    .filter((d) => !onlyProblems || severity(d) !== 'ok')
    .filter((d) =>
      !q ||
      d.id.toLowerCase().includes(q) ||
      deviceTitle(d).toLowerCase().includes(q) ||
      (d.cnc?.program ?? '').toLowerCase().includes(q)
    )
    .sort(
      (a, b) =>
        SEVERITY_ORDER[severity(a)] - SEVERITY_ORDER[severity(b)] ||
        deviceTitle(a).localeCompare(deviceTitle(b))
    );

  const count = (level) => devices.filter((d) => severity(d) === level).length;
  const alarms = devices.filter((d) => d.cnc?.alarm);

  return (
    <div className="overview">
      <div className="overview-main">
        <div className="toolbar">
          <input
            className="search"
            placeholder="Search devices or programs"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <label className="toggle">
            <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} />
            Only problems
          </label>
          <span className="muted toolbar-count">{shown.length} of {devices.length}</span>
        </div>

        {shown.length === 0 ? (
          <div className="empty-content">
            <h2>{devices.length === 0 ? 'No devices yet' : 'No matching devices'}</h2>
            <p>{devices.length === 0 ? 'Devices appear here when they send their first message.' : 'Change the search or filter.'}</p>
          </div>
        ) : (
          <div className="rows">
            {shown.map((device) => (
              <DeviceRow key={device.id} device={device} now={now} onOpen={() => onOpen(device.id)} />
            ))}
          </div>
        )}
      </div>

      <aside className="overview-side">
        <div className="panel">
          <div className="panel-title">Fleet status</div>
          <div className="fleet">
            <div className="fleet-item fleet-alarm"><b>{count('alarm')}</b>Alarm</div>
            <div className="fleet-item fleet-warning"><b>{count('warning')}</b>Paused / waiting</div>
            <div className="fleet-item fleet-ok"><b>{count('ok')}</b>Online</div>
            <div className="fleet-item fleet-offline"><b>{count('offline')}</b>Offline</div>
          </div>
        </div>

        <div className="panel">
          <div className="panel-title">Active alarms</div>
          {alarms.length === 0 ? (
            <p className="muted">No active alarms</p>
          ) : (
            <ul className="alarm-list">
              {alarms.map((d) => (
                <li key={d.id}>
                  <button onClick={() => onOpen(d.id)}>
                    <b>{d.cnc.alarm.code}</b>
                    <span className="muted">{deviceTitle(d)} · {formatDuration(now - d.cnc.alarm.since)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
    </div>
  );
}

// --------------------------------------------------
// Dashboard (ilman yhteyskoodia, käytetään myös mockupissa)
// --------------------------------------------------

export function Dashboard({ devices, connectionStatus }) {
  const [selectedDeviceId, setSelectedDeviceId] = useState(null);
  const [now, setNow] = useState(Date.now());

  // ajat ("3 s ago", hälytyksen kesto) päivittyvät, vaikka viestejä ei tulisi
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // null = yleisnäkymä
  const selectedDevice = devices.find((device) => device.id === selectedDeviceId);

  const counts = devices.reduce((acc, d) => {
    acc[d.state] = (acc[d.state] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <div className="brand-mark" />
          <div>
            <h1>Device Dashboard</h1>
          </div>
        </div>

        <div className="header-right">
          <div className="summary">
            <span className="summary-item"><b>{counts.MOVING ?? 0}</b> running</span>
            <span className="summary-item summary-bad"><b>{counts.ERROR ?? 0}</b> alarm</span>
            <span className="summary-item"><b>{counts.OFFLINE ?? 0}</b> offline</span>
          </div>
          <div className={`connection connection-${connectionStatus.toLowerCase()}`}>
            <span className="pill-dot" />
            Backend {connectionStatus.toLowerCase()}
          </div>
        </div>
      </header>

      <main className="layout">
        <aside className="sidebar">
          <div className="sidebar-header">
            <h2>Devices</h2>
            <span className="count">{devices.length}</span>
          </div>

          <button
            className={`device-item overview-item ${!selectedDevice ? 'selected' : ''}`}
            onClick={() => setSelectedDeviceId(null)}
          >
            <div className="device-main">
              <div className="device-name">Overview</div>
              <div className="device-sub">All devices</div>
            </div>
            {(counts.ERROR ?? 0) > 0 && <span className="badge-bad">{counts.ERROR}</span>}
          </button>

          {devices.length === 0 ? (
            <p className="empty">No devices connected</p>
          ) : (
            <div className="device-list">
              {devices.map((device) => (
                <button
                  key={device.id}
                  className={`device-item state-${device.state.toLowerCase()} ${
                    device.id === selectedDevice?.id ? 'selected' : ''
                  }`}
                  onClick={() => setSelectedDeviceId(device.id)}
                >
                  <div className="device-main">
                    <div className="device-name">{deviceTitle(device)}</div>
                    <div className="device-sub">
                      {isCnc(device)
                        ? device.cnc.alarm
                          ? device.cnc.alarm.code
                          : device.cnc.program ?? 'CNC'
                        : shortId(device.id)}
                    </div>
                  </div>
                  <StatusPill device={device} />
                </button>
              ))}
            </div>
          )}
        </aside>

        <section className="content">
          {!selectedDevice ? (
            <>
              <div className="device-header">
                <div>
                  <h2>Device overview</h2>
                  <p className="muted">Devices with an alarm come first. Click a device for details.</p>
                </div>
              </div>
              <Overview devices={devices} now={now} onOpen={setSelectedDeviceId} />
            </>
          ) : (
            <>
              <button className="back" onClick={() => setSelectedDeviceId(null)}>← Overview</button>
              <div className="device-header">
                <div>
                  <div className="eyebrow">{isCnc(selectedDevice) ? 'CNC machine' : 'Device'}</div>
                  <h2>{deviceTitle(selectedDevice)}</h2>
                </div>
                <StatusPill device={selectedDevice} large />
              </div>

              {isCnc(selectedDevice) ? (
                <CncView device={selectedDevice} now={now} />
              ) : (
                <SimpleView device={selectedDevice} now={now} />
              )}
            </>
          )}
        </section>
      </main>
    </div>
  );
}

// --------------------------------------------------
// App: WebSocket-yhteys backendiin
// --------------------------------------------------

function App() {
  const [devices, setDevices] = useState([]);
  const [connectionStatus, setConnectionStatus] = useState('CONNECTING');

  useEffect(() => {
    const ws = new WebSocket(BACKEND_WS);

    ws.onopen = () => setConnectionStatus('CONNECTED');
    ws.onclose = () => setConnectionStatus('DISCONNECTED');
    ws.onerror = () => setConnectionStatus('ERROR');

    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);

      if (message.type === 'devices') {
        setDevices(message.devices);
      }

      if (message.type === 'device_update') {
        setDevices((current) => {
          const exists = current.some((d) => d.id === message.device.id);
          return exists
            ? current.map((d) => (d.id === message.device.id ? message.device : d))
            : [...current, message.device];
        });
      }
    };

    return () => ws.close();
  }, []);

  return <Dashboard devices={devices} connectionStatus={connectionStatus} />;
}

export default App;
