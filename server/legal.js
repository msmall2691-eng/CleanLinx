/* Built-in public Privacy Policy (/privacy) and Terms of Service (/terms) HTML pages.
   Served publicly without authentication in both hosted and single-tenant modes. */

const LEGAL_SHELL = ({ title, description, canonicalPath, activePage, bodyHtml }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${title} — Turn Board</title>
<meta name="description" content="${description}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500&display=swap">
<style>
:root{
  --bg:#ffffff;--rail:#f7f7f5;--rule:#e9e9e7;--fg:#37352f;--fg2:#6b6a66;--fg3:#9b9a97;
  --ac:#2383e2;--fh:"Plus Jakarta Sans",system-ui,-apple-system,sans-serif;--fm:"IBM Plex Mono",ui-monospace,monospace;
  color-scheme:light;
}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){
  --bg:#191919;--rail:#202020;--rule:#2f2f2f;--fg:#e8e8e6;--fg2:#a1a09c;--fg3:#73726e;--ac:#4598ee;color-scheme:dark;
}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font-family:var(--fh);font-size:15px;line-height:1.65;-webkit-font-smoothing:antialiased}
a{color:var(--ac);text-decoration:none}
a:hover{text-decoration:underline}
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
@media (max-width:640px){.topbar{padding:0 16px}.wrap{padding:24px 16px 56px}h1{font-size:24px}}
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
      <a href="/privacy" ${activePage === 'privacy' ? 'aria-current="page"' : ''}>Privacy Policy</a>
      <a href="/terms" ${activePage === 'terms' ? 'aria-current="page"' : ''}>Terms of Service</a>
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
        <a href="/demo">Live sample</a>
        <a href="/privacy">Privacy Policy</a>
        <a href="/terms">Terms of Service</a>
      </div>
    </footer>
  </main>
</body>
</html>`;

export function renderPrivacyHtml() {
  return LEGAL_SHELL({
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

export function renderTermsHtml() {
  return LEGAL_SHELL({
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
