// ============================================================
// KIOSK AGENT SERVICE (MQTT)
// ------------------------------------------------------------
// Talks to the kiosk agent on the Pi (MediKiosk_hardware/agent/kiosk_agent.py)
// over MQTT-over-WebSockets. The agent owns every sensor; this file only
// sends it commands and listens to what it reports:
//
//   medikiosk/<KIOSK_ID>/cmd     -> {action: "scan" | "confirm" | "cancel", ...}
//   medikiosk/<KIOSK_ID>/state   <- progress of the running scan (countdowns, "put the cuff on", ...)
//   medikiosk/<KIOSK_ID>/result  <- the final outcome of each scan
//   medikiosk/<KIOSK_ID>/status  <- agent online / busy (retained)
//   medikiosk/<KIOSK_ID>/qr      <- QR login: started / found (the code) / timeout / error
//   medikiosk/<KIOSK_ID>/edge/assessment <- the edge service: a patient's check-in was saved
//                                (status saved / incomplete / rejected - NEVER the risk tier)
//   medikiosk/<KIOSK_ID>/qr/preview <- JPEG preview of the QR cam (raw bytes)
//   medikiosk/<KIOSK_ID>/system  <- answers to staff commands (shutdown, staff PIN, developer options)
//   medikiosk/<KIOSK_ID>/dev     <- Developer options live data (weight while calibrating, BP camera readings)
//   medikiosk/<KIOSK_ID>/dev/bpcam/preview <- JPEG of the BP camera while its calibration screen is open
//   medikiosk/<KIOSK_ID>/live/temp <- live temperature (raw_c = before the offset, for calibrating)
//   medikiosk/<KIOSK_ID>/auth/req -> QR login: "who is this code?" (answered by the edge service on
//   medikiosk/<KIOSK_ID>/auth/res <-   the Pi, from its own patient list - works without internet)
//   medikiosk/<KIOSK_ID>/auth/remember -> what the CLOUD answered to an online QR login, so the Pi
//                                         keeps that patient for offline login (or turns a refused code off)
//
// The QR cam is opened by the AGENT (by its USB port), not by the browser:
// the BP cam is the same webcam model, so the browser can't tell them apart.
//
// Every message is documented in MediKiosk_hardware/agent/README.md.
// The kiosk NEVER subscribes to medikiosk/<id>/urgency - the risk level is
// for staff only.
//
//   VITE_MQTT_URL=ws://<pi-ip>:9001   (default: ws://<page host>:9001)
//   VITE_KIOSK_ID=K-01
// ============================================================
import { useEffect, useState } from 'react';
// MQTT broker over WebSockets (Mosquitto port 9001). Default: the same host as the page.
export const MQTT_URL =
  import.meta.env.VITE_MQTT_URL || `ws://${window.location.hostname || 'localhost'}:9001`;

export const KIOSK_ID = import.meta.env.VITE_KIOSK_ID || 'K-01';
const BASE = `medikiosk/${KIOSK_ID}`;

function newId() {
  return Math.random().toString(16).slice(2, 10);
}

/**
 * The MQTT connection to the agent. The app shares ONE of these (see
 * useKioskAgent below); screens never close it.
 */
class KioskAgentConnection {
  constructor(client) {
    this.client = client;
    this.listeners = new Map(); // scan id -> (kind, message) => void
    this.statusListeners = new Set();
    this.qrListeners = new Map(); // qr session id -> (msg) => void
    this.previewListeners = new Set(); // (Uint8Array jpeg) => void
    this.assessments = new Map(); // session id -> last edge/assessment message
    this.assessmentListeners = new Set();
    this.systemListeners = new Map(); // staff command id -> (msg) => void
    this.devListeners = new Set(); // Developer options live data
    this.devPreviewListeners = new Set(); // BP camera JPEG (calibration screen)
    this.liveTempListeners = new Set();
    this.authListeners = new Map(); // login request id -> (msg) => void
    this.status = null; // last agent status message
    this.connected = false;
  }

  _handle(topic, payload) {
    if (topic === `${BASE}/qr/preview`) {
      this.previewListeners.forEach((fn) => fn(payload)); // raw JPEG, not JSON
      return;
    }
    if (topic === `${BASE}/dev/bpcam/preview`) {
      this.devPreviewListeners.forEach((fn) => fn(payload)); // raw JPEG, not JSON
      return;
    }
    let msg;
    try {
      msg = JSON.parse(payload.toString());
    } catch {
      return;
    }
    const kind = topic.slice(BASE.length + 1); // "state" | "result" | "status" | "qr" | "edge/assessment"
    if (kind === 'edge/assessment') {
      if (msg.session) this.assessments.set(msg.session, msg);
      this.assessmentListeners.forEach((fn) => fn(msg));
      return;
    }
    if (kind === 'qr') {
      this.qrListeners.get(msg.id)?.(msg);
      return;
    }
    if (kind === 'auth/res') {
      this.authListeners.get(msg.reqId)?.(msg);
      return;
    }
    if (kind === 'system') {
      this.systemListeners.get(msg.id)?.(msg);
      return;
    }
    if (kind === 'dev') {
      this.devListeners.forEach((fn) => fn(msg));
      return;
    }
    if (kind === 'live/temp') {
      this.liveTempListeners.forEach((fn) => fn(msg));
      return;
    }
    if (kind === 'status') {
      this.status = msg;
      this.statusListeners.forEach((fn) => fn(msg));
      return;
    }
    const fn = this.listeners.get(msg.id);
    if (fn) fn(kind, msg);
  }

  onStatus(fn) {
    this.statusListeners.add(fn);
    if (this.status) fn(this.status);
    return () => this.statusListeners.delete(fn);
  }

  _send(cmd) {
    this.client.publish(`${BASE}/cmd`, JSON.stringify(cmd), { qos: 1 });
  }

  /**
   * Start a scan on the agent.
   *   vital    'bmi' | 'respirationSpo2Hr' | 'bloodPressure' | 'temperature'
   *   session  the backend session id (so the backend files the result),
   *            or null for a guest (the result is shown on screen only)
   *   onState  called with every `state` message for this scan
   * Returns { id, done } - `done` resolves with the agent's `result` message
   * (ok or not), or with { ok: false, rejected: true, error } if the agent
   * refused the command (e.g. busy).
   */
  /**
   * The edge service's answer for one check-in session (saved / incomplete / rejected).
   * Calls fn right away if the answer already arrived. Returns unsubscribe().
   */
  onAssessment(session, fn) {
    const own = (msg) => msg.session === session && fn(msg);
    this.assessmentListeners.add(own);
    if (this.assessments.has(session)) fn(this.assessments.get(session));
    return () => this.assessmentListeners.delete(own);
  }

  scan(vital, session, onState, extra = {}) {
    const id = newId();
    const done = new Promise((resolve) => {
      this.listeners.set(id, (kind, msg) => {
        if (kind === 'result') {
          this.listeners.delete(id);
          resolve(msg);
        } else if (kind === 'state') {
          if (msg.phase === 'rejected' && msg.vital === vital) {
            this.listeners.delete(id);
            resolve({ id, ok: false, rejected: true, error: msg.message });
            return;
          }
          onState?.(msg);
        }
      });
    });
    this._send({ action: 'scan', id, vital, session, ...extra }); // extra: { patient } for a signed-in patient
    return { id, done };
  }

  confirm(id, step) {
    this._send({ action: 'confirm', id, step });
  }

  cancel(id) {
    this._send(id ? { action: 'cancel', id } : { action: 'cancel' });
  }

  /**
   * Look for a QR code with the agent's QR cam.
   *   onEvent    called with every `qr` message: started | found {text} | timeout | error {error}
   *   onPreview  called with each JPEG preview frame (Uint8Array)
   * Returns stop() - call it when the screen goes away.
   */
  startQr({ onEvent, onPreview } = {}) {
    const id = newId();
    if (onEvent) this.qrListeners.set(id, onEvent);
    if (onPreview) this.previewListeners.add(onPreview);
    this._send({ action: 'qr_start', id });
    return () => {
      this.qrListeners.delete(id);
      if (onPreview) this.previewListeners.delete(onPreview);
      this._send({ action: 'qr_stop', id });
    };
  }

  /**
   * QR login, decided by the edge service on the Pi from its own patient list
   * (MediKiosk_hardware/edge/patient_auth.py) - so it works without internet.
   * Resolves with the Pi's answer:
   *   { ok: true, patient: { id, name } }
   *   { ok: false, reason: 'unknown_code' | 'inactive' | 'not_ready' | 'bad_request' }
   * or { ok: false, reason: 'no_answer' } if the Pi doesn't answer in time.
   */
  patientLogin(qrToken, timeoutMs = 6000) {
    const reqId = newId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.authListeners.delete(reqId);
        resolve({ ok: false, reason: 'no_answer' });
      }, timeoutMs);
      this.authListeners.set(reqId, (msg) => {
        clearTimeout(timer);
        this.authListeners.delete(reqId);
        resolve(msg);
      });
      // ts: the Pi ignores a request older than 15 s (this screen gave up on it long before)
      this.client.publish(`${BASE}/auth/req`, JSON.stringify({ reqId, qrToken, ts: Date.now() }), { qos: 0 });
    });
  }

  /**
   * Tell the Pi what the CLOUD answered to an online QR login (fire and forget):
   *   { ok: true, qrToken, patient: { id, name } } -> the Pi keeps this patient for offline login
   *   { ok: false, qrToken }                       -> the cloud refused the code: it stops working offline too
   * The Pi stores only the id, the first name and a hash of the code.
   */
  rememberCloudLogin(answer) {
    this.client.publish(`${BASE}/auth/remember`, JSON.stringify({ ...answer, ts: Date.now() }), { qos: 1 });
  }

  /**
   * Staff only: ask the agent to turn the Pi off. The AGENT checks the PIN
   * (the page never knows it) and refuses while a scan is running.
   *   onReply  called with every `system` answer for this request:
   *            { ok: true, message: 'shutting down' | 'simulated' } or { ok: false, message }
   *            (an ok can be followed by { ok: false } if the Pi refused to shut down)
   * Returns stop() - call it when the panel closes.
   */
  shutdown(pin, onReply) {
    const id = newId();
    this.systemListeners.set(id, onReply);
    this._send({ action: 'shutdown', id, pin });
    return () => this.systemListeners.delete(id);
  }

  /**
   * Staff only: the hidden PIN pad. The AGENT checks the PIN against the
   * shutdown PIN and the developer PIN and says what it opens:
   *   { ok: true, opens: 'shutdown' }
   *   { ok: true, opens: 'developer', token }   (send the token with every developer command)
   *   { ok: false, message }
   * Returns stop().
   */
  staffPin(pin, onReply) {
    const id = newId();
    this.systemListeners.set(id, onReply);
    this._send({ action: 'staff_pin', id, pin });
    return () => this.systemListeners.delete(id);
  }

  /** Close the developer session (Developer options screen closed). */
  devEnd(token) {
    this._send({ action: 'dev_end', id: newId(), token });
  }

  /**
   * Developer options: send one developer command (dev_cal_get, dev_cal_set,
   * dev_scale, dev_bpcam - see MediKiosk_hardware/agent/dev_tools.py) and wait
   * for its answer. Resolves with the agent's reply, or
   * { ok: false, message } if it doesn't answer in time.
   */
  devRequest(token, action, payload = {}, timeoutMs = 8000) {
    const id = newId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.systemListeners.delete(id);
        resolve({ ok: false, message: 'The kiosk agent didn’t answer.' });
      }, timeoutMs);
      this.systemListeners.set(id, (msg) => {
        clearTimeout(timer);
        this.systemListeners.delete(id);
        resolve(msg);
      });
      this._send({ ...payload, action, id, token });
    });
  }

  /** Developer options live data ({ kind: 'weight' | 'bpcam', ... }). Returns unsubscribe(). */
  onDev(fn) {
    this.devListeners.add(fn);
    return () => this.devListeners.delete(fn);
  }

  /** BP camera preview JPEG frames (Uint8Array) while its calibration screen is open. */
  onDevPreview(fn) {
    this.devPreviewListeners.add(fn);
    return () => this.devPreviewListeners.delete(fn);
  }

  /** Live temperature messages ({ object_c, raw_c, ambient_c, valid }). Returns unsubscribe(). */
  onLiveTemp(fn) {
    this.liveTempListeners.add(fn);
    return () => this.liveTempListeners.delete(fn);
  }

  close() {
    this.listeners.clear();
    this.systemListeners.clear();
    this.devListeners.clear();
    this.devPreviewListeners.clear();
    this.liveTempListeners.clear();
    this.authListeners.clear();
    this.qrListeners.clear();
    this.previewListeners.clear();
    this.statusListeners.clear();
    this.client.end(true);
  }
}

/** Connect to the broker; resolves with a KioskAgentConnection. */
export async function connectKioskAgent({ onConnectionChange } = {}) {
  const { default: mqtt } = await import('mqtt');
  const client = mqtt.connect(MQTT_URL, {
    clientId: `medikiosk-kiosk-${KIOSK_ID}-${newId()}`,
    reconnectPeriod: 2000,
    connectTimeout: 5000,
    clean: true,
  });
  const conn = new KioskAgentConnection(client);
  client.on('connect', () => {
    conn.connected = true;
    client.subscribe([`${BASE}/state`, `${BASE}/result`, `${BASE}/status`, `${BASE}/qr`, `${BASE}/edge/assessment`, `${BASE}/system`], {
      qos: 1,
    });
    client.subscribe(
      [`${BASE}/qr/preview`, `${BASE}/dev`, `${BASE}/dev/bpcam/preview`, `${BASE}/live/temp`, `${BASE}/auth/res`],
      { qos: 0 }
    );
    onConnectionChange?.('connected');
  });
  client.on('reconnect', () => onConnectionChange?.('reconnecting'));
  client.on('offline', () => {
    conn.connected = false;
    onConnectionChange?.('offline');
  });
  client.on('error', (err) => console.warn('[kioskAgent] MQTT error:', err.message));
  client.on('message', (topic, payload) => conn._handle(topic, payload));
  return conn;
}

// ---- ONE shared connection for the whole kiosk app ----
// Every screen uses the same MQTT connection, and it is never closed while the
// app runs. (Before, each screen opened its own and React closed it BEFORE the
// screen's own clean-up ran - so a screen's last message, e.g. "cancel this
// scan" or "stop the QR camera", went out on a closed connection and was lost.
// The agent then kept waiting for a tap on a screen that was gone and refused
// the next scan as "busy".)
let sharedPromise = null;
let sharedConn = null;
let sharedState = 'connecting';
let slateCleared = false;
const connectionListeners = new Set();

// When the kiosk app (re)loads - e.g. F5, or Chromium restarted mid-scan - the
// old page had no chance to cancel its scan, and the agent would keep waiting
// for it. The touchscreen is the kiosk's only screen, so on the app's FIRST
// connection we tell the agent to drop anything left over. (Not on later
// reconnects: that could be a live scan of this same page.)
function clearSlate() {
  if (slateCleared || !sharedConn || sharedState !== 'connected') return;
  slateCleared = true;
  sharedConn.cancel();
  sharedConn._send({ action: 'qr_stop' });
}

/** The kiosk's shared agent connection, for code outside React (e.g. authService.js). */
export function getSharedAgent() {
  if (!sharedPromise) {
    sharedPromise = connectKioskAgent({
      onConnectionChange: (c) => {
        sharedState = c;
        clearSlate();
        connectionListeners.forEach((fn) => fn(c));
      },
    }).then((c) => {
      sharedConn = c;
      clearSlate();
      return c;
    });
  }
  return sharedPromise;
}

/**
 * React hook: the kiosk's shared agent connection.
 * Returns { agent, connection, agentOnline, agentBusy, simulated }.
 */
export function useKioskAgent() {
  const [connection, setConnection] = useState(sharedState);
  const [status, setStatus] = useState(sharedConn?.status ?? null);
  const [agent, setAgent] = useState(sharedConn);

  useEffect(() => {
    let cancelled = false;
    let unsub = () => {};
    connectionListeners.add(setConnection);
    getSharedAgent().then((c) => {
      if (cancelled) return;
      setAgent(c);
      setConnection(sharedState);
      unsub = c.onStatus((s) => setStatus(s));
    });
    return () => {
      cancelled = true;
      unsub();
      connectionListeners.delete(setConnection);
      // the connection itself stays open for the next screen
    };
  }, []);

  return {
    agent,
    connection,
    agentOnline: Boolean(status?.online),
    agentBusy: Boolean(status?.busy),
    simulated: Boolean(status?.simulated),
  };
}
