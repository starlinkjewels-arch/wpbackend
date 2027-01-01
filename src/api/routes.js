/**
 * The web app's API. Everything under /api, and all of it behind requireUser.
 *
 * Errors come back as { error, code } with a status that says whose move it
 * is: 4xx for something the person can fix (the message says how), 409 when
 * the thing is in the wrong state for that action, 503 while data is loading.
 */
import express from "express";
import wa from "../wa.js";
import { DEMO_MODE, STORE_KIND } from "../store/index.js";
import { login, isSignedIn, requireUser, signedMediaQuery, mediaSignatureValid } from "../auth.js";
import { campaigns, contacts, conversations, mediaIndex, dataState } from "../data/collections.js";
import * as C from "../data/contacts.js";
import * as Camp from "../data/campaigns.js";
import * as T from "../data/templates.js";
import * as Inbox from "../data/inbox.js";
import { getSettings, updateSettings, publicSettings, applySafeMode, safeModeStatus, AI_MODELS, AI_TONES } from "../data/settings.js";
import * as Writer from "../ai/writer.js";
import { startJob, jobStatus, cancelJob, campaignContacts } from "../ai/jobs.js";
import { loadDrafts, setDraft, removeDraft, messageHash } from "../data/aiDrafts.js";
import { getDay, todayKey, lastDays, bump } from "../data/stats.js";
import { saveMedia, getMedia, deleteMedia, MAX_MEDIA_BYTES } from "../data/media.js";
import { runner, pauseCampaign, resumeCampaign, cancelCampaign, retryFailed, getRecipients, estimateFinish, sendTest, followUp } from "../engine/runner.js";
import { accountHealth } from "../engine/health.js";
import * as G from "../data/groups.js";
import * as B from "../data/batches.js";
import { groups as groupsCol } from "../data/collections.js";
import { postToStatus, listStatusPosts, statusAudienceCount } from "../data/statusPosts.js";
import { startVerify, verifyStatus, cancelVerify } from "../engine/verify.js";
import { dailyCap } from "../engine/rules.js";
import { renderMessage, varsForContact, missingVarCounts, BUILT_IN_VARS } from "../engine/personalize.js";
import { estimateDurationMs, SPEEDS } from "../engine/rules.js";
import { formatPhone } from "../phone.js";
import { setupWarnings } from "../hosting.js";
import * as L from "../data/leadLinks.js";
import { leadBoard, setLead } from "../engine/leads.js";
import { totalSavings, campaignSavings, MARKETING_RATES, DEFAULT_RATE, RATES_AS_OF, USD_INR } from "../engine/savings.js";

/** The business's WhatsApp number: live when connected, else the last one seen. */
function businessPhone() {
  const live = wa.state.phone;
  if (live && dataState.ready && getSettings().businessPhone !== live) {
    updateSettings({ businessPhone: live }).catch(() => {});
  }
  return live || (dataState.ready ? getSettings().businessPhone : "") || null;
}

export const api = express.Router();

/** Async route, errors turned into the JSON shape above. */
const h = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (err) {
    const status = err.status ?? (err.code === "NOT_CONNECTED" ? 409 : err.code === "NOT_ON_WHATSAPP" ? 422 : 500);
    if (status >= 500) console.error(`[api] ${req.method} ${req.path} failed:`, err);
    // Only signed-in staff reach these routes, so the real cause is shown:
    // "Something went wrong" alone gave nobody anything to act on.
    const detail = String(err?.message || err || "").slice(0, 240);
    res.status(status).json({
      error: status >= 500 && !err.code ? `Something went wrong — please try again. (Details: ${detail || "unknown error"})` : err.message,
      code: err.code ?? null,
    });
  }
};

/* ── Sign in ─────────────────────────────────────────────────────────── */

api.post("/auth/login", express.json(), login);
api.get("/auth/me", (req, res) => res.json({ signedIn: isSignedIn(req), demo: DEMO_MODE }));

/* An attachment, opened by an <img> or <video> tag — which cannot send the
   session header, so the link carries its own short-lived signature instead. */
api.get("/media/:id", async (req, res, next) => {
  if (!mediaSignatureValid(req.params.id, req.query.sig)) return next();
  try {
    const m = await getMedia(req.params.id);
    if (!m) return res.status(404).json({ error: "File not found", code: "NOT_FOUND" });
    res.set({
      "Content-Type": m.meta.mimetype,
      "Content-Disposition": `inline; filename="${encodeURIComponent(m.meta.name)}"`,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    res.send(m.buffer);
  } catch (err) {
    next(err);
  }
});

api.use(requireUser);

/* Everything past here reads the cached data. Until it has loaded, say so
   rather than answering with an empty client list that looks real. */
api.use((req, res, next) => {
  if (dataState.ready || req.path === "/status") return next();
  res.status(503).json({ error: dataState.error ? `Could not load data: ${dataState.error}` : "Starting up — try again in a moment", code: "NOT_READY" });
});

/* ── Status: polled by every page ────────────────────────────────────── */

function waStatus() {
  const s = wa.state;
  return {
    status: s.status,
    phone: s.phone,
    phoneDisplay: s.phone ? formatPhone(s.phone) : null,
    qr: s.status === "qr" ? s.qrDataUrl : null,
    halted: Boolean(s.halted),
    error: s.lastError,
  };
}

api.get("/status", (_req, res) => {
  if (dataState.ready) businessPhone(); // remember the number for lead links
  const settings = dataState.ready ? getSettings() : null;
  res.json({
    demo: DEMO_MODE,
    store: STORE_KIND,
    dataReady: dataState.ready,
    dataError: dataState.error,
    wa: waStatus(),
    unread: dataState.ready ? Inbox.unreadTotal() : 0,
    hotWaiting: dataState.ready ? leadBoard({ limit: 0 }).counts.hotWaiting : 0,
    runner: { activeId: runner.activeId, waiting: runner.waiting },
    sentToday: dataState.ready ? getDay(todayKey()).sent : 0,
    // First messages to new clients today, against Safe mode's separate cap.
    firstContactsToday: dataState.ready ? getDay(todayKey()).firstContacts : 0,
    // Today's real cap: lower than the setting while warm-up is on.
    dailyLimit: settings ? dailyCap(settings).limit : null,
    warmupDay: settings ? dailyCap(settings).day : null,
    businessName: settings?.businessName ?? "",
    warnings: setupWarnings(),
  });
});

api.post("/wa/disconnect", h(async () => {
  await wa.disconnect();
}));

/* ── Home ────────────────────────────────────────────────────────────── */

api.get("/dashboard", h(async () => {
  const settings = getSettings();
  const all = Camp.listCampaigns();
  const recentInquiries = contacts
    .all()
    .filter((c) => c.source === "inbound")
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .slice(0, 6);
  return {
    counts: C.contactCounts(),
    today: getDay(todayKey()),
    dailyLimit: settings.dailyLimit,
    chart: lastDays(14),
    active: all.filter((c) => ["running", "queued", "paused"].includes(c.status)).slice(0, 4).map(view),
    upcoming: all.filter((c) => c.status === "scheduled").slice(0, 5).map(view),
    recent: all.filter((c) => c.status === "completed").slice(0, 3).map(view),
    recentInquiries,
    unread: Inbox.unreadTotal(),
    health: accountHealth(),
    leads: { ...leadBoard({ limit: 6 }), alertHours: settings.leadRadar.alertHours, enabled: settings.leadRadar.enabled },
    savings: await totalSavings(),
    onboarding: {
      connected: wa.state.status === "connected",
      hasContacts: contacts.size > 0,
      hasCampaign: campaigns.size > 0,
      dismissed: settings.onboardingDismissed,
    },
  };
}));

/* ── Clients ─────────────────────────────────────────────────────────── */

const filtersFrom = (q) => ({
  q: q.q ?? "",
  tag: q.tag ? String(q.tag).split(",").filter(Boolean) : [],
  status: q.status ?? "all",
  source: q.source ?? "",
  batch: q.batch ?? "",
});

api.get("/contacts", h((req) => ({
  ...C.listContacts({ ...filtersFrom(req.query), page: req.query.page, pageSize: req.query.pageSize, sort: req.query.sort }),
  counts: C.contactCounts(),
})));

api.get("/contacts/ids", h((req) => ({ ids: C.filterContacts(filtersFrom(req.query)).map((c) => c.id) })));

/* Checking numbers on WhatsApp before a campaign. */
api.get("/contacts/verify", h(() => ({ job: verifyStatus() })));
api.post("/contacts/verify", express.json({ limit: "5mb" }), h((req) => {
  const { ids: given, filter, force } = req.body ?? {};
  const ids = Array.isArray(given) ? given.map(String) : C.filterContacts(filtersFrom(filter ?? {})).map((c) => c.id);
  return { job: startVerify(ids, { force: Boolean(force) }) };
}));
api.post("/contacts/verify/cancel", h(() => { cancelVerify(); return { job: verifyStatus() }; }));
api.get("/contacts/export", h((req) => ({ items: C.filterContacts(filtersFrom(req.query)) })));
api.get("/contacts/meta", h(() => ({
  tags: C.tagSummary(),
  fields: C.customFields(),
  builtIn: BUILT_IN_VARS,
  counts: C.contactCounts(),
  batches: B.listBatches().map((b) => ({ id: b.id, name: b.name, color: b.color, members: b.members })),
})));

api.get("/contacts/:id", h((req) => {
  const c = contacts.get(req.params.id);
  if (!c) throw C.fail("Client not found", "NOT_FOUND", 404);
  return c;
}));

api.post("/contacts", express.json(), h((req) => C.createContact(req.body ?? {})));
api.put("/contacts/:id", express.json(), h((req) => C.updateContact(req.params.id, req.body ?? {})));
api.delete("/contacts/:id", h(async (req) => ({ deleted: await C.deleteContacts([req.params.id]) })));

/** One endpoint for everything the bulk-action bar does. */
api.post("/contacts/bulk", express.json({ limit: "5mb" }), h(async (req) => {
  const { action, ids: given, filter, tags } = req.body ?? {};
  const ids = Array.isArray(given) ? given.map(String) : C.filterContacts(filtersFrom(filter ?? {})).map((c) => c.id);
  switch (action) {
    case "delete": return { count: await C.deleteContacts(ids) };
    case "addTags": return { count: await C.tagContacts(ids, { add: tags }) };
    case "removeTags": return { count: await C.tagContacts(ids, { remove: tags }) };
    case "optOut": return { count: await C.setOptedOut(ids, true) };
    case "optIn": return { count: await C.setOptedOut(ids, false) };
    case "resetInvalid": {
      const patches = ids.filter((id) => contacts.get(id)?.waStatus === "invalid").map((id) => ({ id, patch: { waStatus: "unknown" } }));
      await contacts.patchMany(patches);
      return { count: patches.length };
    }
    default: throw C.fail("Unknown action");
  }
}));

api.post("/tags/rename", express.json(), h(async (req) => ({ count: await C.renameTag(String(req.body?.from ?? ""), String(req.body?.to ?? "").trim()) })));

const importBody = express.json({ limit: "25mb" });
api.post("/contacts/import/preview", importBody, h((req) => {
  const { rows, mapping, options } = req.body ?? {};
  return C.analyzeImport(rows, mapping, options);
}));
api.post("/contacts/import/commit", importBody, h((req) => {
  const { rows, mapping, options } = req.body ?? {};
  return C.commitImport(rows, mapping, options);
}));

/* ── Who a campaign would reach, and what they would read ────────────── */

api.post("/audience/preview", express.json({ limit: "5mb" }), h((req) => {
  const { audience, message } = req.body ?? {};
  const { eligible, excluded } = C.resolveAudience(audience);
  const settings = getSettings();
  return {
    count: eligible.length,
    excluded,
    sample: eligible.slice(0, 8).map((c) => ({ id: c.id, name: c.name, company: c.kind === "group" ? `${c.size ?? 0} members` : c.company, phone: c.phone, isGroup: c.kind === "group" })),
    // Client variables mean nothing to a group; only {{group_name}} is filled.
    missing: message && audience?.mode !== "groups" ? missingVarCounts(message, eligible) : [],
    estimateMs: estimateDurationMs(eligible.length, settings.minDelay, settings.maxDelay),
  };
}));

api.post("/render", express.json(), h((req) => {
  const { message, contactId } = req.body ?? {};
  const settings = getSettings();
  const group = contactId && String(contactId).endsWith("@g.us") ? groupsCol.get(contactId) : null;
  if (group) {
    return { text: renderMessage(message, { groupname: group.name, businessname: settings.businessName }), contact: { id: group.id, name: group.name } };
  }
  const sample = (contactId && contacts.get(contactId)) || contacts.all()[0] || { name: "Rahul Mehta", company: "Mehta Gems", city: "Dubai", country: "AE" };
  return { text: renderMessage(message, varsForContact(sample, { business_name: settings.businessName })), contact: { id: sample.id ?? null, name: sample.name } };
}));

/* ── Campaigns ───────────────────────────────────────────────────────── */

/** An attachment as the web app sees it, with a link it can open. */
export function mediaView(m) {
  if (!m) return null;
  return { id: m.id, name: m.name, kind: m.kind, mimetype: m.mimetype, size: m.size, url: `/api/media/${m.id}?${signedMediaQuery(m.id)}` };
}

function view(c) {
  const out = {
    ...c,
    media: c.mediaId ? mediaView(mediaIndex.get(c.mediaId)) : null,
    waiting: runner.waiting?.campaignId === c.id && (c.status === "running" || c.status === "queued") ? runner.waiting : null,
    eta: estimateFinish(c),
  };
  if (!c.materialized) out.audienceCount = C.resolveAudience(c.audience).eligible.length;
  return out;
}

api.get("/campaigns", h((req) => ({ items: Camp.listCampaigns({ status: req.query.status }).map(view), speeds: SPEEDS })));
api.get("/campaigns/:id", h((req) => {
  const c = campaigns.get(req.params.id);
  if (!c) throw C.fail("Campaign not found", "NOT_FOUND", 404);
  return view(c);
}));
api.get("/campaigns/:id/savings", h(async (req) => {
  const c = campaigns.get(req.params.id);
  if (!c) throw C.fail("Campaign not found", "NOT_FOUND", 404);
  const s = await campaignSavings(c);
  return { ...s, inr: Math.round(s.usd * USD_INR), groups: c.audience?.mode === "groups" };
}));
api.get("/campaigns/:id/recipients", h((req) => getRecipients(req.params.id, req.query)));
api.post("/campaigns", express.json({ limit: "5mb" }), h(async (req) => view(await Camp.createCampaign(req.body ?? {}))));
api.put("/campaigns/:id", express.json({ limit: "5mb" }), h(async (req) => view(await Camp.updateCampaign(req.params.id, req.body ?? {}))));
api.delete("/campaigns/:id", h(async (req) => { await Camp.deleteCampaign(req.params.id); }));
api.post("/campaigns/:id/pause", h(async (req) => view(await pauseCampaign(req.params.id))));
api.post("/campaigns/:id/resume", h(async (req) => view(await resumeCampaign(req.params.id))));
api.post("/campaigns/:id/cancel", h(async (req) => view(await cancelCampaign(req.params.id))));
api.post("/campaigns/:id/retry", h(async (req) => retryFailed(req.params.id)));
api.post("/campaigns/:id/duplicate", h(async (req) => view(await Camp.duplicateCampaign(req.params.id))));
api.post("/campaigns/:id/follow-up", express.json(), h(async (req) => view(await followUp(req.params.id, req.body?.segment))));
api.post("/test-message", express.json(), h((req) => sendTest(req.body ?? {})));

/* ── Attachments ─────────────────────────────────────────────────────── */

api.post(
  "/media",
  express.raw({ type: () => true, limit: MAX_MEDIA_BYTES + 1024 }),
  h(async (req) => {
    const name = decodeURIComponent(req.get("x-file-name") ?? "file");
    const m = await saveMedia(req.body, { name, mimetype: req.get("content-type") });
    return mediaView(m);
  }),
);

api.delete("/media/:id", h(async (req) => {
  const inUse = campaigns.all().some((c) => c.mediaId === req.params.id && !Camp.FINISHED.has(c.status));
  if (!inUse) await deleteMedia(req.params.id);
  return { deleted: !inUse };
}));

/* ── Templates ───────────────────────────────────────────────────────── */

api.get("/templates", h(() => ({ items: T.listTemplates().map((t) => ({ ...t, media: t.mediaId ? mediaView(mediaIndex.get(t.mediaId)) : null })) })));
api.post("/templates", express.json(), h((req) => T.createTemplate(req.body ?? {})));
api.put("/templates/:id", express.json(), h((req) => T.updateTemplate(req.params.id, req.body ?? {})));
api.delete("/templates/:id", h(async (req) => { await T.deleteTemplate(req.params.id); }));

/* ── Inbox ───────────────────────────────────────────────────────────── */

api.get("/conversations", h((req) => ({
  items: Inbox.listConversations({ q: req.query.q, filter: req.query.filter }, (p) => contacts.get(p)).slice(0, 300),
  unread: Inbox.unreadTotal(),
})));

api.get("/conversations/:key", h(async (req) => {
  const key = req.params.key;
  const conv = conversations.get(key);
  const contact = contacts.get(key);
  if (!conv && !contact) throw C.fail("Conversation not found", "NOT_FOUND", 404);
  const messages = await Inbox.getMessages(key);
  await Inbox.markRead(key);
  return { key, conversation: conv, contact, messages };
}));

api.put("/conversations/:key/lead", express.json(), h((req) => setLead(req.params.key, req.body ?? {})));

api.post("/conversations/:key/read", h(async (req) => { await Inbox.markRead(req.params.key); }));

api.post("/conversations/:key/send", express.json(), h(async (req) => {
  const key = req.params.key;
  const text = String(req.body?.text ?? "").trim();
  const mediaId = req.body?.mediaId;
  if (!text && !mediaId) throw C.fail("Type a message first");
  const conv = conversations.get(key);
  const contact = contacts.get(key);
  const phone = /^\d+$/.test(key) ? key : null;
  let media;
  if (mediaId) {
    const m = await getMedia(mediaId);
    if (!m) throw C.fail("The attached file is missing");
    media = { buffer: m.buffer, mimetype: m.meta.mimetype, fileName: m.meta.name };
  }
  const res = await wa.sendMessage({ phone, jid: conv?.jid ?? undefined, message: text, media });
  const at = Date.now();
  await Inbox.logMessage({
    phone: key, jid: conv?.jid, dir: "out", text, id: res.messageId ?? undefined, at,
    name: contact?.name ?? conv?.name, manual: true,
    mediaType: media ? (media.mimetype.startsWith("image/") ? "Photo" : media.mimetype.startsWith("video/") ? "Video" : media.fileName) : undefined,
  });
  await bump("sent");
  if (contact) await contacts.patch(key, { lastMessageAt: at, waStatus: "valid" });
  return { ok: true, messageId: res.messageId };
}));

/* ── Settings ────────────────────────────────────────────────────────── */

// The Sarvam key is never sent back — see publicSettings().
api.get("/settings", h(() => publicSettings()));
api.put("/settings", express.json(), h(async (req) => publicSettings(await updateSettings(req.body ?? {}))));
/* Safe mode: which protections are on, and one button to switch them all on. */
api.get("/settings/safe-mode", h(() => safeModeStatus()));
api.post("/settings/safe-mode", h(async () => {
  await applySafeMode();
  return { settings: publicSettings(), safeMode: safeModeStatus() };
}));

/* ── AI writer ───────────────────────────────────────────────────────── */

api.get("/ai/status", h(() => {
  const s = publicSettings();
  const today = getDay(todayKey());
  return {
    enabled: s.ai.enabled,
    ready: s.ai.enabled && (s.ai.hasKey || DEMO_MODE),
    model: s.ai.model,
    models: AI_MODELS,
    tones: AI_TONES,
    language: s.ai.language,
    tone: s.ai.tone,
    demo: DEMO_MODE && !s.ai.hasKey,
    usageToday: { requests: today.aiRequests, tokens: today.aiTokens },
  };
}));

api.post("/ai/test", h(() => Writer.testAi()));

api.post("/ai/compose", express.json(), h((req) => {
  const { brief, tone, language, length } = req.body ?? {};
  return Writer.compose({ brief, tone, language, length });
}));

api.post("/ai/rewrite", express.json(), h((req) => Writer.rewrite(req.body ?? {})));

/** One client's AI version of a message, for the editor's preview. Nothing is saved. */
api.post("/ai/personalize-preview", express.json(), h(async (req) => {
  const { message, contactId } = req.body ?? {};
  const contact = (contactId && contacts.get(contactId)) || contacts.all()[0];
  if (!contact) throw C.fail("Add a client first — the AI needs someone to write for");
  const { text } = await Writer.personalize({ message, contact });
  return { text, contact: { id: contact.id, name: contact.name } };
}));

/* Each client's AI message for a campaign: list, write all, edit, rewrite one. */

function needCampaign(id) {
  const c = campaigns.get(id);
  if (!c) throw C.fail("Campaign not found", "NOT_FOUND", 404);
  return c;
}

api.get("/campaigns/:id/ai", h(async (req) => {
  const c = needCampaign(req.params.id);
  const hash = messageHash(c.message);
  const drafts = await loadDrafts(c.id);
  const people = await campaignContacts(c);
  const rows = people.map((p) => {
    const id = p.id ?? p.phone;
    const d = drafts.get(id);
    const state = !d?.text ? "missing" : d.edited ? "edited" : d.hash === hash ? "ready" : "outdated";
    return { phone: id, name: p.name ?? "", company: p.company ?? "", country: p.country ?? "", text: d?.text ?? "", state, at: d?.at ?? null };
  });
  const counts = { total: rows.length, ready: 0, edited: 0, outdated: 0, missing: 0 };
  for (const r of rows) counts[r.state] += 1;
  const q = String(req.query.q ?? "").trim().toLowerCase();
  const filter = String(req.query.filter ?? "all");
  const shown = rows.filter((r) => (filter === "all" || r.state === filter) && (!q || `${r.name} ${r.company} ${r.phone} ${r.text}`.toLowerCase().includes(q)));
  const size = 30;
  const page = Math.max(1, Number(req.query.page) || 1);
  return { counts, job: jobStatus(c.id), total: shown.length, page, pageSize: size, items: shown.slice((page - 1) * size, page * size) };
}));

api.post("/campaigns/:id/ai/generate", express.json(), h((req) => startJob(req.params.id, { mode: req.body?.mode === "all" ? "all" : "missing" })));
api.post("/campaigns/:id/ai/cancel", h((req) => { cancelJob(req.params.id); return jobStatus(req.params.id); }));

api.put("/campaigns/:id/ai/:phone", express.json(), h(async (req) => {
  const c = needCampaign(req.params.id);
  const text = String(req.body?.text ?? "").trim();
  if (!text) throw C.fail("The message cannot be empty");
  return setDraft(c.id, req.params.phone, { text, edited: true, hash: messageHash(c.message) });
}));

api.post("/campaigns/:id/ai/:phone/regenerate", h(async (req) => {
  const c = needCampaign(req.params.id);
  const contact = contacts.get(req.params.phone);
  if (!contact) throw C.fail("Client not found", "NOT_FOUND", 404);
  const { text } = await Writer.personalize({ message: c.message, contact });
  return setDraft(c.id, contact.id, { text, hash: messageHash(c.message) });
}));

api.delete("/campaigns/:id/ai/:phone", h(async (req) => {
  needCampaign(req.params.id);
  await removeDraft(req.params.id, req.params.phone);
}));

/* ── Client batches ──────────────────────────────────────────────────── */

/** Clients chosen by id, or everyone matching the Clients page's filters. */
const pickIds = (body) => (Array.isArray(body?.ids) ? body.ids.map(String) : C.filterContacts(filtersFrom(body?.filter ?? {})).map((c) => c.id));

api.get("/batches", h((req) => ({ items: B.listBatches({ q: req.query.q }), colors: B.COLORS })));
api.post("/batches", express.json({ limit: "5mb" }), h((req) => B.createBatch({ ...(req.body ?? {}), contactIds: pickIds(req.body) })));
api.get("/batches/:id", h((req) => B.batchDetail(req.params.id)));
api.put("/batches/:id", express.json(), h((req) => B.updateBatch(req.params.id, req.body ?? {})));
api.delete("/batches/:id", h(async (req) => { await B.deleteBatch(req.params.id); }));
api.post("/batches/:id/members", express.json({ limit: "5mb" }), h((req) => B.addMembers(req.params.id, pickIds(req.body))));
api.post("/batches/:id/members/remove", express.json({ limit: "5mb" }), h((req) => B.removeMembers(req.params.id, req.body?.ids ?? [])));
api.get("/contacts/:id/batches", h((req) => ({ items: B.batchesOf(req.params.id) })));

/* ── WhatsApp groups ─────────────────────────────────────────────────── */

api.get("/groups", h(async (req) => {
  // Fresh from WhatsApp when the copy is old and the number is connected.
  let syncError = null;
  if ((req.query.sync === "1" || !G.recentlySynced()) && wa.state.status === "connected") {
    await G.syncGroups().catch((err) => { syncError = err.message; });
  }
  return {
    items: G.listGroups({ q: req.query.q, tag: req.query.tag, show: req.query.show }),
    tags: G.groupTags(),
    syncedAt: G.lastSyncedAt() || null,
    syncError,
    connected: wa.state.status === "connected",
  };
}));

api.post("/groups/sync", h(() => G.syncGroups()));
api.get("/groups/:id", h((req) => G.groupDetail(req.params.id)));
api.put("/groups/:id", express.json(), h((req) => G.updateGroup(req.params.id, req.body ?? {})));
api.post("/groups/:id/import", express.json(), h((req) => G.importMembers(req.params.id, req.body ?? {})));

/** One message into one group, now — for a quick post; broadcasts do many. */
api.post("/groups/:id/send", express.json(), h(async (req) => {
  const g = groupsCol.get(req.params.id);
  if (!g || g.left) throw C.fail("You are no longer in this group", "NOT_FOUND", 404);
  if (!g.canSend) throw C.fail("Only admins can post in this group", "NOT_ALLOWED", 409);
  const text = String(req.body?.text ?? "").trim();
  const mediaId = req.body?.mediaId;
  if (!text && !mediaId) throw C.fail("Type a message first");
  let media;
  if (mediaId) {
    const m = await getMedia(mediaId);
    if (!m) throw C.fail("The attached file is missing");
    media = { buffer: m.buffer, mimetype: m.meta.mimetype, fileName: m.meta.name };
  }
  const settings = getSettings();
  const res = await wa.sendMessage({ jid: g.id, message: renderMessage(text, { groupname: g.name, businessname: settings.businessName }), media });
  await bump("sent");
  await groupsCol.patch(g.id, { lastPostAt: Date.now() });
  return { ok: true, messageId: res.messageId };
}));

/* ── WhatsApp Status ─────────────────────────────────────────────────── */

api.get("/status-posts", h((req) => ({
  items: listStatusPosts().map((p) => ({ ...p, media: p.mediaId ? mediaView(mediaIndex.get(p.mediaId)) : null })),
  audienceCount: statusAudienceCount({ mode: req.query.tag ? "tags" : "all", tags: req.query.tag ? String(req.query.tag).split(",") : [] }),
})));
api.post("/status-posts", express.json(), h((req) => postToStatus(req.body ?? {})));

/* ── Lead Radar & lead links ─────────────────────────────────────────── */

api.get("/leads", h((req) => ({ ...leadBoard({ limit: Math.min(200, Number(req.query.limit) || 100) }), alertHours: getSettings().leadRadar.alertHours })));

api.get("/lead-links", h(() => {
  const phone = businessPhone();
  return { items: L.listLinks(phone), phone, phoneDisplay: phone ? formatPhone(phone) : null, sources: L.SOURCES };
}));
api.get("/lead-links/suggest-code", h((req) => ({ code: L.suggestCode(String(req.query.name ?? "")) })));
api.post("/lead-links", express.json(), h(async (req) => L.getLink((await L.createLink(req.body ?? {})).id, businessPhone())));
api.put("/lead-links/:id", express.json(), h(async (req) => { await L.updateLink(req.params.id, req.body ?? {}); return L.getLink(req.params.id, businessPhone()); }));
api.delete("/lead-links/:id", h(async (req) => { await L.deleteLink(req.params.id); }));
api.get("/lead-links/:id/qr", h((req) => L.qrFor(req.params.id, businessPhone())));

/* ── Why this and not the official API ───────────────────────────────── */

api.get("/savings", h(async () => ({ ...(await totalSavings()), rates: MARKETING_RATES, defaultRate: DEFAULT_RATE, ratesAsOf: RATES_AS_OF })));

/* ── Inbox: a suggested reply ────────────────────────────────────────── */

api.post("/conversations/:key/suggest", h(async (req) => {
  const key = req.params.key;
  const messages = await Inbox.getMessages(key, 30);
  const contact = contacts.get(key) ?? { name: conversations.get(key)?.name ?? "" };
  return Writer.suggestReply({ messages, contact });
}));

/* ── Demo helpers ────────────────────────────────────────────────────── */

if (DEMO_MODE) {
  api.post("/demo/incoming", express.json(), h((req) => {
    const n = String(Math.floor(Math.random() * 9e8) + 1e8);
    wa.simulateIncoming({
      phone: req.body?.phone || `9715${n}`,
      name: req.body?.name || ["Yosef Katz", "Ahmed Al Mansoori", "Linda Chen", "Pieter Janssens"][Math.floor(Math.random() * 4)],
      text: req.body?.text || "Hello, I saw your collection at the show. Please share your catalogue and B2B prices.",
    });
  }));
}
