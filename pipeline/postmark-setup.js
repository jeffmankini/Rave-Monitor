// Postmark's side of Rave Monitor's email, set up by the API Worker's deploy (.github/workflows/api-worker.yml)
// once the Worker is live:
//  - the "newsletter" broadcast stream, for pipeline/newsletter.js. Postmark handles its unsubscribes: a
//    link in every issue and the one-click headers mail apps use. (Handling them ourselves would need
//    Postmark's support team to switch that on first.)
//  - a Subscription Change webhook on that stream and on the default transactional stream ("outbound":
//    sign-in links, alerts and digests), pointing at the Worker's /v1/postmark, so unsubscribes, hard
//    bounces and spam complaints reach the accounts database straight away (worker/api/src/subscriptions.js).
// Safe to run again: it adds what's missing and fixes what has drifted. Problems are reported, not fatal.
//
//   POSTMARK_TOKEN=... node pipeline/postmark-setup.js [--api https://api.ravemonitor.com]

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { postmark } from '../worker/api/src/postmark.js';
import { NEWSLETTER_STREAM, HOOK_PATH, HOOK_USER, hookPassword } from '../worker/api/src/subscriptions.js';

// Only subscription changes: no opens, clicks or deliveries (Rave Monitor doesn't track those).
const TRIGGERS = {
  Open: { Enabled: false, PostFirstOpenOnly: false }, Click: { Enabled: false }, Delivery: { Enabled: false },
  Bounce: { Enabled: false, IncludeContent: false }, SpamComplaint: { Enabled: false, IncludeContent: false },
  SubscriptionChange: { Enabled: true }
};
const why = r => `${r.status} ${(r.data && (r.data.Message || r.data.ErrorCode)) || 'no answer'}`;
const sleep = ms => new Promise(res => setTimeout(res, ms));

/** Makes the newsletter's broadcast stream if it isn't there. Resolves to whether it's ready. */
export async function newsletterStream(token, { fetchImpl = fetch, log = console.log } = {}) {
  const got = await postmark(token, `/message-streams/${NEWSLETTER_STREAM}`, undefined, fetchImpl, 'GET');
  if (got.ok && got.data) {
    if (got.data.MessageStreamType !== 'Broadcasts') {
      log(`::error::Postmark has a "${NEWSLETTER_STREAM}" stream, but it's ${got.data.MessageStreamType}, not Broadcasts. Rename or archive it in Postmark, then run this again.`);
      return false;
    }
    if (got.data.ArchivedAt) {
      const back = await postmark(token, `/message-streams/${NEWSLETTER_STREAM}/unarchive`, {}, fetchImpl);
      log(back.ok ? 'Newsletter stream: brought back from the archive.' : `::error::The newsletter stream is archived and couldn't be brought back: ${why(back)}.`);
      return back.ok;
    }
    const handling = got.data.SubscriptionManagementConfiguration && got.data.SubscriptionManagementConfiguration.UnsubscribeHandlingType;
    log(`Newsletter stream: there (unsubscribes handled by ${handling || 'Postmark'}).`);
    return true;
  }
  const made = await postmark(token, '/message-streams', {
    ID: NEWSLETTER_STREAM, Name: 'Newsletter', MessageStreamType: 'Broadcasts',
    Description: 'The Rave Monitor newsletter, for people who turned it on',
    SubscriptionManagementConfiguration: { UnsubscribeHandlingType: 'Postmark' }
  }, fetchImpl);
  log(made.ok ? 'Newsletter stream: made (a broadcast stream; Postmark handles unsubscribes).' : `::error::Couldn't make the newsletter stream: ${why(made)}.`);
  return made.ok;
}

/** Makes sure one stream has our Subscription Change webhook, verified. Resolves to whether it does. */
export async function ensureHook(token, stream, url, { fetchImpl = fetch, log = console.log, tries = 4, wait = 15000 } = {}) {
  const auth = { Username: HOOK_USER, Password: await hookPassword(token) };
  for (let i = 1; ; i++) {
    const list = await postmark(token, `/webhooks?MessageStream=${encodeURIComponent(stream)}`, undefined, fetchImpl, 'GET');
    if (!list.ok) { log(`::error::Couldn't list the webhooks on the ${stream} stream: ${why(list)}.`); return false; }
    const hook = ((list.data && list.data.Webhooks) || []).find(w => w.Url === url);
    const authOk = hook && hook.HttpAuth && hook.HttpAuth.Username === auth.Username && hook.HttpAuth.Password === auth.Password;
    const on = hook && hook.Triggers && hook.Triggers.SubscriptionChange && hook.Triggers.SubscriptionChange.Enabled;
    if (hook && authOk && on && hook.Status !== 'unverified') { log(`Webhook on the ${stream} stream: there and verified.`); return true; }
    let r, did;
    if (!hook) { did = 'added'; r = await postmark(token, '/webhooks', { Url: url, MessageStream: stream, HttpAuth: auth, Triggers: TRIGGERS }, fetchImpl); }
    else if (!authOk || !on) { did = 'updated'; r = await postmark(token, `/webhooks/${hook.ID}`, { Url: url, HttpAuth: auth, Triggers: { SubscriptionChange: { Enabled: true } } }, fetchImpl, 'PUT'); }
    else { did = 'verified'; r = await postmark(token, `/webhooks/${hook.ID}/verify`, {}, fetchImpl); }
    // Verify answers 200 even when the check fails, so look at Success too.
    if (r.ok && !(r.data && r.data.Success === false)) { log(`Webhook on the ${stream} stream: ${did} (${url}).`); return true; }
    const checkFailed = (r.data && (r.data.ErrorCode === 1364 || r.data.Success === false));
    if (!checkFailed || i >= tries) {
      log(`::error::Couldn't set up the webhook on the ${stream} stream: ${why(r)}${checkFailed ? '. Postmark tried the Worker\'s address and didn\'t get a 200; check the Worker is deployed and has POSTMARK_TOKEN' : ''}.`);
      return false;
    }
    // A Worker that has only just deployed can take a moment to answer.
    log(`Webhook on the ${stream} stream: Postmark's check of ${url} didn't pass yet; trying again.`);
    await sleep(wait);
  }
}

export async function setup({ token, api = 'https://api.ravemonitor.com', fetchImpl = fetch, log = console.log, wait } = {}) {
  const url = api.replace(/\/+$/, '') + HOOK_PATH;
  const stream = await newsletterStream(token, { fetchImpl, log });
  const out = { stream, outbound: await ensureHook(token, 'outbound', url, { fetchImpl, log, wait }) };
  out.newsletter = stream ? await ensureHook(token, NEWSLETTER_STREAM, url, { fetchImpl, log, wait }) : false;
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), i = args.indexOf('--api');
  const token = process.env.POSTMARK_TOKEN;
  if (!token) console.log('No POSTMARK_TOKEN; skipping the Postmark setup.');
  else setup({ token, api: (i >= 0 && args[i + 1]) || process.env.API_URL || 'https://api.ravemonitor.com' })
    .catch(err => console.log(`::error::The Postmark setup failed: ${err.message}`));
}
