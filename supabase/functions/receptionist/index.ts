// receptionist
//
// Drapr's end of the AI phone receptionist. The voice side — answering, speech,
// the conversation itself — is Retell (retellai.com). Retell calls this one
// endpoint for everything it needs from Drapr:
//
//   1. INBOUND CALL WEBHOOK  { event: 'call_inbound', call_inbound: {...} }
//      Fires as the phone rings, before the agent speaks. We look the caller ID
//      up against Drapr and hand back dynamic variables, so the agent can open
//      with "Hi Sarah" and already knows there is a job on the go.
//
//   2. CUSTOM FUNCTIONS      { name, call, args }
//      find_caller_jobs   - the caller's jobs, matched on caller ID
//      find_job           - a job by number, only if the surname matches too
//      send_quote_link    - SMS the online quote form (Twilio)
//      take_message       - message / callback request, emailed to the office
//
//   3. CALL EVENTS           { event: 'call_started' | 'call_ended' | 'call_analyzed', call }
//      Logged to receptionist_calls. On call_analyzed the office gets a summary
//      email with the transcript, flagged CALL BACK where one was asked for.
//
// SECURITY. Every URL Retell is given carries ?key=<receptionist-secret> from
// integration_secrets; anything without it is turned away. JWT verification is
// off for this function — Retell has no Supabase login.
//
// What a caller can learn is deliberately narrow. Matching on caller ID uses
// the number the carrier delivered, never a number the caller says. A job
// looked up by number needs the surname on it too, and three wrong guesses on
// a call closes the lookup for that call. What comes back is status, suburb
// and the next booked visit — no prices, no street addresses, no notes.
//
// Secrets (Edge Function secrets): RESEND_API_KEY (already set),
// TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_SMS_FROM.

import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

const TZ = 'Australia/Melbourne';
const FROM_EMAIL = 'Dr Drapes Receptionist <send@quotes.drdrapes.com.au>';
const DEFAULT_NOTIFY = 'drdrapes@hudsongroup.com.au';
const DEFAULT_FORM_URL = 'https://quote.drdrapes.com.au/request.html';
const MAX_LOOKUPS = 3;  // job-number + surname attempts per call
const MAX_SMS = 2;      // quote-link texts per call

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

// ------------------------------------------------------------------- helpers

function normPhone(p: unknown): string {
  const d = String(p ?? '').replace(/\D/g, '');
  if (/^61[2-478]\d{8}$/.test(d)) return '0' + d.slice(2);
  if (/^[2-478]\d{8}$/.test(d)) return '0' + d;
  return d;
}

const isMobile = (p: string) => /^04\d{8}$/.test(p);
const toE164 = (p: string) => '+61' + p.slice(1);
const firstName = (n: unknown) => String(n ?? '').trim().split(/\s+/)[0] || '';

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function escapeHtml(s: unknown) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!
  ));
}

function melbNow() {
  return new Intl.DateTimeFormat('en-AU', {
    timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long',
    year: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date());
}

function dayLabel(dateStr: string | null) {
  if (!dateStr) return '';
  // stop_date is a plain date; noon UTC keeps it on the right day in Melbourne.
  return new Intl.DateTimeFormat('en-AU', {
    timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long',
  }).format(new Date(dateStr + 'T12:00:00Z'));
}

function timeLabel(ts: string | null) {
  if (!ts) return '';
  return new Intl.DateTimeFormat('en-AU', {
    timeZone: TZ, hour: 'numeric', minute: '2-digit',
  }).format(new Date(ts)).replace(' ', '').toLowerCase();
}

// Street addresses stay out of the conversation; the suburb is enough for a
// caller to know which job is being talked about.
function suburbOf(addr: unknown) {
  const parts = String(addr ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  let last = parts.length > 1 ? parts[parts.length - 1] : parts[0] || '';
  last = last.replace(/\b(VIC|Victoria|NSW|QLD|SA|WA|TAS|ACT|NT)\b.*$/i, '').replace(/\d{4}\s*$/, '').trim();
  if (!/\d/.test(last)) return last;
  // No comma, so the street is still on the front ("12 Smith St Williamstown").
  // Keep what follows the street type; if there's no street type, say nothing.
  const m = last.match(/\b(st|street|rd|road|ave|avenue|ct|court|dr|drive|cres|crescent|pl|place|pde|parade|bvd|blvd|boulevard|hwy|highway|ln|lane|way|cl|close|tce|terrace|gr|grove|cct|circuit)\b\.?\s+(.+)$/i);
  return m && !/\d/.test(m[2]) ? m[2].trim() : '';
}

// What each Drapr status means to a customer, in words the agent can say.
const STATUS_WORDS: Record<string, string> = {
  draft: 'We are still preparing the quote.',
  quoted: 'The quote has been sent and we are waiting on the go-ahead to book it in.',
  confirmed: 'The quote is accepted and the job is booked in, waiting for take-down.',
  in_progress: 'The items are with us at the clinic being cleaned.',
  complete: 'Cleaning is finished and the items are ready to come back to you.',
  invoiced: 'Cleaning is finished and the invoice has been sent. Payment is due before rehang.',
  rehung: 'This job is finished — the items have been returned and rehung.',
  declined: 'This quote was closed without going ahead.',
};

const STOP_WORDS: Record<string, string> = {
  takedown: 'take-down', rehang: 'rehang', other: 'visit',
};

function describeJob(j: any) {
  const ref = j.quote_number || j.drd_number || '';
  const next = j.next_stop_date
    ? `Next booked visit: ${STOP_WORDS[j.next_stop_type] || 'visit'} on ${dayLabel(j.next_stop_date)}` +
      (j.next_stop_starts ? `, arrival window ${timeLabel(j.next_stop_starts)}` +
        (j.next_stop_ends ? ` to ${timeLabel(j.next_stop_ends)}` : '') : '') + '.'
    : (['confirmed', 'complete', 'invoiced'].includes(j.status)
        ? 'No visit is booked in the calendar yet — the team will be in touch to arrange it.'
        : '');
  return {
    job_number: ref,
    customer_first_name: firstName(j.customer_name),
    suburb: suburbOf(j.site_address),
    status: j.status,
    status_explained: STATUS_WORDS[j.status] || 'The team can confirm where this job is up to.',
    next_visit: next,
  };
}

// Kept for a minute between requests on a warm worker: a call makes several
// requests in quick succession, and each database round trip is time the
// caller spends waiting.
const CACHE_MS = 60_000;
let settingsCache: { at: number; value: Record<string, string> } | null = null;
let secretCache: { at: number; value: string } | null = null;

async function settingsMap(sb: SupabaseClient) {
  if (settingsCache && Date.now() - settingsCache.at < CACHE_MS) return settingsCache.value;
  const { data } = await sb.from('settings').select('key, value').like('key', 'receptionist-%');
  const m: Record<string, string> = {};
  (data || []).forEach((r: any) => { m[r.key] = r.value; });
  settingsCache = { at: Date.now(), value: m };
  return m;
}

async function receptionistSecret(sb: SupabaseClient) {
  if (secretCache && Date.now() - secretCache.at < CACHE_MS) return secretCache.value;
  const { data } = await sb.from('integration_secrets')
    .select('value').eq('key', 'receptionist-secret').maybeSingle();
  const v = data?.value || '';
  if (v) secretCache = { at: Date.now(), value: v };
  return v;
}

async function upsertCall(sb: SupabaseClient, callId: string, patch: Record<string, unknown>) {
  if (!callId) return;
  await sb.from('receptionist_calls').upsert(
    { call_id: callId, ...patch, updated_at: new Date().toISOString() },
    { onConflict: 'call_id' },
  );
}

async function getCall(sb: SupabaseClient, callId: string) {
  const { data } = await sb.from('receptionist_calls').select('*').eq('call_id', callId).maybeSingle();
  return data;
}

async function sendEmail(to: string, subject: string, html: string) {
  const key = Deno.env.get('RESEND_API_KEY');
  if (!key) return false;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM_EMAIL, to: to.split(',').map((s) => s.trim()), subject, html }),
  });
  return res.ok;
}

async function sendSms(to: string, body: string) {
  const sid = Deno.env.get('TWILIO_ACCOUNT_SID');
  const token = Deno.env.get('TWILIO_AUTH_TOKEN');
  const from = Deno.env.get('TWILIO_SMS_FROM');
  if (!sid || !token || !from) return { ok: false, error: 'SMS is not set up' };
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + btoa(`${sid}:${token}`),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: to, From: from, Body: body }),
  });
  if (!res.ok) return { ok: false, error: await res.text() };
  return { ok: true };
}

// Text the staff on alert (receptionist-alert-mobiles: comma-separated
// mobiles). True if at least one went through.
async function alertStaff(settings: Record<string, string>, text: string) {
  const to = String(settings['receptionist-alert-mobiles'] || '')
    .split(/[,;]/).map(normPhone).filter(isMobile);
  if (!to.length) return false;
  const results = await Promise.all(to.map((m) => sendSms(toE164(m), text)));
  results.filter((r) => !r.ok).forEach((r) => console.error('staff alert failed', r.error));
  return results.some((r) => r.ok);
}

// Retell sends 'N/A', 'none', 'unknown' and the like for fields that didn't
// come up on the call. Treat them all as blank.
function clean(v: unknown) {
  const t = String(v ?? '').trim();
  return /^(n\/?a|none|null|unknown|not (provided|given|mentioned|applicable)|-)?\.?$/i.test(t) ? '' : t;
}

// Forwarded calls (after hours, from the office phone system) arrive with the
// office line as caller ID, which Bunnji can't change. Those numbers are never
// a caller's own: the caller's real number is the one they give Sally.
function isForwardingNumber(p: unknown, settings: Record<string, string>) {
  const n = normPhone(p);
  const list = String(settings['receptionist-forwarding-numbers'] || '0387626779,1300652866')
    .split(/[,;]/).map(normPhone).filter(Boolean);
  return !!n && list.includes(n);
}

// The best number we have for this caller: what they told Sally, else the
// caller ID when it's really theirs.
function contactOf(row: any, call: any, settings: Record<string, string>) {
  const told = normPhone(row?.contact_number);
  if (told.length === 10) return told;
  const from = row?.from_number ?? call?.from_number;
  return isForwardingNumber(from, settings) ? '' : normPhone(from);
}

function phoneFmt(p: unknown) {
  const n = normPhone(p);
  if (/^04\d{8}$/.test(n)) return `${n.slice(0, 4)} ${n.slice(4, 7)} ${n.slice(7)}`;
  if (/^0\d{9}$/.test(n)) return `${n.slice(0, 2)} ${n.slice(2, 6)} ${n.slice(6)}`;
  return n || 'Withheld';
}

function melbTime(ts: string | null) {
  if (!ts) return '';
  return new Intl.DateTimeFormat('en-AU', {
    timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  }).format(new Date(ts));
}

// Retell's transcript comes in fragments: several lines from the same speaker
// in a row, and half-sentences cut off when the other person talks over them.
// Name the speakers, drop Sally's cut-off restarts, carry the caller's
// fragments into their next line, and join consecutive lines.
function tidyTranscript(t: unknown): { who: string; text: string }[] {
  const out: ({ who: string; text: string } | null)[] = [];
  for (const raw of String(t ?? '').split('\n')) {
    const m = raw.match(/^\s*(Agent|User)\s*:\s*(.*)$/i);
    if (!m) { const l = out[out.length - 1]; if (l && raw.trim()) l.text += ' ' + raw.trim(); continue; }
    const text = m[2].trim();
    if (text) out.push({ who: /agent/i.test(m[1]) ? 'Sally' : 'Caller', text });
  }
  const done = (x: string) => /[.?!\u2026]["')]?$/.test(x);
  for (let i = 0; i < out.length; i++) {
    const cur = out[i];
    if (!cur || done(cur.text)) continue;
    if (cur.who === 'Sally' && cur.text.split(/\s+/).length <= 8) { out[i] = null; continue; }
    const j = out.findIndex((x, k) => k > i && k <= i + 2 && x && x.who === cur.who);
    if (j > i) { out[j]!.text = cur.text + ' ' + out[j]!.text; out[i] = null; }
  }
  const merged: { who: string; text: string }[] = [];
  for (const x of out) {
    if (!x) continue;
    const last = merged[merged.length - 1];
    if (last && last.who === x.who) last.text = (last.text + ' ' + x.text).replace(/\s+/g, ' ');
    else merged.push({ ...x });
  }
  return merged;
}

function transcriptHtml(t: unknown) {
  const turns = tidyTranscript(t);
  if (!turns.length) return '<p style="color:#666">No transcript.</p>';
  return turns.map((x) => `<p style="margin:0 0 8px;font-size:14px;line-height:1.45"><b style="color:${x.who === 'Sally' ? '#0F6E63' : '#333'}">${x.who}:</b> ${escapeHtml(x.text)}</p>`).join('');
}

// ------------------------------------------------------------ feedback texts
// Trial: after each call from a mobile, a text asking how Sally went. Once per
// number per 30 days, never to staff or opted-out numbers, and only sent
// between 8am and 8pm Melbourne. Replies come back through Twilio's inbound
// webhook (handleInboundSms) and are saved on the call.

const FEEDBACK_MIN_SECONDS = 20;

function melbHour(d = new Date()) {
  return Number(new Intl.DateTimeFormat('en-AU', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(d));
}

function melbDate(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

// Five minutes after the call during the day; otherwise 9am the next morning.
function feedbackDueAt(now = new Date()) {
  const h = melbHour(now);
  if (h >= 8 && h < 20) return new Date(now.getTime() + 5 * 60000);
  let t = new Date(now.getTime());
  for (let i = 0; i < 24 * 4; i++) {
    t = new Date(t.getTime() + 15 * 60000);
    if (melbHour(t) === 9) return t;
  }
  return new Date(now.getTime() + 12 * 3600000);
}

async function isOptedOut(sb: SupabaseClient, phone: string) {
  const { data } = await sb.from('receptionist_sms_optout').select('phone').eq('phone', phone).maybeSingle();
  return !!data;
}

async function scheduleFeedback(sb: SupabaseClient, row: any, settings: Record<string, string>) {
  if (row.feedback_due_at || row.feedback_sent_at) return;
  const until = settings['receptionist-feedback-until'] || '';
  if (!until || melbDate() > until) return;
  const mobile = contactOf(row, null, settings);
  if (!isMobile(mobile)) return;
  if ((row.duration_s || 0) < FEEDBACK_MIN_SECONDS) return;
  const staff = String(settings['receptionist-alert-mobiles'] || '').split(/[,;]/).map(normPhone);
  if (staff.includes(mobile)) return;
  if (await isOptedOut(sb, mobile)) return;
  // Once per number per 30 days, however often they ring.
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const { data: asked } = await sb.from('receptionist_calls').select('id')
    .or(`contact_number.eq.${mobile},from_number.eq.${toE164(mobile)}`)
    .not('feedback_due_at', 'is', null)
    .gte('created_at', since).limit(1);
  if (asked && asked.length) return;
  await upsertCall(sb, row.call_id, { feedback_due_at: feedbackDueAt().toISOString() });
}

async function sendDueFeedback(sb: SupabaseClient, settings: Record<string, string>) {
  const h = melbHour();
  if (h < 8 || h >= 20) return { sent: 0, reason: 'outside 8am-8pm' };
  const { data } = await sb.from('receptionist_calls')
    .select('call_id, from_number, contact_number, contact_name, analysis, message')
    .is('feedback_sent_at', null).not('feedback_due_at', 'is', null)
    .lte('feedback_due_at', new Date().toISOString()).limit(20);
  let sent = 0;
  for (const c of data || []) {
    const mobile = contactOf(c, null, settings);
    // Claim it first so an overlapping sweep can't text twice.
    await upsertCall(sb, c.call_id, { feedback_sent_at: new Date().toISOString() });
    if (!isMobile(mobile) || await isOptedOut(sb, mobile)) continue;
    const first = firstName(clean(c.analysis?.caller_name) || c.message?.name || c.contact_name || '').replace(/[^A-Za-z'-]/g, '');
    const hi = first && first.length <= 12 ? `Hi ${first}, thanks` : 'Thanks';
    const body = (settings['receptionist-feedback-sms'] ||
      '{hi} for calling Dr Drapes. How did Sally, our new AI assistant, go? Reply with a score out of 10 and any feedback. Reply STOP to opt out')
      .replace('{hi}', hi);
    const res = await sendSms(toE164(mobile), body);
    if (res.ok) sent++;
    else console.error('feedback sms failed', res.error);
  }
  return { sent };
}

// Twilio posts here (form-encoded) when someone texts Sally's number: replies
// to the feedback text, replies to the quote link, or anything else. All of it
// is emailed to the office; feedback is saved against the call it answers.
async function handleInboundSms(sb: SupabaseClient, form: URLSearchParams) {
  const from = normPhone(form.get('From'));
  const body = String(form.get('Body') || '').trim();
  const twiml = (msg = '') => new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Response>${msg ? `<Message>${escapeHtml(msg)}</Message>` : ''}</Response>`,
    { headers: { 'Content-Type': 'text/xml' } });
  if (!from || !body) return twiml();

  if (/^\s*(stop|stop all|unsubscribe|cancel|end|quit)\s*$/i.test(body)) {
    await sb.from('receptionist_sms_optout').upsert({ phone: from }, { onConflict: 'phone' });
    return twiml("You've been unsubscribed from Dr Drapes texts. Call 1300 652 866 if you need us.");
  }
  if (/^\s*(start|unstop)\s*$/i.test(body)) {
    await sb.from('receptionist_sms_optout').delete().eq('phone', from);
    return twiml();
  }

  const settings = await settingsMap(sb);
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const { data: calls } = await sb.from('receptionist_calls')
    .select('call_id, from_number, contact_number, summary, analysis, feedback_reply, feedback_sent_at, started_at')
    .gte('created_at', since).order('created_at', { ascending: false }).limit(50);
  const call = (calls || []).find((c: any) => c.feedback_sent_at
    && (normPhone(c.contact_number) === from || normPhone(c.from_number) === from));

  let subject = `Text reply from ${phoneFmt(from)}`;
  let intro = 'A text came in to Sally\'s number.';
  if (call) {
    const scoreMatch = body.match(/\b(10|[0-9])(\s*\/\s*10|\s*out of\s*10)?\b/i);
    const score = scoreMatch ? Number(scoreMatch[1]) : null;
    const reply = call.feedback_reply ? `${call.feedback_reply}\n${body}` : body;
    await upsertCall(sb, call.call_id, {
      feedback_reply: reply, feedback_at: new Date().toISOString(),
      ...(score !== null && !call.feedback_reply ? { feedback_score: score } : {}),
    });
    subject = `Feedback on Sally${score !== null ? ` (${score}/10)` : ''} from ${phoneFmt(from)}`;
    intro = `Reply to the feedback text after their call on ${escapeHtml(melbTime(call.started_at))}.`;
  }
  await sendEmail(settings['receptionist-notify-email'] || DEFAULT_NOTIFY, subject, `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:640px">
      <p style="margin:0 0 6px;color:#666">${intro}</p>
      <p style="font-size:16px;margin:0 0 14px;padding:10px 12px;background:#f5f7f7;border-radius:6px">${escapeHtml(body)}</p>
      ${call?.summary ? `<p style="margin:0;color:#555;font-size:13px"><b>The call:</b> ${escapeHtml(call.summary)}</p>` : ''}
    </div>`);
  return twiml();
}

// Keep working after the response has gone back to Retell. Supabase's runtime
// holds the worker open for anything handed to waitUntil.
function inBackground(p: Promise<unknown>) {
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(p);
}

// ----------------------------------------------------------- inbound webhook

async function onInbound(sb: SupabaseClient, inbound: any, settings: Record<string, string>) {
  const forwarded = isForwardingNumber(inbound?.from_number, settings);
  const from = forwarded ? '' : normPhone(inbound?.from_number);
  const vars: Record<string, string> = {
    current_time_melbourne: melbNow(),
    caller_known: 'no',
    caller_first_name: '',
    caller_job_summary: '',
    // 'no' when the call came through the office forward (or the number is
    // withheld): Sally then asks for their name and best number.
    caller_number_known: from.length === 10 ? 'yes' : 'no',
  };
  if (from.length === 10) {
    const { data } = await sb.rpc('receptionist_jobs_for_phone', { p_phone: from });
    const jobs = (data || []) as any[];
    if (jobs.length) {
      const live = jobs.filter((j) => !['rehung', 'declined'].includes(j.status));
      const top = describeJob(live[0] || jobs[0]);
      vars.caller_known = 'yes';
      vars.caller_first_name = top.customer_first_name;
      vars.caller_job_summary = live.length
        ? `${live.length} open job(s). Most recent: ${top.job_number} in ${top.suburb}. ${top.status_explained} ${top.next_visit}`.trim()
        : `Past customer. Last job ${top.job_number} in ${top.suburb}: ${top.status_explained}`;
    }
  }
  return json({ call_inbound: { dynamic_variables: vars } });
}

// --------------------------------------------------------- custom functions

// The caller's name and best number, asked for early on forwarded calls. A
// booking is only recognised when the name matches the booking on that
// number: a number on its own could be anyone's.
const nameTokens = (n: unknown) => String(n ?? '').toLowerCase()
  .replace(/[^a-z' -]/g, ' ').split(/[\s,&]+/).filter((t) => t.length >= 2);

async function fnIdentifyCaller(sb: SupabaseClient, call: any, args: any) {
  const name = String(args?.name ?? '').trim();
  const phone = normPhone(args?.phone);
  await upsertCall(sb, call.call_id, {
    from_number: call?.from_number, to_number: call?.to_number,
    contact_name: name || null, contact_number: phone.length === 10 ? phone : null,
  });
  if (phone.length !== 10) {
    return { saved: true, recognised: false, reason: 'That number does not look complete. Read it back and check it once; it should be 10 digits starting with 0.' };
  }
  const { data, error } = await sb.rpc('receptionist_jobs_for_phone', { p_phone: phone });
  if (error) return { saved: true, recognised: false };
  const jobs = (data || []) as any[];
  if (!jobs.length) return { saved: true, recognised: false, new_customer: true };
  const given = nameTokens(name);
  const match = jobs.filter((j) => {
    const onFile = nameTokens(j.customer_name);
    return given.some((t) => t.length >= 3 && onFile.includes(t));
  });
  if (!match.length) {
    // Same answer as a new customer: nothing about who's on file is given away.
    return { saved: true, recognised: false, reason: 'No booking matches that name and number together. If they are asking about an existing order, ask for the job or quote number and surname and use find_job.' };
  }
  await upsertCall(sb, call.call_id, { matched_job_ids: match.map((j) => j.id) });
  return { saved: true, recognised: true, first_name: firstName(match[0].customer_name), jobs: match.map(describeJob) };
}

async function fnFindCallerJobs(sb: SupabaseClient, call: any, settings: Record<string, string>) {
  const row = await getCall(sb, call.call_id);
  const from = contactOf(row, call, settings);
  if (from.length !== 10) {
    return { found: false, reason: 'We do not have their number yet. Ask for their name and best number, then use identify_caller.' };
  }
  if (row?.contact_number) {
    // A number they told us: only bookings already matched to their name.
    const ids = row.matched_job_ids || [];
    if (!ids.length) return { found: false, reason: 'No booking matched their name and number. Ask for the job or quote number and surname, then use find_job.' };
  }
  const { data, error } = await sb.rpc('receptionist_jobs_for_phone', { p_phone: from });
  if (error) return { found: false, reason: 'Lookup is unavailable right now. Offer to take a message.' };
  let jobs = (data || []) as any[];
  if (row?.contact_number) jobs = jobs.filter((j) => (row.matched_job_ids || []).includes(j.id));
  if (!jobs.length) {
    return { found: false, reason: 'No jobs are on file for that number. Ask for their job number and surname, or whether it might be under a different number.' };
  }
  await upsertCall(sb, call.call_id, { matched_job_ids: jobs.map((j) => j.id) });
  return { found: true, jobs: jobs.map(describeJob) };
}

async function fnFindJob(sb: SupabaseClient, call: any, args: any) {
  const row = await getCall(sb, call.call_id);
  const attempts = row?.lookup_attempts || 0;
  if (attempts >= MAX_LOOKUPS) {
    return { found: false, reason: 'Too many lookup attempts on this call. Do not try again — offer to take a message for the team to call back.' };
  }
  await upsertCall(sb, call.call_id, { lookup_attempts: attempts + 1 });

  const number = String(args?.job_number ?? '').trim();
  const surname = String(args?.surname ?? '').trim().toLowerCase();
  if (!number || surname.length < 2) {
    return { found: false, reason: 'Need both the job or quote number and the surname on the booking.' };
  }
  const { data, error } = await sb.rpc('receptionist_job_by_number', { p_number: number });
  if (error) return { found: false, reason: 'Lookup is unavailable right now. Offer to take a message.' };
  const match = ((data || []) as any[]).find((j) =>
    String(j.customer_name || '').toLowerCase().split(/[\s,&]+/).includes(surname) ||
    String(j.customer_name || '').toLowerCase().includes(surname));
  if (!match) {
    // Same answer whether the number or the name was wrong — nothing to fish with.
    return { found: false, reason: 'No job matches that number and surname together. Check the number with them once; otherwise take a message.' };
  }
  const ids = new Set([...(row?.matched_job_ids || []), match.id]);
  await upsertCall(sb, call.call_id, { matched_job_ids: [...ids] });
  return { found: true, jobs: [describeJob(match)] };
}

async function fnSendQuoteLink(sb: SupabaseClient, call: any, args: any, settings: Record<string, string>) {
  const row = await getCall(sb, call.call_id);
  const sent = row?.sms_sent || 0;
  if (sent >= MAX_SMS) return { sent: false, reason: 'The link has already been sent on this call.' };

  const caller = contactOf(row, call, settings);
  const asked = normPhone(args?.mobile);
  const to = isMobile(asked) ? asked : (isMobile(caller) ? caller : '');
  if (!to) {
    return { sent: false, reason: 'They are not calling from a mobile. Ask for a mobile number to text the link to, then call this again with it.' };
  }

  const url = new URL(settings['receptionist-form-url'] || DEFAULT_FORM_URL);
  const name = String(args?.name ?? '').trim();
  if (name) url.searchParams.set('name', name);
  url.searchParams.set('phone', to);
  url.searchParams.set('src', 'phone');

  const hi = firstName(name) ? `Hi ${firstName(name)}, ` : 'Hi, ';
  const body = (settings['receptionist-sms-body'] ||
    "{hi}thanks for calling Dr Drapes. Here's the link for your quote request - add your curtain or blind sizes and a few photos and we'll come back to you with a price: {link}")
    .replace('{hi}', hi).replace('{link}', url.toString());

  // Answer Retell straight away and send in the background: the Twilio round
  // trip is the slowest thing on the call, and the caller is waiting in
  // silence while it runs. Twilio almost never refuses a valid AU mobile; if
  // it does, staff get a text so someone can send the link by hand.
  await upsertCall(sb, call.call_id, { sms_sent: sent + 1 });
  inBackground(sendSms(toE164(to), body).then(async (res) => {
    if (res.ok) return;
    console.error('sms failed', res.error);
    await upsertCall(sb, call.call_id, { sms_sent: sent });
    await alertStaff(settings, `DrDrapes: quote form text FAILED to ${to}${name ? ' (' + name + ')' : ''}. Please send the link by hand.`);
  }));
  return { sent: true, to_last_three: to.slice(-3) };
}

async function fnTakeMessage(sb: SupabaseClient, call: any, args: any, settings: Record<string, string>) {
  const row = await getCall(sb, call.call_id);
  const given = normPhone(args?.callback_number);
  const message = {
    name: String(args?.name ?? '').trim() || row?.contact_name || '',
    // Never the office line: a callback there would ring ourselves.
    callback_number: (given && !isForwardingNumber(given, settings) ? given : '') || contactOf(row, call, settings),
    reason: String(args?.reason ?? '').trim(),
    urgency: String(args?.urgency ?? 'normal').trim(),
    best_time: String(args?.best_time ?? '').trim(),
    taken_at: new Date().toISOString(),
  };
  await upsertCall(sb, call.call_id, {
    from_number: call?.from_number, to_number: call?.to_number,
    message, callback_requested: true,
  });

  // Straight to the office now — not held for the end-of-call summary. Sent in
  // the background: the caller is on the line, and Sally shouldn't sit in
  // silence while an email and two texts go out.
  const to = settings['receptionist-notify-email'] || DEFAULT_NOTIFY;
  const urgent = /urgent|high/i.test(message.urgency);
  const caller = message.callback_number || 'withheld';
  const notify = Promise.all([
    sendEmail(to,
    `${urgent ? 'URGENT ' : ''}CALL BACK: ${message.name || message.callback_number || 'caller'} — ${message.reason.slice(0, 60)}`,
    `<p><b>Message taken by the AI receptionist</b> · ${escapeHtml(melbNow())}</p>
     <table cellpadding="4">
       <tr><td><b>Name</b></td><td>${escapeHtml(message.name)}</td></tr>
       <tr><td><b>Call back on</b></td><td>${escapeHtml(message.callback_number)}</td></tr>
       <tr><td><b>Best time</b></td><td>${escapeHtml(message.best_time)}</td></tr>
       <tr><td><b>Urgency</b></td><td>${escapeHtml(message.urgency)}</td></tr>
       <tr><td valign="top"><b>Message</b></td><td>${escapeHtml(message.reason)}</td></tr>
     </table>
     <p style="color:#666">The full summary and transcript follow once the call ends.</p>`),
    // And a text to the people on alert, so a callback isn't sitting in an
    // inbox all weekend.
    alertStaff(settings,
      `${urgent ? 'URGENT ' : ''}Dr Drapes CALL BACK: ${message.name || 'caller'} ${caller}` +
      `${message.best_time ? ' (' + message.best_time + ')' : ''} - ${message.reason}`),
  ]).catch((e) => console.error('callback notify failed', e));
  inBackground(notify);
  return { saved: true };
}

// --------------------------------------------------------------- call events

async function onCallEvent(sb: SupabaseClient, event: string, call: any, settings: Record<string, string>) {
  const callId = call?.call_id;
  if (!callId) return json({ ok: true });
  const ms = (t: unknown) => (typeof t === 'number' ? new Date(t).toISOString() : null);

  const patch: Record<string, unknown> = {
    from_number: call.from_number ?? null,
    to_number: call.to_number ?? null,
    status: call.call_status ?? (event === 'call_started' ? 'ongoing' : 'ended'),
  };
  if (call.start_timestamp) patch.started_at = ms(call.start_timestamp);
  if (call.end_timestamp) patch.ended_at = ms(call.end_timestamp);
  if (call.duration_ms) patch.duration_s = Math.round(call.duration_ms / 1000);
  if (call.transcript) patch.transcript = call.transcript;
  if (call.recording_url) patch.recording_url = call.recording_url;
  if (call.disconnection_reason) patch.disconnection_reason = call.disconnection_reason;
  if (call.call_analysis?.call_summary) patch.summary = call.call_analysis.call_summary;
  if (call.call_analysis?.user_sentiment) patch.sentiment = call.call_analysis.user_sentiment;
  const custom = call.call_analysis?.custom_analysis_data;
  if (custom && typeof custom === 'object' && Object.keys(custom).length) patch.analysis = custom;
  await upsertCall(sb, callId, patch);

  if (event !== 'call_analyzed') return json({ ok: true });

  // What Retell sent in its analysis, so a missing field set is easy to spot.
  console.log('call_analyzed keys', JSON.stringify(Object.keys(call.call_analysis || {})),
    'custom', JSON.stringify(Object.keys(call.call_analysis?.custom_analysis_data || {})));

  const row = await getCall(sb, callId);
  if (!row) return json({ ok: true });
  const caller = contactOf(row, call, settings) || (isForwardingNumber(row.from_number, settings) ? 'via office line' : 'withheld number');
  try { await scheduleFeedback(sb, row, settings); }
  catch (e) { console.error('feedback schedule failed', e); }

  // Text alert for every call, to the mobiles in receptionist-alert-mobiles.
  // Short on purpose: who, what, and whether they need a callback. The email
  // carries the transcript.
  const smsEvery = (settings['receptionist-sms-all-calls'] || 'yes').toLowerCase() !== 'no';
  if (!row.sms_alerted_at && (smsEvery || row.callback_requested)) {
    const a = row.analysis || {};
    const what = (clean(a.reason)
      ? `${clean(a.caller_name) ? clean(a.caller_name) + ' - ' : ''}${clean(a.reason)}${clean(a.action_needed) ? '. Action: ' + clean(a.action_needed) : ''}`
      : (row.summary || 'No summary.')).replace(/\s+/g, ' ');
    // One SMS part (160 plain characters) per person per call keeps this to
    // about 8 cents a text. Smart quotes would force the dearer unicode rate.
    const head = `DrDrapes ${caller}${row.callback_requested ? ' CALL BACK' : ''}: `;
    const plain = what.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, '-').replace(/[^\x20-\x7E]/g, '');
    const room = 160 - head.length;
    const text = head + (plain.length > room ? plain.slice(0, room - 3) + '...' : plain);
    if (await alertStaff(settings, text)) {
      await upsertCall(sb, callId, { sms_alerted_at: new Date().toISOString() });
    }
  }

  if (row.notified_at) return json({ ok: true });
  const everyCall = (settings['receptionist-email-all-calls'] || 'yes').toLowerCase() !== 'no';
  if (!everyCall && !row.callback_requested) return json({ ok: true });

  const mins = row.duration_s ? `${Math.max(1, Math.round(row.duration_s / 60))} min` : '';
  const flag = row.callback_requested ? 'CALL BACK · ' : '';
  const a = row.analysis || {};
  const m = row.message || {};
  const who = clean(a.caller_name) || clean(m.name) || clean(row.contact_name) || 'Caller';
  const urgent = /urgent/i.test(String(a.urgency || m.urgency || ''));
  const line = (label: string, val: unknown) => clean(val)
    ? `<tr><td style="padding:4px 12px 4px 0;color:#666;vertical-align:top;white-space:nowrap">${label}</td><td style="padding:4px 0">${escapeHtml(val)}</td></tr>` : '';
  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#222;max-width:680px">
      <p style="font-size:16px;margin:0 0 4px"><b>${urgent ? '<span style="color:#b91c1c">URGENT · </span>' : ''}${row.callback_requested ? '<span style="color:#b91c1c">CALL BACK · </span>' : ''}${escapeHtml(who)}</b></p>
      <p style="margin:0 0 14px;color:#666">${escapeHtml(m.callback_number ? phoneFmt(m.callback_number) : (contactOf(row, call, settings) ? phoneFmt(contactOf(row, call, settings)) : caller))} · ${escapeHtml(melbTime(row.started_at))}${mins ? ' · ' + mins : ''}</p>
      <table style="border-collapse:collapse;font-size:14px;margin-bottom:12px">
        ${line('Caller', a.caller_type)}
        ${line('Why they called', a.reason)}
        ${line('What Sally did', a.outcome)}
        ${line('Action needed', a.action_needed)}
        ${line('Job', a.job_number)}
        ${line('Suburb', a.suburb)}
        ${m.reason ? line('Message', m.reason) : ''}
        ${m.reason ? line('Call back on', `${phoneFmt(m.callback_number)}${m.best_time ? ' (' + m.best_time + ')' : ''}`) : ''}
        ${row.sms_sent ? line('Quote link', 'Texted to the caller') : ''}
      </table>
      <p style="margin:0 0 12px;padding:10px 12px;background:#f5f7f7;border-radius:6px;font-size:14px">${escapeHtml(row.summary || 'No summary.')}</p>
      ${row.recording_url ? `<p style="margin:0 0 16px"><a href="${escapeHtml(row.recording_url)}">Listen to the recording</a></p>` : ''}
      <p style="margin:18px 0 6px;color:#666;font-size:12px;text-transform:uppercase;letter-spacing:.05em">Transcript</p>
      ${transcriptHtml(row.transcript)}
    </div>`;
  const subjectWhat = clean(a.reason) || (row.summary || '').slice(0, 70);
  const ok = await sendEmail(settings['receptionist-notify-email'] || DEFAULT_NOTIFY,
    `${urgent ? 'URGENT ' : ''}${flag}${who === 'Caller' ? caller : who}${subjectWhat ? ' — ' + subjectWhat : ''}`, html);
  if (ok) await upsertCall(sb, callId, { notified_at: new Date().toISOString() });
  return json({ ok: true });
}

// ------------------------------------------------------------------- handler

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  const key = new URL(req.url).searchParams.get('key') || req.headers.get('x-receptionist-key') || '';
  const secret = await receptionistSecret(sb);
  if (!secret || !safeEqual(key, secret)) return json({ error: 'unauthorised' }, 401);

  // Twilio's inbound SMS webhook is form-encoded; everything from Retell is JSON.
  if ((req.headers.get('content-type') || '').includes('application/x-www-form-urlencoded')) {
    try { return await handleInboundSms(sb, new URLSearchParams(await req.text())); }
    catch (e) {
      console.error('inbound sms failed', e);
      return new Response('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', { headers: { 'Content-Type': 'text/xml' } });
    }
  }

  let body: any;
  try { body = await req.json(); } catch { return json({ error: 'bad json' }, 400); }

  try {
    const settings = await settingsMap(sb);

    if (body.event === 'call_inbound') return await onInbound(sb, body.call_inbound, settings);

    if (body.event === 'feedback_tick') return json(await sendDueFeedback(sb, settings));

    if (['call_started', 'call_ended', 'call_analyzed'].includes(body.event)) {
      return await onCallEvent(sb, body.event, body.call, settings);
    }

    if (body.name) {
      const call = body.call || {};
      const args = body.args || {};
      let out: unknown;
      switch (body.name) {
        case 'identify_caller': out = await fnIdentifyCaller(sb, call, args); break;
        case 'find_caller_jobs': out = await fnFindCallerJobs(sb, call, settings); break;
        case 'find_job': out = await fnFindJob(sb, call, args); break;
        case 'send_quote_link': out = await fnSendQuoteLink(sb, call, args, settings); break;
        case 'take_message': out = await fnTakeMessage(sb, call, args, settings); break;
        default: out = { error: `Unknown function ${body.name}` };
      }
      return json(out);
    }

    return json({ ok: true, ignored: true });
  } catch (err) {
    console.error('receptionist error', err);
    // Retell reads this to the model; keep it something the agent can act on.
    return json({ error: 'Something went wrong on our side. Offer to take a message for the team.' });
  }
});
