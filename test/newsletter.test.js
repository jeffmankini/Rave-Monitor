import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fakeD1, hasSqlite } from './helpers/fake-d1.js';
import { readIssue, render, sendIssue, ISSUES } from '../pipeline/newsletter.js';
import { newsletterStream, ensureHook } from '../pipeline/postmark-setup.js';
import { hookPassword } from '../worker/api/src/subscriptions.js';

const skip = !hasSqlite && 'node:sqlite needs Node 22.5 or later';
const ISSUE = { id: '2026-12-04', subject: 'Winter on Rave Monitor', preheader: '', body: 'Two new cities.\n\n## New\n\n- **Venue alerts.** [Follow one](https://ravemonitor.com).', hash: 'h1' };

function world() {
  const D = fakeD1();
  const db = {
    all: async (sql, params = []) => D.rows(sql, ...params),
    batch: async stmts => { D.db.exec('BEGIN'); try { for (const s of stmts) D.db.prepare(s.sql).run(...s.params); D.db.exec('COMMIT'); } catch (err) { D.db.exec('ROLLBACK'); throw err; } }
  };
  const add = (id, email, newsletter) => D.db.prepare('INSERT INTO users (id, email, created_at, seen_at, unsub, newsletter, newsletter_at) VALUES (?, ?, ?, 0, ?, ?, ?)').run(id, email, Number(id.slice(1)), 'u'.repeat(24), newsletter, newsletter ? 1 : null);
  add('u1', 'one@example.com', 1); add('u2', 'two@example.com', 0); add('u3', 'gone@example.com', 1); add('u4', 'four@example.com', 1);
  const outbox = [];
  let fail = new Set();
  const mail = {
    from: 'hello@ravemonitor.com', fromName: 'Rave Monitor',
    send: async msgs => { outbox.push(...msgs); return { ok: true, status: 200, data: msgs.map(m => ({ ErrorCode: m.To.startsWith('gone') ? 406 : fail.has(m.To) ? 300 : 0, Message: fail.has(m.To) ? 'Invalid email request' : 'OK' })) }; }
  };
  return { D, db, outbox, mail, failFor: list => { fail = new Set(list); } };
}

test('an issue file: in newsletter/, with a subject', () => {
  const f = path.join(ISSUES, `zz-test-${process.pid}.md`);
  try {
    fs.writeFileSync(f, '---\nsubject: "Hello"\npreheader: Inside\n---\n\nBody **here**.\n');
    const i = readIssue(path.relative(process.cwd(), f));
    assert.equal(i.id, `zz-test-${process.pid}`);
    assert.equal(i.subject, 'Hello');
    assert.equal(i.preheader, 'Inside');
    assert.equal(i.body, 'Body **here**.');
    assert.match(i.hash, /^[0-9a-f]{64}$/);
    fs.writeFileSync(f, 'No front matter');
    assert.throws(() => readIssue(f), /start with its subject/);
    fs.writeFileSync(f, '---\npreheader: x\n---\nBody');
    assert.throws(() => readIssue(f), /no subject/);
  } finally { fs.rmSync(f, { force: true }); }
  assert.throws(() => readIssue('README.md'), /\.md file in newsletter/);
  assert.throws(() => readIssue('newsletter/README.md'), /\.md file in newsletter/);
  assert.throws(() => readIssue('newsletter/../package.json'), /\.md file in newsletter/);
});

test('the email: Postmark\'s unsubscribe placeholder, no tracking, the postal address', () => {
  const m = render(ISSUE, { address: 'PO Box 1, Milwaukee, WI 53201' });
  assert.equal(m.subject, 'Winter on Rave Monitor');
  assert.match(m.html, /<a href="\{\{\{ pm:unsubscribe \}\}\}"[^>]*>Unsubscribe from the newsletter<\/a>/);
  assert.match(m.text, /Unsubscribe from the newsletter: \{\{\{ pm:unsubscribe \}\}\}/);
  assert.match(m.html, /PO Box 1, Milwaukee, WI 53201/);
  assert.match(m.html, /<strong>Venue alerts\.<\/strong>/);
  assert.match(m.html, /Two new cities\./, 'the first paragraph is the preheader');
  assert.doesNotMatch(m.html, /<script|<img[^>]+track/i);
  const t = render(ISSUE, { test: true });
  assert.equal(t.subject, '[Test] Winter on Rave Monitor');
  assert.match(t.html, /NEWSLETTER_ADDRESS/);
});

test('a test goes to the admins; only that version can then go to everyone, once', { skip }, async () => {
  const { D, db, outbox, mail } = world();
  const quiet = () => {};
  const go = (to, over = {}) => sendIssue({ db, issue: ISSUE, to, admins: ['geff@example.com'], address: 'PO Box 1', mail, log: quiet, now: 1000, ...over });
  await assert.rejects(go('everyone'), /as a test first/);
  await assert.rejects(go('test', { admins: [] }), /ADMIN_EMAILS/);
  await go('test');
  assert.deepEqual(outbox.map(m => [m.To, m.MessageStream, m.Tag, m.TrackOpens, m.TrackLinks]), [['geff@example.com', 'newsletter', 'newsletter', false, 'None']]);
  assert.match(outbox[0].Subject, /^\[Test\] /);
  // Changed since the test: test it again.
  await assert.rejects(go('everyone', { issue: { ...ISSUE, hash: 'h2' } }), /changed since its test/);
  await assert.rejects(go('everyone', { address: '' }), /NEWSLETTER_ADDRESS/);
  outbox.length = 0;
  const r = await go('everyone');
  // u2 never turned it on; gone@ is someone Postmark won't deliver to.
  assert.deepEqual(outbox.map(m => m.To), ['one@example.com', 'gone@example.com', 'four@example.com']);
  assert.ok(outbox.every(m => m.MessageStream === 'newsletter' && !/^\[Test\]/.test(m.Subject)));
  assert.deepEqual([r.sent, r.inactive, r.failed], [2, 1, 0]);
  assert.equal(D.rows("SELECT newsletter FROM users WHERE id = 'u3'")[0].newsletter, 0);
  assert.deepEqual({ ...D.rows('SELECT sent_at, recipients FROM newsletter_issues')[0] }, { sent_at: 1000, recipients: 2 });
  assert.equal(D.rows('SELECT COUNT(*) AS n FROM newsletter_sends')[0].n, 0, 'cleared once it has gone to everyone');
  await assert.rejects(go('everyone'), /already went to everyone/);
});

test('a send that stops part-way carries on without emailing anyone twice', { skip }, async () => {
  const { D, db, outbox, mail, failFor } = world();
  const quiet = () => {};
  const go = to => sendIssue({ db, issue: ISSUE, to, admins: ['geff@example.com'], address: 'PO Box 1', mail, log: quiet, now: 2000 });
  await go('test');
  failFor(['four@example.com']);
  outbox.length = 0;
  const first = await go('everyone');
  assert.equal(first.failed, 1);
  assert.equal(D.rows('SELECT sent_at FROM newsletter_issues')[0].sent_at, null);
  failFor([]);
  outbox.length = 0;
  const second = await go('everyone');
  assert.deepEqual(outbox.map(m => m.To), ['four@example.com']);
  assert.equal(second.failed, 0);
  assert.deepEqual({ ...D.rows('SELECT sent_at, recipients FROM newsletter_issues')[0] }, { sent_at: 2000, recipients: 2 });
});

test('Postmark setup: a broadcast stream with Postmark handling unsubscribes, and a verified webhook on each stream', async () => {
  const calls = [];
  let streams = {}, hooks = [];
  const reply = (status, data) => new Response(JSON.stringify(data), { status });
  const fetchImpl = async (url, init) => {
    const u = new URL(url), body = init.body ? JSON.parse(init.body) : null, m = init.method;
    calls.push(`${m} ${u.pathname}${u.search}`);
    if (m === 'GET' && u.pathname === '/message-streams/newsletter') return streams.newsletter ? reply(200, streams.newsletter) : reply(422, { ErrorCode: 1226, Message: 'The message stream for the provided \'ID\' was not found.' });
    if (m === 'POST' && u.pathname === '/message-streams') { streams[body.ID] = { ...body }; return reply(200, body); }
    if (m === 'GET' && u.pathname === '/webhooks') return reply(200, { Webhooks: hooks.filter(h => h.MessageStream === u.searchParams.get('MessageStream')) });
    if (m === 'POST' && u.pathname === '/webhooks') { const h = { ID: hooks.length + 1, Status: 'verified', ...body }; hooks.push(h); return reply(200, h); }
    if (m === 'PUT') { const h = hooks.find(x => x.ID === +u.pathname.split('/')[2]); Object.assign(h, body, { Triggers: { ...h.Triggers, ...body.Triggers } }); return reply(200, h); }
    throw new Error('unexpected ' + m + ' ' + url);
  };
  const log = () => {};
  assert.equal(await newsletterStream('tok', { fetchImpl, log }), true);
  assert.equal(streams.newsletter.MessageStreamType, 'Broadcasts');
  assert.equal(streams.newsletter.SubscriptionManagementConfiguration.UnsubscribeHandlingType, 'Postmark');
  const url = 'https://api.ravemonitor.com/v1/postmark';
  assert.equal(await ensureHook('tok', 'outbound', url, { fetchImpl, log }), true);
  assert.equal(await ensureHook('tok', 'newsletter', url, { fetchImpl, log }), true);
  assert.equal(hooks.length, 2);
  assert.deepEqual(hooks[0].HttpAuth, { Username: 'postmark', Password: await hookPassword('tok') });
  assert.equal(hooks[0].Triggers.SubscriptionChange.Enabled, true);
  assert.ok(['Open', 'Click', 'Delivery', 'Bounce', 'SpamComplaint'].every(k => hooks[0].Triggers[k].Enabled === false), 'no tracking');
  // Run again: nothing new. A new server token: the password is brought up to date.
  calls.length = 0;
  assert.equal(await newsletterStream('tok', { fetchImpl, log }), true);
  assert.equal(await ensureHook('tok', 'outbound', url, { fetchImpl, log }), true);
  assert.deepEqual(calls, ['GET /message-streams/newsletter', 'GET /webhooks?MessageStream=outbound']);
  assert.equal(await ensureHook('new-tok', 'outbound', url, { fetchImpl, log }), true);
  assert.equal(hooks.length, 2);
  assert.equal(hooks[0].HttpAuth.Password, await hookPassword('new-tok'));
});

test('Postmark setup: a webhook whose check fails is tried again, then reported', async () => {
  let n = 0;
  const lines = [];
  const fetchImpl = async (url, init) => {
    if (init.method === 'GET') return new Response(JSON.stringify({ Webhooks: [] }));
    n++;
    return new Response(JSON.stringify({ ErrorCode: 1364, Message: 'Webhook verification failed for SubscriptionChange' }), { status: 422 });
  };
  assert.equal(await ensureHook('tok', 'outbound', 'https://api.ravemonitor.com/v1/postmark', { fetchImpl, log: l => lines.push(l), tries: 2, wait: 1 }), false);
  assert.equal(n, 2);
  assert.match(lines.at(-1), /^::error::.*didn't get a 200/);
});
