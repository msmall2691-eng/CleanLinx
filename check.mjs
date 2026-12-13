import { parseFeed, deriveJobs, analyseDay, diffSnapshots, feedHealth, fmtDur, weekdayShort, jobsToIcs } from './turnover-core.js';
import { PROPERTIES, CLEANERS, TODAY, PREV_UIDS, buildIcs } from './demo-data.js';

let fail = 0;
const t = (name, cond, extra='') => { console.log((cond?'  ok  ':'  FAIL'), name, extra); if(!cond) fail++; };

console.log('\n=== 1. Parse round-trip (folding, exclusive DTEND, blocks) ===');
const all = [];
for (const p of PROPERTIES) {
  const ev = parseFeed(buildIcs(p));
  const jobs = deriveJobs(p, ev);
  all.push(...jobs);
  const guests = ev.filter(e=>!e.isBlock).length;
  console.log(`${p.name.padEnd(16)} events=${String(ev.length).padStart(2)} guests=${guests} jobs=${jobs.length}`);
}
const p7 = PROPERTIES.find(x=>x.id==='p7');
const p7ev = parseFeed(buildIcs(p7));
t('unfolds the folded DESCRIPTION', !p7ev[0].description.includes('\n') && p7ev[0].description.includes('HMP71XQ'));
t('no guest name in SUMMARY', p7ev.every(e=>e.summary==='Reserved'));

console.log('\n=== 2. The DTEND off-by-one ===');
const w2 = deriveJobs(p7, p7ev)[0];
console.log(`  Willow 2 feed says DTEND:20261118`);
console.log(`  correct clean date : ${w2.date}  (${weekdayShort(w2.date)})`);
console.log(`  naive "last night" : ${w2.naiveDate}  <-- a day early, cleaner shows up to a guest in bed`);
t('checkout day == DTEND', w2.date === '2026-11-18');
t('naive reading is one day earlier', w2.naiveDate === '2026-11-17');

console.log('\n=== 3. Owner block must NOT fake a same-day panic ===');
const p8 = PROPERTIES.find(x=>x.id==='p8');
const w3jobs = deriveJobs(p8, parseFeed(buildIcs(p8)));
const j19 = w3jobs.find(j=>j.date==='2026-11-19');
console.log(`  Willow 3: guest out 11-19, owner block 11-19..11-23, next guest 11-23`);
console.log(`  kind=${j19.kind} slack=${j19.slackDays}d blockedAfter=${j19.blockedAfter} window=${j19.windowStart}-${j19.windowEnd}`);
t('not treated as same-day turn', j19.kind === 'flex');
t('slack measured to next GUEST', j19.slackDays === 4);
t('block is flagged', j19.blockedAfter === true);

console.log('\n=== 4. Same-day turn detection ===');
const sd = all.filter(j=>j.kind==='sameday');
console.log(`  ${sd.length} same-day turns found:`);
for (const j of sd) console.log(`    ${j.date} ${weekdayShort(j.date)}  ${j.property.padEnd(16)} ${j.windowStart}-${j.windowEnd}  ${fmtDur(j.minutes)}  [${j.cleanerId}]`);
t('finds the expected same-day turns', sd.length === 11, `(got ${sd.length})`);

console.log('\n=== 5. Cleaner capacity across ALL hosts ===');
const dates = [...new Set(all.map(j=>j.date))].sort();
for (const c of CLEANERS) {
  for (const d of dates) {
    const mine = all.filter(j=>j.cleanerId===c.id && j.date===d);
    if (!mine.length) continue;
    const a = analyseDay(c, mine);
    if (!a.problems.length) continue;
    console.log(`\n  ${c.name} — ${d} (${weekdayShort(d)})  ${mine.length} jobs, ${fmtDur(a.totalNeed)} incl. travel`);
    for (const j of mine) console.log(`      ${j.kind.padEnd(8)} ${j.property.padEnd(16)} ${j.hostName.padEnd(18)} ${fmtDur(j.minutes)}`);
    for (const pr of a.problems) console.log(`      [${pr.severity.toUpperCase()}] ${pr.text}`);
  }
}
const rosa21 = all.filter(j=>j.cleanerId==='rosa' && j.date==='2026-11-21');
const an = analyseDay(CLEANERS[0], rosa21);
t('Nov 21 pile-up detected', rosa21.length===4 && an.problems.some(p=>p.code==='window-overflow'));
t('cross-host collision flagged', an.problems.some(p=>p.code==='cross-host'));

console.log('\n=== 6. Cancellation via UID diff ===');
const liveUids = PROPERTIES.flatMap(p=>parseFeed(buildIcs(p)).map(e=>e.uid));
const d = diffSnapshots(PREV_UIDS, liveUids.map(u=>({uid:u})));
console.log(`  cancelled: ${d.cancelled.join(', ') || '(none)'}`);
t('spots the vanished booking', d.cancelled.length===1 && d.cancelled[0]==='p2-ghost@airbnb.com');

console.log('\n=== 7. Feed health ===');
for (const p of PROPERTIES) {
  const h = feedHealth(p, '2026-11-14T09:00:00Z');
  if (h.level !== 'ok') console.log(`  [${h.level.toUpperCase()}] ${p.name}: ${h.text}`);
}
t('dead feed caught', feedHealth(p8,'2026-11-14T09:00:00Z').level==='critical');

console.log('\n=== 8. Emit one cleaner iCal ===');
const ics = jobsToIcs('Rosa M.', all.filter(j=>j.cleanerId==='rosa'));
t('valid-ish VCALENDAR', ics.startsWith('BEGIN:VCALENDAR') && ics.trimEnd().endsWith('END:VCALENDAR'));
t('one VEVENT per job', (ics.match(/BEGIN:VEVENT/g)||[]).length === all.filter(j=>j.cleanerId==='rosa').length);
console.log(ics.split('\r\n').slice(0,18).join('\n'));

console.log(`\n${fail===0 ? 'ALL CHECKS PASSED' : fail+' CHECK(S) FAILED'}\n`);
process.exit(fail?1:0);
