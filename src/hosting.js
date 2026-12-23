/**
 * Living on a free host: staying awake, and saying when the setup will lose
 * something on the next restart.
 *
 * Render's free plan puts a web service to sleep after 15 minutes without a
 * request. Asleep, nothing runs: the WhatsApp link drops, scheduled campaigns
 * stop, replies are not received, and the web app's first click after a quiet
 * spell fails with "Cannot reach the server" while it wakes. A request to our
 * own public address every 10 minutes counts as traffic and keeps it up.
 */
import { DEMO_MODE, STORE_KIND } from "./store/index.js";
import { sessionHealth } from "./firestoreAuthState.js";

const PING_MS = 10 * 60 * 1000;

/** Our public address: Render sets RENDER_EXTERNAL_URL; any host can set KEEP_AWAKE_URL. */
export function publicUrl() {
  return (process.env.KEEP_AWAKE_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
}

export function keepAwakeEnabled() {
  return Boolean(publicUrl()) && !/^(0|false|no|off)$/i.test(process.env.KEEP_AWAKE || "");
}

let timer = null;

export function startKeepAwake() {
  if (timer || !keepAwakeEnabled()) return;
  const url = `${publicUrl()}/health`;
  const ping = async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { "x-keep-awake": "1" } });
      if (!res.ok) console.warn(`[keep-awake] ${url} answered ${res.status}`);
    } catch (err) {
      console.warn(`[keep-awake] could not reach ${url}: ${err.message}`);
    }
  };
  timer = setInterval(ping, PING_MS);
  console.log(`[keep-awake] pinging ${url} every ${PING_MS / 60000} minutes so the host does not sleep`);
}

/** Running on a host whose disk is wiped on every deploy and restart. */
const onEphemeralHost = () => Boolean(process.env.RENDER);

/**
 * Problems with the setup itself, in words the owner can act on. Empty when
 * all is well. Shown by /health and as a banner in the web app.
 */
export function setupWarnings() {
  if (DEMO_MODE) return [];
  const out = [];
  if (sessionHealth.saved === false) {
    out.push(
      "The WhatsApp login could not be saved to Firebase" +
        (sessionHealth.saveError ? ` (${sessionHealth.saveError})` : "") +
        ". After the server restarts you will have to scan the QR code again. " +
        "Check FIREBASE_SERVICE_ACCOUNT_KEY and FIRESTORE_DATABASE_ID on the server.",
    );
  }
  if (onEphemeralHost() && STORE_KIND !== "firestore") {
    out.push(
      `Clients, broadcasts and chats are kept on the server's temporary disk (DATA_STORE=${STORE_KIND}), ` +
        "which Render erases on every restart. Set DATA_STORE=firestore on Render.",
    );
  }
  return out;
}

/** For /health: enough to tell a working setup from a broken one, nothing secret. */
export function hostingReport() {
  return {
    store: STORE_KIND,
    keepAwake: keepAwakeEnabled(),
    session: {
      restored: sessionHealth.restored,
      saved: sessionHealth.saved,
    },
  };
}
