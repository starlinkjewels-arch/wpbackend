/**
 * The campaign app's rules, checked without WhatsApp and without Firebase:
 * the pretend WhatsApp (DEMO_MODE) and an in-memory store stand in for both.
 *
 * Each block is a promise made to the business — a wrong number never
 * messaged, a STOP honoured mid-campaign, a restart never sending twice.
 *
 * Run: npm test
 */
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DATA_STORE = "memory";
process.env.DEMO_MODE = "1";
process.env.ADMIN_PASSWORD = "test-password";

const { normalizePhone, countryFromText } = await import("../src/phone.js");
const { renderMessage, varsForContact, missingVarCounts, templateVars, firstName } = await import("../src/engine/personalize.js");
const { inWindow, nextWindowOpen, randomGapMs, parseHm } = await import("../src/engine/rules.js");
const { sanitize, getSettings, updateSettings } = await import("../src/data/settings.js");
const { loadAll, contacts, campaigns } = await import("../src/data/collections.js");
const C = await import("../src/data/contacts.js");
const Camp = await import("../src/data/campaigns.js");
const R = await import("../src/engine/runner.js");
const { handleIncoming, timing } = await import("../src/engine/inbound.js");
const { default: wa } = await import("../src/wa.js");
const auth = await import("../src/auth.js");
const { createLocalFileStore } = await import("../src/store/localFileStore.js");

let passed = 0;
const failures = [];
function assert(ok, what) {
  if (ok) passed += 1;
  else failures.push(what);
}

/* ══════ Numbers from a spreadsheet ═════════════════════════════════════ */
{
  const n = (v, o) => normalizePhone(v, o);
  assert(n("+971 50 123 4567").phone === "971501234567", "a +code number is read as written");
  assert(n("00971501234567").phone === "971501234567", "00 means +");
  assert(n("0501234567", { country: "UAE" }).phone === "971501234567", "a local number takes the row's Country column");
  assert(n("9825012345", { defaultCountry: "IN" }).phone === "919825012345", "and otherwise the default country");
  assert(n(971501234567).phone === "971501234567", "a number cell is not mangled into floating point");
  assert(n("971501234567", { defaultCountry: "IN" }).phone === "971501234567", "a code written without + is not given a second one");
  assert(n("501234567", { callingCode: "+971" }).phone === "971501234567", "a separate Country code column is used");
  const sci = n("9.71501E+11");
  assert(!sci.ok && /Excel/.test(sci.error), "Excel's 9.7E+11 is refused, with the fix in words");
  const two = n("+91 98250 12345 / 98250 67890");
  assert(two.ok && two.others?.length === 1, "two numbers in a cell: the first is used and the second kept");
  assert(!n("12345").ok && !n("").ok && !n(null).ok, "junk is refused, not guessed at");
  assert(countryFromText("United Arab Emirates") === "AE" && countryFromText("hk") === "HK" && countryFromText("Antwerp") === "BE", "country names people actually write are understood");
}

/* ══════ One message, read by each client as their own ═══════════════════ */
{
  const vars = varsForContact({ name: "Mr. Arjun Shah", company: "Shah Gems", fields: { "Budget (USD)": "$200k" } }, { business_name: "Starlink" });
  assert(renderMessage("Dear {{first_name}}", vars) === "Dear Arjun", "a title is not mistaken for a first name");
  assert(renderMessage("{{Budget (USD)}} for {{company}}", vars) === "$200k for Shah Gems", "any Excel column is a variable");
  assert(renderMessage("Hi {{city|there}}", vars) === "Hi there", "a fallback fills a blank");
  assert(renderMessage("Dear {{city}}, hello", vars) === "Dear, hello", "and without one the gap is tidied, not left as 'Dear ,'");
  assert(renderMessage("{A|B|C}", {}, { random: () => 0.99 }) === "C", "random words pick one option");
  assert(renderMessage("{Hi|{Hey|Yo}} x", {}, { random: () => 0.99 }) === "Yo x", "nested options work");
  assert(renderMessage("{{company}}", { company: "A{B|C}" }) === "A{B|C}", "a client's own text is never treated as random words");
  assert(renderMessage("{ not options }", {}) === "{ not options }", "braces without | are left alone");
  assert(firstName("Dr. Sarah Levi") === "Sarah" && firstName("Mr.") === "Mr.", "first names skip titles, but a lone title stays");
  const used = templateVars("{{name|Sir}} {{company}} {{ First Name }}");
  assert(used.find((v) => v.key === "name").hasFallback && !used.find((v) => v.key === "company").hasFallback, "fallbacks are detected per variable");
  const miss = missingVarCounts("Hi {{name}} of {{company|your firm}}", [{ name: "A" }, { name: "" }, {}]);
  assert(miss.length === 1 && miss[0].missing === 2, "the composer is told how many clients would see a blank");
}

/* ══════ When a message may go out ══════════════════════════════════════ */
{
  // 2026-09-25 03:30 UTC = 09:00 in India.
  const nineIST = Date.UTC(2026, 8, 25, 3, 30);
  const w = { enabled: true, start: "09:00", end: "21:00" };
  assert(inWindow(nineIST, w, "Asia/Kolkata"), "09:00 is inside 09:00–21:00");
  assert(!inWindow(nineIST - 60000, w, "Asia/Kolkata"), "08:59 is not");
  assert(nextWindowOpen(nineIST - 3600000, w, "Asia/Kolkata") === nineIST, "and the window reopens at exactly 09:00");
  const night = { enabled: true, start: "22:00", end: "02:00" };
  assert(inWindow(Date.UTC(2026, 8, 25, 19, 30), night, "Asia/Kolkata"), "a window across midnight is honoured (01:00)");
  assert(inWindow(nineIST, { enabled: false }, "Asia/Kolkata"), "a switched-off window never blocks");
  assert(inWindow(nineIST, { enabled: true, start: "junk", end: "21:00" }, "Asia/Kolkata"), "a broken window fails open rather than stopping every campaign");
  const g = randomGapMs(30, 10, () => 0);
  assert(g === 10000, "a gap entered backwards is repaired");
  assert(parseHm("24:00") === 1440 && parseHm("9:5") === null, "times are parsed strictly");
}

/* ══════ Settings cannot be saved into something dangerous ══════════════ */
{
  const s = sanitize({ minDelay: 0, maxDelay: -5, dailyLimit: 999999, timezone: "Mars/Base", defaultCountry: "xx" });
  assert(s.minDelay >= 3 && s.maxDelay >= 3, "the gap between messages can never be zero");
  assert(s.dailyLimit === 5000, "the daily limit is capped");
  assert(s.timezone === "Asia/Kolkata" && s.defaultCountry === "IN", "unknown time zones and countries fall back");
}

/* ══════ Data: import, audience, campaigns ═════════════════════════════ */
await loadAll();
// The blocks below test one rule at a time; Safe mode's guards get their own block.
await updateSettings({
  window: { enabled: false }, dailyLimit: 1000, autoReply: { enabled: false },
  warmup: { enabled: false }, engagement: { skipIgnored: false },
  safety: { firstContact: { enabled: false }, optOutPause: { enabled: false } },
});
timing.replyDelayMs = () => 0;
wa.state.status = "connected";
wa.state.phone = "919876543210";

{
  const rows = [
    { Name: "Ahmed", Phone: "+971 50 123 4567", Tags: "VIP, Dubai", Budget: "$100k" },
    { Name: "Ahmed again", Phone: "00971501234567" },
    { Name: "Linda", Phone: "9123 4567", Country: "Hong Kong", Tags: "HK" },
    { Name: "Ghost", Phone: "+971509998000", Tags: "VIP" },
    { Name: "Broken", Phone: "9.7E+11" },
    {},
  ];
  const mapping = { Name: "name", Phone: "phone", Tags: "tags", Country: "country", Budget: "custom" };
  const pre = C.analyzeImport(rows, mapping, { tags: ["Expo"] });
  assert(pre.summary.new === 3 && pre.summary.duplicate === 1 && pre.summary.invalid === 1 && pre.summary.empty === 1, "import review counts each kind of row — got " + JSON.stringify(pre.summary));
  assert(pre.rows.find((r) => r.status === "duplicate").message.includes("row 2"), "a repeat says which row it repeats");
  assert(contacts.size === 0, "checking an import saves nothing");

  await C.commitImport(rows, mapping, { tags: ["Expo"] });
  const ahmed = contacts.get("971501234567");
  assert(ahmed && ahmed.tags.includes("VIP") && ahmed.tags.includes("Expo") && ahmed.fields.Budget === "$100k", "imported rows keep tags, the file's tag, and extra columns");

  await C.commitImport([{ Name: "", Phone: "+971501234567", Tags: "Retailer" }], { Name: "name", Phone: "phone", Tags: "tags" });
  const again = contacts.get("971501234567");
  assert(again.name === "Ahmed" && again.tags.includes("VIP") && again.tags.includes("Retailer"), "re-importing a client adds to them and never erases with blanks");

  await contacts.patch("971509998000", { optedOut: true });
  const { eligible, excluded } = C.resolveAudience({ mode: "tags", tags: ["vip"] });
  assert(eligible.length === 1 && excluded.optedOut === 1, "tags match case-insensitively, and opted-out clients are left out");
  await contacts.patch("971509998000", { optedOut: false });

  await assertRejects(() => C.createContact({ phone: "+971 50 123 4567" }), "EXISTS", "the same number cannot be saved twice");
}

async function assertRejects(fn, code, what) {
  try {
    await fn();
    assert(false, what + " (no error)");
  } catch (err) {
    assert(err.code === code, what + ` (got ${err.code})`);
  }
}

async function drain(id, max = 50) {
  for (let i = 0; i < max; i += 1) {
    R.runner.nextSendAt = 0;
    await R.runOnce();
    const c = campaigns.get(id);
    if (["completed", "paused", "cancelled"].includes(c.status)) return c;
  }
  return campaigns.get(id);
}

{
  await assertRejects(() => Camp.createCampaign({ message: "", audience: { mode: "all" }, action: "schedule" }), "BAD_REQUEST", "an empty message cannot be scheduled");
  await assertRejects(() => Camp.createCampaign({ message: "Hi", audience: { mode: "tags", tags: ["nobody"] }, action: "schedule" }), "NO_AUDIENCE", "nor a campaign to nobody");
  await assertRejects(() => Camp.createCampaign({ message: "Hi", action: "schedule", sendAt: Date.now() - 3600000 }), "BAD_REQUEST", "nor one in the past");

  const later = await Camp.createCampaign({ message: "Later", action: "schedule", sendAt: Date.now() + 3600000 });
  await R.runOnce();
  assert(campaigns.get(later.id).status === "scheduled", "a scheduled campaign waits for its time");
  await Camp.deleteCampaign(later.id);

  const c = await Camp.createCampaign({ name: "Test", message: "{{first_name|Sir}}, hello", action: "schedule", minDelay: 3, maxDelay: 3 });
  const done = await drain(c.id);
  assert(done.status === "completed", "a campaign runs to completion — got " + done.status);
  assert(done.stats.sent === 2 && done.stats.failed === 1, "sent to the reachable, failed on the number not on WhatsApp — " + JSON.stringify(done.stats));
  assert(contacts.get("971509998000").waStatus === "invalid", "and that number is remembered as not on WhatsApp");
  const { items } = await R.getRecipients(c.id, { status: "failed" });
  assert(items[0]?.error === "Not on WhatsApp", "the failure says why in words");

  const second = await Camp.createCampaign({ message: "Again", action: "schedule" });
  await drain(second.id);
  const s2 = campaigns.get(second.id).stats;
  assert(s2.total === 2 && s2.failed === 0, "the next campaign never tries a known-bad number again");

  await assertRejects(() => R.retryFailed(second.id), "NOTHING", "nothing to retry is said, not silently done");
}

/* A STOP halfway through: the rest of the campaign must respect it. */
{
  for (let i = 0; i < 4; i += 1) await C.createContact({ phone: `+44791112345${i}`, name: `Buyer ${i}`, tags: ["UK"] });
  const c = await Camp.createCampaign({ message: "UK offer", audience: { mode: "tags", tags: ["UK"] }, action: "schedule" });
  R.runner.nextSendAt = 0;
  await R.runOnce(); // starts, freezes the list
  R.runner.nextSendAt = 0;
  await R.runOnce(); // first send
  await handleIncoming({ jid: "447911123453@s.whatsapp.net", phone: "447911123453", id: "IN1", fromMe: false, pushName: null, text: "Stop!", timestamp: Date.now() });
  assert(contacts.get("447911123453").optedOut, "STOP opts a client out");
  const done = await drain(c.id);
  assert(done.stats.skipped === 1 && done.stats.sent === 3, "and they are skipped by the campaign already running — " + JSON.stringify(done.stats));
  await handleIncoming({ jid: "447911123453@s.whatsapp.net", phone: "447911123453", id: "IN2", fromMe: false, text: "START", timestamp: Date.now() });
  assert(!contacts.get("447911123453").optedOut, "START brings them back");
}

/* Pause, resume, and a restart that must not start again from the top. */
{
  const c = await Camp.createCampaign({ message: "Paused one", audience: { mode: "tags", tags: ["UK"] }, action: "schedule" });
  R.runner.nextSendAt = 0;
  await R.runOnce();
  R.runner.nextSendAt = 0;
  await R.runOnce();
  await R.pauseCampaign(c.id);
  const before = campaigns.get(c.id).stats.sent;
  R.runner.nextSendAt = 0;
  await R.runOnce();
  assert(campaigns.get(c.id).stats.sent === before, "a paused campaign sends nothing");
  await R.resumeCampaign(c.id);
  const done = await drain(c.id);
  assert(done.stats.sent === 4 && done.stats.total === 4, "resuming finishes it without resending anyone — " + JSON.stringify(done.stats));

  const d = await Camp.createCampaign({ message: "Disconnected", audience: { mode: "tags", tags: ["UK"] }, action: "schedule" });
  wa.state.status = "disconnected";
  R.runner.nextSendAt = 0;
  await R.runOnce();
  await R.runOnce();
  assert(campaigns.get(d.id).stats.sent === 0 && R.runner.waiting?.code === "disconnected", "no connection: it waits, nothing is marked failed");
  wa.state.status = "connected";
  const d2 = await drain(d.id);
  assert(d2.status === "completed" && d2.stats.sent === 4, "and carries on when WhatsApp is back");
}

/* The daily cap. */
{
  await updateSettings({ dailyLimit: 1 });
  const c = await Camp.createCampaign({ message: "Capped", audience: { mode: "tags", tags: ["UK"] }, action: "schedule" });
  R.runner.nextSendAt = 0;
  await R.runOnce();
  assert(R.runner.waiting?.code === "limit" && campaigns.get(c.id).stats.sent === 0, "past the daily limit, nothing more goes out today");
  await R.cancelCampaign(c.id);
  await updateSettings({ dailyLimit: 1000 });
}

/* ══════ Someone new writes in ═════════════════════════════════════════ */
{
  await updateSettings({ autoReply: { enabled: true, onlyNewContacts: true, text: "Thanks {{first_name|there}}!" } });
  await handleIncoming({ jid: "85261234567@s.whatsapp.net", phone: "85261234567", id: "N1", fromMe: false, pushName: "Mandy Lau", text: "Catalogue please", timestamp: Date.now() });
  const mandy = contacts.get("85261234567");
  assert(mandy && mandy.name === "Mandy Lau" && mandy.tags.includes("Inquiry") && mandy.source === "inbound", "an unknown number becomes a client, named and tagged");
  const { conversations } = await import("../src/data/collections.js");
  assert(conversations.get("85261234567")?.lastAutoReplyAt, "the first message gets the automatic reply");
  const firstReply = conversations.get("85261234567").lastAutoReplyAt;
  await handleIncoming({ jid: "85261234567@s.whatsapp.net", phone: "85261234567", id: "N2", fromMe: false, pushName: "Mandy Lau", text: "Hello?", timestamp: Date.now() });
  assert(conversations.get("85261234567").lastAutoReplyAt === firstReply, "the second does not");
  await updateSettings({ autoReply: { onlyNewContacts: false, cooldownHours: 24 } });
  await handleIncoming({ jid: "85261234567@s.whatsapp.net", phone: "85261234567", id: "N2b", fromMe: false, text: "Anyone?", timestamp: Date.now() });
  assert(conversations.get("85261234567").lastAutoReplyAt === firstReply, "with a cooldown, a client is not auto-replied to on every message");
  await handleIncoming({ jid: "999@lid", phone: null, id: "N3", fromMe: false, pushName: "Hidden", text: "hi", timestamp: Date.now() });
  assert(conversations.has("lid999") && !contacts.has("999"), "a hidden-number sender gets a chat but no fake client");
}

/* ══════ Signing in ═════════════════════════════════════════════════════ */
{
  const token = auth.signPayload({ sub: "admin", exp: Date.now() + 60000 });
  assert(auth.verifyPayload(token)?.sub === "admin", "a session token verifies");
  assert(!auth.verifyPayload(token.slice(0, -2) + "xx"), "a tampered one does not");
  assert(!auth.verifyPayload(auth.signPayload({ sub: "admin", exp: Date.now() - 1 })), "nor an expired one");
  const q = auth.signedMediaQuery("m1");
  const sig = decodeURIComponent(q.replace("sig=", ""));
  assert(auth.mediaSignatureValid("m1", sig) && !auth.mediaSignatureValid("m2", sig), "a file link opens that file and no other");
  const res = { headers: {}, set(h) { Object.assign(this.headers, h); }, sendStatus(c) { this.code = c; } };
  process.env.FRONTEND_ORIGIN = "https://*.vercel.app,http://localhost:5173";
  const req = (origin) => ({ method: "OPTIONS", get: (h) => (h === "origin" ? origin : undefined) });
  auth.cors(req("https://starlink-wa.vercel.app"), res, () => {});
  assert(res.code === 204 && res.headers["Access-Control-Allow-Origin"] === "https://starlink-wa.vercel.app", "the Vercel site may call the API");
  const res2 = { headers: {}, set(h) { Object.assign(this.headers, h); }, sendStatus(c) { this.code = c; } };
  auth.cors(req("https://evil.example.com"), res2, () => {});
  assert(res2.code === 403 && !res2.headers["Access-Control-Allow-Origin"], "another site may not");
  const res3 = { headers: {}, set(h) { Object.assign(this.headers, h); }, sendStatus(c) { this.code = c; } };
  auth.cors(req("https://evil.com/.vercel.app"), res3, () => {});
  assert(res3.code === 403, "and a look-alike address is not fooled into it");
}

/* ══════ Local files survive a restart ════════════════════════════════ */
{
  const dir = mkdtempSync(path.join(tmpdir(), "sl-store-"));
  const a = createLocalFileStore(dir);
  await a.setDoc("waContacts/1", { name: "One" });
  await a.setDoc("waMedia/m1/chunks/0", { data: Buffer.from("diamond") });
  await a.setDoc("waCampaigns/c1/chunks/0", { items: [{ p: "1", s: "sent" }] });
  a.flush();
  const files = readdirSync(dir).sort();
  assert(files.includes("waContacts.json") && files.includes("waMedia__m1.json") && files.includes("waCampaigns__c1.json"), "records are grouped into small files — " + files.join(","));
  const b = createLocalFileStore(dir);
  assert((await b.getDoc("waContacts/1"))?.name === "One", "and read back after a restart");
  const media = await b.getDoc("waMedia/m1/chunks/0");
  assert(Buffer.from(media.data).toString() === "diamond", "attachments come back byte for byte");
  assert((await b.list("waContacts")).length === 1, "lists work on reloaded data");
  await b.deleteDoc("waContacts/1");
  b.flush();
  assert(!readdirSync(dir).includes("waContacts.json"), "an emptied group's file is removed");
  rmSync(dir, { recursive: true, force: true });
}

/* ══════ The AI writer ═════════════════════════════════════════════════ */
{
  const { setTransport } = await import("../src/ai/sarvam.js");
  const W = await import("../src/ai/writer.js");
  const { publicSettings } = await import("../src/data/settings.js");
  const { getDraft, setDraft, messageHash } = await import("../src/data/aiDrafts.js");
  const { startJob, jobStatus } = await import("../src/ai/jobs.js");

  // The key is kept, never shown, and only replaced or removed on purpose.
  await updateSettings({ ai: { apiKey: "sk_secret_123456" } });
  const pub = publicSettings();
  assert(!("apiKey" in pub.ai) && pub.ai.hasKey && pub.ai.keyHint === "sk_se…3456", "the API key never reaches the browser — only a hint of it");
  await updateSettings({ ai: { apiKey: "", model: "sarvam-105b-conversations" } });
  assert(getSettings().ai.apiKey === "sk_secret_123456" && getSettings().ai.model === "sarvam-105b-conversations", "saving other AI settings keeps the saved key");
  await updateSettings({ ai: { clearKey: true, model: "bad model name!" } });
  assert(getSettings().ai.apiKey === "" && getSettings().ai.model === "sarvam-105b-conversations", "the key is removed only when asked; a nonsense model name keeps the last good one");
  await updateSettings({ ai: { model: "sarvam-105b" } });

  // What comes back from a model is cleaned before anyone sees it.
  assert(W.cleanOutput('Here is your message:\n\n"**New** collection"') === "*New* collection", "markdown and 'Here is' wrapping are removed");
  const fixed = W.fixTemplateVars("Dear [Client Name],\nFor {{company}} and {name}");
  assert(fixed === "Dear {{first_name|Sir/Madam}},\nFor {{company|your business}} and {{name|Sir/Madam}}", "placeholders become variables with safe fallbacks — got " + JSON.stringify(fixed));
  assert(W.fixTemplateVars("{{first_name|Sir/Madam}}\nHello") === "Dear {{first_name|Sir/Madam}},\nHello", "a greeting that is only a name gets its 'Dear'");

  let calls = 0;
  let fail = null;
  setTransport(async (body) => {
    calls += 1;
    if (fail) {
      const e = new Error(fail.message);
      e.code = fail.code;
      throw e;
    }
    const who = /greet them as (\w+)/.exec(body.messages.at(-1).content)?.[1] ?? "friend";
    return { text: `Here is the message:\n\nDear ${who}, a note written just for you.`, usage: { total_tokens: 10 } };
  });

  const p = await W.personalize({ message: "Hi {{first_name}}", contact: { name: "Mr. Ben Carter" } });
  assert(p.text === "Dear Ben, a note written just for you.", "a personal version is written and cleaned — got " + JSON.stringify(p.text));

  // A campaign where AI writes each message.
  const c = await Camp.createCampaign({ message: "New collection for {{company|you}}", audience: { mode: "tags", tags: ["UK"] }, ai: { personalize: true } });
  assert(campaigns.get(c.id).ai.personalize === true, "a campaign remembers it is AI-personalised");
  await setDraft(c.id, "447911123450", { text: "Hand-written for Buyer 0", edited: true, hash: "old" });
  await setDraft(c.id, "447911123451", { text: "Stale draft", hash: "old" });
  calls = 0;
  const job = await startJob(c.id);
  for (let i = 0; i < 50 && jobStatus(c.id)?.running; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert(job.total === 3 && jobStatus(c.id).done === 3 && calls === 3, "'write all' skips the admin's edits and rewrites missing and outdated ones — " + JSON.stringify(jobStatus(c.id)));
  assert((await getDraft(c.id, "447911123450")).text === "Hand-written for Buyer 0", "an edited message is never overwritten");
  assert((await getDraft(c.id, "447911123451")).hash === messageHash("New collection for {{company|you}}"), "the outdated one is rewritten");

  // Sending: edited drafts go as written; one missing draft is written on the spot;
  // and when the AI is down the client still gets the plain message.
  const { removeDraft } = await import("../src/data/aiDrafts.js");
  await removeDraft(c.id, "447911123452");
  await Camp.updateCampaign(c.id, { action: "schedule" });
  fail = null;
  let done = await drain(c.id);
  assert(done.stats.sent === 4, "an AI campaign sends to everyone — " + JSON.stringify(done.stats));
  const { conversations: convs } = await import("../src/data/collections.js");
  assert(convs.get("447911123450").lastText.includes("Hand-written for Buyer 0"), "the admin's edited message is exactly what was sent");
  assert((await getDraft(c.id, "447911123452"))?.text.includes("written just for you"), "a client without a draft gets one written at send time");

  const c2 = await Camp.createCampaign({ message: "Plain fallback {{first_name|there}}", audience: { mode: "tags", tags: ["UK"] }, ai: { personalize: true }, action: "schedule" });
  fail = { message: "down", code: "AI_UNREACHABLE" };
  done = await drain(c2.id);
  assert(done.stats.sent === 4, "an AI outage never stops a campaign");
  const { items } = await R.getRecipients(c2.id, { status: "sent" });
  assert(items.every((r) => /AI unavailable/.test(r.error ?? "")), "and each such message is marked as the standard text");
  assert(convs.get("447911123450").lastText.startsWith("Plain fallback"), "the standard message is what those clients got");

  fail = { message: "bad key", code: "AI_BAD_KEY" };
  const c3 = await Camp.createCampaign({ message: "x", audience: { mode: "tags", tags: ["UK"] }, ai: { personalize: true } });
  await startJob(c3.id);
  for (let i = 0; i < 50 && jobStatus(c3.id)?.running; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert(jobStatus(c3.id).failed <= 3 && jobStatus(c3.id).lastError === "bad key", "a refused key stops 'write all' at once instead of failing every client");
  setTransport(null);
}

/* ══════ Safer sending: warm-up, weekends, local time, breaks ══════════ */
{
  const { dailyCap, isOpen, nextOpen } = await import("../src/engine/rules.js");
  const { weekendFor, timezoneFor } = await import("../src/engine/timezones.js");

  // Warm-up: 30 on day one, +20 a day, never above the daily limit.
  const base = { dailyLimit: 300, timezone: "Asia/Kolkata", warmup: { enabled: true, startLimit: 30, step: 20, startedAt: Date.UTC(2026, 8, 1, 6) } };
  assert(dailyCap(base, Date.UTC(2026, 8, 1, 12)).limit === 30, "warm-up day 1 allows the starting amount");
  const d3 = dailyCap(base, Date.UTC(2026, 8, 3, 12));
  assert(d3.limit === 70 && d3.day === 3, "day 3 allows 70 — got " + JSON.stringify(d3));
  assert(dailyCap(base, Date.UTC(2026, 9, 30, 12)).limit === 300 && d3.fullOnDay === 15, "and reaches the full daily limit on day 15, never beyond");
  assert(dailyCap({ ...base, warmup: { enabled: false } }).limit === 300, "without warm-up the daily limit applies as set");

  // Weekends differ: Friday 2 Oct 2026, 11:00 in Riyadh and in Dubai.
  const friday = Date.UTC(2026, 9, 2, 8);
  const w = { enabled: true, start: "09:00", end: "18:00", skipWeekends: true };
  assert(!isOpen(friday, w, timezoneFor("SA"), weekendFor("SA")), "Friday is the weekend in Saudi Arabia");
  assert(isOpen(friday, w, timezoneFor("AE"), weekendFor("AE")), "but a working day in Dubai");
  const opens = nextOpen(friday, w, timezoneFor("SA"), weekendFor("SA"));
  assert(new Date(opens).toISOString() === "2026-10-04T06:00:00.000Z", "Riyadh reopens Sunday 09:00 — got " + new Date(opens).toISOString());
  assert(timezoneFor("US") === "America/New_York" && timezoneFor("ZZ", "Asia/Kolkata") === "Asia/Kolkata", "an unknown country falls back to the business's own clock");
}

{
  // Local-time sending: only clients for whom it is office hours now.
  await updateSettings({ window: { enabled: true, start: "09:00", end: "18:00", clientLocal: true, skipWeekends: false }, typing: { enabled: false }, restBreak: { enabled: false }, dailyLimit: 1000 });
  const nowH = (tz) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  // Pick two zones: one in office hours right now, one not.
  const zones = { JP: "Asia/Tokyo", US: "America/New_York", GB: "Europe/London", AU: "Australia/Sydney", AE: "Asia/Dubai", BR: "America/Sao_Paulo", NZ: "Pacific/Auckland" };
  const open = Object.entries(zones).find(([, tz]) => nowH(tz) >= 10 && nowH(tz) < 17)?.[0];
  const closed = Object.entries(zones).find(([, tz]) => nowH(tz) < 7 || nowH(tz) >= 20)?.[0];
  if (open && closed) {
    const numbers = { JP: "+81 90 1234 0001", US: "+1 212 555 0101", GB: "+44 7911 000101", AU: "+61 412 000 101", AE: "+971 50 000 0101", BR: "+55 11 91234 0101", NZ: "+64 21 000 0101" };
    const a = await C.createContact({ phone: numbers[closed], name: "Closed zone", country: closed, tags: ["TZ"] });
    const b = await C.createContact({ phone: numbers[open], name: "Open zone", country: open, tags: ["TZ"] });
    const c = await Camp.createCampaign({ message: "Local time", audience: { mode: "tags", tags: ["TZ"] }, action: "schedule" });
    for (let i = 0; i < 6; i += 1) { R.runner.nextSendAt = 0; await R.runOnce(); }
    const { items } = await R.getRecipients(c.id);
    const st = Object.fromEntries(items.map((r) => [r.phone, r.status]));
    assert(st[b.id] === "sent" && st[a.id] === "pending", `in local-time mode, ${open} (office hours) is sent and ${closed} (night) waits — ` + JSON.stringify(st));
    assert(R.runner.waiting?.code === "local" && R.runner.waiting.until > Date.now(), "and the campaign says it is waiting for their office hours");
    await R.cancelCampaign(c.id);
    await C.deleteContacts([a.id, b.id]);
  } else {
    assert(true, "local-time test skipped: no suitable pair of zones at this hour");
  }
  await updateSettings({ window: { enabled: false, clientLocal: false } });
}

{
  // A safety break after every N messages.
  await updateSettings({ restBreak: { enabled: true, every: 2, minMinutes: 3, maxMinutes: 3 } });
  assert(getSettings().restBreak.every === 5, "a break cannot be set more often than every 5 messages");
  R.runner.sinceBreak = 0;
  const c = await Camp.createCampaign({ message: "Breaks", audience: { mode: "all" }, action: "schedule" });
  // Five sends (the first pass also starts the campaign)…
  for (let i = 0; i < 5; i += 1) { R.runner.nextSendAt = 0; await R.runOnce(); }
  // …and the next pass finds it on a break.
  await R.runOnce();
  assert(R.runner.waiting?.code === "break" && R.runner.nextSendAt - Date.now() > 170000, "after the set number of messages it takes a real break — " + JSON.stringify(R.runner.waiting));
  await R.cancelCampaign(c.id);
  await updateSettings({ restBreak: { enabled: false } });
  R.runner.onBreak = false;
  R.runner.nextSendAt = 0;
}

/* ══════ After sending: receipts, replies, follow-ups, ignored clients ═ */
{
  const { handleStatus, noteReply } = await import("../src/engine/tracking.js");
  const c = await Camp.createCampaign({ message: "Tracked", audience: { mode: "tags", tags: ["UK"] }, action: "schedule" });
  const done = await drain(c.id);
  assert(done.stats.sent === 4, "tracked campaign sent");
  const { items } = await R.getRecipients(c.id, { status: "sent" });
  const entry = await (await import("../src/data/recipients.js")).loadRecipients(c.id, campaigns.get(c.id).chunkCount);
  const lines = entry.chunks.flat();
  await handleStatus({ id: lines[0].m, status: 3 });
  await handleStatus({ id: lines[1].m, status: 4 });
  const who = contacts.get(lines[2].p);
  await noteReply(who, Date.now());
  await noteReply(contacts.get(lines[3].p), Date.now(), { optedOut: true });
  const s = campaigns.get(c.id).stats;
  assert(s.delivered === 2 && s.read === 1 && s.replied === 1 && s.optedOut === 1, "delivered, read, replied and opted out are counted — " + JSON.stringify(s));
  assert(items.length === 4, "recipients listed");

  const fu = await R.followUp(c.id, "no-reply");
  assert(fu.status === "draft" && fu.audience.contactIds.length === 2 && !fu.audience.contactIds.includes(who.id), "a follow-up goes to exactly those who did not reply or opt out");
  const rp = await R.followUp(c.id, "replied");
  assert(rp.audience.contactIds.length === 1 && rp.audience.contactIds[0] === who.id, "…or to those who replied");
  assert(contacts.get(who.id).campaignsSinceReply === 0, "a reply resets the client's ignored-campaign count");

  // Skip clients who ignored the last N campaigns.
  // Every UK client has had several test campaigns by now; start them level.
  for (const l of lines) await contacts.patch(l.p, { campaignsSinceReply: 0 });
  const quiet = lines[0].p;
  await contacts.patch(quiet, { campaignsSinceReply: 3 });
  await updateSettings({ engagement: { skipIgnored: true, ignoredAfter: 3 } });
  const aud = C.resolveAudience({ mode: "tags", tags: ["UK"] });
  assert(aud.excluded.ignored === 1 && !aud.eligible.some((x) => x.id === quiet), "clients who ignored the last 3 campaigns are left out, and counted");
  await updateSettings({ engagement: { skipIgnored: false } });

  // Unanswered messages this month, for WhatsApp's monthly cap.
  const { accountHealth } = await import("../src/engine/health.js");
  const hl = accountHealth();
  assert(hl.unanswered >= 1 && ["good", "watch", "risk"].includes(hl.verdict) && hl.totals.sent >= 4, "the health report counts unanswered messages and gives a verdict — " + JSON.stringify({ u: hl.unanswered, v: hl.verdict }));
}

{
  // Checking numbers before a campaign.
  const { startVerify, verifyStatus } = await import("../src/engine/verify.js");
  const bad = await C.createContact({ phone: "+971 50 555 5000", name: "Dead number" });
  const job = startVerify([bad.id, "447911123450"], { force: true });
  assert(job.total === 2 && job.running, "a number check starts");
  for (let i = 0; i < 100 && verifyStatus().running; i += 1) await new Promise((r) => setTimeout(r, 100));
  assert(contacts.get(bad.id).waStatus === "invalid" && contacts.get("447911123450").waStatus === "valid", "numbers not on WhatsApp are marked before any campaign tries them");
  const again = startVerify([bad.id]);
  assert(again.total === 0 && again.skipped === 1, "a number checked recently is not checked again");
}

/* ══════ WhatsApp groups and Status ════════════════════════════════════ */
{
  const G = await import("../src/data/groups.js");
  const { groups } = await import("../src/data/collections.js");
  const { postToStatus } = await import("../src/data/statusPosts.js");
  await updateSettings({ window: { enabled: false }, restBreak: { enabled: false }, typing: { enabled: false }, dailyLimit: 1000 });

  const sync = await G.syncGroups();
  assert(sync.count === 5 && groups.size === 5, "groups are synced from WhatsApp");
  const [dubai, hk, antwerp, vip] = ["120363041111111111@g.us", "120363042222222222@g.us", "120363043333333333@g.us", "120363044444444444@g.us"];
  assert(!groups.get(antwerp).canSend && groups.get(vip).canSend, "an admins-only group is postable only where we are admin");

  await G.updateGroup(dubai, { tags: ["Buyers"] });
  await G.updateGroup(antwerp, { tags: ["Buyers"] });
  await G.syncGroups();
  assert(groups.get(dubai).tags[0] === "Buyers", "a sync keeps the tags the business added");

  const aud = C.resolveAudience({ mode: "groups", groupTags: ["buyers"], groupIds: [hk] });
  assert(aud.eligible.length === 2 && aud.excluded.cannotSend === 1, "a group broadcast goes to tagged and picked groups, skipping admins-only ones — " + JSON.stringify(aud.excluded));

  const c = await Camp.createCampaign({ message: "New arrivals for {{group_name}} members — reply here or DM us.", audience: { mode: "groups", groupTags: ["Buyers"], groupIds: [hk] }, ai: { personalize: true }, action: "schedule" });
  assert(campaigns.get(c.id).ai.personalize === false, "AI per-client writing is off for group broadcasts");
  const done = await drain(c.id);
  assert(done.status === "completed" && done.stats.sent === 2, "the broadcast posts once into each group — " + JSON.stringify(done.stats));
  const { items } = await R.getRecipients(c.id);
  assert(items.every((r) => r.isGroup) && items.some((r) => r.name === "Dubai Diamond Buyers"), "the campaign page lists the groups by name");
  assert(groups.get(dubai).lastPostAt > 0, "each group remembers when it was last posted to");
  assert(!contacts.has("120363041111111111"), "posting to a group never creates a fake client");

  // Members to clients.
  const before = contacts.size;
  const imp = await G.importMembers(dubai, { tags: ["Dubai group"] });
  assert(imp.added > 0 && contacts.size === before + imp.added, "group members are saved as clients — " + JSON.stringify(imp));
  assert(contacts.get("971501234567").tags.includes("Dubai group"), "members already saved just get the tag");
  const again = await G.importMembers(dubai, { tags: ["Dubai group"] });
  assert(again.added === 0, "importing twice adds nobody twice");

  // Status.
  const post = await postToStatus({ text: "New bridal collection is live ✨", audience: { mode: "all" } });
  assert(post.viewers > 0 && post.kind === "text", "a status is posted to clients on WhatsApp");
  await assertRejects(() => postToStatus({ text: "", audience: { mode: "all" } }), "BAD_REQUEST", "an empty status is refused");
}

/* ══════ Client batches ═══════════════════════════════════════════════ */
{
  const B = await import("../src/data/batches.js");
  const uk = ["447911123450", "447911123451", "447911123452"];
  const b = await B.createBatch({ name: "UK buyers Oct", description: "From the London show", color: "blue", contactIds: [...uk, "999999999"] });
  assert(b.members === 3 && b.color === "blue", "a batch keeps only real clients — " + JSON.stringify(b));
  await assertRejects(() => B.createBatch({ name: "uk BUYERS oct" }), "EXISTS", "two batches cannot share a name");
  await assertRejects(() => B.createBatch({ name: "  " }), "BAD_REQUEST", "a batch needs a name");

  const add = await B.addMembers(b.id, ["447911123453", uk[0]]);
  assert(add.added === 1 && add.members === 4, "adding members skips ones already in it");
  const rm = await B.removeMembers(b.id, [uk[2]]);
  assert(rm.removed === 1 && rm.members === 3, "members can be removed");

  const c = await Camp.createCampaign({ name: "Batch send", message: "Hi {{first_name|there}}", audience: { mode: "batch", batchIds: [b.id] }, action: "schedule" });
  assert(campaigns.get(c.id).audience.batchNames[0] === "UK buyers Oct", "a broadcast remembers the batch name");
  const done = await drain(c.id);
  assert(done.stats.total === 3 && done.stats.sent === 3, "a broadcast to a batch reaches exactly its members — " + JSON.stringify(done.stats));

  const d = B.batchDetail(b.id);
  assert(d.history.length === 1 && d.history[0].stats.sent === 3 && d.totals.broadcasts === 1 && d.totals.sent === 3, "the batch's history lists what was sent and the results");
  assert(d.members.length === 3 && d.lastSentAt > 0, "the batch lists its members and when it last received a broadcast");

  await B.updateBatch(b.id, { name: "UK VIP buyers" });
  assert(B.batchDetail(b.id).name === "UK VIP buyers" && campaigns.get(c.id).audience.batchNames[0] === "UK buyers Oct", "renaming a batch keeps old broadcasts' record intact");

  // A client whose number changes stays in the batch.
  const moved = await C.updateContact(uk[0], { phone: "+44 7911 123499" });
  assert(B.batchesOf(moved.id).some((x) => x.id === b.id) && !B.batchesOf(uk[0]).length, "a changed number keeps its batch memberships");
  // A deleted client simply leaves.
  await C.deleteContacts([uk[1]]);
  assert(B.batchDetail(b.id).members.length === 2, "a deleted client drops out of the batch");
  assert(C.filterContacts({ batch: b.id }).length === 2, "clients can be filtered by batch");
  await B.deleteBatch(b.id);
  assert(campaigns.has(c.id), "deleting a batch keeps its broadcasts");
}

/* ══════ Lead Radar: the buyer asking for a price comes first ══════════ */
{
  const { quickRead, leadBoard, setLead } = await import("../src/engine/leads.js");
  const { conversations } = await import("../src/data/collections.js");
  const lv = (t) => quickRead(t).level;
  assert(lv("What is your best price for 20 pcs 1ct GIA ovals?") === "hot" && quickRead("What is your best price?").intent === "price", "a price question is a hot lead");
  assert(lv("Yes please send") === "hot" && lv("Please share the catalogue") === "hot" && lv("Do you have 2ct in stock?") === "hot", "yes, catalogue and stock questions are hot");
  assert(lv("We want to confirm the order") === "hot" && quickRead("We want to confirm the order").intent === "order", "an order is hot, as an order");
  assert(lv("Not interested, thanks") === "cold" && lv("maybe later") === "cold", "not interested is cold");
  assert(lv("ok thanks 👍") === "none" && lv("🙏") === "none" && lv("Thanks a lot") !== "hot", "thanks and emoji are nothing to act on");
  assert(lv("Where is your factory located?") === "warm", "a general question is warm");

  await handleIncoming({ jid: "971509990001@s.whatsapp.net", phone: "971509990001", id: "L1", fromMe: false, pushName: "Omar", text: "Price for 10 pcs 1.5ct VS1 please?", timestamp: Date.now() - 3 * 3600000 });
  assert(conversations.get("971509990001")?.lead?.level === "hot", "an incoming price request is marked hot");
  assert(contacts.get("971509990001")?.lead?.level === "hot", "and so is the client");
  await handleIncoming({ jid: "971509990001@s.whatsapp.net", phone: "971509990001", id: "L2", fromMe: false, text: "thanks", timestamp: Date.now() });
  assert(conversations.get("971509990001").lead.level === "hot", "a later \"thanks\" does not cool a hot lead");
  const board = leadBoard();
  const row = board.items.find((r) => r.key === "971509990001");
  assert(row?.waiting && board.counts.hotWaiting >= 1 && board.items[0].waiting, "the board lists them as waiting for our answer, waiting ones first");
  await setLead("971509990001", { level: "cold" });
  assert(!leadBoard().items.some((r) => r.key === "971509990001"), "marked done by hand, they leave the board");
  const Inbox = await import("../src/data/inbox.js");
  await setLead("971509990001", { level: "hot" });
  assert(Inbox.listConversations({ filter: "hot" }).some((c) => c.phone === "971509990001"), "the inbox filters to hot leads");
}

/* ══════ Lead links & QR codes ═════════════════════════════════════════ */
{
  const L = await import("../src/data/leadLinks.js");
  const B = await import("../src/data/batches.js");
  const { conversations, leadLinks } = await import("../src/data/collections.js");
  const batch = await B.createBatch({ name: "Vegas show leads", contactIds: [] });
  const link = await L.createLink({ name: "JCK Las Vegas 2026", tags: ["JCK"], batchId: batch.id, welcome: "Welcome {{first_name|there}} from the JCK show!" });
  assert(/^[A-Z0-9]{4,}$/.test(link.code), "a link gets a reference code made from its name — " + link.code);
  let dup = null;
  try { await L.createLink({ name: "Other", code: link.code }); } catch (e) { dup = e; }
  assert(dup?.status === 409, "two links cannot share a code");
  assert(L.linkUrl(L.getLink(link.id, "919876543210"), "919876543210").startsWith("https://wa.me/919876543210?text="), "the link opens a chat with the business number, message typed in");
  const qr = await L.qrFor(link.id, "919876543210");
  assert(qr.png.startsWith("data:image/png") && qr.svg.includes("<svg"), "and has a printable QR code");
  let noPhone = null;
  try { await L.qrFor(link.id, null); } catch (e) { noPhone = e; }
  assert(noPhone?.code === "NO_PHONE", "without a known number, the QR explains instead of encoding a broken link");

  await handleIncoming({ jid: "17025550111@s.whatsapp.net", phone: "17025550111", id: "Q1", fromMe: false, pushName: "Nora Blake", text: `${L.linkText(link)}`, timestamp: Date.now() });
  const nora = contacts.get("17025550111");
  assert(nora?.tags.includes("JCK") && nora.leadSource === "JCK Las Vegas 2026", "a message from the link tags the new client and records where they came from");
  assert(B.batchDetail(batch.id).members.some((m) => m.id === "17025550111"), "and puts them in the link's batch");
  assert(leadLinks.get(link.id).leads === 1 && conversations.get("17025550111").lastAutoReplyAt, "the link counts the lead and sends its welcome");
  const { leadBoard } = await import("../src/engine/leads.js");
  const Inbox = await import("../src/data/inbox.js");
  assert(leadBoard().items.find((r) => r.key === "17025550111")?.waiting, "an automatic welcome is not an answer: the buyer still waits for a person");
  await Inbox.logMessage({ phone: "17025550111", dir: "out", text: "Hi Nora, sending the catalogue now", id: "HUMAN1" });
  assert(!leadBoard().items.find((r) => r.key === "17025550111")?.waiting, "a person's reply is");
  await Inbox.logMessage({ phone: "17025550111", dir: "out", text: "Campaign text", campaignId: "cx", id: "CAMP1" });
  await Inbox.logMessage({ phone: "17025550111", dir: "in", text: "Price for 5 pcs?", id: "IN9" });
  await Inbox.logMessage({ phone: "17025550111", dir: "out", text: "Campaign text", id: "CAMP1" }); // the echo of a campaign send
  assert(Inbox.isWaiting(conversations.get("17025550111")), "a campaign message, even echoed back, does not answer a buyer's question");
  await handleIncoming({ jid: "17025550111@s.whatsapp.net", phone: "17025550111", id: "Q2", fromMe: false, text: `Sorry, again (Ref: ${link.code})`, timestamp: Date.now() });
  assert(leadLinks.get(link.id).leads === 1, "the same person twice is one lead");
  await L.updateLink(link.id, { active: false });
  assert(L.matchLink(L.linkText(link)) === null, "a paused link no longer matches");
  assert(L.matchLink("I need a PRICE list") === null, "ordinary words never match a link");
}

/* ══════ What the official API would have charged ══════════════════════ */
{
  const { rateFor, campaignSavings, totalSavings } = await import("../src/engine/savings.js");
  assert(rateFor("971501234567") === 0.0576 && rateFor("447911123456") === 0.0635 && rateFor("919825012345") === 0.0118, "each message is priced by the recipient's country");
  assert(rateFor("50212345678") > 0, "a country not on the card uses the \"other\" rate");
  const c = [...campaigns.all()].find((x) => x.status === "completed" && x.audience?.mode !== "groups" && x.stats?.sent > 0);
  const s = await campaignSavings(c);
  assert(s.messages === c.stats.sent && s.usd > 0, "a finished campaign's saving counts every message sent — " + JSON.stringify(s));
  assert(campaigns.get(c.id).savings?.usd === s.usd, "and is kept, not worked out again every time");
  const t = await totalSavings();
  assert(t.usd >= s.usd && t.inr === Math.round(t.usd * t.usdInr), "the total adds up all campaigns, in dollars and rupees");
}

/* ══════ Counters under load ═══════════════════════════════════════════ */
{
  const { bump, getDay, todayKey } = await import("../src/data/stats.js");
  const before = getDay(todayKey());
  await Promise.all([...Array(20)].map((_, i) => bump(i % 2 ? "aiRequests" : "aiTokens", 1)));
  const after = getDay(todayKey());
  assert(after.aiRequests - before.aiRequests === 10 && after.aiTokens - before.aiTokens === 10, "twenty counters bumped at once lose nothing — " + JSON.stringify({ before, after }));
}

/* ══════ Never twice, without Firebase ═════════════════════════════════ */
{
  const { claimsDb } = await import("../src/store/claimsDb.js");
  const { claimSend, completeSend } = await import("../src/sendOnce.js");
  const db = claimsDb();
  const [a, b] = await Promise.all([claimSend(db, "c_x_1", 1), claimSend(db, "c_x_1", 1)]);
  assert([a, b].filter((r) => r.state === "claimed").length === 1, "with local data, two simultaneous sends of one message: one wins");
  await completeSend(db, "c_x_1", { messageId: "M" }, 2);
  assert((await claimSend(db, "c_x_1", 3)).state === "done", "and a retry after it went out is answered, not resent");
}

/* ══════ Safe mode: keeping the number from being banned ═══════════════ */
{
  const S = await import("../src/data/settings.js");
  const { getDay, todayKey } = await import("../src/data/stats.js");

  // The switch.
  assert(!S.safeModeStatus().on, "with its guards off, Safe mode says so");
  await S.applySafeMode();
  let st = S.safeModeStatus();
  const s = getSettings();
  assert(st.on && st.onCount === st.total, "one button turns every protection on — " + JSON.stringify(st.items.filter((i) => !i.on)));
  assert(s.warmup.enabled && s.warmup.startedAt && s.warmup.startLimit === 20, "warm-up starts at 20 a day from today");
  assert(s.window.clientLocal && s.engagement.skipIgnored && s.minDelay >= 12, "client hours, skip-ignored and a natural gap are on");
  assert((await S.applySafeModeOnce()) === false, "the once-per-install switch does not run again");
  await updateSettings({ safeModeVersion: 0, safety: { firstContact: { limit: 10 } } });
  assert((await S.applySafeModeOnce()) === true && getSettings().safety.firstContact.limit === 10, "an older install gets it once, keeping a limit it set lower");

  // The rest of this block tests each guard on its own.
  const solo = (safety) => updateSettings({
    window: { enabled: false }, warmup: { enabled: false }, engagement: { skipIgnored: false },
    restBreak: { enabled: false }, typing: { enabled: false }, dailyLimit: 1000, safety,
  });

  // First messages to new clients: capped; existing chats still go out.
  const already = getDay(todayKey()).firstContacts;
  await solo({ firstContact: { enabled: true, limit: already + 2 }, optOutPause: { enabled: false } });
  for (let i = 0; i < 4; i += 1) await C.createContact({ phone: `+44 7700 90010${i}`, name: `New ${i}`, tags: ["SafeNew"] });
  const known = await C.createContact({ phone: "+44 7700 900109", name: "Known", tags: ["SafeNew"] });
  await contacts.patch(known.id, { lastInboundAt: Date.now() - 86400000 });
  assert(R.isNewClient(contacts.get("447700900100")) && !R.isNewClient(contacts.get(known.id)), "a client who has written to us is not new");
  const fc = await Camp.createCampaign({ message: "Hello {{first_name}}", audience: { mode: "tags", tags: ["SafeNew"] }, action: "schedule" });
  let got = await drain(fc.id, 20);
  assert(got.status === "running" && got.stats.sent === 3 && got.stats.pending === 2, "only today's allowance of new clients is messaged, plus the one we already know — " + JSON.stringify(got.stats));
  assert(R.runner.waiting?.code === "first-contact" && /first messages to new clients/.test(R.runner.waiting.reason), "and the page says why the rest wait for tomorrow");
  assert(getDay(todayKey()).firstContacts === already + 2, "first messages are counted for the day");
  await solo({ firstContact: { enabled: false }, optOutPause: { enabled: false } });
  got = await drain(fc.id, 20);
  assert(got.status === "completed" && got.stats.sent === 5, "with the cap off, the rest go out");

  // STOP replies pause the campaign.
  await solo({ firstContact: { enabled: false }, optOutPause: { enabled: true, after: 2 } });
  for (let i = 0; i < 5; i += 1) await C.createContact({ phone: `+44 7700 90020${i}`, name: `Stopper ${i}`, tags: ["SafeStop"] });
  const oc = await Camp.createCampaign({ message: "Offer for {{first_name}}", audience: { mode: "tags", tags: ["SafeStop"] }, action: "schedule" });
  for (let i = 0; i < 3; i += 1) {
    R.runner.nextSendAt = 0;
    await R.runOnce();
  }
  const sentTo = (await R.getRecipients(oc.id, { status: "sent" })).items.map((r) => r.phone);
  assert(sentTo.length >= 2, "the campaign has started sending — " + sentTo.length);
  for (const [i, p] of sentTo.slice(0, 2).entries()) {
    await handleIncoming({ jid: `${p}@s.whatsapp.net`, phone: p, id: `SAFESTOP${i}`, fromMe: false, pushName: null, text: "STOP", timestamp: Date.now() });
  }
  got = await drain(oc.id, 5);
  assert(got.status === "paused" && /Paused for safety: 2 clients replied STOP/.test(got.pausedReason ?? ""), "two STOPs pause the campaign, with the reason — " + got.pausedReason);
  await R.resumeCampaign(oc.id);
  got = await drain(oc.id, 20);
  assert(got.status === "completed", "Resume goes on — the STOPs already seen do not pause it again — " + got.status + " " + got.pausedReason);
  assert(got.stats.optedOut === 2 && got.stats.skipped === 0, "and those who said STOP were never sent more — " + JSON.stringify(got.stats));
}

console.log(`\n  ${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log("  ✗ " + f);
  process.exit(1);
}
console.log("  ✅ all app rules held\n");
process.exit(0);
