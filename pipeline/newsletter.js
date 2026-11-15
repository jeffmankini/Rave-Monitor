// The newsletter. Write an issue as a Markdown file in newsletter/ (newsletter/README.md has the format),
// send it to yourself as a test, then to everyone who turned the newsletter on. It goes out on Postmark's
// "newsletter" broadcast stream (pipeline/postmark-setup.js makes it), where Postmark adds its unsubscribe
// link and the one-click unsubscribe headers.
//
//   node pipeline/newsletter.js preview newsletter/2026-12-04.md            writes the email to cache/newsletter/
//   node pipeline/newsletter.js send newsletter/2026-12-04.md --to test     the admins (ADMIN_EMAILS) only
//   node pipeline/newsletter.js send newsletter/2026-12-04.md --to everyone everyone with the newsletter on
//
// From GitHub: Actions → "Send the newsletter" (.github/workflows/newsletter.yml).
// Only the exact version last sent as a test goes to everyone, each issue goes to everyone once, and a
// send that stops part-way picks up where it left off when run again. Sending to everyone needs the
// postal address for the footer (NEWSLETTER_ADDRESS), which anti-spam laws such as CAN-SPAM ask for.
// Logs carry counts, never subscribers' addresses.
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (the accounts database, D1), POSTMARK_TOKEN,
// ADMIN_EMAILS (test sends), NEWSLETTER_ADDRESS, SITE_URL, MAIL_FROM, MAIL_FROM_NAME.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { newsletterEmail } from '../worker/api/src/emails.js';
import { sendBatch, message } from '../worker/api/src/postmark.js';
import { NEWSLETTER_STREAM } from '../worker/api/src/subscriptions.js';
import { d1Rest, findDatabase } from './notify.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ISSUES = path.join(ROOT, 'newsletter');
const NO_ADDRESS = '[Postal address: set the NEWSLETTER_ADDRESS secret]';
const day = ms => new Date(ms).toISOString().slice(0, 10);
const mask = e => String(e).replace(/^(.).*?(@.*)$/, '$1…$2');

/** Reads an issue: its id (the file name), subject, preheader, Markdown and a hash of the whole file. */
export function readIssue(file) {
  const abs = path.resolve(ROOT, file);
  const base = path.basename(abs);
  if (path.dirname(abs) !== ISSUES || !/^[a-z0-9][a-z0-9._-]*\.md$/i.test(base) || /^readme\.md$/i.test(base)) {
    throw new Error(`An issue is a .md file in newsletter/, like newsletter/2026-12-04.md (got ${file}).`);
  }
  if (!fs.existsSync(abs)) throw new Error(`There's no ${path.relative(ROOT, abs)}.`);
  const raw = fs.readFileSync(abs, 'utf8').replace(/\r\n?/g, '\n');
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) throw new Error(`${base} should start with its subject:\n---\nsubject: …\n---`);
  const meta = {};
  for (const l of m[1].split('\n')) {
    const kv = l.match(/^([A-Za-z]+):\s*(.*)$/);
    if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  const body = m[2].trim();
  if (!meta.subject) throw new Error(`${base} has no subject: add "subject: …" between the --- lines at the top.`);
  if (!body) throw new Error(`${base} has nothing under its subject yet.`);
  return { id: base.replace(/\.md$/i, ''), subject: meta.subject, preheader: meta.preheader || '', body, hash: crypto.createHash('sha256').update(raw).digest('hex') };
}

export function render(issue, { siteUrl = 'https://ravemonitor.com', address = '', test = false } = {}) {
  return newsletterEmail({
    subject: (test ? '[Test] ' : '') + issue.subject, preheader: issue.preheader, md: issue.body,
    siteUrl, settingsUrl: siteUrl + '/?account=settings', address: address || (test ? NO_ADDRESS : '')
  });
}

const codes = (r, n) => (Array.isArray(r && r.data) ? r.data.map(x => (x ? x.ErrorCode : -1)) : Array(n).fill(-1));
const problem = r => (r && r.data && !Array.isArray(r.data) && r.data.Message) || (Array.isArray(r && r.data) ? (r.data.find(x => x && x.ErrorCode) || {}).Message : '') || `HTTP ${r ? r.status : '?'}`;

/**
 * Sends an issue. to: 'test' (the admins) or 'everyone'. db: all(sql, params) and batch([{ sql, params }]).
 * mail: { from, fromName, send(messages) } (Postmark's batch call). Throws when it can't go.
 */
export async function sendIssue({ db, issue, to, admins = [], address = '', mail, siteUrl = 'https://ravemonitor.com', now = Date.now(), log = console.log }) {
  const msg = (addr, m) => message({ from: mail.from, fromName: mail.fromName, to: addr, subject: m.subject, html: m.html, text: m.text, stream: NEWSLETTER_STREAM, tag: 'newsletter' });
  const row = (await db.all('SELECT * FROM newsletter_issues WHERE id = ?', [issue.id]))[0] || null;

  if (to === 'test') {
    if (!admins.length) throw new Error('No one to send a test to: set ADMIN_EMAILS.');
    const m = render(issue, { siteUrl, address, test: true });
    const r = await mail.send(admins.map(a => msg(a, m)));
    const ok = codes(r, admins.length).filter(c => c === 0).length;
    if (!ok) throw new Error(`The test didn't go: Postmark said ${problem(r)}.`);
    await db.batch([{ sql: 'INSERT INTO newsletter_issues (id, subject, hash, tested_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET subject = excluded.subject, hash = excluded.hash, tested_at = excluded.tested_at', params: [issue.id, issue.subject, issue.hash, now] }]);
    log(`Test of "${issue.subject}" sent to ${admins.slice(0, ok).map(mask).join(', ')}${ok < admins.length ? ` (${admins.length - ok} didn't go: ${problem(r)})` : ''}.`);
    log(row && row.sent_at ? `This issue already went to everyone on ${day(row.sent_at)}.` : 'If it looks right, send this same version to everyone.');
    if (!address) log('Before sending to everyone, set NEWSLETTER_ADDRESS: the postal address for the footer.');
    return { sent: ok, everyone: false };
  }

  if (to !== 'everyone') throw new Error('Send to "test" or "everyone".');
  if (row && row.sent_at) throw new Error(`"${issue.id}" already went to everyone on ${day(row.sent_at)} (${row.recipients} people). For another issue, start a new file.`);
  if (!row || !row.tested_at) throw new Error(`Send "${issue.id}" as a test first, then to everyone.`);
  if (row.hash !== issue.hash) throw new Error(`"${issue.id}" has changed since its test on ${day(row.tested_at)}. Send it as a test again, then to everyone.`);
  if (!address) throw new Error('Set NEWSLETTER_ADDRESS, the postal address in the footer, before sending to everyone. A P.O. box or a mailbox service address works.');

  const people = await db.all('SELECT id, email FROM users WHERE newsletter = 1 AND id NOT IN (SELECT user_id FROM newsletter_sends WHERE issue = ?) ORDER BY created_at', [issue.id]);
  const before = (await db.all('SELECT COUNT(*) AS n FROM newsletter_sends WHERE issue = ?', [issue.id]))[0].n;
  if (!people.length && !before) { log('No one has the newsletter on yet, so nothing was sent.'); return { sent: 0, everyone: false }; }
  const m = render(issue, { siteUrl, address });
  let sent = 0, inactive = 0, failed = 0, why = '';
  for (let i = 0; i < people.length; i += 500) {
    const chunk = people.slice(i, i + 500);
    const r = await mail.send(chunk.map(p => msg(p.email, m)));
    const c = codes(r, chunk.length), done = [], dead = [];
    chunk.forEach((p, j) => { if (c[j] === 0) done.push(p); else if (c[j] === 406) dead.push(p); else { failed++; why = why || problem(r); } });
    await db.batch([
      ...done.concat(dead).map(p => ({ sql: 'INSERT OR IGNORE INTO newsletter_sends (issue, user_id) VALUES (?, ?)', params: [issue.id, p.id] })),
      // Postmark won't deliver to them (unsubscribed, bounced or complained), so the newsletter goes off.
      ...dead.map(p => ({ sql: 'UPDATE users SET newsletter = 0, newsletter_at = NULL WHERE id = ?', params: [p.id] })),
      { sql: 'UPDATE newsletter_issues SET recipients = recipients + ? WHERE id = ?', params: [done.length, issue.id] }
    ]);
    sent += done.length; inactive += dead.length;
  }
  const total = (row.recipients || 0) + sent;
  if (!failed) {
    await db.batch([
      { sql: 'UPDATE newsletter_issues SET sent_at = ? WHERE id = ?', params: [now, issue.id] },
      { sql: 'DELETE FROM newsletter_sends WHERE issue = ?', params: [issue.id] }
    ]);
  }
  log(`"${issue.subject}": sent to ${sent} ${sent === 1 ? 'person' : 'people'}${before ? ` (${total} in all, with an earlier run)` : ''}` +
    `${inactive ? `; ${inactive} Postmark won't deliver to, so their newsletter is off` : ''}` +
    `${failed ? `; ${failed} didn't go (${why}). Run it again to send to them; no one gets it twice.` : '. Done.'}`);
  return { sent, inactive, failed, everyone: !failed };
}

async function main() {
  const [cmd, file, ...rest] = process.argv.slice(2);
  const opt = n => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : null; };
  if (!['preview', 'send'].includes(cmd) || !file) {
    console.log('Usage: node pipeline/newsletter.js preview newsletter/<issue>.md\n       node pipeline/newsletter.js send newsletter/<issue>.md --to test|everyone');
    process.exit(2);
  }
  const issue = readIssue(file);
  const siteUrl = (process.env.SITE_URL || 'https://ravemonitor.com').replace(/\/+$/, '');
  const address = String(process.env.NEWSLETTER_ADDRESS || '').trim();
  if (cmd === 'preview') {
    const m = render(issue, { siteUrl, address, test: !address });
    const dir = path.join(ROOT, 'cache', 'newsletter');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, issue.id + '.html'), m.html);
    fs.writeFileSync(path.join(dir, issue.id + '.txt'), `Subject: ${m.subject}\n\n${m.text}\n`);
    console.log(`Preview of "${m.subject}": cache/newsletter/${issue.id}.html and .txt`);
    return;
  }
  const to = opt('--to') || 'test';
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, POSTMARK_TOKEN: pm } = process.env;
  if (!token || !account) throw new Error('Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (the accounts database).');
  if (!pm) throw new Error('Set POSTMARK_TOKEN.');
  const name = process.env.D1_DATABASE || 'ravemonitor-accounts';
  const database = await findDatabase({ token, account, name });
  if (!database) throw new Error(`There's no "${name}" database yet.`);
  const admins = String(process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(s => /^[^\s@]+@[^\s@]+$/.test(s));
  await sendIssue({
    db: d1Rest({ token, account, database }), issue, to, admins, address, siteUrl,
    mail: { from: process.env.MAIL_FROM || 'hello@ravemonitor.com', fromName: process.env.MAIL_FROM_NAME || 'Rave Monitor', send: msgs => sendBatch(pm, msgs) }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => { console.error('::error::' + err.message); process.exit(1); });
}
