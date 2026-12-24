import { test } from 'node:test';
import assert from 'node:assert/strict';
import { icsFile } from '../worker/api/src/calendar.js';

test('a Time TBA show goes in the calendar feed as an all-day entry on its local date', () => {
  const start = Date.parse('2027-01-03T03:00:00Z'); // 9pm Jan 2 in Chicago
  const ics = icsFile([{ id: 'everystage:x', title: 'Factory', start, end: start + 6 * 36e5, tba: true, tz: 'America/Chicago', where: 'Smart Bar, Chicago' }], { now: start });
  assert.match(ics, /DTSTART;VALUE=DATE:20270102/);
  assert.match(ics, /DTEND;VALUE=DATE:20270103/);
  const timed = icsFile([{ id: 'ra:1', title: 'Night', start, end: start + 36e5 }], { now: start });
  assert.match(timed, /DTSTART:20270103T030000Z/);
});
