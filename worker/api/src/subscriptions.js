// Who gets which emails, beyond each person's own settings: the newsletter switch, and Postmark's
// Subscription Change webhook (POST /v1/postmark).
//
// The newsletter goes out on a broadcast stream of its own ("newsletter", pipeline/newsletter.js), where
// Postmark handles unsubscribes: its link in every issue, and the one-click headers mail apps use.
// Postmark calls the webhook when an address joins a stream's suppression list, so the accounts
// database hears straight away when someone:
//  - unsubscribes from the newsletter: the newsletter turns off for them;
//  - has an email hard-bounce, or marks one as spam, on any stream: every email turns off (alerts,
//    digests and the newsletter), since the address is dead or they don't want mail from us;
//  - is suppressed by hand in Postmark's dashboard: the same.
// Reactivations change nothing here. People turn emails back on in their settings, and turning the
// newsletter back on lifts Postmark's unsubscribe for them.
//
// Postmark signs in to the webhook with HTTP basic auth. The password is worked out from the Postmark
// server token, which the Worker and the deploy (pipeline/postmark-setup.js registers the webhook) both
// have, so there's no extra secret to keep in step.

import { postmark } from './postmark.js';

export const NEWSLETTER_STREAM = 'newsletter';
export const HOOK_PATH = '/v1/postmark';
export const HOOK_USER = 'postmark';

/** Whether people can turn the newsletter on (NEWSLETTER = "on" in wrangler.toml). Turning it off always works. */
export const newsletterOpen = env => String((env && env.NEWSLETTER) || '').toLowerCase() === 'on';

/** The webhook's password, worked out from the Postmark server token. */
export async function hookPassword(token) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(String(token)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode('Rave Monitor: Postmark webhook')));
  return Array.from(sig, b => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function authorized(request, token) {
  const m = (request.headers.get('Authorization') || '').match(/^Basic\s+([A-Za-z0-9+/]+=*)$/);
  if (!m) return false;
  let pair = '';
  try { pair = atob(m[1]); } catch (err) { return false; }
  return same(pair, HOOK_USER + ':' + await hookPassword(token));
}

/** Lifts Postmark's newsletter unsubscribe for an address, when its owner turns the newsletter back on.
 *  Postmark allows this for unsubscribes and hard bounces, not spam complaints. */
export async function resubscribe(env, email, fetchImpl) {
  if (!env.POSTMARK_TOKEN || !email) return false;
  const r = await postmark(env.POSTMARK_TOKEN, `/message-streams/${NEWSLETTER_STREAM}/suppressions/delete`, { Suppressions: [{ EmailAddress: email }] }, fetchImpl)
    .catch(() => ({ ok: false }));
  return !!r.ok;
}

const reply = (body, status = 200, headers = {}) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const word = s => String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || '-';

/** POST /v1/postmark: Postmark's Subscription Change webhook. */
export async function postmarkHook(request, env) {
  if (request.method !== 'POST') return reply('Method not allowed', 405, { Allow: 'POST' });
  if (!env.POSTMARK_TOKEN) return reply('Not configured', 503);
  if (!(await authorized(request, env.POSTMARK_TOKEN))) return reply('Unauthorized', 401, { 'WWW-Authenticate': 'Basic realm="Rave Monitor"' });
  const raw = await request.text();
  if (raw.length > 50000) return reply('Too large', 413);
  let ev = null;
  try { ev = JSON.parse(raw); } catch (err) { ev = null; }
  // Anything else (Postmark's checks of the address, reactivations) is answered and changes nothing.
  if (!ev || typeof ev !== 'object' || ev.RecordType !== 'SubscriptionChange' || ev.SuppressSending !== true) return reply('ok');
  const email = String(ev.Recipient || '').trim().toLowerCase();
  if (!email || email.length > 200 || !email.includes('@')) return reply('ok');
  if (!env.DB) return reply('Not configured', 503);
  const newsletterOnly = ev.MessageStream === NEWSLETTER_STREAM && ev.SuppressionReason === 'ManualSuppression';
  const r = await env.DB.prepare(newsletterOnly
    ? 'UPDATE users SET newsletter = 0, newsletter_at = NULL WHERE email = ?'
    : "UPDATE users SET email_freq = 'off', newsletter = 0, newsletter_at = NULL WHERE email = ?").bind(email).run();
  // Logs carry what happened, never the address.
  console.log('postmark subscription change', word(ev.MessageStream), word(ev.SuppressionReason), word(ev.Origin), r.meta && r.meta.changes ? (newsletterOnly ? 'newsletter off' : 'emails off') : 'no account');
  return reply('ok');
}
