/* End-to-end checks for the simpler host and cleaner workflows:
   1. a property keeps its address and "getting in" notes, and the cleaner's
      page gets them;
   2. the cleaner's calendar feed works and leaves the door notes out;
   3. the host can see whether a cleaner has opened their link;
   4. the host gets one "clean done" email the first time a clean is marked
      done, not again when the cleaner edits it. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatHostDoneEmail, formatLateCleanEmail } from './notify.js';

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };

console.log('\n=== 1. Host email formatting ===');
const done = formatHostDoneEmail({ doorName: 'Harbour Studio', cleanerName: 'Rosa M.', date: '2026-12-20',
  checklist: [{ label: 'Beds', done: true }, { label: 'Bins', done: false }], note: 'Low on soap', photoDataUrl: 'data:image/png;base64,AA' },
  { workspaceName: 'Coastal Stays', appUrl: 'https://t.example.com/app' });
t('done subject names cleaner and property', /Rosa M\. finished Harbour Studio/.test(done.subject), done.subject);
t('done email counts the checklist', /1 of 2/.test(done.text));
t('done email carries the note and links the app', done.text.includes('Low on soap') && done.text.includes('https://t.example.com/app'));
const late = formatLateCleanEmail({ door: 'Harbour Studio', who: 'Rosa M.', date: '2026-12-20', from: '11:00', to: '15:00', kind: 'sameday' },
  { workspaceName: 'Coastal Stays', appUrl: 'https://t.example.com/app' });
t('late subject names the property and check-in', /Harbour Studio isn't marked done yet/.test(late.subject) && /3 PM/.test(late.subject), late.subject);

console.log('\n=== 2. Server ===');
const HERE = new URL('.', import.meta.url).pathname;
const DATA = mkdtempSync(join(tmpdir(), 'tb-simplify-'));
const PW = 'simplify-pw-512';
const PORT = 8797;
const B = `http://localhost:${PORT}`;
const pad = n => String(n).padStart(2, '0');
// Dates in the server's time zone (TZ below), so "today" matches whatever the clock says here.
const ymd = x => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(x).replace(/-/g, '');
const d = n => ymd(new Date(Date.now() + n * 864e5));
const ev = (a, b, u) => `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${a}\r\nDTEND;VALUE=DATE:${b}\r\nUID:${u}\r\nSUMMARY:Reserved\r\nEND:VEVENT`;
const cal = (...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...e, 'END:VCALENDAR'].join('\r\n');
const feed = cal(ev(d(-2), d(0), 's-0'), ev(d(0), d(3), 's-1'), ev(d(5), d(8), 's-2'));
const feeds = createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/calendar' }); r.end(feed); }).listen(8897);

const srv = spawn('node', [HERE + 'server.js'], {
  stdio: 'ignore',
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: PW, SESSION_SECRET: 'simplify-secret',
    TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '', TZ: 'America/New_York' },
});
for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
const get = (p, h = {}) => fetch(B + p, { headers: h });
const post = (p, body, h = {}) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body || {}) });

try {
  const lr = await post('/api/login', { password: PW });
  const H = { Cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };
  await post('/api/setup/notifications', { replyTo: 'host@example.com' }, H);
  await post('/api/setup/cleaner', { name: 'Rosa M.', email: 'rosa@example.com', channels: ['email'] }, H);
  const ACCESS = 'Lockbox 4417 on the railing';
  const pr = await (await post('/api/setup/property', { name: 'Harbour Studio', ical: 'http://localhost:8897/a.ics',
    cleaner: 'Rosa M.', who: 'Rosa M.', minutes: 120, address: '  12 Harbour St,\r\n Unit 3 ', access: ACCESS }, H)).json();
  t('property saves', pr.ok !== false && !pr.error, JSON.stringify(pr).slice(0, 120));

  let setup = await (await get('/api/setup', H)).json();
  const door = setup.properties.find(p => p.name === 'Harbour Studio');
  t('address is kept on one line', door && door.address === '12 Harbour St, Unit 3', JSON.stringify(door?.address));
  t('getting-in notes are kept', door && door.access === ACCESS);

  // Editing the property (same id) without the fields keeps them.
  await post('/api/setup/property', { id: door.id, name: 'Harbour Studio', ical: 'http://localhost:8897/a.ics', cleaner: 'Rosa M.', minutes: 90 }, H);
  setup = await (await get('/api/setup', H)).json();
  const door2 = setup.properties.find(p => p.id === door.id);
  t('editing keeps address and notes', door2.address === door.address && door2.access === ACCESS && door2.minutes === 90);
  // Editing from the app may leave the calendar link empty to keep the saved one.
  const keep = await (await post('/api/setup/property', { id: door.id, name: 'Harbour Studio', ical: '', cleaner: 'Rosa M.', minutes: 90 }, H)).json();
  setup = await (await get('/api/setup', H)).json();
  const door3 = setup.properties.find(p => p.id === door.id);
  t('an empty calendar link keeps the saved one', keep.ok && door3.ical === 'http://localhost:8897/a.ics', JSON.stringify(keep).slice(0, 120));
  await post('/api/setup/property', { id: door.id, name: 'Harbour Studio', ical: '', cleaner: 'Rosa M.', minutes: 90, externalId: 'HS-1' }, H);
  await post('/api/setup/property', { id: door.id, name: 'Harbour Studio', ical: '', cleaner: 'Rosa M.', minutes: 90, address: door.address, access: ACCESS }, H);
  setup = await (await get('/api/setup', H)).json();
  t('editing without an external id keeps the saved one', setup.properties.find(p => p.id === door.id)?.externalId === 'HS-1');
  const newProp = await post('/api/setup/property', { name: 'No Link Cottage', ical: '' }, H);
  t('a new property still needs a calendar link', !newProp.ok);

  let rosa = setup.cleaners.find(c => c.name === 'Rosa M.');
  t('a new cleaner has not opened their link', rosa && rosa.firstSeenAt === null);

  const cp = await (await get('/api/c/' + rosa.token)).json();
  const job = (cp.jobs || []).find(j => j.doorId === door.id);
  t('cleaner page lists the clean', !!job, (cp.jobs || []).length + ' jobs');
  t('cleaner page gets the address', job && job.address === door.address);
  t('cleaner page gets the getting-in notes', job && job.access === ACCESS);
  t('cleaner page gets a calendar link', cp.calendarPath === `/c/${rosa.token}.ics`);

  setup = await (await get('/api/setup', H)).json();
  rosa = setup.cleaners.find(c => c.name === 'Rosa M.');
  t('opening the link is recorded', !!rosa.firstSeenAt);
  const st = await (await get('/api/state', H)).json();
  t('state shows when the link was opened', !!st.cleaners.find(c => c.name === 'Rosa M.')?.lastSeenAt);

  const icsRes = await get(cp.calendarPath);
  const ics = await icsRes.text();
  t('calendar feed is a calendar', icsRes.status === 200 && /text\/calendar/.test(icsRes.headers.get('content-type') || '') && ics.includes('BEGIN:VEVENT'));
  t('calendar feed has the address', ics.includes('LOCATION:12 Harbour St\\,'));
  t('calendar feed leaves the door notes out', !ics.includes('4417'));
  t('unknown calendar link is refused', (await get('/c/nope.ics')).status === 404);

  // A cleaner can say a clean has started; the host sees it until it's done.
  t('a clean is not started at first', job.startedAt === null);
  const later = (cp.jobs || []).find(j => j.doorId === door.id && j.date > cp.today);
  if (later) t('a later clean cannot be started yet',
    (await post(`/api/c/${rosa.token}/start`, { jobId: later.id, doorId: door.id })).status === 400);
  t('a made-up clean cannot be started',
    (await post(`/api/c/${rosa.token}/start`, { jobId: 'nope', doorId: door.id })).status === 403);
  const s1 = await (await post(`/api/c/${rosa.token}/start`, { jobId: job.id, doorId: door.id })).json();
  t('starting a clean is saved', s1.ok && s1.start && s1.start.cleanerName === 'Rosa M.' && !!s1.start.startedAt, JSON.stringify(s1).slice(0, 140));
  const s2 = await (await post(`/api/c/${rosa.token}/start`, { jobId: job.id, doorId: door.id })).json();
  t('starting again keeps the first time', s2.start && s2.start.startedAt === s1.start.startedAt);
  const cp2 = await (await get('/api/c/' + rosa.token)).json();
  t('cleaner page shows it started', cp2.jobs.find(j => j.id === job.id)?.startedAt === s1.start.startedAt);
  const stS = await (await get('/api/state', H)).json();
  t('host state shows it started', stS.starts && stS.starts[job.id]?.cleanerName === 'Rosa M.');
  await post(`/api/c/${rosa.token}/start`, { jobId: job.id, doorId: door.id, started: false });
  t('a start can be taken back', !(await (await get('/api/state', H)).json()).starts[job.id]);
  await post(`/api/c/${rosa.token}/start`, { jobId: job.id, doorId: door.id });

  // First completion tells the host once; an edit does not.
  const logNow = async () => (await (await get('/api/notifications/log', H)).json()).deliveries || [];
  const before = (await logNow()).filter(x => x.trigger === 'host-done').length;
  const body = { jobId: job.id, doorId: door.id, date: job.date, completed: true,
    checklist: job.checklist.map(label => ({ label, done: true })), note: 'All good' };
  const c1 = await (await post(`/api/c/${rosa.token}/complete`, body)).json();
  const after1 = (await logNow()).filter(x => x.trigger === 'host-done');
  t('marking done tells the host', c1.ok && after1.length === before + 1, JSON.stringify(after1[0] || {}).slice(0, 140));
  t('the note goes to the host email address', after1[0] && after1[0].to === 'host@example.com');
  await post(`/api/c/${rosa.token}/complete`, { ...body, note: 'All good, edited' });
  t('an edit does not tell the host again', (await logNow()).filter(x => x.trigger === 'host-done').length === before + 1);

  // Turning the done note off stops it.
  await post(`/api/c/${rosa.token}/complete`, { jobId: job.id, doorId: door.id, completed: false });
  const ns = await (await post('/api/setup/notifications', { hostDone: false }, H)).json();
  t('done note can be switched off', ns.notifications && ns.notifications.hostDone === false);
  await post(`/api/c/${rosa.token}/complete`, body);
  t('no done note when it is off', (await logNow()).filter(x => x.trigger === 'host-done').length === before + 1);

  // One clean can go to another saved cleaner; the rest stay with the usual one.
  await post('/api/setup/cleaner', { name: 'Jen K.', email: 'jen@example.com', channels: ['email'] }, H);
  const setupJ = await (await get('/api/setup', H)).json();
  const jen = setupJ.cleaners.find(c => c.name === 'Jen K.');
  const st0 = await (await get('/api/state', H)).json();
  const future = st0.jobs.filter(j => j.doorId === door.id && j.date > cp.today);
  const pick = future[0];
  t('there is a later clean to reassign', !!pick, st0.jobs.length + ' jobs');
  const bad = await post('/api/setup/turnover/assign', { jobId: pick.id, who: 'Nobody Here' }, H);
  t('an unknown cleaner is refused', bad.status === 400);
  t('an unknown clean is refused', (await post('/api/setup/turnover/assign', { jobId: 'nope', who: 'Jen K.' }, H)).status === 404);
  const a1 = await (await post('/api/setup/turnover/assign', { jobId: pick.id, who: 'jen k' }, H)).json();
  t('a clean can be given to another cleaner', a1.ok && a1.who === 'Jen K.' && a1.assignments[pick.id] === 'Jen K.', JSON.stringify(a1));
  const st1 = await (await get('/api/state', H)).json();
  t('that clean shows the new cleaner', st1.jobs.find(j => j.id === pick.id)?.who === 'Jen K.');
  t('the other cleans keep the usual cleaner', st1.jobs.filter(j => j.doorId === door.id && j.id !== pick.id).every(j => j.who === 'Rosa M.'));
  const jenPage = await (await get('/api/c/' + jen.token)).json();
  t("it is on the new cleaner's page", jenPage.jobs.some(j => j.id === pick.id) && jenPage.doors.some(d => d.id === door.id));
  const rosaPage = await (await get('/api/c/' + rosa.token)).json();
  t("it left the usual cleaner's page", !rosaPage.jobs.some(j => j.id === pick.id));
  t('the new cleaner may update linen there', (await post(`/api/c/${jen.token}/linen`, { doorId: door.id, status: 'onsite' })).status === 200);
  const a2 = await (await post('/api/setup/turnover/assign', { jobId: pick.id, who: 'Rosa M.' }, H)).json();
  t('picking the usual cleaner again clears the pick', a2.ok && !(pick.id in a2.assignments));
  await post('/api/setup/turnover/assign', { jobId: pick.id, who: '' }, H);
  const st2 = await (await get('/api/state', H)).json();
  t('a clean can be left with no cleaner', st2.jobs.find(j => j.id === pick.id)?.who === '');
  await post('/api/setup/turnover/assign', { jobId: pick.id, who: 'Jen K.' }, H);
  await post('/api/setup/cleaner/delete', { name: 'Jen K.' }, H);
  const st3 = await (await get('/api/state', H)).json();
  t('removing a cleaner hands their picked cleans back', st3.jobs.find(j => j.id === pick.id)?.who === 'Rosa M.');

} finally {
  srv.kill(); feeds.close();
}
console.log(fail ? `\n${fail} FAILED` : '\nALL SIMPLIFY CHECKS PASSED');
process.exit(fail ? 1 : 0);
