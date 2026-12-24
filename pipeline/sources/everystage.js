// Every Stage in America (everystageinamerica.com): a map of US music venues whose show listings are
// read from each venue's own website every day. It publishes them as two static files, venues.json and
// shows.json, so one daily pull of both covers every US city here. Venue calendars give dates but
// rarely times: a show without one is marked timeTBA (the site says "Time TBA") and placed at 9pm
// local so it sorts into the right night.
//
// The calendars hold every kind of show (blues, theatre, stadium tours), with no genre tags, so a show
// counts as electronic music only on a clear sign: an act already billed on electronic listings this
// run (RA, DICE, Ticketmaster's Dance/Electronic…) or listed in config/electronic-acts.json or
// config/artists.json; a title naming an electronic style or a DJ set; or a club that RA lists nights
// at whose calendar is mostly such shows already (Smart Bar), where its other music nights count too.
import fs from 'node:fs';
import { fetchJson, km, norm, localToUtc } from '../lib/util.js';
import { makeEvent, genresFrom, notElectronic, titleNamesStyle, titleNamesOtherGenre, electronicScore } from '../lib/normalize.js';
import { actKey, listedActs } from './api-sources.js';

export const ES_BASE = 'https://www.everystageinamerica.com';
const UA = { headers: { 'user-agent': 'RaveMonitor/1.0 (+https://ravemonitor.com; daily read of the public venue and show files)' } };

// Venue row fields in venues.json (as the site's own parse() reads them).
const V = { key: 0, city: 1, state: 2, la: 3, lo: 4, cap: 5, type: 7, year: 9, group: 10, owner: 11, op: 12, pr: 13, stat: 14, opens: 15, url: 21, vla: 24, vlo: 25, wp: 26, addr: 27, x: 29 };
// Show kinds: m music, u unknown; the rest (c comedy, t theater, d dance, f family, i film, k talk, o other) aren't nights out.
const MUSIC_KINDS = new Set(['m', 'u', '']);
const TAGS = { s: 'soldout', p: 'postponed' };

/** The venues within radiusKm of each US city, with their facts and their listed shows. */
export function pickVenues(venues, shows, cities, radiusKm = 40) {
  const us = cities.filter(c => c.country === 'US' && Number.isFinite(c.lat));
  const showsByKey = new Map((shows && shows.v || []).map(r => [r[0], r]));
  const out = [];
  for (const a of venues || []) {
    if (!Array.isArray(a)) continue;
    const lat = a[V.vla] || a[V.la], lon = a[V.vlo] || a[V.lo];
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    let best = null, bd = Infinity;
    for (const c of us) { const d = km(lat, lon, c.lat, c.lon); if (d < bd) { bd = d; best = c; } }
    if (!best || bd > radiusKm) continue;
    const x = a[V.x] && typeof a[V.x] === 'object' ? a[V.x] : {};
    const key = a[V.key] + '|' + a[V.city] + '|' + a[V.state];
    const row = showsByKey.get(key);
    out.push({
      __venue: true, key, cityId: best.id, name: x.pn || a[V.key], city: a[V.city], state: a[V.state],
      lat: +(+lat).toFixed(5), lon: +(+lon).toFixed(5), exact: !!a[V.vla], cap: +a[V.cap] || 0, type: a[V.type] || '',
      year: +a[V.year] || null, operator: a[V.op] || a[V.owner] || '', status: a[V.stat] || '', opens: a[V.opens] || '',
      url: /^https?:\/\//.test(a[V.url] || '') ? a[V.url] : '', address: a[V.addr] || '', wikipedia: a[V.wp] || '',
      cal: row && /^https?:\/\/\S+$/.test(row[1] || '') ? row[1] : '', readOn: row ? row[2] || shows.asof : '',
      shows: row ? (row[3] || []) : []
    });
  }
  return out;
}

/** Raw items for the feed: one per listed show, each carrying its venue; plus one per venue (facts). */
export function itemsFrom(venues, shows, cities, radiusKm) {
  const items = [];
  const sp = (shows && shows.sp) || {};
  for (const v of pickVenues(venues, shows, cities, radiusKm)) {
    const { shows: list, ...venue } = v;
    items.push(venue);
    for (const s of list) {
      if (!Array.isArray(s) || !/^\d{4}-\d\d-\d\d/.test(s[0] || '')) continue;
      const head = String(s[1] || ''), support = String(s[2] || '');
      const spotify = {};
      for (const n of [head.split(': ')[0], ...support.split(/\s*,\s*/)]) { const id = sp[spKey(n)]; if (/^[A-Za-z0-9]{22}$/.test(id || '')) spotify[n] = id; }
      items.push({ venue: venue.key, cityId: venue.cityId, date: s[0], title: head, support, kind: s[3] || 'm', tag: s[4] || '', details: s[5] && typeof s[5] === 'object' ? s[5] : undefined, spotify: Object.keys(spotify).length ? spotify : undefined });
    }
  }
  return items;
}
// Every Stage's own key for its Spotify table.
const spKey = s => String(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[&+]/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

// '9 PM', '9:30pm', '21:00', '8:00 PM doors' -> [h, m]
export function parseClock(s) {
  const m = String(s || '').match(/(\d{1,2})(?::(\d\d))?\s*(a\.?m\.?|p\.?m\.?)?/i);
  if (!m) return null;
  let h = +m[1]; const min = +(m[2] || 0), ap = (m[3] || '').toLowerCase();
  if (ap.startsWith('p') && h < 12) h += 12;
  if (ap.startsWith('a') && h === 12) h = 0;
  if (!ap && !m[2]) return null; // a bare number isn't a time
  return h < 24 && min < 60 ? [h, min] : null;
}

// Not nights out, whatever kind the calendar gives them: passes and add-ons, brunches, kids' raves.
const NOT_A_NIGHT = /\b(pass(es)?|parking|vip upgrade|add-?on|brunch|baby rave|kids?|family|toddler|trivia|bingo|karaoke|open mic|comedy)\b/;
// A DJ set or a rave named outright in the title or the billing.
const DJ_WORDS = /\b(dj set|house set|techno set|b2b|all night long|open to close|extended set|rave|ravers?|warehouse)\b/;
const actNames = (title, support) => [String(title).split(': ')[0], ...String(title).split(/\s+(?:\+|&|x|b2b|vs\.?)\s+/i), ...String(support).split(/\s*,\s*/)].map(n => n.trim()).filter(Boolean);
const actHit = (names, known) => names.some(n => {
  const parts = [n, ...n.split(/\s*(?:&|\+|\/|\bx\b|\bb2b\b|\band\b)\s*/i)];
  return parts.some(p => { const k = actKey(p); return k.length > 2 && known.has(k); });
});

/** Whether one show looks electronic on its own: a known act, an electronic style or a DJ set named. */
export function showSignal(it, known) {
  const t = norm(it.title + ' | ' + it.support);
  if (titleNamesStyle(it.title) || DJ_WORDS.test(t) || electronicScore(it.title) >= 1) return 'title';
  if (actHit(actNames(it.title, it.support), known)) return 'act';
  return '';
}

// The billing: the support acts, and the headline's performer unless it's the party's name (a
// headline with support acts, not itself a known act: 'Queen!' with Michael Serafini).
function lineupOf(it, acts) {
  const support = String(it.support || '').split(/\s*,\s*/).map(n => n.trim()).filter(Boolean);
  const head = String(it.title).split(': ')[0].trim();
  const headIsAct = !support.length || actHit([head], acts) || /:\s/.test(it.title);
  return [...new Set([...(headIsAct ? [head] : []), ...support])];
}

let ARTISTS = null;
const curatedArtists = () => ARTISTS || (ARTISTS = new Set(JSON.parse(fs.readFileSync(new URL('../../config/artists.json', import.meta.url), 'utf8')).artists.map(a => actKey(a.name))));

/**
 * Decide which shows are electronic. clubs: [{ lat, lon }] of venues RA lists nights at this run.
 * Returns a Map of item -> reason ('title', 'act' or 'club').
 */
export const knownActs = known => new Set([...known, ...listedActs(), ...curatedArtists()]);
export function decide(items, { known = new Set(), clubs = [], from = -Infinity, to = Infinity } = {}) {
  const acts = knownActs(known);
  const venues = new Map(items.filter(i => i.__venue).map(v => [v.key, v]));
  const music = items.filter(i => !i.__venue && MUSIC_KINDS.has(i.kind || '') && !NOT_A_NIGHT.test(norm(i.title + ' ' + i.support)));
  const signal = new Map(music.map(i => [i, showSignal(i, acts)]));
  // A club: RA lists nights there this run, and at least half of its upcoming music shows (three or
  // more) already look electronic on their own.
  const isClub = new Map();
  for (const v of venues.values()) {
    const ra = clubs.some(c => km(c.lat, c.lon, v.lat, v.lon) <= 0.15);
    if (!ra) continue;
    const mine = music.filter(i => i.venue === v.key && Date.parse(i.date) >= from - 86400e3 && Date.parse(i.date) <= to);
    const hits = mine.filter(i => signal.get(i)).length;
    isClub.set(v.key, mine.length >= 3 && hits * 2 >= mine.length);
  }
  const out = new Map();
  for (const i of music) {
    const s = signal.get(i);
    if (titleNamesOtherGenre(i.title) && !titleNamesStyle(i.title)) continue;
    if (s) out.set(i, s);
    else if (isClub.get(i.venue)) out.set(i, 'club');
  }
  return out;
}

export const everystage = {
  id: 'everystage', label: 'Every Stage in America', needs: [],
  async collect(ctx) {
    const [venues, shows] = await Promise.all([
      fetchJson(`${ES_BASE}/venues.json`, UA, { label: 'Every Stage venues' }),
      fetchJson(`${ES_BASE}/shows.json`, UA, { label: 'Every Stage shows' })
    ]);
    if (!Array.isArray(venues) || !shows || !Array.isArray(shows.v)) throw new Error('Every Stage files changed shape');
    return itemsFrom(venues, shows, ctx.cities, ctx.settings.radiusKm || 40);
  },
  // Called once with every raw item before normalize, so a show can be judged by its venue's calendar.
  prepare(raw, ctx) {
    ctx.esVenues = new Map(raw.filter(i => i.__venue).map(v => [v.key, v]));
    ctx.esActs = knownActs(ctx.electronicActs || new Set());
    ctx.esPicked = decide(raw, { known: ctx.electronicActs, clubs: ctx.raVenues || [], from: ctx.from, to: ctx.to });
  },
  normalize(it, ctx) {
    if (it.__venue) return undefined; // venue facts, not a listing (see venueFacts)
    const v = ctx.esVenues && ctx.esVenues.get(it.venue);
    const id = `${it.venue}|${it.date}|${norm(it.title)}`;
    if (!v || !ctx.esPicked || !ctx.esPicked.has(it)) return notElectronic(ctx, 'everystage', id);
    const city = ctx.cityById[v.cityId], tz = (city && city.tz) || 'America/Chicago';
    const d = it.details || {};
    const clock = parseClock(d.st) || parseClock(d.dr);
    const startMs = localToUtc(`${it.date.slice(0, 10)}T${String(clock ? clock[0] : 21).padStart(2, '0')}:${String(clock ? clock[1] : 0).padStart(2, '0')}:00`, tz);
    const price = /^\$?\d/.test(String(d.pf || d.pt || '')) ? { min: parseFloat(String(d.pf || d.pt).replace(/[^0-9.]/g, '')), max: parseFloat(String(d.pt || d.pf).replace(/[^0-9.]/g, '')), currency: 'USD' } : it.tag === 'f' ? { min: 0, max: 0, currency: 'USD', free: true } : null;
    const e = makeEvent(ctx, {
      source: 'everystage', sourceName: 'Venue website', id, title: it.title, url: /^https?:\/\//.test(d.u || '') ? d.u : (v.cal || v.url),
      startMs, tz, venueName: v.name, address: [v.address, v.city].filter(Boolean).join(', '),
      lat: v.lat, lon: v.lon, cityName: v.city, country: 'US', cityHint: v.cityId,
      lineup: lineupOf(it, ctx.esActs),
      genres: genresFrom(it.title, it.support).length ? genresFrom(it.title, it.support) : ['electronic'], tags: [], price, status: TAGS[it.tag] || 'unknown', isConcert: (v.cap || 0) >= 1500
    });
    if (!e) return notElectronic(ctx, 'everystage', id);
    if (!clock) e.timeTBA = true;
    e.readOn = v.readOn || undefined;
    e.via = 'Every Stage in America';
    if (it.spotify) e.spotify = it.spotify;
    return e;
  }
};

/** The venue facts the site shows on venue cards (capacity, kind, opened, run by), for every US city here. */
export function venueFacts(raw) {
  return raw.filter(i => i.__venue).map(v => ({
    name: v.name, cityId: v.cityId, lat: v.lat, lon: v.lon, cap: v.cap || undefined, type: v.type || undefined,
    year: v.year || undefined, operator: v.operator || undefined, url: v.url || undefined, address: v.address || undefined,
    status: v.status && v.status !== 'open' ? v.status : undefined, opens: v.status !== 'open' ? v.opens || undefined : undefined,
    cal: v.cal || undefined, readOn: v.readOn || undefined
  }));
}
