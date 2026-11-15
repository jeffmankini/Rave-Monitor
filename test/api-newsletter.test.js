import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeD1, hasSqlite } from './helpers/fake-d1.js';
import { handleAccounts } from '../worker/api/src/accounts.js';
import { hookPassword, HOOK_USER } from '../worker/api/src/subscriptions.js';

const SITE = 'https://ravemonitor.com';
const API = 'https://api.ravemonitor.com';
const skip = !hasSqlite && 'node:sqlite needs Node 22.5 or later';

function setup(over = {}) {
  const DB = fakeD1();
  const sent = [], postmarkCalls = [];
  const env = {
    DB, ALLOWED_ORIGINS: SITE, SITE_URL: SITE, TURNSTILE_SECRET: 'secret', TURNSTILE_HOSTNAMES: 'ravemonitor.com',
    POSTMARK_TOKEN: 'pm-token', MAIL_FROM: 'hello@ravemonitor.com', MAIL_FROM_NAME: 'Rave Monitor', NEWSLETTER: 'on', ...over
  };
  const fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('turnstile')) return new Response(JSON.stringify({ success: true, hostname: 'ravemonitor.com' }));
    if (u === 'https://api.postmarkapp.com/email') { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ErrorCode: 0, MessageID: 'm1' })); }
    if (u.startsWith('https://api.postmarkapp.com/')) { postmarkCalls.push({ url: u, body: JSON.parse(init.body || 'null') }); return new Response(JSON.stringify({ Suppressions: [] })); }
    throw new Error('unexpected fetch ' + u);
  };
  let cookie = '';
  const call = async (method, path, body, headers = {}) => {
    const h = { Origin: SITE, 'CF-Connecting-IP': '203.0.113.9', ...headers };
    if (cookie && !('Cookie' in headers)) h.Cookie = cookie;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await handleAccounts(new Request(API + path, { method, headers: h, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) }), env, { fetch });
    const set = res.headers.get('Set-Cookie');
    if (set) { const v = set.split(';')[0]; cookie = /=$/.test(v) ? '' : v; }
    const type = res.headers.get('Content-Type') || '';
    return { res, status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
  };
  const signIn = async (email = 'fan@example.com', extra = {}) => {
    const start = await call('POST', '/v1/auth/start', { email, turnstile: 'tok', ...extra });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    const token = new URL(sent.at(-1).TextBody.match(/https:\/\/\S+/)[0]).searchParams.get('signin');
    return call('POST', '/v1/auth/verify', { token, tz: 'America/Chicago' });
  };
  const hook = async (event, auth) => {
    const pass = auth === undefined ? await hookPassword(env.POSTMARK_TOKEN) : auth;
    const headers = pass === null ? {} : { Authorization: 'Basic ' + btoa(HOOK_USER + ':' + pass) };
    const res = await handleAccounts(new Request(API + '/v1/postmark', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof event === 'string' ? event : JSON.stringify(event) }), env, { fetch });
    return { status: res.status, body: await res.text() };
  };
  const user = email => DB.rows('SELECT email_freq, newsletter, newsletter_at FROM users WHERE email = ?', email)[0];
  return { env, DB, sent, postmarkCalls, call, signIn, hook, user, signOut: () => { cookie = ''; } };
}

const change = over => ({
  RecordType: 'SubscriptionChange', MessageID: 'm1', ServerID: 1, MessageStream: 'newsletter', ChangedAt: '2026-11-15T10:00:00Z',
  Recipient: 'fan@example.com', Origin: 'Recipient', SuppressSending: true, SuppressionReason: 'ManualSuppression', Tag: 'newsletter', Metadata: {}, ...over
});

test('the newsletter is off unless someone turns it on, and its box only counts while sign-ups are open', { skip }, async () => {
  const closed = setup({ NEWSLETTER: 'off' });
  assert.equal((await closed.call('GET', '/v1/me')).body.newsletterSignup, false);
  assert.equal((await closed.call('GET', '/v1/health')).body.newsletter, false);
  const v = await closed.signIn('fan@example.com', { newsletter: true });
  assert.equal(v.body.user.newsletter, false);
  assert.equal(v.body.newsletterSignup, false);
  const p = await closed.call('PATCH', '/v1/me', { newsletter: true });
  assert.equal(p.status, 400);
  assert.equal(p.body.error, 'newsletter_closed');
  assert.equal(closed.user('fan@example.com').newsletter, 0);

  const open = setup();
  assert.equal((await open.call('GET', '/v1/me')).body.newsletterSignup, true);
  const plain = await open.signIn('plain@example.com');
  assert.equal(plain.body.user.newsletter, false, 'an unticked box means no newsletter');
  assert.equal(open.postmarkCalls.length, 0);
});

test('ticking the box at sign-in turns it on when the link is used; Settings turns it off and on', { skip }, async () => {
  const { signIn, call, user, postmarkCalls, env } = setup();
  const before = Date.now();
  const v = await signIn('fan@example.com', { newsletter: true });
  assert.equal(v.body.user.newsletter, true);
  const u = user('fan@example.com');
  assert.equal(u.newsletter, 1);
  assert.ok(u.newsletter_at >= before, 'records when they turned it on');
  // Postmark forgets any earlier unsubscribe from the newsletter.
  assert.equal(postmarkCalls.length, 1);
  assert.equal(postmarkCalls[0].url, 'https://api.postmarkapp.com/message-streams/newsletter/suppressions/delete');
  assert.deepEqual(postmarkCalls[0].body, { Suppressions: [{ EmailAddress: 'fan@example.com' }] });

  const off = await call('PATCH', '/v1/me', { newsletter: false });
  assert.equal(off.body.user.newsletter, false);
  assert.equal(user('fan@example.com').newsletter_at, null);
  // Turning it off works even once sign-ups close.
  await call('PATCH', '/v1/me', { newsletter: true });
  assert.equal(postmarkCalls.length, 2);
  env.NEWSLETTER = 'off';
  assert.equal((await call('PATCH', '/v1/me', { newsletter: false })).body.user.newsletter, false);
  // Saving another setting leaves it alone.
  env.NEWSLETTER = 'on';
  await call('PATCH', '/v1/me', { newsletter: true });
  await call('PATCH', '/v1/me', { scene: true });
  assert.equal(user('fan@example.com').newsletter, 1);
  assert.equal(postmarkCalls.length, 3);

  const exp = await call('GET', '/v1/me/export');
  const data = exp.body;
  assert.equal(data.account.newsletter, true);
  assert.match(data.account.newsletterSince, /^\d{4}-\d\d-\d\dT/);
});

test('"Unsubscribe from all emails" in an alert turns the newsletter off too', { skip }, async () => {
  const { signIn, DB, user, call } = setup();
  await signIn('fan@example.com', { newsletter: true });
  const { id, unsub } = DB.rows('SELECT id, unsub FROM users')[0];
  const page = await call('GET', `/v1/unsubscribe?u=${id}&t=${unsub}`, undefined, { Origin: '' });
  assert.match(page.body, /alerts, digests or the newsletter/);
  // Mail apps' one-click unsubscribe: a POST with no Origin.
  const done = await call('POST', `/v1/unsubscribe?u=${id}&t=${unsub}`, 'List-Unsubscribe=One-Click', { Origin: '', 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(done.status, 200);
  assert.deepEqual({ ...user('fan@example.com') }, { email_freq: 'off', newsletter: 0, newsletter_at: null });
});

test('the webhook needs Postmark\'s password', { skip }, async () => {
  const { hook, signIn, user, env } = setup();
  await signIn('fan@example.com', { newsletter: true });
  assert.equal((await hook(change(), null)).status, 401);
  assert.equal((await hook(change(), 'wrong')).status, 401);
  assert.equal(user('fan@example.com').newsletter, 1);
  const get = await handleAccounts(new Request(API + '/v1/postmark'), env, {});
  assert.equal(get.status, 405);
  // The password comes from the server token, so a new token means a new password.
  assert.notEqual(await hookPassword('pm-token'), await hookPassword('other-token'));
  assert.match(await hookPassword('pm-token'), /^[0-9a-f]{40}$/);
});

test('an unsubscribe from the newsletter turns the newsletter off; a bounce or spam complaint turns every email off', { skip }, async () => {
  const { hook, signIn, user, signOut } = setup();
  await signIn('fan@example.com', { newsletter: true }); signOut();
  await signIn('bounce@example.com', { newsletter: true }); signOut();
  await signIn('spam@example.com', { newsletter: true }); signOut();
  await signIn('back@example.com', { newsletter: true });

  // Postmark's link in an issue, or the one-click button: just the newsletter.
  assert.equal((await hook(change({ Recipient: 'FAN@example.com' }))).status, 200);
  assert.deepEqual({ ...user('fan@example.com') }, { email_freq: 'daily', newsletter: 0, newsletter_at: null });
  // A hard bounce on an alert: the address is dead.
  await hook(change({ Recipient: 'bounce@example.com', MessageStream: 'outbound', SuppressionReason: 'HardBounce', Tag: 'alerts' }));
  assert.deepEqual({ ...user('bounce@example.com') }, { email_freq: 'off', newsletter: 0, newsletter_at: null });
  // Marked an issue as spam: nothing more from us.
  await hook(change({ Recipient: 'spam@example.com', SuppressionReason: 'SpamComplaint' }));
  assert.equal(user('spam@example.com').email_freq, 'off');
  // A reactivation changes nothing; they turn emails back on themselves.
  await hook(change({ Recipient: 'back@example.com', SuppressSending: false, SuppressionReason: null }));
  assert.equal(user('back@example.com').newsletter, 1);
  // Anything else gets a 200 and changes nothing: Postmark's checks, other events, someone without an account.
  assert.equal((await hook({ RecordType: 'Bounce', Email: 'back@example.com' })).status, 200);
  assert.equal((await hook('not json')).status, 200);
  assert.equal((await hook(change({ Recipient: 'nobody@example.com' }))).status, 200);
  assert.equal(user('back@example.com').newsletter, 1);
});

test('deleting an account removes its place in a newsletter send', { skip }, async () => {
  const { signIn, DB, call } = setup();
  await signIn('fan@example.com', { newsletter: true });
  const { id } = DB.rows('SELECT id FROM users')[0];
  DB.db.prepare('INSERT INTO newsletter_sends (issue, user_id) VALUES (?, ?)').run('2026-12-04', id);
  assert.equal((await call('DELETE', '/v1/me', { confirm: 'delete' })).status, 200);
  assert.equal(DB.rows('SELECT COUNT(*) AS n FROM newsletter_sends')[0].n, 0);
  assert.equal(DB.rows('SELECT COUNT(*) AS n FROM users')[0].n, 0);
});
