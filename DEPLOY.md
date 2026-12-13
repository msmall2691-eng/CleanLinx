# Put Turn Board online

Everything on Railway is already set up: the project, a 1 GB volume at `/data` so your
settings survive deploys, a password, and a web address. All that's left is sending it the code.

This folder is already a git repository with one commit in it, ready to push.

## Put it on GitHub

Make an empty repo at <https://github.com/new>. Call it `turn-board`. Don't let GitHub add a
README or a .gitignore — this folder already has them. Then, from inside this folder:

    git remote add origin https://github.com/YOUR-USERNAME/turn-board.git
    git branch -M main
    git push -u origin main

## Connect it to Railway

In the Railway dashboard, open the **turn-board** project → the **turn-board** service →
**Settings** → **Source** → **Connect Repo**, and pick the repo you just pushed.

That's the last manual step. From then on **every push to `main` deploys itself** — no commands,
no CLI. Change something, commit, push, and it's live in a couple of minutes.

    git add -A
    git commit -m "what you changed"
    git push

## Or skip GitHub

If you'd rather not use GitHub, the Railway CLI uploads this folder directly:

    npm install -g @railway/cli
    railway login
    railway link --project turn-board
    railway up

Same result, but you re-run `railway up` by hand for every change.

## Your address

    https://turn-board-production-357e2147.up.railway.app

Sign in there, add your properties, make share links.

## Environment Variables (SaaS vs Self-Hosted)

Secrets are **never committed to git** — set them in Railway → your service → **Variables** (see `.env.example` for the full list):

### Required for Hosted Multi-Tenant SaaS
- `HOSTED_MODE=true` — enables user signup/login, Free 1-property tier, billing, teams, and branding.
- `SESSION_SECRET` — long random string (generate with `openssl rand -hex 32`). Keep it stable so deploys do not sign users out.
- `PUBLIC_APP_URL` — your canonical HTTPS URL (e.g. `https://app.yourdomain.com`) used in password reset, invite, and cleaner alert emails.
- `DATA_DIR=/data` — already set in `Dockerfile`; mount a persistent volume at `/data`.

### Payments (Stripe + Pro License Keys)
- `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID`, `STRIPE_WEBHOOK_SECRET` — point your Stripe webhook to `https://YOUR-DOMAIN/webhooks/stripe` listening for `checkout.session.completed`, `customer.subscription.updated`, and `customer.subscription.deleted`.
- `LICENSE_SIGNING_SECRET` — enables `npm run license` to mint unique `TBPRO-...` keys (or set static comma-separated keys in `PRO_LICENSE_KEYS`).

### Email & SMS Notifications (optional — preview mode works without them)
- **Email (Resend or SendGrid)**: `RESEND_API_KEY` (or `SENDGRID_API_KEY`) + `NOTIFY_EMAIL_FROM` (bare email address, e.g. `alerts@yourdomain.com`).
- **SMS (Twilio)**: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` (E.164 format).

### Self-Hosted Single-Tenant Mode (instead of SaaS)
- Leave `HOSTED_MODE` unset and set `ADMIN_PASSWORD` + `SESSION_SECRET`.

## Worth knowing

- **Your settings and tenant data live on the volume at `/data`.** That is why a deploy doesn't wipe them. Don't delete the volume.
- **Health check endpoint:** point Railway / Fly / Render uptime checks at `GET /healthz`.
- **Port binding:** the server reads `PORT` automatically and listens on `0.0.0.0`.
- **Custom domains (Pro):** add the customer's hostname in your host/reverse proxy (with automatic TLS) and have them point a `CNAME` to your app host, then enter the domain in **Team & Branding**.
- **It checks calendars every 30 minutes.** Airbnb refreshes its own export about every 3 hours, so checking faster gains nothing.
- **`/demo` is public on purpose.** It reads none of your tenant data — enforced by tests.
- **Share links are the public part.** Anyone holding one sees that schedule — rotate a link anytime from **Share Links**.

## Running locally

    npm run demo    # sample data on localhost:8787, nothing real touched
    npm run dev     # hosted multi-tenant SaaS mode
    npm start       # single-tenant mode

## Tests

    npm test

Runs all 8 end-to-end suites: calendar parsing, polling & Connecteam, cleaner phone/webhooks, single-tenant hosted mode, automated notifications, multi-tenant SaaS auth, Stripe + license billing, and Phase 3 (password reset, quotas/Reply-To, team RBAC, branding/custom domains, health check, and file isolation).
