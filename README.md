# Turn Board

See your Airbnb and Vrbo cleaning schedule in one place, and send a link to anyone who needs it.

It reads each property's calendar export, works out when every clean is due, flags the same-day
turns, and gives you a link you can text to a cleaner or an owner. They open it on their phone —
no app, no password — and can add it to their own calendar so it keeps itself up to date.

Nobody has to text anybody when a booking changes.

## Running it

    npm install
    npm run demo   # fake data on http://localhost:8787, nothing real touched
    npm run dev    # hosted multi-tenant SaaS mode (HOSTED_MODE=1)
    npm start      # single-tenant self-hosted mode (set ADMIN_PASSWORD when hosting)

For full production deployment and environment variables, see [DEPLOY.md](DEPLOY.md) and `.env.example`.

## Modes

- **Hosted SaaS mode (`HOSTED_MODE=true`)**: Public landing page, email/password signup (`bcryptjs`), password reset (`/reset`), isolated tenant directories (`${DATA_DIR}/tenants/{userId}/`), Free (1 property, 25 emails/mo) vs Pro (unlimited properties, 500 emails + 250 SMS/mo, custom domains), Stripe Checkout + Billing Portal + Pro license keys, team workspaces (Owner / Co-host / Viewer), and workspace branding.
- **Site admin page (hosted mode)**: set `PLATFORM_ADMIN_EMAILS` to a comma-separated list of account emails. Those accounts, once their email is verified (Google sign-in counts), get an **Admin** page with sign-ups, active users and daily visits. Everyone else gets "not found". Visits are counted without cookies; only daily totals are saved, in `${DATA_DIR}/analytics.json`, for 90 days.
- **Self-hosted single-tenant mode (default)**: One workspace protected by `ADMIN_PASSWORD` with unlimited properties and no signup system.

## How a clean gets worked out

The parts that are easy to get wrong, and that this gets right:

- **`DTEND` in a calendar export is exclusive.** It is the day guests check *out*, not their last
  night. Read it the other way and every clean lands a day early, with the guest still in bed.
- **The deadline comes from the next *guest* arrival.** A block you put on your own calendar means
  nobody is arriving, so it must not trigger a same-day rush.
- **A first poll is a baseline, not a pile of changes.** Only later polls report what moved.
- **A feed that fails keeps serving its last good copy**, so a calendar can look healthy while its
  data rots. Failures are counted and surfaced.
- **Times convert through the property's IANA time zone**, so daylight saving can't shift a shift.

## Layout

    index.html          workspace dashboard, public landing page, auth, billing, team & branding
    shared.html         public share link view for cleaners or owners
    cleaner.html        cleaner phone view for turnovers & linen handoff
    turnover-core.js    calendar parsing and turnover derivation
    server/server.js    polling, auth, RBAC, share links, webhooks, and HTTP API
    server/tenants.js   multi-tenant accounts, password resets, invites, roles & branding
    server/billing.js   Stripe Checkout, Billing Portal, signed webhooks & Pro license keys
    server/notify.js    Resend / SendGrid email + Twilio SMS delivery & monthly plan quotas

## Tests

    npm test

Eight test suites covering calendar parsing, polling + Connecteam sync, cleaner/webhook inlets,
single-tenant hosted mode, automated notifications, multi-tenant SaaS auth/isolation, Stripe +
license billing, and Phase 3 (password reset, quotas/Reply-To, team RBAC, branding/custom domains,
health check, and static-file isolation).
