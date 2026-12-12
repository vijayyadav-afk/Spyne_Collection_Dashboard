// Send Reminders (Friendly Reminder only): one consolidated email per customer listing every outstanding invoice,
// with each invoice PDF attached and a Pay Now link, sent from Gmail. Zoho Books supplies the PDFs and payment links.
//
//   GET  /api/reminders           -> { me, canSend, ready, rows: [...] }   any signed-in @spyne.ai user (read-only)
//   POST /api/reminders           -> { dry: true, items }                  preview only, nothing is sent
//   POST /api/reminders {confirm} -> { results }                           sends for real
//
// Only emails in REMINDER_SENDERS (comma list; OWNER is always allowed) may send.
// Environment (Vercel):
//   ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN, ZOHO_DC (default com)
//     scope: ZohoBooks.invoices.READ. One token covers both orgs (India 676038021, US 800867234; see ZOHO_ORGS).
//   GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN  (refresh token of the sending mailbox, scope gmail.send)
//   GMAIL_SENDER (default finance@spyneai.com), GMAIL_FROM_NAME (default "Spyne Finance")
import { cookieEmail, verifyGoogleToken, getJwks, GOOGLE_CLIENT_ID, ALLOWED_DOMAIN } from './_sess.js';
export const config = { runtime: 'edge' };

const OWNER = 'vijay.yadav@spyne.ai';
const SHEET = 'https://docs.google.com/spreadsheets/d/1pY_hPKVa8A-d6kbCnsuRdns4CiuRTh1QaIJRf5-ppOI/gviz/tq?tqx=out:csv';
const LOG_HASH = 'spyne:reminders:log';
const BLOCK_DAYS = 3;      // a customer reminded within this many days needs an explicit "send again"
const MAX_CUSTOMERS = 5;   // per request, so one call stays inside the function time limit (the page sends bigger selections in batches)
const MAX_BYTES = 20 * 1024 * 1024; // Gmail's limit is 25 MB including encoding

// Sheet1 has blank headers on the money and date columns, so they are read by position (0 = column A).
// If the sheet layout changes this is the one place to fix; the page shows the parsed values so a wrong mapping is visible.
const COL = {
  entity: 0, ent: 1, customer: 2, status: 3, invoice: 5, invDate: 7, dueDate: 8, email: 9, country: 10, currency: 12,
  total: 13, balance: 14, csm: 22, csmEmail: 23, ccEmail: 24, spoc: 25, daysOver: 26, bucket: 27, invStatus: 30, rag: 28, svcStart: 19, svcEnd: 20,
};
const IDX = [0, 1, 2, 3, 5, 7, 8, 9, 10, 12, 13, 14, 22, 23, 24, 25, 26, 27, 30, 28, 19, 20];
const LETTERS = ['A', 'B', 'C', 'D', 'F', 'H', 'I', 'J', 'K', 'M', 'N', 'O', 'W', 'X', 'Y', 'Z', 'AA', 'AB', 'AE', 'AC', 'T', 'U'];
const POS = Object.fromEntries(IDX.map((c, i) => [c, i]));

const env = (k) => (typeof process !== 'undefined' && process.env && process.env[k]) || '';
const findEnv = (re) => {
  const e = (typeof process !== 'undefined' && process.env) || {};
  const k = Object.keys(e).find((n) => re.test(n) && e[n]);
  return k ? e[k] : '';
};
function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex, nofollow' },
  });
}

// ---------- csv ----------
function csvParse(s) {
  const rows = [];
  let row = [], f = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else if (c !== '\r') f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const num = (s) => { const n = parseFloat(String(s || '').replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? n : 0; };
const emails = (s) => [...new Set(String(s || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter((x) => /^[^@\s,<>"]+@[^@\s,<>"]+\.[^@\s,<>"]+$/.test(x)))];

// The "Customs on Auto-pay" tab only holds an IMPORTRANGE formula that is stored as text, so it has no data.
// The real list (EnterprisesID, Customer Name) lives in this other sheet, tab "Customer on auto Pay".
const AUTOPAY_SHEET = 'https://docs.google.com/spreadsheets/d/1F9A2F5Me0ZR-ZlrBebFtD6xGQM0axDtdHLl1eaGvtXA/gviz/tq?tqx=out:csv&gid=907573870&tq=';
async function autopayRows() {
  const r = await fetch(AUTOPAY_SHEET + encodeURIComponent('select A'), { cache: 'no-store' });
  if (!r.ok) throw new Error('auto-pay sheet responded ' + r.status);
  return csvParse(await r.text());
}
async function sheet(tab, query) {
  const r = await fetch(SHEET + '&sheet=' + encodeURIComponent(tab) + '&tq=' + encodeURIComponent(query), { cache: 'no-store' });
  if (!r.ok) throw new Error('sheet ' + tab + ' responded ' + r.status);
  return csvParse(await r.text());
}

// ---------- redis (send log) ----------
const store = () => ({ url: findEnv(/(KV_REST_API_URL|REDIS_REST_URL)$/), tok: findEnv(/(KV_REST_API_TOKEN|REDIS_REST_TOKEN)$/) });
async function redis(cmds) {
  const { url, tok } = store();
  if (!url || !tok) return null;
  const r = await fetch(url.replace(/\/$/, '') + '/pipeline', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error('store ' + r.status);
  return (await r.json()).map((o) => o.result);
}
async function readLog() {
  try {
    const out = await redis([['HGETALL', LOG_HASH]]);
    const m = {};
    const a = (out && out[0]) || [];
    for (let i = 0; i + 1 < a.length; i += 2) { try { m[a[i]] = JSON.parse(a[i + 1]); } catch (e) { /* skip */ } }
    return m;
  } catch (e) { return {}; }
}

// ---------- Zoho Books (PDF + payment link) ----------
const dc = () => env('ZOHO_DC') || 'com';
// Two Zoho Books orgs (not secrets): the sheet's Entity Name says which one holds an invoice. Same data centre (.com).
const ZOHO_ORGS = { india: '676038021', us: '800867234' };
const orgFor = (entity) => {
  const o = ZOHO_ORGS[String(entity || '').trim().toLowerCase()];
  if (!o) throw new Error('unknown Zoho org for entity "' + entity + '" (expected India or US)');
  return o;
};
const zohoReady = () => !!(env('ZOHO_CLIENT_ID') && env('ZOHO_CLIENT_SECRET') && env('ZOHO_REFRESH_TOKEN'));
let zTok = { v: '', exp: 0 };
async function zohoToken() {
  if (zTok.v && Date.now() < zTok.exp - 60000) return zTok.v;
  const p = new URLSearchParams({ refresh_token: env('ZOHO_REFRESH_TOKEN'), client_id: env('ZOHO_CLIENT_ID'), client_secret: env('ZOHO_CLIENT_SECRET'), grant_type: 'refresh_token' });
  const j = await (await fetch('https://accounts.zoho.' + dc() + '/oauth/v2/token', { method: 'POST', body: p })).json();
  if (!j.access_token) throw new Error('Zoho sign-in failed: ' + (j.error || 'no token'));
  zTok = { v: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return zTok.v;
}
async function zohoFetch(path, org, extra) {
  const sep = path.includes('?') ? '&' : '?';
  return fetch('https://www.zohoapis.' + dc() + '/books/v3' + path + sep + 'organization_id=' + org + (extra || ''), {
    headers: { Authorization: 'Zoho-oauthtoken ' + (await zohoToken()) },
  });
}
async function zohoJson(path, org) {
  const r = await zohoFetch(path, org);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j.code !== undefined && j.code !== 0)) throw new Error('Zoho: ' + (j.message || r.status));
  return j;
}
const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
// Zoho invoice id, live balance, payment link and (optionally) the PDF for one invoice number.
async function zohoInvoice(number, entity, wantPdf, wantLink) {
  const org = orgFor(entity);
  const list = await zohoJson('/invoices?invoice_number=' + encodeURIComponent(number), org);
  const inv = (list.invoices || []).find((x) => x.invoice_number === number);
  if (!inv) throw new Error(number + ': not found in Zoho Books');
  if (!(inv.balance > 0) || ['paid', 'void'].includes(inv.status)) throw new Error(number + ': Zoho shows ' + inv.status + ', balance ' + inv.balance);
  let link = '', pdf = null;
  if (wantLink) {
    try {
      const exp = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
      const pl = await zohoJson('/share/paymentlink?transaction_id=' + inv.invoice_id + '&transaction_type=invoice&link_type=public&expiry_time=' + exp, org);
      link = (pl.data && pl.data.payment_link) || pl.payment_link || '';
    } catch (e) { /* payment links may be off for this org; fall back to the invoice view link */ }
    if (!link) { try { link = ((await zohoJson('/invoices/' + inv.invoice_id, org)).invoice || {}).invoice_url || ''; } catch (e) { /* none */ } }
  }
  if (wantPdf) {
    const r = await zohoFetch('/invoices/' + inv.invoice_id, org, '&accept=pdf');
    if (!r.ok) throw new Error(number + ': could not download the PDF (' + r.status + ')');
    pdf = new Uint8Array(await r.arrayBuffer());
  }
  return { number, balance: inv.balance, currency: inv.currency_code, link, pdf };
}

// ---------- Gmail ----------
const gmailReady = () => !!(env('GMAIL_CLIENT_ID') && env('GMAIL_CLIENT_SECRET') && env('GMAIL_REFRESH_TOKEN'));
const sender = () => env('GMAIL_SENDER') || 'finance@spyneai.com';
// Addresses offered in the page's "Send from" list: GMAIL_SENDERS (comma list) plus the default, which comes first.
// Gmail only sends as the signed-in mailbox or a "Send mail as" alias set up on it; any other address is rewritten by Gmail.
// The "Finance" recipient copies these people, as in the existing AR dashboard. FINANCE_CC (comma list) overrides.
const financeCc = () => {
  const l = emails(env('FINANCE_CC'));
  return l.length ? l : ['yash.goyal@spyne.ai', 'vijay.yadav@spyne.ai'];
};
const BUILTIN_SENDERS = ['finance@spyneai.com', 'finance@spyne.ai', 'accounts@spyne.ai'];
const senderList = () => [...new Set([sender(), ...BUILTIN_SENDERS, ...String(env('GMAIL_SENDERS')).split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^[^@\s,<>"]+@[^@\s,<>"]+\.[^@\s,<>"]+$/.test(s))])];
// Each address can have its own mailbox login, so it sends as itself instead of as an alias of the default mailbox:
//   GMAIL_REFRESH_TOKEN__<ADDRESS>   (ADDRESS = the address in capitals, every non-letter/digit turned into "_",
//                                     e.g. finance@spyneai.com -> GMAIL_REFRESH_TOKEN__FINANCE_SPYNEAI_COM)
//   GMAIL_CLIENT_ID__<ADDRESS> / GMAIL_CLIENT_SECRET__<ADDRESS>   optional own OAuth client, else the default client is used.
// An address with no token of its own goes through the default mailbox (GMAIL_SENDER), which needs it as a "Send mail as" alias.
const mbKey = (addr) => String(addr).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
const mbVar = (name, addr) => env(name + '__' + mbKey(addr));
function mailbox(addr) {
  const a = String(addr || '').toLowerCase();
  const refresh = mbVar('GMAIL_REFRESH_TOKEN', a);
  if (refresh) return { addr: a, own: true, id: mbVar('GMAIL_CLIENT_ID', a) || env('GMAIL_CLIENT_ID'), secret: mbVar('GMAIL_CLIENT_SECRET', a) || env('GMAIL_CLIENT_SECRET'), refresh };
  return { addr: sender(), own: false, id: env('GMAIL_CLIENT_ID'), secret: env('GMAIL_CLIENT_SECRET'), refresh: env('GMAIL_REFRESH_TOKEN') };
}
const gTok = new Map();
async function gmailToken(mb) {
  const c = gTok.get(mb.refresh);
  if (c && Date.now() < c.exp - 60000) return c.v;
  const p = new URLSearchParams({ client_id: mb.id, client_secret: mb.secret, refresh_token: mb.refresh, grant_type: 'refresh_token' });
  const j = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: p })).json();
  if (!j.access_token) throw new Error('Gmail sign-in failed for ' + mb.addr + ': ' + (j.error || 'no token') + (j.error_description ? ' (' + j.error_description + ')' : ''));
  gTok.set(mb.refresh, { v: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 });
  return j.access_token;
}
const hdrSafe = (s) => String(s).replace(/[\r\n]+/g, ' ');
const enc2047 = (s) => (/^[\x20-\x7e]*$/.test(s) ? hdrSafe(s) : '=?UTF-8?B?' + b64(new TextEncoder().encode(hdrSafe(s))) + '?=');
const wrap76 = (s) => s.replace(/(.{76})/g, '$1\r\n');
function mime({ from: fromAddr, to, cc, subject, html, attachments }) {
  const bnd = 'b_' + crypto.randomUUID().replace(/-/g, '');
  const from = '"' + enc2047(env('GMAIL_FROM_NAME') || 'Spyne Finance').replace(/"/g, '') + '" <' + fromAddr + '>';
  const lines = [
    'From: ' + from, 'To: ' + to.join(', '), cc.length ? 'Cc: ' + cc.join(', ') : null, 'Reply-To: ' + fromAddr,
    'Subject: ' + enc2047(subject), 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="' + bnd + '"', '',
    '--' + bnd, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64(new TextEncoder().encode(html))),
  ].filter((x) => x !== null);
  for (const a of attachments) {
    lines.push('--' + bnd, 'Content-Type: application/pdf; name="' + a.name + '"', 'Content-Disposition: attachment; filename="' + a.name + '"', 'Content-Transfer-Encoding: base64', '', wrap76(b64(a.bytes)));
  }
  lines.push('--' + bnd + '--', '');
  return lines.join('\r\n');
}
async function gmailSend(raw, mb) {
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST', headers: { Authorization: 'Bearer ' + (await gmailToken(mb)), 'content-type': 'application/json' },
    body: JSON.stringify({ raw: b64(new TextEncoder().encode(raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Gmail: ' + ((j.error && j.error.message) || r.status));
  return j.id;
}

// ---------- the email ----------
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (v, cur) => (cur ? cur + ' ' : '') + Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const SYM = { EUR: '€', USD: '$', INR: '₹', GBP: '£' };
const money = (v, cur) => (SYM[cur] !== undefined ? SYM[cur] : (cur ? cur + ' ' : '')) + Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
const MON = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
// The sheet writes dates as 27-Nov-2026; the email shows 2026-11-27.
const isoDate = (s) => {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(s || '').trim());
  return m && MON[m[2].toLowerCase()] ? m[3] + '-' + MON[m[2].toLowerCase()] + '-' + m[1].padStart(2, '0') : String(s || '').trim();
};
// The four templates. Friendly / Urgent / Final are collection reminders and skip auto-pay customers;
// Subscription Invoice is the one that goes to auto-pay customers (an invoice notice, not a chase).
// Friendly follows the layout and wording of the existing AR dashboard email; the other three reuse that layout
// with their own colours and (drafted) wording.
const TEMPLATES = {
  friendly: { label: 'Friendly Reminder', autopay: false, head: 'Friendly Payment Reminder', color: '#075e45', band: '#14b87f', subject: 'Friendly Reminder: Outstanding Invoices',
    hello: 'Hope this email finds you well!',
    intro: (n, t) => 'This is a friendly reminder that you have <b>' + n + ' invoice(s)</b> that are currently outstanding, totalling <b>' + t + '</b>. We would appreciate it if you could arrange the payment at your earliest convenience.' },
  urgent: { label: 'Urgent Reminder', autopay: false, head: 'Urgent Payment Reminder', color: '#8a5200', band: '#e8a317', subject: 'Urgent Reminder: Overdue Invoices',
    hello: 'We are following up on our earlier reminder.',
    intro: (n, t) => 'Our records show that you have <b>' + n + ' invoice(s)</b> that are now overdue, totalling <b>' + t + '</b>. Please arrange the payment within the next few days, or let us know the expected payment date.' },
  final: { label: 'Final Reminder', autopay: false, head: 'Final Payment Reminder', color: '#8e1f2f', band: '#d6455a', subject: 'Final Reminder: Overdue Invoices',
    hello: '',
    intro: (n, t) => 'Despite our earlier reminders, <b>' + n + ' invoice(s)</b> remain unpaid, totalling <b>' + t + '</b>. This is our final reminder before we escalate the account. Please arrange the payment immediately.' },
  subscription: { label: 'Subscription Invoice', autopay: true, head: 'Your Subscription Invoice', color: '#3a4aa6', band: '#5566c9', subject: 'Subscription Invoice',
    hello: 'Thank you for being a Spyne.ai customer!',
    intro: (n, t) => 'Please find your subscription invoice(s) below, with <b>' + t + '</b> due. Your account is set up for auto-pay, so no action is needed if the payment method on file is valid.' },
};
function render(tpl, customer, items, note, who, csm) {
  const byCur = {};
  items.forEach((i) => { byCur[i.currency] = (byCur[i.currency] || 0) + i.balance; });
  const totals = Object.keys(byCur).map((c) => money(byCur[c], c)).join(' + ');
  const th = 'padding:11px 8px;font-size:11px;letter-spacing:.4px;text-transform:uppercase;text-align:left;color:#ffffff;background:#10263a;white-space:normal;';
  const td = 'padding:11px 8px;border-bottom:1px solid #e6ebf1;font-size:13px;color:#1b2430;white-space:normal;';
  const rows = items.map((i, k) => { const bg = k % 2 ? '#f6f8fa' : '#ffffff'; const c = td + 'background:' + bg + ';'; return '<tr>'
    + '<td style="' + c + '">' + esc(i.number) + '</td>'
    + '<td style="' + c + '">' + esc(isoDate(i.invDate)) + '</td>'
    + '<td style="' + c + '">' + esc(i.currency) + '</td>'
    + '<td style="' + c + 'font-weight:bold">' + esc(money(i.total || i.balance, i.currency)) + '</td>'
    + '<td style="' + c + 'font-weight:bold">' + esc(money(i.balance, i.currency)) + '</td>'
    + '<td style="' + c + '">' + esc(isoDate(i.svcStart) || '—') + '</td>'
    + '<td style="' + c + '">' + esc(isoDate(i.svcEnd) || '—') + '</td>'
    + '<td style="' + c + '">' + (i.link ? '<a href="' + esc(i.link) + '" style="background:' + tpl.color + ';color:#fff;padding:6px 12px;border-radius:5px;text-decoration:none;white-space:nowrap">Pay now</a>' : '—') + '</td></tr>'; }).join('');
  const tb = td + 'background:#eef2f7;';
  const totalRow = '<tr><td colspan="4" style="' + tb + 'font-weight:bold">Total Outstanding</td>'
    + '<td style="' + tb + 'font-weight:bold">' + esc(totals) + '</td><td colspan="3" style="' + tb + '"></td></tr>';
  const subject = tpl.subject + ' – ' + customer;
  const hasPdf = items.some((i) => i.hasPdf);
  const html = '<div style="font:15px/1.55 Arial,Helvetica,sans-serif;color:#1b2430;max-width:760px;background:#ffffff">'
    + '<div style="background:' + tpl.color + ';color:#ffffff;padding:26px 32px"><div style="font-size:26px;font-weight:bold">' + esc(tpl.head) + '</div>'
    + '<div style="font-size:14px;opacity:.85;margin-top:4px">Spyne.ai – Finance Team</div></div>'
    + '<div style="background:' + tpl.band + ';color:#ffffff;padding:14px 32px;font-size:16px;font-weight:bold">' + items.length + ' invoice(s) | ' + esc(totals) + ' outstanding</div>'
    + '<div style="padding:28px 32px;border:1px solid #e6ebf1;border-top:0">'
    + '<p style="margin:0 0 14px">Dear <b>' + esc(customer) + '</b>,</p>'
    + (tpl.hello ? '<p style="margin:0 0 14px">' + esc(tpl.hello) + '</p>' : '')
    + '<p style="margin:0 0 18px">' + tpl.intro(items.length, esc(totals)) + '</p>'
    + '<table width="100%" style="border-collapse:collapse;width:100%;border:1px solid #e6ebf1"><tr>'
    + ['Invoice No.', 'Invoice Date', 'Currency', 'Invoice Amount', 'Outstanding Balance', 'Service Start', 'Service End', 'Payment'].map((h) => '<th bgcolor="#10263a" style="' + th + '">' + h + '</th>').join('')
    + '</tr>' + rows + totalRow + '</table>'
    + (note ? '<p style="margin:18px 0 0">' + esc(note).replace(/\n/g, '<br>') + '</p>' : '')
    + (hasPdf ? '<p style="margin:18px 0 0">The invoice PDF' + (items.length > 1 ? 's are' : ' is') + ' attached for your records.</p>' : '')
    + '<p style="margin:18px 0 14px">If you have any questions or need clarification on any of these invoices, please feel free to reach out to your Customer Success Manager'
    + (csm ? ' <b>' + esc(csm) + '</b>' : '') + ' or simply reply to this email. We are happy to help!</p>'
    + '<p style="margin:0 0 14px">Thank you for your continued partnership with Spyne.ai 🙏</p>'
    + '<p style="margin:0">Best regards,<br><b>Spyne.ai Finance Team</b></p></div></div>';
  return { subject, html };
}

// ---------- auth ----------
async function who(request) {
  const c = await cookieEmail(request);
  if (c) return String(c).toLowerCase();
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') || '');
  if (!m) return null;
  try {
    const v = await verifyGoogleToken(m[1], await getJwks(), { clientId: GOOGLE_CLIENT_ID, domain: ALLOWED_DOMAIN });
    return v.ok ? v.email.toLowerCase() : null;
  } catch (e) { return null; }
}
const senders = () => new Set([OWNER, ...String(env('REMINDER_SENDERS')).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)]);

// ---------- rows ----------
let AUTOPAY_ERROR = '';
async function loadRows() {
  AUTOPAY_ERROR = '';
  const [main, auto] = await Promise.all([
    sheet('Sheet1', 'select ' + LETTERS.join(',') + ' where F is not null'),
    autopayRows().catch((e) => { AUTOPAY_ERROR = String((e && e.message) || e); return []; }),
  ]);
  const autopay = new Set(auto.slice(1).map((r) => (r[0] || '').trim().toLowerCase()).filter(Boolean));
  const g = (r, c) => (r[POS[c]] || '').trim();
  const rows = [];
  for (const r of main.slice(1)) {
    const invoice = g(r, COL.invoice);
    const balance = num(g(r, COL.balance));
    const status = g(r, COL.invStatus).toLowerCase();
    // Every invoice with a balance is listed except paid and void (draft, sent, overdue, partially_paid and any other status stay).
    if (!invoice || !(balance > 0) || ['paid', 'void'].includes(status)) continue;
    const ent = g(r, COL.ent);
    rows.push({
      invoice, ent, customer: g(r, COL.customer), entity: g(r, COL.entity), currency: g(r, COL.currency), total: num(g(r, COL.total)), balance,
      invDate: g(r, COL.invDate), dueDate: g(r, COL.dueDate), daysOver: parseInt(g(r, COL.daysOver), 10) || 0, bucket: g(r, COL.bucket),
      svcStart: g(r, COL.svcStart), svcEnd: g(r, COL.svcEnd),
      status, rag: g(r, COL.rag), csm: g(r, COL.csm), csmEmail: emails(g(r, COL.csmEmail)), to: emails(g(r, COL.email)), cc: emails(g(r, COL.ccEmail)),
      autopay: autopay.has(ent.toLowerCase()),
    });
  }
  return rows;
}

// Any crash comes back as readable JSON, so the page can show the reason instead of a blank platform error.
export default async function handler(request) {
  try { return await handle(request); } catch (e) { return json(500, { error: 'server_error', message: String((e && e.message) || e) }); }
}
async function handle(request) {
  const me = await who(request);
  if (!me) return json(401, { error: 'unauthorized' });
  const canSend = senders().has(me);

  if (request.method === 'GET') {
    try {
      const [rows, log] = await Promise.all([loadRows(), readLog()]);
      return json(200, { me, canSend, from: sender(), senders: senderList(), direct: senderList().filter((a) => mailbox(a).own), financeCc: financeCc(), ready: { zoho: zohoReady(), gmail: gmailReady(), log: !!store().url }, blockDays: BLOCK_DAYS, log, rows, autopayError: AUTOPAY_ERROR });
    } catch (e) {
      return json(502, { error: 'sheet_unavailable', message: String((e && e.message) || e) });
    }
  }

  if (request.method !== 'POST') return json(405, { error: 'method' });
  if (!canSend) return json(403, { error: 'executor_only', message: 'Only executors can send reminders.' });
  let body;
  try { body = await request.json(); } catch (e) { return json(400, { error: 'bad_json' }); }
  const dry = !body.confirm;
  const test = body.test !== false; // anything but an explicit false is a test, so a missing flag can never reach customers
  const tplKey = Object.prototype.hasOwnProperty.call(TEMPLATES, body.template) ? body.template : 'friendly';
  const tpl = TEMPLATES[tplKey];
  if (!zohoReady() && (body.attachPdf || body.paymentLinks)) return json(503, { error: 'zoho_not_configured', message: 'Zoho Books credentials are not set on the server.' });
  const fromAddr = senderList().includes(String(body.from || '').toLowerCase()) ? String(body.from).toLowerCase() : sender();
  const mb = mailbox(fromAddr);
  if (!dry && !(mb.id && mb.secret && mb.refresh)) return json(503, { error: 'gmail_not_configured', message: 'Gmail credentials are not set on the server.' });
  const want = [...new Set((body.customers || []).map(String))].slice(0, MAX_CUSTOMERS);
  if (!want.length) return json(400, { error: 'nothing_selected' });
  const rc = body.recipients || {};
  const extra = emails(rc.other);
  const note = String(body.note || '').slice(0, 1000);

  // The browser says only WHICH customers; recipients, amounts and invoices come from the sheet and Zoho on the server.
  const [rows, log] = await Promise.all([loadRows(), readLog()]);
  const out = [];
  for (const ent of want) {
    const mine = rows.filter((r) => r.ent === ent);
    const name = (mine[0] && mine[0].customer) || ent;
    try {
      if (!mine.length) throw new Error('no outstanding invoices in the sheet');
      if (mine[0].autopay) throw new Error('customer is on auto-pay and is left out of reminders');
      const l = log['ent:' + ent + ':' + tplKey];
      if (!test && !body.force && l && l.ok && Date.now() - Date.parse(l.at) < BLOCK_DAYS * 86400000) throw new Error('already reminded ' + l.at.slice(0, 10) + ' (tick "send again" to override)');
      const to = rc.customer === false ? [] : [...new Set(mine.flatMap((r) => r.to))];
      const cc = [...new Set([...mine.flatMap((r) => r.cc), ...(rc.csm ? mine.flatMap((r) => r.csmEmail) : []), ...(rc.finance ? financeCc() : []), ...extra])].filter((x) => !to.includes(x));
      if (!test && !to.length && !cc.length) throw new Error('no recipient: no customer email in the sheet');
      const toList = to.length ? to : cc.splice(0, cc.length);
      const items = [];
      let bytes = 0;
      const attachments = [];
      // One customer's invoices are looked up in parallel (a customer can have 9+), so a request stays well inside the time limit.
      const zs = await Promise.all(mine.map((r) => (zohoReady()
        ? zohoInvoice(r.invoice, r.entity, !!body.attachPdf && !dry, !!body.paymentLinks)
        : Promise.resolve({ balance: r.balance, currency: r.currency, link: '', pdf: null }))));
      mine.forEach((r, i) => {
        const z = zs[i];
        items.push({ number: r.invoice, dueDate: r.dueDate, invDate: r.invDate, svcStart: r.svcStart, svcEnd: r.svcEnd, total: r.total, balance: z.balance, currency: z.currency || r.currency, link: z.link, hasPdf: !!body.attachPdf });
        if (z.pdf) { bytes += z.pdf.length; attachments.push({ name: r.invoice.replace(/[^A-Za-z0-9._-]/g, '_') + '.pdf', bytes: z.pdf }); }
      });
      if (bytes > MAX_BYTES) throw new Error('attachments are too large for one email (' + Math.round(bytes / 1048576) + ' MB)');
      const r0 = render(tpl, name, items, note, me, mine[0].csm);
      let sendTo = toList, sendCc = cc, subject = r0.subject, html = r0.html;
      if (test) {
        // Test mode: the customer and their CC are never emailed. Everything goes to the signed-in user, with a banner
        // that says who would have received it.
        sendTo = [me]; sendCc = [];
        subject = '[TEST] ' + subject;
        html = '<div style="background:#fff4d6;border:1px solid #e0b84a;padding:10px 14px;margin-bottom:10px;font:13px Arial,sans-serif;color:#5a4300">'
          + '<b>TEST EMAIL.</b> Not sent to the customer. A live send would go To: ' + esc(toList.join(', ') || '(none)') + ' | Cc: ' + esc(cc.join(', ') || '(none)') + '</div>' + html;
      }
      if (dry) { out.push({ ent, customer: name, ok: true, to: sendTo, cc: sendCc, subject, html, invoices: items.length, test }); continue; }
      const id = await gmailSend(mime({ from: fromAddr, to: sendTo, cc: sendCc, subject, html, attachments }), mb);
      if (!test) await redis([['HSET', LOG_HASH, 'ent:' + ent + ':' + tplKey, JSON.stringify({ at: new Date().toISOString(), by: me, ok: true, to: toList, invoices: items.map((i) => i.number), msg: id })]]).catch(() => {});
      out.push({ ent, customer: name, ok: true, to: sendTo, cc: sendCc, invoices: items.length, test });
    } catch (e) {
      out.push({ ent, customer: name, ok: false, error: String((e && e.message) || e) });
    }
  }
  return json(200, dry ? { dry: true, items: out } : { results: out });
}
