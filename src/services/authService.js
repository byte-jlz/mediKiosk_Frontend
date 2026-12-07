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
// The QR code is checked by the Pi (edge service), from the kiosk's own
// patient list - not by the cloud - so signing in works without internet.
// ============================================================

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
};

/**
 * QR sign-in, checked by the Pi (MQTT medikiosk/<kiosk>/auth/req -> auth/res).
 * The scanned value is `MEDIKIOSK:<token>` (see patientQr.js).
 * Resolves with the patient; throws an Error with `.reason` and a patient-friendly message.
 */
export async function patientLoginWithQr(scannedValue) {
  const fail = (reason) => Object.assign(new Error(LOGIN_MESSAGES[reason] || LOGIN_MESSAGES.no_answer), { reason });
  const token = parseQrPayload(scannedValue);
  if (!token) throw fail('not_medikiosk');
  const agent = await getSharedAgent();
  const res = await agent.patientLogin(token);
  if (!res?.ok || !res.patient?.id) throw fail(res?.reason === 'bad_request' ? 'unknown_code' : res?.reason);
  // The Pi keeps only the first name (privacy); the screens need nothing more.
  const patient = { id: res.patient.id, firstName: res.patient.name || '', lastName: '' };
  savePatientSession(patient);
  return { patient };
}
