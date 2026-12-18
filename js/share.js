// Sending an export to the billing office.
//
// A web page cannot attach a file to an email on its own: `mailto:` links carry
// a recipient, subject and body but no attachment, and that is a hard limit of
// the scheme rather than something to work around. What does work is the native
// share sheet — it hands the PDF plus a subject and body to whichever mail app
// is installed, which then opens a draft.
//
// The one field the share sheet cannot prefill is the recipient, so the address
// is copied to the clipboard on the way out and the user pastes it into "To".

import * as db from './db.js';

export const DEFAULT_SETTINGS = {
  emailTo: 'accounts@casgroup.com.au',
  emailBody: 'Please see billing sheet attached. Have a nice day -- Raffy',
  subjectSuffix: 'billing sheet',
};

export async function loadSettings() {
  const stored = await db.getSetting('email');
  return { ...DEFAULT_SETTINGS, ...(stored || {}) };
}

export async function saveSettings(settings) {
  await db.putSetting('email', settings);
}

// "9-12th Sep 2026 billing sheet" — a day range when the export spans several
// dates, a single day when it doesn't, widening to months or years as needed.
export function billingSubject(dates, suffix = DEFAULT_SETTINGS.subjectSuffix) {
  const range = dateRange(dates);
  if (!range) return suffix ? suffix.charAt(0).toUpperCase() + suffix.slice(1) : 'Billing sheet';
  return suffix ? `${range} ${suffix}` : range;
}

// Fixed abbreviations rather than toLocaleDateString: en-AU renders September
// as "Sept", and the subject line should read the same on every device.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function dateRange(dates) {
  const parsed = (dates || [])
    .map((iso) => {
      const [y, m, d] = String(iso).split('-').map(Number);
      return new Date(y, m - 1, d);
    })
    .filter((d) => !Number.isNaN(d.getTime()))
    .sort((a, b) => a - b);
  if (!parsed.length) return '';

  const first = parsed[0];
  const last = parsed[parsed.length - 1];
  const mon = (d) => MONTHS[d.getMonth()];

  if (first.getTime() === last.getTime()) {
    return `${ordinal(first.getDate())} ${mon(first)} ${first.getFullYear()}`;
  }
  if (first.getFullYear() !== last.getFullYear()) {
    return `${ordinal(first.getDate())} ${mon(first)} ${first.getFullYear()}`
      + ` - ${ordinal(last.getDate())} ${mon(last)} ${last.getFullYear()}`;
  }
  if (first.getMonth() !== last.getMonth()) {
    return `${ordinal(first.getDate())} ${mon(first)}`
      + ` - ${ordinal(last.getDate())} ${mon(last)} ${last.getFullYear()}`;
  }
  // Same month: only the second day takes the ordinal suffix, as in "9-12th".
  return `${first.getDate()}-${ordinal(last.getDate())} ${mon(last)} ${last.getFullYear()}`;
}

function ordinal(day) {
  if (day >= 11 && day <= 13) return `${day}th`;
  const suffix = { 1: 'st', 2: 'nd', 3: 'rd' }[day % 10] || 'th';
  return `${day}${suffix}`;
}

// Everything needed to send one export, resolved once so the UI can show it.
export async function sendDetails(exp) {
  const settings = await loadSettings();
  return {
    to: settings.emailTo,
    subject: billingSubject(exp.dates, settings.subjectSuffix),
    body: settings.emailBody,
    filename: exp.filename,
  };
}

export function fileFor(exp) {
  return new File([exp.pdf], exp.filename, { type: 'application/pdf' });
}

// Whether this device can hand a file to a mail app at all. False on most
// desktop browsers, which is why the draft route has to exist alongside.
export function canShareFile(exp) {
  try {
    return Boolean(navigator.canShare && navigator.canShare({ files: [fileFor(exp)] }));
  } catch {
    return false;
  }
}

export async function shareFile(exp, { subject, body }) {
  try {
    await navigator.share({ files: [fileFor(exp)], title: subject, text: body });
    return 'shared';
  } catch {
    return 'cancelled'; // user dismissed the sheet
  }
}

// A mailto: draft fills the recipient, subject and body but cannot carry an
// attachment — the scheme has no way to express one. Nothing happens at all if
// no mail app is registered as the handler, which is why this is a button the
// user presses rather than an automatic redirect that can fail in silence.
export function openDraft({ to, subject, body }) {
  const url = `mailto:${encodeURIComponent(to)}`
    + `?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  window.open(url, '_self');
}

export async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through */ }
  // Older/locked-down browsers: the textarea trick still works.
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function downloadPdf(exp) {
  const url = URL.createObjectURL(exp.pdf);
  const a = document.createElement('a');
  a.href = url;
  a.download = exp.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
