import { initAuthCreds, BufferJSON, makeCacheableSignalKeyStore } from "@whiskeysockets/baileys";
import P from "pino";
import { getDb } from "./firebaseAdmin.js";

// One shop = one WhatsApp session for now. If this ever needs to serve more
// than one business, key everything below by a real session id instead.
//
// WA_SESSION_ID exists for testing on a laptop while production is live. Two
// processes on ONE session take it from each other (440, see reconnect.js) and
// production stops delivering; a second session id is a second linked device
// — scan once, and both run side by side safely.
const SESSION_ID = process.env.WA_SESSION_ID || "default";

const serialize = (value) => JSON.parse(JSON.stringify(value, BufferJSON.replacer));
const deserialize = (value) => JSON.parse(JSON.stringify(value), BufferJSON.reviver);

// Firestore doc IDs can't contain "/", which some signal key ids do (e.g. app
// state sync keys) — swap it out for something safe and reversible-enough
// (we never need to reverse it, only look it up by the same id again).
const keyDocId = (type, id) => `${type}--${id}`.replace(/\//g, "__");

/**
 * Whether the login is really being kept, for /health and the app's banner.
 *
 * A session that reads fine but never writes looks healthy until the host
 * restarts — then the number is logged out and every campaign stops until
 * somebody scans a QR code. That has to be visible before the restart.
 *
 *   restored   this start found a finished login in Firebase
 *   saved      the last write of the login succeeded (null: none tried yet)
 *   saveError  why the last write failed, in words
 */
export const sessionHealth = { id: SESSION_ID, restored: false, saved: null, saveError: null, savedAt: null };

function noteSaveFailure(err) {
  sessionHealth.saved = false;
  sessionHealth.saveError = err?.message || String(err);
}

/**
 * Same shape Baileys' own useMultiFileAuthState returns — { state, saveCreds }
 * — just backed by Firestore instead of local files, so the session survives
 * a host restart/redeploy with no local disk to lose (Render free tier wipes
 * it on every redeploy).
 */
export async function useFirestoreAuthState() {
  const db = getDb();
  const credsRef = db.doc(`waSessions/${SESSION_ID}`);
  const keysCol = db.collection(`waSessions/${SESSION_ID}/keys`);

  const credsSnap = await credsRef.get();
  const creds = credsSnap.exists ? deserialize(credsSnap.data().json) : initAuthCreds();
  sessionHealth.restored = Boolean(credsSnap.exists && creds.me?.id);

  const rawKeyStore = {
    async get(type, ids) {
      const data = {};
      await Promise.all(
        ids.map(async (id) => {
          const snap = await keysCol.doc(keyDocId(type, id)).get();
          if (snap.exists) data[id] = deserialize(snap.data().json);
        }),
      );
      return data;
    },
    async set(data) {
      const entries = Object.entries(data).flatMap(([type, idMap]) =>
        Object.entries(idMap).map(([id, value]) => ({ type, id, value })),
      );
      // Chunk well under Firestore's 500-ops-per-batch limit — signal key
      // updates are normally a handful at a time, but never assume that.
      for (let i = 0; i < entries.length; i += 400) {
        const batch = db.batch();
        for (const { type, id, value } of entries.slice(i, i + 400)) {
          const ref = keysCol.doc(keyDocId(type, id));
          if (value) batch.set(ref, { json: serialize(value) });
          else batch.delete(ref);
        }
        try {
          await batch.commit();
        } catch (err) {
          noteSaveFailure(err);
          throw err;
        }
      }
    },
  };

  const saveCreds = () =>
    credsRef.set({ json: serialize(creds) }).then(
      () => {
        sessionHealth.saved = true;
        sessionHealth.saveError = null;
        sessionHealth.savedAt = Date.now();
      },
      (err) => {
        noteSaveFailure(err);
        throw err;
      },
    );

  return {
    state: {
      creds,
      keys: makeCacheableSignalKeyStore(rawKeyStore, P({ level: "silent" })),
    },
    saveCreds,
  };
}

/** Wipes the stored session (creds + every key doc) so the next start()
 * generates a genuinely fresh QR — used on disconnect, and when the phone's
 * own "Remove linked device" invalidates the old creds. */
export async function clearSession() {
  const db = getDb();
  const credsRef = db.doc(`waSessions/${SESSION_ID}`);
  const keysCol = db.collection(`waSessions/${SESSION_ID}/keys`);

  const keyDocs = await keysCol.listDocuments();
  for (let i = 0; i < keyDocs.length; i += 400) {
    const batch = db.batch();
    for (const ref of keyDocs.slice(i, i + 400)) batch.delete(ref);
    await batch.commit();
  }
  await credsRef.delete();
}
