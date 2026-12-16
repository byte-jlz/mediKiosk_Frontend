// ============================================================
// AUTH SERVICE (kiosk)
// ------------------------------------------------------------
// The kiosk only signs PATIENTS in, by scanning the QR code from the
// MediKiosk phone app. The signed-in patient is kept for ONE check-in
// and must be cleared when it ends (finish, cancel, back to Start),
// otherwise the next person at the kiosk would see the previous patient.
//
// The patient is kept in sessionStorage (not localStorage) so a kiosk
// reboot or browser restart always starts signed out.
//
// QR sign-in is decided by the Pi FIRST, from the kiosk's own patient list, so a
// known patient signs in with or without internet. The cloud is asked afterwards
// in the background, and a code it refuses is turned off on the Pi. Only a code
// the Pi can't accept (e.g. a first-time patient) waits for the cloud.
// ============================================================

import { request } from './apiClient';
import { getSharedAgent } from './kioskAgentService';
import { parseQrPayload } from './patientQr';

const PATIENT_KEY = 'mkKioskPatient';
const TOKEN_KEY = 'mkKioskPatientToken';

function store() {
  try {
    return window.sessionStorage;
  } catch {
    return null; // storage blocked - the patient just isn't remembered across a refresh
  }
}

export function savePatientSession(patient, token = '') {
  const s = store();
  if (!s) return;
  s.setItem(PATIENT_KEY, JSON.stringify(patient));
  if (token) s.setItem(TOKEN_KEY, token);
  else s.removeItem(TOKEN_KEY);
}

/** The patient signed in at the kiosk right now, or null for a guest. */
export function getCurrentPatient() {
  const s = store();
  if (!s) return null;
  try {
    const raw = s.getItem(PATIENT_KEY);
    const patient = raw ? JSON.parse(raw) : null;
    return patient?.id ? patient : null;
  } catch {
    return null;
  }
}

/** Signs the patient out of the kiosk. Call at Start, on cancel and on finish. */
export function clearPatientSession() {
  const s = store();
  if (!s) return;
  s.removeItem(PATIENT_KEY);
  s.removeItem(TOKEN_KEY);
  // Older builds kept the patient in localStorage - clear those too.
  try {
    ['mkPatientProfile', 'mkPatientProfiles', 'mkPatientActiveProfileId', 'mkPatientToken'].forEach((k) =>
      window.localStorage.removeItem(k)
    );
  } catch {
    // ignore
  }
}

// What the patient is told for each "no" from the Pi (English; the screen translates it with t()).
export const LOGIN_MESSAGES = {
  not_medikiosk: 'This QR code isn’t a MediKiosk code. Open the MediKiosk app and show your QR code.',
  unknown_code: 'QR code not recognized. Please ask the clinic staff for a new code.',
  inactive: 'This account can’t check in right now. Please ask the clinic staff for help.',
  not_ready: 'The kiosk isn’t ready to sign you in yet. Please ask the clinic staff, or continue as a guest.',
  no_answer: 'The kiosk couldn’t check your code. Please try again, or ask the clinic staff.',
  too_many: 'Too many tries at this kiosk. Please wait a few minutes, or ask the clinic staff.',
  offline_unknown:
    'Can’t reach the clinic server, and this kiosk doesn’t know your code yet. Please continue as a guest, or ask the clinic staff.',
};

// The Pi answers from its own database, so it is quick; give up on it after this long.
const KIOSK_MAX_MS = 3000;
// After this long without an answer from the cloud, the screen says "still checking".
const CLOUD_SLOW_MS = 8000;
// A sleeping server (e.g. a free Render plan) can take 30-60 s to wake up.
const CLOUD_MAX_MS = 45000;

function tellPi(answer) {
  getSharedAgent()
    .then((agent) => agent.rememberCloudLogin(answer))
    .catch(() => {}); // the Pi not listening must never block a sign-in
}

// The cloud's answer: { kind: 'ok', patient, token } | { kind: 'no', reason } | { kind: 'down', status }.
// Whenever it comes (also after the Pi already signed the patient in), the Pi is told, so its list stays right.
async function askCloud(token) {
  try {
    const res = await request('POST', '/patient/login-qr', { qrToken: token }, { timeoutMs: CLOUD_MAX_MS });
    const p = res?.patient;
    if (!p?.id) return { kind: 'down', status: 'no patient in the answer' };
    tellPi({ ok: true, qrToken: token, patient: { id: p.id, name: p.firstName || '' } });
    return { kind: 'ok', token: res.token || '', patient: { id: p.id, firstName: p.firstName || '', lastName: p.lastName || '' } };
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      tellPi({ ok: false, qrToken: token }); // unknown, replaced or deactivated: off here too
      return { kind: 'no', reason: err.status === 403 ? 'inactive' : 'unknown_code' };
    }
    if (err.status === 429) return { kind: 'no', reason: 'too_many' };
    if (err.status === 400 || err.status === 422) return { kind: 'no', reason: 'unknown_code' };
    // 0 (no internet / no answer), 404 (wrong address), 5xx (server down): the cloud can't decide
    return { kind: 'down', status: err.status || 'no answer' };
  }
}

// The kiosk's own list (MQTT auth/req -> auth/res, works without internet). Never throws.
async function askKiosk(token) {
  try {
    const agent = await getSharedAgent();
    return await agent.patientLogin(token, KIOSK_MAX_MS);
  } catch {
    return { ok: false, reason: 'no_answer' };
  }
}

/**
 * QR sign-in. The scanned value is `MEDIKIOSK:<token>` (see patientQr.js).
 *   1. the PI knows the code -> signed in at once. The cloud is then asked in the background:
 *        if it says no (replaced / deactivated / deleted), the Pi turns the code off for next time
 *   2. the Pi doesn't accept it (first time here, turned off, or not answering) -> the CLOUD decides:
 *        yes -> signed in (and the Pi keeps this patient for next time)
 *        no  -> refused
 *   3. ...and the cloud can't be reached either -> refused with the Pi's reason
 * onSlowCloud() is called when step 2 takes long, so the screen can say "still checking".
 * Resolves with { patient, via: 'kiosk' | 'cloud' }; throws an Error with `.reason`
 * and a patient-friendly message.
 */
export async function patientLoginWithQr(scannedValue, { onSlowCloud } = {}) {
  const fail = (reason) => Object.assign(new Error(LOGIN_MESSAGES[reason] || LOGIN_MESSAGES.no_answer), { reason });
  const token = parseQrPayload(scannedValue);
  if (!token) throw fail('not_medikiosk');

  const local = await askKiosk(token);
  if (local?.ok && local.patient?.id) {
    // The Pi keeps only the first name (privacy); the screens need nothing more.
    const patient = { id: local.patient.id, firstName: local.patient.name || '', lastName: '' };
    savePatientSession(patient);
    console.info('[login] signed in from the kiosk list');
    askCloud(token); // not awaited: the patient never waits for it (it never throws)
    return { patient, via: 'kiosk' };
  }

  console.info(`[login] the kiosk list can't sign this code in (${local?.reason}) - asking the cloud`);
  const slowTimer = setTimeout(() => onSlowCloud?.(), CLOUD_SLOW_MS);
  const cloud = await askCloud(token);
  clearTimeout(slowTimer);

  if (cloud.kind === 'ok') {
    savePatientSession(cloud.patient, cloud.token);
    console.info('[login] signed in by the cloud');
    return { patient: cloud.patient, via: 'cloud' };
  }
  if (cloud.kind === 'no') throw fail(cloud.reason);

  console.warn(`[login] the cloud can't answer (${cloud.status})`);
  const reason = local?.reason;
  throw fail(reason === 'unknown_code' || reason === 'not_ready' || reason === 'bad_request' ? 'offline_unknown' : reason);
}
