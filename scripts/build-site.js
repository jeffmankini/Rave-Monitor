#!/usr/bin/env node
// Assembles dist/: one self-contained index.html (map data, demo engine and app inlined)
// plus the files in site/static, and events.json and streams.json from the pipeline if they exist.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadThemes, themeHead, KIT_SRC } from './themes.js';
import { loadUpdates, updatesHtml } from './updates.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
let html = read('site/index.html');
// Color themes (config/themes.json): every page applies the visitor's pick before it draws.
const themes = loadThemes(JSON.parse(read('config/themes.json')));
const THEME_HEAD = themeHead(themes);
// What's new (config/updates.json): the map page's panel and /updates/.
// While donations are off (config/site.json "donations": false), entries about them are left out.
const donationsOff = JSON.parse(read('config/site.json')).donations === false;
const updates = loadUpdates(JSON.parse(read('config/updates.json')).updates)
  .filter(u => !(donationsOff && /donat|stripe/i.test(u.title + ' ' + u.text)));
// The page also gets the curated record labels (config/labels.json), so a search for a label with
// nothing coming up can point to the archive, and rough time-zone positions (site/tz.json, from
// scripts/make-tz.js) to start the map near a visitor without asking for their location.
const labelNames = JSON.parse(read('config/labels.json')).labels.map(l => l.name);
// The curated promoters and groups (config/promoters.json): what their cards show.
const promoterInfo = JSON.parse(read('config/promoters.json')).promoters.map(({ name, city, url, kind }) => ({ name, city, url, kind }));
const venueInfo = JSON.parse(read('config/venues.json')).venues.map(({ name, match, city, address, lat, lon, url }) => ({ name, match, city, address, lat, lon, url }));
// Artists to find and follow even with nothing listed (config/artists.json).
const artistInfo = JSON.parse(read('config/artists.json')).artists.map(({ name, city, url, ra, youtube, spotify, soundcloud, instagram, facebook }) => ({ name, city, url, ra, youtube, spotify, soundcloud, instagram, facebook }));
const tzTable = read('site/tz.json').trim();
const parts = {
  // The coarse world map and lakes go in the page; the detailed coastline is fetched after it (geo-hi.json).
  __GEO_JSON__: JSON.stringify((({ lo, lakes }) => ({ lo, lakes }))(JSON.parse(read('site/geo.json')))), __DATA_JS__: read('site/demo-data.js'),
  __APP_JS__: `window.RM_LABELS = ${JSON.stringify(labelNames)};\nwindow.RM_PROMOTERS = ${JSON.stringify(promoterInfo)};\nwindow.RM_VENUES = ${JSON.stringify(venueInfo)};\nwindow.RM_ARTISTS = ${JSON.stringify(artistInfo)};\nwindow.RM_TZ = ${tzTable};\n` +
    `window.RM_THEMES = ${JSON.stringify(themes)};\nwindow.RM_UPDATES_LATEST = ${JSON.stringify(updates[0].date)};\n` + KIT_SRC + '\n' + read('site/app.js'),
  // The mini player for the Streams tab and the Donate pop-up, in a script of their own so they work
  // even if the map can't start.
  __EXTRA_JS__: read('site/player.js') + '\n' + read('site/donate.js')
};
// Link previews need absolute URLs; set SITE_URL when deploying somewhere else.
const SITE_URL = (process.env.SITE_URL || 'https://ravemonitor.com').replace(/\/+$/, '');
html = html.split('__SITE_URL__').join(SITE_URL);
const REPO_URL = `https://github.com/${process.env.GITHUB_REPOSITORY || 'jeffmankini/Rave-Monitor'}`;
html = html.split('__REPO_URL__').join(REPO_URL);
// Google Analytics only when a Measurement ID is set (config/site.json or GA_MEASUREMENT_ID).
const site = JSON.parse(read('config/site.json'));
const GA_ID = String(process.env.GA_MEASUREMENT_ID || site.gaMeasurementId || '').trim();
if (GA_ID && !/^G-[A-Z0-9]{4,16}$/.test(GA_ID)) throw new Error(`gaMeasurementId should look like G-XXXXXXXXXX, not "${GA_ID}"`);
// The consent tool's embed (site/consent.html) goes first in the head, between the Consent Mode
// defaults and the Analytics tag, so the visitor's choice applies before anything is counted.
const consentFile = path.join(ROOT, 'site', 'consent.html');
const consent = fs.existsSync(consentFile) ? fs.readFileSync(consentFile, 'utf8').replace(/<!--[\s\S]*?-->/g, '').trim() : '';
const headCore = GA_ID ? read('site/analytics.html').split('__GA_ID__').join(GA_ID).replace('<!-- CONSENT TOOL -->', () => consent).trim() : consent;
// The grain texture (site/grain.html) is part of every page's head too.
const head = headCore + '\n' + read('site/grain.html').replace(/<!--[\s\S]*?-->\s*/, '');
html = html.replace('__HEAD_START__', () => head);
// Every page: the color themes, right after its theme-color tag (which the choice also sets).
const withTheme = (page, name) => {
  if (!page.includes('__THEME_HEAD__')) throw new Error(`${name} has no __THEME_HEAD__`);
  return page.replace('__THEME_HEAD__', () => THEME_HEAD);
};
html = withTheme(html, 'site/index.html');
// Policy pages (config/legal.json), linked from the About panel and from each other.
const legal = JSON.parse(read('config/legal.json'));
const escHtml = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// The footer (every page) has the archive, the policies and the consent tool's Privacy Settings link
// the About panel lists the policies by full name.
const PSL = () => '<a href="#" data-act="privacy-settings">Privacy Settings</a>';
// The contact form (site/contact.html, worker/api) needs its Worker address and a Turnstile site key.
const contactEndpoint = process.env.CONTACT_ENDPOINT || site.contactEndpoint || '';
const turnstileKey = process.env.TURNSTILE_SITE_KEY || site.turnstileSiteKey || '';
const contact = !!(contactEndpoint && turnstileKey);
// What's new is in every footer; on the map page it opens as a panel (data-act), as About does.
const footerRest = ['<a href="/archive/">Archive</a>', '<a href="/scene/">The scene</a>'].concat(contact ? ['<a href="/contact/">Contact</a>'] : [], legal.pages.map(p => `<a href="/${p.slug}/">${escHtml(p.footer || p.short || p.title)}</a>`), consent ? [PSL(true)] : []);
const footerLinks = ['<a href="/updates/">What\'s new</a>'].concat(footerRest).join(' · ');
const mapFooterLinks = ['<a href="#about" data-act="about">About</a>', '<a href="/updates/" data-act="updates">What\'s new</a>'].concat(footerRest).join(' · ');
const legalLinks = legal.pages.map(p => `<a href="/${p.slug}/">${escHtml(p.short || p.title)}</a>`).concat(consent ? [PSL(false)] : []).join(' · ');
html = html.replace('__LEGAL_LINKS__', () => legalLinks).replace('__FOOTER_LINKS__', () => mapFooterLinks)
  .replace('__CONTACT_LINK__', () => contact ? 'the <a href="/contact/" style="color:inherit">contact form</a> or ' : '')
  .replace('__UPDATES__', () => updatesHtml(updates, 'h3'));
// The event drawer links to the contact form for listing fixes and removals, when there is one.
parts.__APP_JS__ = `window.RM_CONTACT = ${contact ? "'/contact/'" : "''"};\n` + parts.__APP_JS__;
// Accounts (site/account.js, with the API Worker in worker/api): on when config/site.json has
// accountsApi, the Worker's /v1 address. ACCOUNTS_API overrides it (an empty one turns accounts off).
const accountsApi = String(process.env.ACCOUNTS_API !== undefined ? process.env.ACCOUNTS_API : (site.accountsApi || '')).trim().replace(/\/+$/, '');
if (accountsApi && !/^(https:\/\/|http:\/\/localhost[:/])[^\s'"<>]+$/.test(accountsApi)) throw new Error(`accountsApi should be an https URL, not "${accountsApi}"`);
// Sign-in uses the contact form's Turnstile widget; ACCOUNTS_TURNSTILE overrides it (empty for local testing).
const accountsTs = process.env.ACCOUNTS_TURNSTILE !== undefined ? process.env.ACCOUNTS_TURNSTILE : turnstileKey;
parts.__APP_JS__ = `window.RM_ACCOUNTS = ${accountsApi ? JSON.stringify({ api: accountsApi, turnstile: accountsTs }) : 'null'};\n` + parts.__APP_JS__;
// Donations (site/donate.js) go through the same Worker; without it, the Donate button stays hidden.
// config/site.json "donations": false hides Donate (and the About panel's line about it).
const donations = !!accountsApi && site.donations !== false;
parts.__EXTRA_JS__ = `window.RM_DONATE = ${donations ? JSON.stringify({ api: accountsApi }) : 'null'};\n` + parts.__EXTRA_JS__;
// Off: the Donate button, pop-up, styles and code aren't in the page at all.
if (!donations) {
  parts.__EXTRA_JS__ = parts.__EXTRA_JS__.replace(read('site/donate.js'), '');
  html = html.replace(/\n\s*<button class="support" id="donate-btn"[^\n]*/, '')
    .replace(/\n<dialog id="donate"[\s\S]*?<\/dialog>\n/, '\n')
    .replace(/\/\* ---------- donations \(site\/donate\.js\)[\s\S]*?(?=\/\* ---------- )/, '');
}
if (!donations) html = html.replace(/ If it's useful to you, you can <button type="button" class="linkish" data-act="donate">donate<\/button>, once or every month, to keep it running\./, () => '');
parts.__ACCOUNT_JS__ = accountsApi ? read('site/account.js') : '';
html = html.replace('__ACCOUNTS_ABOUT__', () => accountsApi ? '    <p>If you make an account, we keep your email address, what you follow and save, your settings and your alerts, to show them to you here and to email the alerts you ask for (sent through Postmark). There\'s no password: each sign-in is a link we email you. You can delete everything from your account\'s settings, and ask us for a copy of it any time.</p>' : '');
for (const [k, v] of Object.entries(parts)) {
  if (v.includes('</script')) throw new Error(`${k} contains a closing script tag`);
  html = html.replace(k, () => v);
}
const dist = path.join(ROOT, 'dist');
fs.mkdirSync(dist, { recursive: true });
fs.writeFileSync(path.join(dist, 'index.html'), html);
fs.writeFileSync(path.join(dist, 'geo-hi.json'), JSON.stringify(JSON.parse(read('site/geo.json')).hi));
const pageTpl = withTheme(read('site/page.html'), 'site/page.html').split('__SITE_URL__').join(SITE_URL).replace('__HEAD_START__', () => head).replace('__LEGAL_LINKS__', () => footerLinks);
const genres = Object.fromEntries([...read('site/demo-data.js').matchAll(/\{ id: '([a-z]+)', name: '([^']+)', bpm: '[^']*', color: '(#[0-9a-f]{6})'/g)].map(m => [m[1], { name: m[2], color: m[3] }]));
if (Object.keys(genres).length < 8) throw new Error('the genre list in site/demo-data.js changed shape');
// The scene page (/scene/): markets, gaps, new venues and a tour planner, electronic music only, from
// the feed, the archive's venue list and the venue facts.
fs.mkdirSync(path.join(dist, 'scene'), { recursive: true });
fs.writeFileSync(path.join(dist, 'scene', 'index.html'), withTheme(read('site/scene.html'), 'site/scene.html').split('__SITE_URL__').join(SITE_URL)
  .replace('__HEAD_START__', () => head).replace('__LEGAL_LINKS__', () => footerLinks).replace('__GENRES__', () => JSON.stringify(genres)));
// The admins' dashboard (/admin/): counts from the accounts API, which only answers the emails in the
// Worker's ADMIN_EMAILS secret. Not linked anywhere or in the sitemap, and the page asks not to be indexed.
if (accountsApi) {
  const cityNames = Object.fromEntries(JSON.parse(read('config/cities.json')).cities.map(c => [c.id, c.name]));
  fs.mkdirSync(path.join(dist, 'admin'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'admin', 'index.html'), withTheme(read('site/admin.html'), 'site/admin.html')
    .split('__ACCOUNTS_API__').join(accountsApi).replace('__CITY_NAMES__', () => JSON.stringify(cityNames).replace(/</g, '\\u003c')).replace('__GENRES__', () => JSON.stringify(genres)));
} else fs.rmSync(path.join(dist, 'admin'), { recursive: true, force: true });
// The archive page; its data (archive/data/) is written by pipeline/archive-export.js after this.
fs.mkdirSync(path.join(dist, 'archive'), { recursive: true });
fs.writeFileSync(path.join(dist, 'archive', 'index.html'), withTheme(read('site/archive.html'), 'site/archive.html').split('__SITE_URL__').join(SITE_URL).split('__REPO_URL__').join(REPO_URL)
  .replace('__HEAD_START__', () => head).replace('__LEGAL_LINKS__', () => footerLinks));
// What's new, as its own page too (linked from every footer).
fs.mkdirSync(path.join(dist, 'updates'), { recursive: true });
fs.writeFileSync(path.join(dist, 'updates', 'index.html'), pageTpl.split('__TITLE__').join('What\'s new').split('__SLUG__').join('updates')
  .replace('__CONTENT__', () => '<p class="upd-intro">New features and fixes on Rave Monitor, newest first.</p>\n' + updatesHtml(updates, 'h2')));
// The contact page: the form posts to the Worker, with Cloudflare Turnstile against spam.
if (contact) {
  if (!/^(https:\/\/|http:\/\/localhost[:/])[^\s'"<>]+$/.test(contactEndpoint)) throw new Error(`contactEndpoint should be an https URL, not "${contactEndpoint}"`);
  if (!/^[0-9A-Za-z_-]{10,64}$/.test(turnstileKey)) throw new Error(`turnstileSiteKey looks wrong: "${turnstileKey}"`);
  fs.mkdirSync(path.join(dist, 'contact'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'contact', 'index.html'), withTheme(read('site/contact.html'), 'site/contact.html').split('__SITE_URL__').join(SITE_URL)
    .replace('__HEAD_START__', () => head).replace('__LEGAL_LINKS__', () => footerLinks)
    .split('__CONTACT_ENDPOINT__').join(contactEndpoint).split('__TURNSTILE_SITE_KEY__').join(turnstileKey));
} else fs.rmSync(path.join(dist, 'contact'), { recursive: true, force: true });
for (const p of legal.pages) {
  if (!/^[a-z0-9-]+$/.test(p.slug)) throw new Error(`policy slug looks wrong: ${p.slug}`);
  const out = pageTpl.split('__TITLE__').join(escHtml(p.title)).split('__SLUG__').join(p.slug).replace('__CONTENT__', () => (p.file ? read(p.file) : p.html));
  fs.mkdirSync(path.join(dist, p.slug), { recursive: true });
  fs.writeFileSync(path.join(dist, p.slug, 'index.html'), out);
}
// A missing address gets the site's own page (Netlify serves 404.html for any path it can't find).
fs.writeFileSync(path.join(dist, '404.html'), pageTpl.split('__TITLE__').join('Page not found').split('__SLUG__').join('404')
  .replace('__CONTENT__', () => '<p>There\'s nothing at this address. <a href="/">Back to the map</a>, or look through <a href="/archive/">the archive</a>.</p>'));
// Netlify headers: fonts and icons rarely change, so browsers keep them for 30 days; pages and data
// stay fresh (Netlify's default). Plus two safe security headers.
fs.writeFileSync(path.join(dist, '_headers'), `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
/fonts/*
  Cache-Control: public, max-age=2592000
/favicon.svg
  Cache-Control: public, max-age=604800
/grain.png
  Cache-Control: public, max-age=2592000
/favicon.ico
  Cache-Control: public, max-age=604800
/apple-touch-icon.png
  Cache-Control: public, max-age=604800
/icon-192.png
  Cache-Control: public, max-age=604800
/icon-512.png
  Cache-Control: public, max-age=604800
/og-image.jpg
  Cache-Control: public, max-age=604800
`);
// The old EULA page now lives in the Terms of Service.
fs.writeFileSync(path.join(dist, '_redirects'), '/eula/ /terms-of-service/ 301\n/eula /terms-of-service/ 301\n');
// Search engines: allow everything and point to the sitemap.
fs.writeFileSync(path.join(dist, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`);
fs.writeFileSync(path.join(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${SITE_URL}/</loc><lastmod>${new Date().toISOString().slice(0, 10)}</lastmod><changefreq>daily</changefreq></url>
  <url><loc>${SITE_URL}/archive/</loc><changefreq>daily</changefreq></url>
  <url><loc>${SITE_URL}/scene/</loc><changefreq>daily</changefreq></url>
  <url><loc>${SITE_URL}/updates/</loc><lastmod>${updates[0].date}</lastmod><changefreq>weekly</changefreq></url>
${contact ? `  <url><loc>${SITE_URL}/contact/</loc><changefreq>yearly</changefreq></url>\n` : ''}${legal.pages.map(p => `  <url><loc>${SITE_URL}/${p.slug}/</loc><changefreq>monthly</changefreq></url>`).join('\n')}
</urlset>
`);
// Static files (favicons, the fonts folder) are copied as they are.
const statics = path.join(ROOT, 'site', 'static');
const copied = fs.existsSync(statics) ? fs.readdirSync(statics).filter(f => !f.startsWith('.')) : [];
for (const f of copied) fs.cpSync(path.join(statics, f), path.join(dist, f), { recursive: true });
const feed = path.join(ROOT, 'public', 'events.json');
if (fs.existsSync(feed)) fs.copyFileSync(feed, path.join(dist, 'events.json'));
else if (fs.existsSync(path.join(dist, 'events.json'))) fs.rmSync(path.join(dist, 'events.json'));
// Livestreams for the Streams tab (pipeline/streams.js); the page reads NTS live on its own too.
// Venue facts for the venue cards and the size filter (pipeline/sources/everystage.js).
const facts = path.join(ROOT, 'public', 'venue-facts.json');
if (fs.existsSync(facts)) fs.copyFileSync(facts, path.join(dist, 'venue-facts.json'));
const streams = path.join(ROOT, 'public', 'streams.json');
if (fs.existsSync(streams)) fs.copyFileSync(streams, path.join(dist, 'streams.json'));
else if (fs.existsSync(path.join(dist, 'streams.json'))) fs.rmSync(path.join(dist, 'streams.json'));
console.log(`dist/index.html ${(html.length / 1024).toFixed(0)} KB${fs.existsSync(feed) ? ', dist/events.json copied' : ', no feed (the page will show demo data)'}${GA_ID ? `, Google Analytics ${GA_ID}` : ''}${consent ? ', consent tool' : ''}, ${legal.pages.length} policy pages${contact ? ', contact page' : ''}${accountsApi ? ', accounts' : ''}`);
