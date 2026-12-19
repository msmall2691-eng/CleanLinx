/* Times and turnover wording read the way people say them. */
import { clockLabel, cleanWindowLabel, nextGuestLabel, durationLabel, arrivalDateLabel } from '../turnover-core.js';
import { formatTurnoverEmail, formatTurnoverSms } from './notify.js';
let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++ };

console.log('\n=== clock times ===');
t('15:00 is 3 PM', clockLabel('15:00') === '3 PM');
t('11:00 is 11 AM', clockLabel('11:00') === '11 AM');
t('10:30 keeps minutes', clockLabel('10:30') === '10:30 AM');
t('noon and midnight', clockLabel('12:00') === '12 PM' && clockLabel('00:00') === '12 AM');
t('junk passes through', clockLabel('later') === 'later' && clockLabel('') === '');

console.log('\n=== clean window and next guest ===');
const same = { kind: 'sameday', from: '11:00', to: '15:00', slack: 0 };
t('same-day has a hard end', cleanWindowLabel(same) === '11 AM – 3 PM');
t('other days only start after checkout', cleanWindowLabel({ kind: 'flex', from: '11:00', to: '20:00', slack: 3 }) === 'After 11 AM');
t('same-day next guest', nextGuestLabel(same) === 'Same-day turn · check-in 3 PM');
t('next guest is named by date, not "tomorrow"', nextGuestLabel({ kind: 'next-day', slack: 1, next: '2026-12-18' }) === 'Next check-in Fri, Dec 18');
t('works with nextArrival too', nextGuestLabel({ kind: 'flex', slack: 3, nextArrival: '2026-12-20' }) === 'Next check-in Sun, Dec 20');
t('nobody booked', nextGuestLabel({ kind: 'flex', slack: null, next: null }) === 'No check-in booked yet');
t('date label', arrivalDateLabel('2027-06-02') === 'Wed, Jun 2' && arrivalDateLabel('') === '');
t('durations', durationLabel(60) === '1 hr' && durationLabel(120) === '2 hrs' && durationLabel(90) === '1 hr 30 min' && durationLabel(45) === '45 min');

console.log('\n=== the alert says the same thing ===');
const job = { door: 'Lake House', date: '2026-12-17', minutes: 120, ...same };
const e = formatTurnoverEmail(job, { cleanerName: 'Rosa' });
t('email subject uses 12-hour times', e.subject.includes('(11 AM – 3 PM)') && !/\d\d:\d\d/.test(e.subject), e.subject);
t('email body has no 24-hour times', !/\b\d\d:\d\d\b/.test(e.text), e.text.split('\n').find(l => /\d\d:\d\d/.test(l)) || '');
t('email names the next guest time', e.text.includes('Next guest arrives at 3 PM'));
const flex = formatTurnoverEmail({ ...job, date: '2027-06-01', kind: 'next-day', to: '20:00', slack: 1, next: '2027-06-02' }, {});
t('no invented 8 PM end on a flexible clean', !flex.text.includes('8 PM') && flex.text.includes('After 11 AM'));
t('a far-off clean names the arrival date, never "tomorrow"', flex.text.includes('Next guest arrives Wed, Jun 2') && !/tomorrow|in \d+ days/.test(flex.text));
const sms = formatTurnoverSms(job, {});
t('text uses 12-hour times', sms.includes('11 AM – 3 PM') && sms.includes('Next guest arrives 3 PM') && !/\d\d:\d\d/.test(sms), sms);

console.log(`\n${fail === 0 ? 'ALL LABEL CHECKS PASSED' : fail + ' CHECK(S) FAILED'}\n`);
process.exit(fail ? 1 : 0);
