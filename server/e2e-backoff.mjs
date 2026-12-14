/* Dead calendar links are retried less often by the scheduled sync. */
import { retryWaitMs, feedDue, BACKOFF_AFTER, MAX_WAIT_MS } from './feed-backoff.js';
let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++ };
const H = 3600e3, now = Date.parse('2026-12-14T12:00:00Z');
const ago = ms => new Date(now - ms).toISOString();

console.log('\n=== how long a failing link waits ===');
t('healthy link never waits', retryWaitMs(0) === 0);
t('one or two failures still retry every sync', retryWaitMs(1) === 0 && retryWaitMs(BACKOFF_AFTER - 1) === 0);
t('third failure waits 1h', retryWaitMs(3) === H);
t('then doubles: 2h, 4h, 8h, 16h', [4,5,6,7].map(retryWaitMs).join() === [2,4,8,16].map(x => x*H).join());
t('never more than a day', retryWaitMs(8) === MAX_WAIT_MS && retryWaitMs(500) === MAX_WAIT_MS);
t('junk failure counts are treated as zero', retryWaitMs(undefined) === 0 && retryWaitMs('x') === 0);

console.log('\n=== is it due? ===');
t('new feed is due', feedDue(undefined, now) && feedDue({}, now));
t('two failures, tried a minute ago: due', feedDue({ failures: 2, lastTry: ago(60e3) }, now));
t('three failures, tried 30m ago: not due', !feedDue({ failures: 3, lastTry: ago(H / 2) }, now));
t('three failures, tried 1h ago: due', feedDue({ failures: 3, lastTry: ago(H) }, now));
t('30 failures, tried 23h ago: not due', !feedDue({ failures: 30, lastTry: ago(23 * H) }, now));
t('30 failures, tried 24h ago: due', feedDue({ failures: 30, lastTry: ago(24 * H) }, now));
t('failing feed with no recorded try (older data): due', feedDue({ failures: 30 }, now));

console.log(`\n${fail === 0 ? 'ALL BACKOFF CHECKS PASSED' : fail + ' CHECK(S) FAILED'}\n`);
process.exit(fail ? 1 : 0);
