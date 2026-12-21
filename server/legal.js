/* Built-in public Privacy Policy (/privacy) and Terms of Service (/terms) HTML pages.
   Served publicly without authentication in both hosted and single-tenant modes. */

const LEGAL_SHELL = ({ title, description, canonicalPath, activePage, bodyHtml, nonce = '' }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${title} — Turn Board</title>
<meta name="description" content="${description}">
<script${nonce ? ` nonce="${nonce}"` : ''}>try{if(localStorage.getItem("tb-theme")==="dark")document.documentElement.dataset.theme="dark"}catch(e){}</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500&display=swap">
<style>
:root{
  --bg:#ffffff;--rail:#f7f7f5;--rule:#e9e9e7;--fg:#37352f;--fg2:#6b6a66;--fg3:#72716d;
  --ac:#2563eb;--fh:"Plus Jakarta Sans",system-ui,-apple-system,sans-serif;--fm:"IBM Plex Mono",ui-monospace,monospace;
  color-scheme:light;
}
/* follows the dark mode a visitor picked in the app (saved on this device) */
:root[data-theme="dark"]{--bg:#191919;--rail:#202020;--rule:#2f2f2f;--fg:#e8e8e6;--fg2:#a1a09c;--fg3:#8a8984;--ac:#5b8cff;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font-family:var(--fh);font-size:15px;line-height:1.65;-webkit-font-smoothing:antialiased}
a{color:var(--ac);text-decoration:none}
a:hover{text-decoration:underline}
p a,li a,td a{text-decoration:underline;text-underline-offset:2px}
code{font-family:var(--fm);font-size:.88em;background:var(--rail);padding:2px 5px;border-radius:4px;border:1px solid var(--rule)}
.topbar{height:52px;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 24px;border-bottom:1px solid var(--rule);background:var(--bg);position:sticky;top:0;z-index:10}
.brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:14px;color:var(--fg)}
.brand-mark{width:22px;height:22px;border-radius:5px;background:var(--fg);color:var(--bg);display:grid;place-items:center}
.top-links{display:flex;align-items:center;gap:14px;font-size:13.5px}
.top-links a{color:var(--fg2);font-weight:500}
.top-links a[aria-current="page"]{color:var(--fg);font-weight:600}
.wrap{max-width:760px;margin:0 auto;padding:36px 24px 72px}
.kicker{font-size:12.5px;font-weight:600;color:var(--fg3);margin-bottom:8px}
h1{font-size:30px;font-weight:700;letter-spacing:-.026em;margin:0 0 8px;line-height:1.2}
.lead{font-size:15px;color:var(--fg2);margin:0 0 28px}
section{padding:22px 0;border-top:1px solid var(--rule)}
h2{font-size:17px;font-weight:700;margin:0 0 10px;letter-spacing:-.015em}
p{margin:0 0 12px;color:var(--fg2)}
p:last-child{margin-bottom:0}
ul{margin:8px 0 0;padding-left:20px;color:var(--fg2)}
li{margin-bottom:8px}
li b{color:var(--fg)}
.tbl{width:100%;border-collapse:collapse;margin-top:12px;border:1px solid var(--rule);border-radius:6px;overflow:hidden;font-size:14px}
.tbl th,.tbl td{padding:10px 12px;border-bottom:1px solid var(--rule);text-align:left;vertical-align:top}
.tbl th{background:var(--rail);font-size:12.5px;font-weight:600;color:var(--fg2)}
.tbl tr:last-child td{border-bottom:0}
.foot{margin-top:36px;padding-top:20px;border-top:1px solid var(--rule);display:flex;flex-wrap:wrap;gap:16px;align-items:center;justify-content:space-between;font-size:13px;color:var(--fg3)}
.foot-links{display:flex;gap:16px;flex-wrap:wrap}
.top-links a{white-space:nowrap}
@media (max-width:640px){.topbar{padding:0 16px}.top-links a{padding:12px 0}.wrap{padding:24px 16px 56px}h1{font-size:24px}
  /* the legal pages are linked from the footer, so a phone's top bar keeps just the account links */
  .top-links .legal-link{display:none}
  /* the subprocessor table stacks into one card per company */
  .tbl,.tbl tbody,.tbl tr,.tbl td{display:block}
  .tbl thead{display:none}
  .tbl tr{border-bottom:1px solid var(--rule);padding:10px 12px}
  .tbl tr:last-child{border-bottom:0}
  .tbl td{border:0;padding:2px 0}
  .tbl td:first-child{font-weight:600;color:var(--fg)}
  .tbl td:nth-child(2)::before{content:"Purpose: ";font-weight:600;color:var(--fg)}
  .tbl td:nth-child(3)::before{content:"Data processed: ";font-weight:600;color:var(--fg)}}
</style>
</head>
<body>
  <header class="topbar">
    <a class="brand" href="/">
      <span class="brand-mark" aria-hidden="true">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <rect x="2" y="3" width="12" height="11" rx="2"/><path d="M5 1.5v3M11 1.5v3M2 7h12"/>
        </svg>
      </span>
      <span>Turn Board</span>
    </a>
    <nav class="top-links" aria-label="Legal navigation">
      <a class="legal-link" href="/privacy" ${activePage === 'privacy' ? 'aria-current="page"' : ''}>Privacy Policy</a>
      <a class="legal-link" href="/terms" ${activePage === 'terms' ? 'aria-current="page"' : ''}>Terms of Service</a>
      <a class="legal-link" href="/sms" ${activePage === 'sms' ? 'aria-current="page"' : ''}>SMS alerts</a>
      <a href="/signup">Get started</a>
      <a href="/login">Sign in</a>
    </nav>
  </header>
  <main class="wrap" data-legal-path="${canonicalPath}">
    ${bodyHtml}
    <footer class="foot">
      <span>Turn Board — Cleaning turnover workspace</span>
      <div class="foot-links">
        <a href="/">Home</a>
        <a href="/privacy">Privacy Policy</a>
        <a href="/terms">Terms of Service</a>
        <a href="/sms">SMS alerts</a>
      </div>
    </footer>
  </main>
</body>
</html>`;

/* The exact words a cleaner agrees to. cleaner.html shows this text next to
   the opt-in checkbox, and /sms shows the same text, so the public program page
   always matches what people actually saw when they opted in. */
export const SMS_CONSENT_TEXT =
  'Yes, text me turnover alerts at this number. Turn Board sends automated messages about cleanings '
  + 'assigned to me (dates, times, same-day turns and linen notes). Message frequency varies with bookings. '
  + 'Msg & data rates may apply. Reply STOP to opt out, HELP for help. Consent is not a condition of any purchase.';

const escHtml = (s) => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

export function renderSmsProgramHtml({ fromNumber = '', supportEmail = '', nonce = '' } = {}) {
  const num = String(fromNumber || '').trim();
  const pretty = /^\+1\d{10}$/.test(num) ? `+1 (${num.slice(2, 5)}) ${num.slice(5, 8)}-${num.slice(8)}` : num;
  const email = String(supportEmail || '').trim();
  const contact = email
    ? `email <a href="mailto:${escHtml(email)}">${escHtml(email)}</a> or visit this page`
    : 'visit this page';
  return LEGAL_SHELL({
    nonce,
    title: 'SMS Turnover Alerts',
    description: 'How Turn Board turnover text alerts work for cleaners: opt-in, message frequency, STOP and HELP.',
    canonicalPath: '/sms',
    activePage: 'sms',
    bodyHtml: `
    <div class="kicker">Turn Board · SMS program</div>
    <h1>SMS Turnover Alerts</h1>
    <p class="lead">Turn Board texts cleaners about the short-term-rental cleanings assigned to them. Texts are only sent to people who turn them on themselves.</p>

    <section>
      <h2>What you'll receive</h2>
      <p>Automated account notifications about your own assigned cleanings: the property, date and cleaning window, same-day turnover warnings, linen pickup notes and a link to your schedule. No marketing or promotional messages are sent.</p>
      <p>Example: <code>Turn Board: SAME-DAY Seaside Cottage on Dec 16, 11:00-15:00 (2h). Next guest arrives 15:00. https://…/c/… Reply STOP to unsubscribe</code></p>
    </section>

    <section>
      <h2>How you opt in</h2>
      <ul>
        <li><b>A host adds you</b> as a cleaner in their Turn Board workspace and shares your private schedule link with you.</li>
        <li><b>You open your link</b> and, under <b>Text alerts</b>, tick the box next to the statement below and tap <b>Turn on text alerts</b>. Nothing is texted to you before you do this.</li>
        <li><b>You get one confirmation text</b> saying you're signed up, with STOP and HELP instructions.</li>
      </ul>
      <p style="margin-top:12px">The statement you agree to, exactly as it appears on your schedule page:</p>
      <p style="padding:12px 14px;border:1px solid var(--rule);border-radius:6px;background:var(--rail);color:var(--fg)">☐ ${escHtml(SMS_CONSENT_TEXT)}</p>
    </section>

    <section>
      <h2>Frequency and cost</h2>
      <p>Message frequency varies with the bookings on the properties you clean, typically a few messages per week. Message and data rates may apply. Carriers are not liable for delayed or undelivered messages.</p>
    </section>

    <section>
      <h2>Stopping and help</h2>
      <ul>
        <li><b>Reply STOP</b>${pretty ? ` to ${escHtml(pretty)}` : ''} at any time to stop all texts. You can also untick text alerts on your schedule page.</li>
        <li><b>Reply START</b> to turn texts back on after replying STOP.</li>
        <li><b>Reply HELP</b> for help, or ${contact}.</li>
      </ul>
    </section>

    <section>
      <h2>Privacy</h2>
      <p>Your phone number is used only to send you these alerts. It is never sold or shared with third parties for their marketing. Mobile opt-in data and consent are not shared with any third parties. See the <a href="/privacy">Privacy Policy</a> and <a href="/terms">Terms of Service</a>.</p>
    </section>`,
  });
}

export function renderPrivacyHtml({ nonce = '' } = {}) {
  return LEGAL_SHELL({
    nonce,
    title: 'Privacy Policy',
    description: 'How Turn Board handles account data, iCal booking data parsing, cleaner proof photos, export/deletion, and infrastructure subprocessors.',
    canonicalPath: '/privacy',
    activePage: 'privacy',
    bodyHtml: `
      <div class="kicker">Turn Board Legal · Effective December 2026</div>
      <h1>Privacy Policy</h1>
      <p class="lead">This Privacy Policy explains what information Turn Board collects, how calendar exports and cleaner proof photos are processed, how you can export or permanently delete your data, and which infrastructure subprocessors help run the service.</p>

      <section>
        <h2>1. Information you provide</h2>
        <ul>
          <li><b>Account &amp; workspace details:</b> Your display name, email address, bcrypt-hashed password (or Google Sign-In identifier), team member invitations, and optional workspace branding settings.</li>
          <li><b>Property &amp; schedule configuration:</b> Property names, checkout/check-in windows, cleaning checklists, linen tracking notes, and read-only share links.</li>
          <li><b>Cleaner contact &amp; SMS consent details:</b> Cleaner names, email addresses, mobile phone numbers, explicit SMS opt-in consent confirmations, and SMS opt-out (<code>STOP</code>) preferences.</li>
        </ul>
      </section>

      <section>
        <h2>2. iCal booking data parsing</h2>
        <p>Turn Board connects only to the public or private <code>http://</code> / <code>https://</code> iCal (<code>.ics</code>) calendar export URLs you explicitly add for your rental properties.</p>
        <ul>
          <li><b>Minimal schedule fields only:</b> Our iCal parser reads event dates (<code>DTSTART</code> and exclusive checkout date <code>DTEND</code>), event identifiers (<code>UID</code>), and summary labels (<code>SUMMARY</code>) strictly to calculate checkout cleaning windows, detect same-day turnovers, and ignore host owner blocks.</li>
          <li><b>Feed safety checks:</b> Turn Board validates and resolves calendar feed URLs before connecting and blocks private, local, or cloud-internal network addresses.</li>
        </ul>
      </section>

      <section>
        <h2>3. Cleaner proof photos &amp; completion records</h2>
        <p>When a cleaner uses their assigned capability link to confirm a turnover, they may check off property checklist items, add an optional note, and upload a proof photo (JPEG, PNG, or WebP, up to 350 KB).</p>
        <ul>
          <li><b>Access &amp; visibility:</b> Proof photos and completion notes are stored inside the workspace's isolated storage and database records so the workspace owner and authorized team members can verify turnover readiness.</li>
          <li><b>No public directory:</b> Cleaner links and share links rely on unguessable capability tokens and are never listed in any public index.</li>
        </ul>
      </section>

      <section>
        <h2>4. Automated notifications &amp; SMS opt-out</h2>
        <p>Hosts must confirm that a cleaner has agreed to receive automated SMS alerts before enabling SMS notifications for that cleaner. Every outbound SMS turnover alert includes instructions to reply <code>STOP</code> to unsubscribe. Inbound <code>STOP</code> replies are recorded immediately via our SMS webhook and permanently block future texts to that phone number unless the recipient opts back in.</p>
      </section>

      <section>
        <h2>5. Account export &amp; permanent deletion</h2>
        <ul>
          <li><b>Self-service data export:</b> Workspace owners can download a complete, portable JSON export of their properties, cleaners, share links, notification settings, and completion records at any time from <b>Account → Download workspace JSON</b> (<code>GET /api/account/export</code>).</li>
          <li><b>Self-service account deletion:</b> Account holders can permanently delete their account from <b>Account → Delete my account</b> (<code>POST /api/account/delete</code>). Deletion removes your user credentials, owned workspace directory, properties, share links, cleaner capability tokens, uploaded cleaner proof photos, completion records, and cloud database rows.</li>
        </ul>
      </section>

      <section>
        <h2>6. Subprocessors</h2>
        <p>Turn Board relies on the following third-party service providers ("subprocessors") strictly to deliver core application functionality:</p>
        <table class="tbl">
          <thead><tr><th>Subprocessor</th><th>Purpose</th><th>Data Processed</th></tr></thead>
          <tbody>
            <tr><td><b>Stripe</b></td><td>Subscription billing, checkout, and Customer Portal management</td><td>Account identifier, email address, billing &amp; subscription status</td></tr>
            <tr><td><b>Resend / SendGrid</b></td><td>Transactional emails (password resets, email verification, team invites) and cleaner email alerts</td><td>Recipient email, workspace Reply-To email, turnover schedule summary</td></tr>
            <tr><td><b>Twilio</b></td><td>Cleaner SMS turnover alerts and inbound <code>STOP</code> opt-out webhook processing</td><td>Cleaner mobile phone number, SMS alert body, inbound opt-out status</td></tr>
            <tr><td><b>Google Cloud / Firebase</b></td><td>Application hosting, managed Cloud SQL (PostgreSQL) storage &amp; backups, and Firebase Authentication for Google Sign-In</td><td>Workspace configuration, turnover completions, proof photos, account metadata, and Google OAuth tokens</td></tr>
          </tbody>
        </table>
      </section>
    `,
  });
}

export function renderTermsHtml({ nonce = '' } = {}) {
  return LEGAL_SHELL({
    nonce,
    title: 'Terms of Service',
    description: 'Turn Board Terms of Service covering calendar feeds, cleaner proof photos, SMS compliance, billing, account export/deletion, and subprocessors.',
    canonicalPath: '/terms',
    activePage: 'terms',
    bodyHtml: `
      <div class="kicker">Turn Board Legal · Effective December 2026</div>
      <h1>Terms of Service</h1>
      <p class="lead">By creating a Turn Board account or using the service, you agree to these Terms of Service and our <a href="/privacy">Privacy Policy</a>.</p>

      <section>
        <h2>1. Service scope</h2>
        <p>Turn Board helps short-term rental hosts and property managers convert booking calendar exports (<code>.ics</code>) into cleaning turnover schedules, share read-only and cleaner links, track turnover completion checklists and proof photos, and dispatch automated cleaner alerts.</p>
      </section>

      <section>
        <h2>2. Customer responsibilities &amp; acceptable use</h2>
        <ul>
          <li><b>Authorized calendar URLs:</b> You represent that you are authorized to connect the iCal export URLs you configure. You may not submit private, localhost, loopback, cloud metadata, or internal network URLs to Turn Board endpoints.</li>
          <li><b>Cleaner SMS opt-in compliance:</b> Before enabling SMS notifications for any cleaner, you must obtain and confirm the cleaner's consent to receive automated turnover text messages. Every alert includes <code>Reply STOP to unsubscribe</code>, and you agree not to circumvent opt-out blocks when a recipient texts <code>STOP</code>.</li>
          <li><b>Cleaner proof photos &amp; content:</b> You are responsible for ensuring that cleaner instructions, notes, and uploaded proof photos inside your workspace comply with applicable privacy laws and do not include unlawful or unauthorized guest imagery.</li>
        </ul>
      </section>

      <section>
        <h2>3. Subscriptions, billing &amp; license keys</h2>
        <ul>
          <li><b>Free &amp; Pro tiers:</b> Turn Board offers a Free plan (1 active rental property) and a paid Pro plan (unlimited properties, SMS alerts, team roles, and custom domains).</li>
          <li><b>Payments &amp; cancellation:</b> Paid subscriptions are billed through <b>Stripe</b>. Workspace owners may update payment methods or cancel subscriptions at any time via the Stripe Customer Portal under <b>Plan &amp; Billing</b>.</li>
        </ul>
      </section>

      <section>
        <h2>4. Data export, backups &amp; account deletion</h2>
        <p>You retain ownership of your workspace data. Workspace owners may download a JSON export or create backup snapshots from the <b>Account</b> page, and may permanently delete their account and associated data at any time. Permanent account deletion immediately removes owned workspace configurations, cleaner links, proof photos, and cloud database records and cannot be undone.</p>
      </section>

      <section>
        <h2>5. Subprocessors</h2>
        <p>To deliver Turn Board, we process data through our core subprocessors: <b>Stripe</b> (billing), <b>Resend / SendGrid</b> (email delivery), <b>Twilio</b> (SMS notifications &amp; opt-out webhooks), and <b>Google Cloud / Firebase</b> (cloud infrastructure, Cloud SQL PostgreSQL persistence, and Google Sign-In). See the <a href="/privacy">Privacy Policy</a> for details.</p>
      </section>

      <section>
        <h2>6. Availability &amp; liability</h2>
        <p>Calendar synchronization depends on third-party booking platforms (such as Airbnb and Vrbo) keeping their iCal export feeds accurate and reachable, as well as third-party messaging networks for email and SMS delivery. Turn Board is provided on an "as is" and "as available" basis; always verify critical same-day turnovers when a feed check reports an error.</p>
      </section>
    `,
  });
}
