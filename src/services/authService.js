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
// QR sign-in asks the CLOUD first (POST /api/patient/login-qr). Only when the
// cloud can't answer (no internet, server down or asleep, too slow) does the
// Pi check the code against the kiosk's own patient list - so signing in also
// works without internet. Every online login is passed on to the Pi, so a
// patient who signed in online once can also sign in offline.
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

// After this long without an answer from the cloud, the kiosk's own list is asked too.
const CLOUD_FIRST_MS = 8000;
// A sleeping server (e.g. a free Render plan) can take 30-60 s to wake up. When the kiosk's
// list doesn't know the code, the cloud is waited for up to this long in total.
const CLOUD_MAX_MS = 45000;

function tellPi(answer) {
  getSharedAgent()
    .then((agent) => agent.rememberCloudLogin(answer))
    .catch(() => {}); // the Pi not listening must never block a sign-in
}

// The cloud's answer: { kind: 'ok', patient, token } | { kind: 'no', reason } | { kind: 'down', status }.
// Whenever it comes (even after the kiosk list already decided), the Pi is told, so its list stays right.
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

// The kiosk's own list (MQTT auth/req -> auth/res, works without internet).
async function askKiosk(token) {
  const agent = await getSharedAgent();
  return agent.patientLogin(token);
}

/**
 * QR sign-in. The scanned value is `MEDIKIOSK:<token>` (see patientQr.js).
 *   1. the CLOUD answers (POST /api/patient/login-qr):
 *        yes -> signed in (and the Pi keeps this patient for offline login)
 *        no  -> refused - the kiosk's list is NOT asked, so a code the clinic turned off stays off
 *   2. no internet / server error -> the Pi checks its own list straight away
 *   3. no answer within 8 s (slow or sleeping server) -> the Pi checks its list; if the list doesn't
 *      know the code, keep waiting for the cloud (up to 45 s in total) - onSlowCloud() is called
 *      so the screen can say "still checking"
 * Resolves with { patient, via: 'cloud' | 'kiosk' }; throws an Error with `.reason`
 * and a patient-friendly message.
 */
export async function patientLoginWithQr(scannedValue, { onSlowCloud } = {}) {
  const fail = (reason) => Object.assign(new Error(LOGIN_MESSAGES[reason] || LOGIN_MESSAGES.no_answer), { reason });
  const token = parseQrPayload(scannedValue);
  if (!token) throw fail('not_medikiosk');

  const fromCloud = (ans) => {
    if (ans.kind === 'ok') {
      savePatientSession(ans.patient, ans.token);
      console.info('[login] signed in by the cloud');
      return { patient: ans.patient, via: 'cloud' };
    }
    throw fail(ans.reason);
  };
  const fromKiosk = (res) => {
    if (!res?.ok || !res.patient?.id) {
      const r = res?.reason;
      throw fail(r === 'unknown_code' || r === 'not_ready' || r === 'bad_request' ? 'offline_unknown' : r);
    }
    // The Pi keeps only the first name (privacy); the screens need nothing more.
    const patient = { id: res.patient.id, firstName: res.patient.name || '', lastName: '' };
    savePatientSession(patient);
    console.info('[login] signed in from the kiosk list');
    return { patient, via: 'kiosk' };
  };

  const cloud = askCloud(token);
  let slowTimer;
  const first = await Promise.race([
    cloud,
    new Promise((resolve) => {
      slowTimer = setTimeout(() => resolve({ kind: 'slow' }), CLOUD_FIRST_MS);
    }),
  ]);
  clearTimeout(slowTimer);

  if (first.kind === 'ok' || first.kind === 'no') return fromCloud(first);

  if (first.kind === 'down') {
    console.warn(`[login] the cloud can't answer (${first.status}) - checking the kiosk list`);
    return fromKiosk(await askKiosk(token));
  }

  // slow: the kiosk list first; if it knows this patient, no need to keep them waiting
  console.warn(`[login] no answer from the cloud after ${CLOUD_FIRST_MS / 1000} s - checking the kiosk list`);
  const local = await askKiosk(token);
  if (local?.ok && local.patient?.id) return fromKiosk(local);
  onSlowCloud?.();
  console.warn('[login] the kiosk list does not know this code - still waiting for the cloud');
  const late = await cloud;
  if (late.kind === 'ok' || late.kind === 'no') return fromCloud(late);
  return fromKiosk(local); // the cloud never answered: the kiosk list's answer stands
}
