/* One-command local demo: fake Airbnb feeds + the real server + the real UI.
     node server/demo.mjs      then open http://localhost:8787
   Nothing here touches a real account. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const pad = n => String(n).padStart(2, '0');
const T = Date.now();
const d = n => { const x = new Date(T + n * 864e5);
  return x.getUTCFullYear() + pad(x.getUTCMonth() + 1) + pad(x.getUTCDate()) };
const ev = (a, b, uid, sum = 'Reserved') =>
  ['BEGIN:VEVENT', `DTSTART;VALUE=DATE:${a}`, `DTEND;VALUE=DATE:${b}`, `UID:${uid}`, `SUMMARY:${sum}`, 'END:VEVENT'].join('\r\n');
const cal = (...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Airbnb//Hosting Calendar//EN', 'CALSCALE:GREGORIAN', ...e, 'END:VCALENDAR'].join('\r\n');

// back-to-backs, an owner block, and a quiet door
const FEEDS = {
  'seaside.ics': cal(ev(d(-3), d(4), 's-1'), ev(d(4), d(9), 's-2'), ev(d(12), d(17), 's-3')),
  'pier.ics':    cal(ev(d(-1), d(4), 'p-1'), ev(d(4), d(7), 'p-2'), ev(d(7), d(12), 'p-3')),
  'willow.ics':  cal(ev(d(1), d(4), 'w-1'), ev(d(4), d(8), 'w-2', 'Airbnb (Not available)'), ev(d(8), d(13), 'w-3')),
  'dune.ics':    cal(ev(d(2), d(6), 'u-1'), ev(d(9), d(14), 'u-2')),
};

const feeds = createServer((req, res) => {
  const name = req.url.split('?')[0].replace(/^\//, '');
  if (FEEDS[name]) { res.writeHead(200, { 'Content-Type': 'text/calendar' }); return res.end(FEEDS[name]) }
  res.writeHead(404); res.end('no such feed');
}).listen(8899, () => console.log('fake Airbnb feeds on :8899'));

const door = (id, name, who, cleaner, minutes, checkout, checkin) =>
  ({ id, name, ical: `http://localhost:8899/${id}.ics`, who, cleaner, minutes, checkout, checkin });
writeFileSync(join(HERE, 'config.demo.json'), JSON.stringify({
  timezone: 'America/New_York', pollMinutes: 30,
  doors: [
    door('seaside', 'Seaside Flat A', 'Dana R.', 'Rosa M.', 120, '11:00', '15:00'),
    door('pier', 'Pier House', 'Marcus T.', 'Rosa M.', 150, '10:00', '16:00'),
    door('willow', 'Willow 2', 'Willow Lane LLC', 'Dmitri V.', 120, '11:00', '15:00'),
    door('dune', 'Dune Cottage', 'Dana R.', 'Jen K.', 180, '11:00', '15:00'),
  ],
  cleaners: [
    { name: 'Rosa M.',   token: 'demo-rosa' },
    { name: 'Dmitri V.', token: 'demo-dmitri' },
    { name: 'Jen K.',    token: 'demo-jen' },
  ],
  webhook: { secret: 'demo-hook-secret', hmacSecret: '' },
  connecteam: { schedulerId: 4242, apiKey: '', timezone: 'America/New_York', horizonDays: 30,
    userIdByDoor: { seaside: [111], pier: [111] } },
}, null, 2));

const srv = spawn('node', [join(HERE, 'server.js'), '--port', '8787',
  '--config', join(HERE, 'config.demo.json'), '--store', join(HERE, 'store.demo.json')],
  { stdio: 'inherit' });

console.log('\n  dispatcher   http://localhost:8787');
console.log('  Rosa\'s phone http://localhost:8787/c/demo-rosa');
console.log('  webhook      POST http://localhost:8787/hooks/linen/demo-hook-secret\n');
const bye = () => { srv.kill(); feeds.close(); process.exit(0) };
process.on('SIGINT', bye); process.on('SIGTERM', bye);
