import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { everystage, itemsFrom, venueFacts, parseClock } from '../pipeline/sources/everystage.js';
import { dedupe } from '../pipeline/lib/dedupe.js';

const cities = JSON.parse(fs.readFileSync(new URL('../config/cities.json', import.meta.url), 'utf8')).cities;
const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/everystage-chicago.json', import.meta.url), 'utf8'));
const ctxFor = extra => {
  const ctx = { cities: structuredClone(cities), settings: {}, from: Date.parse('2026-12-23T00:00:00Z'), to: Date.parse('2027-01-24T00:00:00Z'), notElectronic: new Set(), ...extra };
  ctx.cityById = Object.fromEntries(ctx.cities.map(c => [c.id, c]));
  return ctx;
};
// Acts RA billed this run, and the clubs RA lists nights at (Smart Bar, Radius), as run.js passes them.
const known = new Set(['green velvet', 'hitech', 'dj slugo', 'dj heather', 'derrick carter', 'i hate models', 'gorgon city']);
const clubs = [{ lat: 41.9498, lon: -87.6589 }, { lat: 41.8533, lon: -87.6426 }];
function run(extra) {
  const raw = itemsFrom(fx.venues, fx.shows, cities, 40);
  const ctx = ctxFor(extra);
  everystage.prepare(raw, ctx);
  return { raw, ctx, events: raw.filter(i => !i.__venue).map(i => everystage.normalize(i, ctx)).filter(Boolean) };
}

test('Every Stage keeps electronic nights from venue calendars and drops the rest', () => {
  const { events } = run({ electronicActs: known, raVenues: clubs });
  const titles = events.map(e => e.title);
  // Smart Bar: an RA club whose calendar is mostly known DJs, so every music night there counts.
  for (const t of ['Flowers of Romance', 'Queen!', 'Factory', 'Om 30', 'Diamond Formation']) assert.ok(titles.includes(t), t);
  // Radius: known acts and the rest of an RA club's calendar; the festival pass is not a night.
  for (const t of ['Green Velvet: La La Land', 'TEMPO', 'Disco Dom', 'Maceo Plex + Ben UFO']) assert.ok(titles.includes(t), t);
  assert.ok(!titles.includes('Transitions Quantum Pass'));
  // Concord: not an RA club, so only shows with a clear sign (a DJ set or b2b in the billing).
  assert.ok(titles.includes('Boots Nye: Transitions'));
  assert.ok(!titles.includes('Superwrestlers: Distortion') && !titles.includes('Twin Temple: Riot Fest Presents'));
  // Blues, gospel brunch, R&B, tribute and theatre nights, and a kids' daytime rave, stay out.
  for (const t of ['Jimmy Burns', 'Buddy Guy', 'World Famous Gospel Brunch at House of Blues (CHI)', 'COLORS Worldwide: R&B ONLY', 'Wicked: Part One', 'Mr. Dave Baby Rave', 'Neptune\'s Core']) assert.ok(!titles.includes(t), t);
});

test('a venue calendar show has a date but no time: Time TBA, placed at 9pm local, with the venue and its read date', () => {
  const { events } = run({ electronicActs: known, raVenues: clubs });
  const e = events.find(x => x.title === 'Factory');
  assert.equal(e.timeTBA, true);
  assert.equal(e.start, '2027-01-03T03:00:00.000Z'); // 9pm in Chicago
  assert.equal(e.cityId, 'chicago');
  assert.equal(e.venue.name, 'Smart Bar');
  assert.equal(e.status, 'soldout');
  assert.equal(e.readOn, '2026-12-23');
  assert.deepEqual(e.lineup, ['callhimalover', 'Dom Finker', 'MAYYA', 'Schooolman']);
  assert.deepEqual(events.find(x => x.title === 'HiTech').lineup, ['HiTech', 'DJ Slugo', 'Gio Sandz']);
  assert.deepEqual(events.find(x => x.title === 'Green Velvet: La La Land').lineup, ['Green Velvet']);
  assert.deepEqual(e.sources[0], { id: 'everystage', name: 'Venue website', url: 'https://smartbarchicago.com/events/' });
  assert.deepEqual(parseClock('8:30 PM'), [20, 30]);
  assert.deepEqual(parseClock('21:00'), [21, 0]);
  assert.equal(parseClock('2027'), null);
});

test('without RA vouching for a club, only shows with their own sign count', () => {
  const { events } = run({ electronicActs: new Set(), raVenues: [] });
  const titles = events.map(e => e.title);
  assert.ok(titles.includes('Queen!')); // Michael Serafini is in config/artists.json
  assert.ok(!titles.includes('Flowers of Romance'));
});

test('merged with a platform listing, the platform time wins and the Time TBA flag goes', () => {
  const { events } = run({ electronicActs: known, raVenues: clubs });
  const es = events.find(x => x.title === 'Green Velvet: La La Land');
  const ra = { ...structuredClone(es), id: 'ra:1', title: 'LALALAND presented by Green Velvet', start: '2026-12-27T04:00:00.000Z', end: '2026-12-27T10:00:00.000Z', lineup: ['Green Velvet', 'Carl Craig'], sources: [{ id: 'ra', name: 'Resident Advisor', url: 'https://ra.co/events/1' }] };
  delete ra.timeTBA; delete ra.readOn; delete ra.via;
  const { events: out } = dedupe([es, ra]);
  assert.equal(out.length, 1);
  assert.equal(out[0].start, '2026-12-27T04:00:00.000Z');
  assert.equal(out[0].timeTBA, undefined);
  assert.equal(out[0].readOn, '2026-12-23');
  assert.deepEqual(out[0].sources.map(s => s.id), ['ra', 'everystage']);
});

test('venue facts carry capacity, kind and planned openings', () => {
  const facts = venueFacts(itemsFrom(fx.venues, fx.shows, cities, 40));
  const smart = facts.find(v => v.name === 'Smart Bar');
  assert.equal(smart.cap, 400); assert.equal(smart.type, 'club'); assert.equal(smart.cityId, 'chicago');
  const shed = facts.find(v => /Salt Shed/.test(v.name));
  assert.equal(shed.status, 'planned'); assert.equal(shed.opens, '2028');
});
