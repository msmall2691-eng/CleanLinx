/* Automated Email & SMS notifications for Turn Board cleaners.
   Zero external dependencies — uses native fetch against official provider APIs.
   Secrets are read strictly from server-side process.env (never stored in browser UI).

   Supported providers:
   - Email: Resend (RESEND_API_KEY) or SendGrid (SENDGRID_API_KEY) + NOTIFY_EMAIL_FROM
   - SMS:   Twilio (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER)
*/

import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { clockLabel, cleanWindowLabel, durationLabel, arrivalDateLabel } from '../turnover-core.js';

const EMAIL_RE = /^[^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]{2,}$/;
const E164_RE = /^\+[1-9]\d{6,14}$/;
const CHANNELS = ['email', 'sms'];
const SMS_STOP_FOOTER = 'Reply STOP to unsubscribe';
const STOP_KEYWORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const START_KEYWORDS = new Set(['START', 'YES', 'UNSTOP']);

export const PLAN_QUOTAS = {
  free: { email: 25, sms: 0 },
  pro: { email: 500, sms: 250 },
};

export function isValidEmail(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 254 || /[\r\n]/.test(s)) return false;
  return EMAIL_RE.test(s);
}

/* NOTIFY_EMAIL_FROM may be a bare address or the usual "Name <address>" form.
   Returns { address, name } with address '' when it is not a valid email. */
export function parseFromAddress(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(.*?)\s*<([^<>]+)>$/);
  const address = (m ? m[2] : s).trim();
  const name = m ? m[1].trim().replace(/^"(.*)"$/, '$1').trim() : '';
  return isValidEmail(address) ? { address, name } : { address: '', name: '' };
}

export function normalizePhone(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/[\r\n]/.test(s)) return null;
  const cleaned = s.replace(/[\s().-]+/g, '');
  if (!E164_RE.test(cleaned)) return null;
  return cleaned;
}

export function normalizeChannels(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map(c => String(c).toLowerCase().trim()).filter(c => CHANNELS.includes(c)))];
}

export function providerStatus(env = process.env) {
  const emailFrom = (env.NOTIFY_EMAIL_FROM || '').trim();
  const hasResend = !!(env.RESEND_API_KEY || '').trim();
  const hasSendGrid = !!(env.SENDGRID_API_KEY || '').trim();
  const emailProvider = hasResend ? 'resend' : (hasSendGrid ? 'sendgrid' : null);
  const emailConfigured = !!(emailProvider && parseFromAddress(emailFrom).address);

  const twilioSid = (env.TWILIO_ACCOUNT_SID || '').trim();
  const twilioToken = (env.TWILIO_AUTH_TOKEN || '').trim();
  const twilioFrom = (env.TWILIO_FROM_NUMBER || '').trim();
  const smsConfigured = !!(twilioSid && twilioToken && normalizePhone(twilioFrom));

  return {
    emailConfigured,
    emailProvider,
    emailFromSet: !!parseFromAddress(emailFrom).address,
    smsConfigured,
    smsProvider: smsConfigured ? 'twilio' : null,
  };
}

const escHtml = (s) => String(s == null ? '' : s)
  .replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const fmtDur = (m) => durationLabel(m);

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(ymd) {
  const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10), 12));
  return `${DOW[d.getUTCDay()]}, ${MON[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export function formatTurnoverEmail(job, { cleanerName, cleanerUrl, includeLinenNotes = true, isTest = false, workspaceName = 'Turn Board' } = {}) {
  const brand = String(workspaceName || 'Turn Board').trim().slice(0, 60) || 'Turn Board';
  const dateLabel = fmtDate(job.date);
  const urgent = job.kind === 'sameday';
  const subjectPrefix = isTest ? '[Test] ' : (urgent ? '[Same-Day Turn] ' : 'New Turnover: ');
  const when = cleanWindowLabel(job);
  const subject = `${subjectPrefix}${job.door}, ${dateLabel} (${when})`;

  const urgencyLine = urgent
    ? `Same-day turn. Next guest arrives at ${clockLabel(job.to)}, so it must be done by then.`
    : (arrivalDateLabel(job.next)
        ? `No rush. Next guest arrives ${arrivalDateLabel(job.next)}.`
        : 'No rush. No next guest is booked yet.');

  const linenLine = includeLinenNotes
    ? (job.linenPick
        ? `Collect clean linen first: ${job.linenPick}${job.linen?.note ? ` (${job.linen.note})` : ''}`
        : (job.linenStuck ? 'Linen alert: dirty dropped off and clean linen is not back yet.' : ''))
    : '';

  const setupLine = job.nextGuests ? `Set up for ${job.nextGuests} guest${job.nextGuests === 1 ? '' : 's'}` : '';

  const textLines = [
    `Hi ${cleanerName || job.who || 'there'},`,
    '',
    isTest
      ? `This is a test notification from ${brand} to confirm your email alerts are working.`
      : 'A new cleaning turnover has been scheduled on your board:',
    '',
    `Property: ${job.door}`,
    `Date:     ${dateLabel}`,
    `Clean:    ${when} (about ${fmtDur(job.minutes || 120)})`,
    `Priority: ${urgencyLine}`,
  ];
  if (setupLine) textLines.push(`Guests:   ${setupLine}`);
  if (linenLine) textLines.push(`Linen:    ${linenLine}`);
  if (cleanerUrl) textLines.push('', `View your schedule: ${cleanerUrl}`);
  textLines.push('', `— ${brand}`);

  const safeUrl = cleanerUrl && /^https?:\/\//i.test(cleanerUrl) ? cleanerUrl : '';
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f7f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#37352f;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e9e9e7;border-radius:8px;padding:24px;">
      <div style="font-size:12px;font-weight:600;color:#6b6a66;margin-bottom:8px;">${escHtml(brand)}</div>
      <h1 style="margin:0 0 8px;font-size:20px;line-height:1.3;color:#37352f;">${escHtml(job.door)}</h1>
      <p style="margin:0 0 18px;font-size:14px;color:#6b6a66;">${isTest ? 'Test notification — your automated turnover alerts are active.' : 'A new turnover has been scheduled for you.'}</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:16px;">
        <tr><td style="padding:8px 0;border-top:1px solid #e9e9e7;color:#6b6a66;width:110px;">Date</td><td style="padding:8px 0;border-top:1px solid #e9e9e7;font-weight:600;">${escHtml(dateLabel)}</td></tr>
        <tr><td style="padding:8px 0;border-top:1px solid #e9e9e7;color:#6b6a66;">Clean</td><td style="padding:8px 0;border-top:1px solid #e9e9e7;">${escHtml(when)} (about ${escHtml(fmtDur(job.minutes || 120))})</td></tr>
        <tr><td style="padding:8px 0;border-top:1px solid #e9e9e7;color:#6b6a66;">Priority</td><td style="padding:8px 0;border-top:1px solid #e9e9e7;font-weight:600;color:${urgent ? '#c43e39' : '#0f7b6c'};">${escHtml(urgencyLine)}</td></tr>
        ${setupLine ? `<tr><td style="padding:8px 0;border-top:1px solid #e9e9e7;color:#6b6a66;">Guests</td><td style="padding:8px 0;border-top:1px solid #e9e9e7;">${escHtml(setupLine)}</td></tr>` : ''}
        ${linenLine ? `<tr><td style="padding:8px 0;border-top:1px solid #e9e9e7;color:#6b6a66;">Linen</td><td style="padding:8px 0;border-top:1px solid #e9e9e7;color:#c26a11;">${escHtml(linenLine)}</td></tr>` : ''}
      </table>
      ${safeUrl ? `<p style="margin:20px 0 0;"><a href="${escHtml(safeUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 16px;border-radius:6px;">Open my turns</a></p>` : ''}
    </div>
  </body></html>`;

  return { subject, text: textLines.join('\n'), html };
}

/* A cleaning the cleaner was already told about was cancelled, or moved to a new day.
   change = { type: 'cancelled' | 'moved', wasDate } */
export function formatChangeEmail(job, change, { cleanerName, cleanerUrl, workspaceName = 'Turn Board' } = {}) {
  const brand = String(workspaceName || 'Turn Board').trim().slice(0, 60) || 'Turn Board';
  const cancelled = change.type === 'cancelled';
  const subject = cancelled
    ? `Cancelled: ${job.door}, ${fmtDate(job.date)}`
    : `Moved: ${job.door}, now ${fmtDate(job.date)}`;
  const lead = cancelled
    ? `The booking was cancelled, so the cleaning on ${fmtDate(job.date)} is off. You don't need to go.`
    : `The booking's dates changed. The cleaning moved from ${fmtDate(change.wasDate)} to ${fmtDate(job.date)}.`;
  const rows = [['Property', job.door]];
  if (cancelled) rows.push(['Was on', fmtDate(job.date)]);
  else rows.push(['Was on', fmtDate(change.wasDate)], ['Now', `${fmtDate(job.date)}, ${cleanWindowLabel(job)}`]);
  const text = [`Hi ${cleanerName || job.who || 'there'},`, '', lead, '',
    ...rows.map(([k, v]) => `${(k + ':').padEnd(10)}${v}`),
    ...(cleanerUrl ? ['', `View your schedule: ${cleanerUrl}`] : []), '', `— ${brand}`].join('\n');
  const safeUrl = cleanerUrl && /^https?:\/\//i.test(cleanerUrl) ? cleanerUrl : '';
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f7f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#37352f;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e9e9e7;border-radius:8px;padding:24px;">
      <div style="font-size:12px;font-weight:600;color:#6b6a66;margin-bottom:8px;">${escHtml(brand)}</div>
      <h1 style="margin:0 0 8px;font-size:20px;line-height:1.3;color:#37352f;">${escHtml(cancelled ? 'Cleaning cancelled' : 'Cleaning moved')}</h1>
      <p style="margin:0 0 18px;font-size:14px;color:#6b6a66;">${escHtml(lead)}</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:16px;">${rows.map(([k, v]) => `<tr><td style="padding:8px 0;border-top:1px solid #e9e9e7;color:#6b6a66;width:110px;">${escHtml(k)}</td><td style="padding:8px 0;border-top:1px solid #e9e9e7;">${escHtml(v)}</td></tr>`).join('')}</table>
      ${safeUrl ? `<p style="margin:20px 0 0;"><a href="${escHtml(safeUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 16px;border-radius:6px;">Open my turns</a></p>` : ''}
    </div>
  </body></html>`;
  return { subject, text, html };
}

export function formatChangeSms(job, change, { cleanerUrl, workspaceName = 'Turn Board' } = {}) {
  const brand = String(workspaceName || 'Turn Board').trim().slice(0, 40) || 'Turn Board';
  const parts = [change.type === 'cancelled'
    ? `${brand}: CANCELLED - ${job.door} on ${fmtDate(job.date)}. The booking was cancelled, no need to go.`
    : `${brand}: MOVED - ${job.door} cleaning is now ${fmtDate(job.date)}, ${cleanWindowLabel(job)} (was ${fmtDate(change.wasDate)}).`];
  if (cleanerUrl && /^https?:\/\//i.test(cleanerUrl)) parts.push(cleanerUrl);
  const bodyText = parts.join(' ');
  const maxBody = 480 - SMS_STOP_FOOTER.length - 1;
  const trimmed = bodyText.length > maxBody ? bodyText.slice(0, Math.max(0, maxBody - 3)).trimEnd() + '...' : bodyText;
  return `${trimmed} ${SMS_STOP_FOOTER}`;
}

/* One message with the cleanings already on the calendar, sent when a cleaner
   is first assigned to a property. Only bookings that come in later get an
   alert of their own, so without this the cleaner heard nothing at first. */
function scheduleLine(j) {
  return `${fmtDate(j.date)} · ${j.door} · ${cleanWindowLabel(j)}${j.kind === 'sameday' ? ' (same-day, next guest arrives ' + clockLabel(j.to) + ')' : ''}`;
}
function doorsLabel(jobs) {
  const names = [...new Set(jobs.map(j => j.door))];
  return names.length <= 2 ? names.join(' and ') : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}
export function formatScheduleEmail(jobs, { cleanerName, cleanerUrl, workspaceName = 'Turn Board' } = {}) {
  const brand = String(workspaceName || 'Turn Board').trim().slice(0, 60) || 'Turn Board';
  const where = doorsLabel(jobs);
  const n = jobs.length;
  const subject = `Your cleaning schedule for ${where} (${n} cleaning${n === 1 ? '' : 's'})`;
  const shown = jobs.slice(0, 20);
  const textLines = [
    `Hi ${cleanerName || 'there'},`,
    '',
    `You're the cleaner for ${where}. ${n === 1 ? 'This cleaning is' : 'These cleanings are'} already booked:`,
    '',
    ...shown.map(j => `- ${scheduleLine(j)}`),
  ];
  if (n > shown.length) textLines.push(`- and ${n - shown.length} more`);
  textLines.push('', "You'll get a message for each new booking from now on.");
  if (cleanerUrl) textLines.push('', `View your schedule: ${cleanerUrl}`);
  textLines.push('', `— ${brand}`);
  const safeUrl = cleanerUrl && /^https?:\/\//i.test(cleanerUrl) ? cleanerUrl : '';
  const rows = shown.map(j => `<tr><td style="padding:8px 0;border-top:1px solid #e9e9e7;width:120px;font-weight:600;">${escHtml(fmtDate(j.date))}</td><td style="padding:8px 0;border-top:1px solid #e9e9e7;">${escHtml(j.door)}<br><span style="color:${j.kind === 'sameday' ? '#c43e39' : '#6b6a66'};">${escHtml(cleanWindowLabel(j))}${j.kind === 'sameday' ? escHtml(' · same-day') : ''}</span></td></tr>`).join('');
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f7f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#37352f;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e9e9e7;border-radius:8px;padding:24px;">
      <div style="font-size:12px;font-weight:600;color:#6b6a66;margin-bottom:8px;">${escHtml(brand)}</div>
      <h1 style="margin:0 0 8px;font-size:20px;line-height:1.3;color:#37352f;">Your cleanings at ${escHtml(where)}</h1>
      <p style="margin:0 0 18px;font-size:14px;color:#6b6a66;">You're the cleaner here. ${n === 1 ? 'This cleaning is' : 'These cleanings are'} already booked.</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:16px;">${rows}</table>
      ${n > shown.length ? `<p style="font-size:14px;color:#6b6a66;">And ${n - shown.length} more.</p>` : ''}
      <p style="margin:0;font-size:14px;color:#6b6a66;">You'll get a message for each new booking from now on.</p>
      ${safeUrl ? `<p style="margin:20px 0 0;"><a href="${escHtml(safeUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 16px;border-radius:6px;">Open my turns</a></p>` : ''}
    </div>
  </body></html>`;
  return { subject, text: textLines.join('\n'), html };
}
export function formatScheduleSms(jobs, { cleanerUrl, workspaceName = 'Turn Board' } = {}) {
  const brand = String(workspaceName || 'Turn Board').trim().slice(0, 40) || 'Turn Board';
  const n = jobs.length;
  const first = jobs[0];
  const parts = [`${brand}: you're the cleaner for ${doorsLabel(jobs)}. ${n} cleaning${n === 1 ? '' : 's'} already booked, first ${scheduleLine(first)}.`];
  if (cleanerUrl && /^https?:\/\//i.test(cleanerUrl)) parts.push(cleanerUrl);
  const bodyText = parts.join(' ');
  const maxBody = 480 - SMS_STOP_FOOTER.length - 1;
  const trimmed = bodyText.length > maxBody ? bodyText.slice(0, Math.max(0, maxBody - 1)).trimEnd() + '…' : bodyText;
  return `${trimmed} ${SMS_STOP_FOOTER}`;
}

export function formatTurnoverSms(job, { cleanerUrl, includeLinenNotes = true, isTest = false, workspaceName = 'Turn Board' } = {}) {
  const brand = String(workspaceName || 'Turn Board').trim().slice(0, 40) || 'Turn Board';
  const dateLabel = fmtDate(job.date);
  const urgent = job.kind === 'sameday';
  const parts = [
    `${isTest ? '[Test] ' : ''}${brand}: ${urgent ? 'SAME-DAY ' : ''}${job.door} on ${dateLabel}, ${cleanWindowLabel(job)} (about ${fmtDur(job.minutes || 120)}).`,
  ];
  if (urgent) parts.push(`Next guest arrives ${clockLabel(job.to)}.`);
  if (job.nextGuests) parts.push(`Set up for ${job.nextGuests} guest${job.nextGuests === 1 ? '' : 's'}.`);
  if (includeLinenNotes && job.linenPick) parts.push(`Pick up linen: ${job.linenPick}.`);
  else if (includeLinenNotes && job.linenStuck) parts.push('Linen alert: clean not back yet.');
  if (cleanerUrl && /^https?:\/\//i.test(cleanerUrl)) parts.push(cleanerUrl);
  const bodyText = parts.join(' ');
  const maxBody = 480 - SMS_STOP_FOOTER.length - 1;
  const trimmed = bodyText.length > maxBody
    ? bodyText.slice(0, Math.max(0, maxBody - 1)).trimEnd() + '…'
    : bodyText;
  return `${trimmed} ${SMS_STOP_FOOTER}`;
}

export function isSmsStopMessage(body, optOutType = '') {
  const typeUpper = String(optOutType || '').trim().toUpperCase();
  if (typeUpper === 'STOP') return true;
  const firstWord = String(body || '').trim().split(/\s+/)[0].replace(/[^a-zA-Z]/g, '').toUpperCase();
  return STOP_KEYWORDS.has(firstWord);
}

export function isSmsStartMessage(body, optOutType = '') {
  const typeUpper = String(optOutType || '').trim().toUpperCase();
  if (typeUpper === 'START') return true;
  const firstWord = String(body || '').trim().split(/\s+/)[0].replace(/[^a-zA-Z]/g, '').toUpperCase();
  return START_KEYWORDS.has(firstWord);
}

export function verifyTwilioWebhookSignature({ requestUrl, params, signature, authToken }) {
  const secret = String(authToken || '').trim();
  if (!secret) return { ok: true, skipped: true };
  const sig = String(signature || '').trim();
  if (!sig) return { ok: false, error: 'Missing X-Twilio-Signature header.' };
  let data = String(requestUrl || '');
  const entries = params instanceof URLSearchParams
    ? Array.from(params.entries())
    : Object.entries(params || {});
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [k, v] of entries) {
    data += `${k}${v}`;
  }
  const expected = createHmac('sha1', secret).update(data, 'utf8').digest('base64');
  const ab = Buffer.from(sig, 'utf8');
  const bb = Buffer.from(expected, 'utf8');
  if (ab.length !== bb.length || !timingSafeEqual(ab, bb)) {
    return { ok: false, error: 'Invalid Twilio webhook signature.' };
  }
  return { ok: true };
}

export function createSmsOptOutStore(dataDir, { onOptOut = null, onOptIn = null } = {}) {
  const root = resolve(dataDir);
  mkdirSync(root, { recursive: true });
  const filePath = join(root, 'sms-opt-outs.json');

  function load() {
    if (!existsSync(filePath)) return { optOuts: {} };
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.optOuts && typeof parsed.optOuts === 'object') {
        return parsed;
      }
    } catch {}
    return { optOuts: {} };
  }

  function save(doc) {
    const tmp = filePath + '.tmp';
    writeFileSync(tmp, JSON.stringify(doc, null, 2));
    renameSync(tmp, filePath);
  }

  let doc = load();

  function reload() {
    doc = load();
    return doc;
  }

  function isOptedOut(rawPhone) {
    const phone = normalizePhone(rawPhone);
    if (!phone) return false;
    return Boolean(doc.optOuts[phone]);
  }

  function markOptOut(rawPhone, keyword = 'STOP') {
    const phone = normalizePhone(rawPhone);
    if (!phone) return null;
    const entry = {
      phone,
      keyword: String(keyword || 'STOP').trim().toUpperCase().slice(0, 32) || 'STOP',
      optedOutAt: new Date().toISOString(),
    };
    doc.optOuts[phone] = entry;
    save(doc);
    if (onOptOut) onOptOut(entry);
    return entry;
  }

  function clearOptOut(rawPhone) {
    const phone = normalizePhone(rawPhone);
    if (!phone || !doc.optOuts[phone]) return false;
    delete doc.optOuts[phone];
    save(doc);
    if (onOptIn) onOptIn(phone);
    return true;
  }

  function list() {
    return Object.values(doc.optOuts);
  }

  return { filePath, reload, isOptedOut, markOptOut, clearOptOut, list };
}

export function formatPasswordResetEmail({ name = '', resetUrl }) {
  const safeUrl = /^https?:\/\//i.test(String(resetUrl || '')) ? String(resetUrl) : '';
  const subject = 'Reset your Turn Board password';
  const text = [
    `Hi ${name || 'there'},`,
    '',
    'We received a request to reset your Turn Board password. Use the link below within 30 minutes:',
    '',
    safeUrl,
    '',
    'If you did not request a password reset, you can safely ignore this email.',
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f7f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#37352f;">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e9e9e7;border-radius:8px;padding:24px;">
      <div style="font-size:12px;font-weight:600;color:#6b6a66;margin-bottom:8px;">Turn Board</div>
      <h1 style="margin:0 0 10px;font-size:20px;color:#37352f;">Reset your password</h1>
      <p style="margin:0 0 18px;font-size:14px;color:#6b6a66;line-height:1.55;">Click the button below to choose a new password. This link expires in 30 minutes and can only be used once.</p>
      ${safeUrl ? `<p style="margin:0 0 18px;"><a href="${escHtml(safeUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 16px;border-radius:6px;">Reset password</a></p>` : ''}
      <p style="margin:0;font-size:12.5px;color:#9b9a97;">If you didn't request this, you can ignore this email.</p>
    </div>
  </body></html>`;
  return { subject, text, html };
}

export function formatTeamInviteEmail({ inviterName = 'A teammate', workspaceName = 'Turn Board', role = 'cohost', inviteUrl }) {
  const safeUrl = /^https?:\/\//i.test(String(inviteUrl || '')) ? String(inviteUrl) : '';
  const roleLabel = role === 'viewer' ? 'Viewer (read-only)' : 'Co-host';
  const subject = `${inviterName} invited you to ${workspaceName} on Turn Board`;
  const text = [
    `Hi,`,
    '',
    `${inviterName} invited you to join "${workspaceName}" as a ${roleLabel} on Turn Board.`,
    '',
    `Accept your invite: ${safeUrl}`,
    '',
    'This invite expires in 7 days.',
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f7f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#37352f;">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e9e9e7;border-radius:8px;padding:24px;">
      <div style="font-size:12px;font-weight:600;color:#6b6a66;margin-bottom:8px;">${escHtml(workspaceName)}</div>
      <h1 style="margin:0 0 10px;font-size:20px;color:#37352f;">You're invited to collaborate</h1>
      <p style="margin:0 0 18px;font-size:14px;color:#6b6a66;line-height:1.55;"><b>${escHtml(inviterName)}</b> invited you to join <b>${escHtml(workspaceName)}</b> as a <b>${escHtml(roleLabel)}</b>.</p>
      ${safeUrl ? `<p style="margin:0 0 18px;"><a href="${escHtml(safeUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 16px;border-radius:6px;">Accept workspace invite</a></p>` : ''}
      <p style="margin:0;font-size:12.5px;color:#9b9a97;">This link expires in 7 days.</p>
    </div>
  </body></html>`;
  return { subject, text, html };
}

export function formatEmailVerificationEmail({ name = '', verifyUrl }) {
  const safeUrl = /^https?:\/\//i.test(String(verifyUrl || '')) ? String(verifyUrl) : '';
  const subject = 'Verify your Turn Board email address';
  const text = [
    `Hi ${name || 'there'},`,
    '',
    'Please verify your email address for Turn Board using the link below (valid for 24 hours):',
    '',
    safeUrl,
    '',
    'If you did not create a Turn Board account, you can ignore this email.',
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f7f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#37352f;">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e9e9e7;border-radius:8px;padding:24px;">
      <div style="font-size:12px;font-weight:600;color:#6b6a66;margin-bottom:8px;">Turn Board</div>
      <h1 style="margin:0 0 10px;font-size:20px;color:#37352f;">Verify your email</h1>
      <p style="margin:0 0 18px;font-size:14px;color:#6b6a66;line-height:1.55;">Confirm your email address so password resets, team invitations, and reply-to alerts work smoothly.</p>
      ${safeUrl ? `<p style="margin:0 0 18px;"><a href="${escHtml(safeUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 16px;border-radius:6px;">Verify email address</a></p>` : ''}
      <p style="margin:0;font-size:12.5px;color:#9b9a97;">This link expires in 24 hours and can only be used once.</p>
    </div>
  </body></html>`;
  return { subject, text, html };
}

/* idempotencyKey: the same key for the same alert, so a send retried after a timeout
   (the first may have gone through) isn't delivered twice. Resend keeps keys for 24 hours. */
export async function sendEmail({ to, subject, text, html, replyTo = '' }, { env = process.env, fetchImpl = fetch, dryRun = false, idempotencyKey = '' } = {}) {
  if (!isValidEmail(to)) return { ok: false, status: 'failed', error: 'Invalid recipient email address.' };
  const cleanReplyTo = isValidEmail(replyTo) ? String(replyTo).trim() : '';
  const st = providerStatus(env);
  if (dryRun || !st.emailConfigured) {
    return {
      ok: true,
      status: 'preview',
      // Nothing was sent: without a provider this is only a preview, not an alert delivered.
      ...(st.emailConfigured ? {} : { unconfigured: true }),
      provider: st.emailProvider || 'none',
      replyTo: cleanReplyTo || null,
      note: st.emailConfigured
        ? 'Dry run'
        : 'Email provider env vars not configured (set RESEND_API_KEY or SENDGRID_API_KEY + NOTIFY_EMAIL_FROM).',
    };
  }
  const from = env.NOTIFY_EMAIL_FROM.trim();
  const fromParsed = parseFromAddress(from);
  try {
    if (st.emailProvider === 'resend') {
      const resendUrl = (env.RESEND_API_URL || 'https://api.resend.com/emails').trim();
      const bodyObj = { from, to: [to], subject, text, html };
      if (cleanReplyTo) bodyObj.reply_to = cleanReplyTo;
      const r = await fetchImpl(resendUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY.trim()}`,
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': String(idempotencyKey).slice(0, 256) } : {}),
        },
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(15000),
      });
      const body = await r.text();
      if (!r.ok) return { ok: false, status: 'failed', provider: 'resend', error: `Resend HTTP ${r.status}: ${body.slice(0, 200)}` };
      let parsed = {};
      try { parsed = JSON.parse(body); } catch {}
      return { ok: true, status: 'sent', provider: 'resend', externalId: parsed.id || null };
    }

    if (st.emailProvider === 'sendgrid') {
      const sgUrl = (env.SENDGRID_API_URL || 'https://api.sendgrid.com/v3/mail/send').trim();
      const bodyObj = {
        personalizations: [{ to: [{ email: to }] }],
        from: fromParsed.name ? { email: fromParsed.address, name: fromParsed.name } : { email: fromParsed.address },
        subject,
        content: [
          { type: 'text/plain', value: text },
          { type: 'text/html', value: html },
        ],
      };
      if (cleanReplyTo) bodyObj.reply_to = { email: cleanReplyTo };
      const r = await fetchImpl(sgUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.SENDGRID_API_KEY.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(15000),
      });
      const body = await r.text();
      if (!r.ok) return { ok: false, status: 'failed', provider: 'sendgrid', error: `SendGrid HTTP ${r.status}: ${body.slice(0, 200)}` };
      return { ok: true, status: 'sent', provider: 'sendgrid', externalId: r.headers?.get?.('x-message-id') || null };
    }
    return { ok: false, status: 'failed', error: 'No email provider configured.' };
  } catch (err) {
    return { ok: false, status: 'failed', provider: st.emailProvider, error: String(err.message || err) };
  }
}

export async function sendSms({ to, body }, { env = process.env, fetchImpl = fetch, dryRun = false, isPhoneOptedOut = null } = {}) {
  const normTo = normalizePhone(to);
  if (!normTo) return { ok: false, status: 'failed', error: 'Invalid recipient phone number (use E.164 like +15551234567).' };
  if (isPhoneOptedOut && isPhoneOptedOut(normTo)) {
    return {
      ok: false,
      status: 'blocked',
      provider: 'twilio',
      error: 'Recipient opted out of SMS notifications (replied STOP).',
    };
  }
  const st = providerStatus(env);
  if (dryRun || !st.smsConfigured) {
    return {
      ok: true,
      status: 'preview',
      ...(st.smsConfigured ? {} : { unconfigured: true }),
      provider: st.smsProvider || 'none',
      note: st.smsConfigured
        ? 'Dry run'
        : 'SMS provider env vars not configured (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER).',
    };
  }
  const sid = env.TWILIO_ACCOUNT_SID.trim();
  const token = env.TWILIO_AUTH_TOKEN.trim();
  const from = normalizePhone(env.TWILIO_FROM_NUMBER);
  const auth = Buffer.from(`${sid}:${token}`).toString('base64');
  const form = new URLSearchParams({ To: normTo, From: from, Body: body });
  const apiBase = (env.TWILIO_API_BASE || 'https://api.twilio.com').trim().replace(/\/+$/, '');
  try {
    const r = await fetchImpl(`${apiBase}/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const text = await r.text();
    let parsed = {};
    try { parsed = JSON.parse(text); } catch {}
    // 21610: the number replied STOP to this sender. Twilio won't deliver until they reply
    // START, so it's an opt-out to record, not a failure to retry.
    if (!r.ok && Number(parsed?.code) === 21610) {
      return { ok: false, status: 'blocked', provider: 'twilio', optedOut: true,
        error: 'Recipient opted out of SMS notifications (replied STOP).' };
    }
    if (!r.ok) return { ok: false, status: 'failed', provider: 'twilio', error: `Twilio HTTP ${r.status}: ${text.slice(0, 200)}` };
    return { ok: true, status: 'sent', provider: 'twilio', externalId: parsed.sid || null };
  } catch (err) {
    return { ok: false, status: 'failed', provider: 'twilio', error: String(err.message || err) };
  }
}

export async function dispatchTurnoverNotification({
  job,
  cleaner,
  cleanerUrl = '',
  includeLinenNotes = true,
  replyTo = '',
  workspaceName = 'Turn Board',
  channels = null,
  isTest = false,
  schedule = null,
  change = null,
  env = process.env,
  fetchImpl = fetch,
  dryRun = false,
  isPhoneOptedOut = null,
  idempotencyKey = '',
}) {
  const many = Array.isArray(schedule) && schedule.length ? schedule : null;
  const wanted = channels
    ? normalizeChannels(channels)
    : normalizeChannels(cleaner.channels);
  const results = [];

  for (const channel of wanted) {
    if (channel === 'email') {
      if (!cleaner.email) {
        results.push({ channel: 'email', ok: false, status: 'skipped', error: 'No email address saved for cleaner.' });
        continue;
      }
      const msg = change
        ? formatChangeEmail(job, change, { cleanerName: cleaner.name, cleanerUrl, workspaceName })
        : many
        ? formatScheduleEmail(many, { cleanerName: cleaner.name, cleanerUrl, workspaceName })
        : formatTurnoverEmail(job, { cleanerName: cleaner.name, cleanerUrl, includeLinenNotes, isTest, workspaceName });
      const res = await sendEmail({ to: cleaner.email, replyTo, ...msg }, { env, fetchImpl, dryRun,
        idempotencyKey: idempotencyKey ? `${idempotencyKey}:email` : '' });
      results.push({
        channel: 'email',
        to: cleaner.email,
        summary: msg.subject,
        ...res,
      });
    } else if (channel === 'sms') {
      if (!cleaner.phone) {
        results.push({ channel: 'sms', ok: false, status: 'skipped', error: 'No phone number saved for cleaner.' });
        continue;
      }
      if (cleaner.smsOptOut || (isPhoneOptedOut && isPhoneOptedOut(cleaner.phone))) {
        results.push({
          channel: 'sms',
          to: cleaner.phone,
          ok: false,
          status: 'blocked',
          provider: 'twilio',
          error: 'Recipient opted out of SMS notifications (replied STOP).',
        });
        continue;
      }
      const text = change
        ? formatChangeSms(job, change, { cleanerUrl, workspaceName })
        : many
        ? formatScheduleSms(many, { cleanerUrl, workspaceName })
        : formatTurnoverSms(job, { cleanerUrl, includeLinenNotes, isTest, workspaceName });
      const res = await sendSms({ to: cleaner.phone, body: text }, { env, fetchImpl, dryRun, isPhoneOptedOut });
      results.push({
        channel: 'sms',
        to: cleaner.phone,
        summary: text,
        ...res,
      });
    }
  }
  return results;
}

/* Notes to the host (the workspace owner), not the cleaner. */
const hostShell = (brand, title, lead, rows, appUrl, button) => `<!doctype html><html><body style="margin:0;padding:24px;background:#f7f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#37352f;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e9e9e7;border-radius:8px;padding:24px;">
      <div style="font-size:12px;font-weight:600;color:#6b6a66;margin-bottom:8px;">${escHtml(brand)}</div>
      <h1 style="margin:0 0 8px;font-size:20px;line-height:1.3;color:#37352f;">${escHtml(title)}</h1>
      <p style="margin:0 0 18px;font-size:14px;color:#6b6a66;">${escHtml(lead)}</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:16px;">${rows.map(([k, v]) => `<tr><td style="padding:8px 0;border-top:1px solid #e9e9e7;color:#6b6a66;width:110px;">${escHtml(k)}</td><td style="padding:8px 0;border-top:1px solid #e9e9e7;">${escHtml(v)}</td></tr>`).join('')}</table>
      ${appUrl && /^https?:\/\//i.test(appUrl) ? `<p style="margin:20px 0 0;"><a href="${escHtml(appUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 16px;border-radius:6px;">${escHtml(button)}</a></p>` : ''}
    </div>
  </body></html>`;

export function formatHostDoneEmail(comp, { workspaceName = 'Turn Board', appUrl = '' } = {}) {
  const brand = String(workspaceName || 'Turn Board').trim().slice(0, 60) || 'Turn Board';
  const who = comp.cleanerName || 'Your cleaner';
  const items = Array.isArray(comp.checklist) ? comp.checklist : [];
  const done = items.filter(i => i.done).length;
  const extras = [comp.photoDataUrl ? 'a photo' : '', comp.note ? 'a note' : ''].filter(Boolean).join(' and ');
  const subject = `${who} finished ${comp.doorName}${extras ? ` (with ${extras})` : ''}`;
  const rows = [['Date', fmtDate(comp.date)]];
  if (items.length) rows.push(['Checklist', `${done} of ${items.length} ticked`]);
  if (comp.note) rows.push(['Note', comp.note]);
  if (comp.photoDataUrl) rows.push(['Photo', 'Open Turn Board to see it']);
  const lead = `${who} marked the clean at ${comp.doorName} done.`;
  const text = [lead, '', ...rows.map(([k, v]) => `${k}: ${v}`), ...(appUrl ? ['', `Open Turn Board: ${appUrl}`] : []), '', `— ${brand}`].join('\n');
  return { subject, text, html: hostShell(brand, subject, lead, rows, appUrl, 'Open Turn Board') };
}

export function formatLateCleanEmail(job, { workspaceName = 'Turn Board', appUrl = '' } = {}) {
  const brand = String(workspaceName || 'Turn Board').trim().slice(0, 60) || 'Turn Board';
  const subject = `${job.door} isn't marked done yet (next guest ${clockLabel(job.to)})`;
  const lead = `The same-day clean at ${job.door} isn't marked done, and the next guest arrives at ${clockLabel(job.to)} today.`;
  const rows = [['Cleaner', job.who || 'Nobody assigned'], ['Clean', cleanWindowLabel(job)]];
  const text = [lead, '', ...rows.map(([k, v]) => `${k}: ${v}`), ...(appUrl ? ['', `Open Turn Board: ${appUrl}`] : []), '', `— ${brand}`].join('\n');
  return { subject, text, html: hostShell(brand, 'A same-day clean isn\'t done yet', lead, rows, appUrl, 'Open Turn Board') };
}
