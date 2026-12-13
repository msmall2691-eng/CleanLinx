# Turn Board

**In plain words:** it reads the booking calendars for your properties, works out when each
clean needs to happen, shouts about the tight ones, and keeps a note of where the linen is so
the next person isn't guessing. The cleaners get a link on their phone. Nobody has to text
anybody about a new booking.

The rest of this file is for whoever sets it up.

---

Browsers cannot fetch an Airbnb or Vrbo iCal URL — no CORS header. This does the
polling, works out the turnovers, notices what changed, and pushes shifts to Connecteam.

## See it working in one command

    node server/demo.mjs        # fake Airbnb feeds + the real server + the real UI
                                # then open http://localhost:8787

Nothing in the demo touches a real account.

## Set it up without touching a config file

Start the server, open `http://localhost:8787`, and use the **Setup** tab. It walks through
properties, cleaners, the webhook and Connecteam, and writes `server/config.json` for you.
Paste a calendar link and press **Check this link** before saving: it fetches the calendar and
tells you how many bookings it found, so a typo is caught there instead of three days later.

Cleaner links and webhook secrets are generated — nobody is asked to invent one.

**Setup only answers on the machine running the server.** The server listens on every interface
so a cleaner's phone can reach `/c/<token>` over the wifi, which means the settings pages must
not be reachable from those same phones. Requests to `/api/setup/*` from anywhere but localhost
get a 403. `--open-setup` removes that guard; don't use it on a shared network.

Editing `server/config.json` by hand still works and always will.

## Run it for real

    cp server/config.example.json server/config.json   # or just use the Setup tab
    node server/server.js --once --dry-run             # poll + show the Connecteam payload, send nothing
    node server/server.js                              # http://localhost:8787, polls on a schedule

The server serves the UI at `/` as well as the API, so the page shows live polled
data instead of pasted feeds. It says **live** next to the title when it is.

Flags: `--once`, `--dry-run`, `--port`, `--config`, `--store`.

## Config

- `doors[]` — `id`, `name`, `ical` (the export URL), `who`, `cleaner`, `minutes`,
  `checkout`, `checkin`.
- `connecteam.schedulerId` / `apiKey` — from your Connecteam account.
- `connecteam.userIdByDoor` — `{ "door-id": [connecteamUserId] }`. Without a mapping a
  shift is sent as a **draft**, because Connecteam rejects a published non-open shift
  that has no assignee.
- `pollMinutes` — default 30. Airbnb refreshes its own export about every 3 hours, so
  polling faster than that buys you nothing.

## Two ways linen gets written

No calendar feed knows where the linen is, so a person or another system has to say.

**1. The cleaner's phone.** Give each cleaner a `token` in the config and text them
`http://your-host/c/<token>`. They see only their own turns and three big buttons:
clean linen is here / elsewhere / dirty dropped off. Saving writes straight to the
schedule, stamped with their name.

The link *is* the credential — anyone holding it is in. Rotate the token to revoke.

**2. An inbound webhook**, for companies whose cleaners already live in another app:

    POST /hooks/linen/<webhook.secret>
    {"door": "Seaside Flat A", "status": "at_laundromat", "location": "Soapbox, 4th St"}

It is deliberately forgiving, because no two apps name things the same way:

- **Which door** — our `id`, the door's `name`, or an `externalId` you put on the door
  so the other system keeps using its own key.
- **Which field** — `doorId` / `door` / `property` / `listing` / `unit`;
  `status` / `state`; `where` / `location`; `note` / `notes` / `comment`.
- **Which word** — `at_laundromat`, `ready_for_pickup`, `dirty_out`, `in_wash`,
  `delivered`, `on_site` and friends all map onto the four real states.

Refusals say why and list what would have worked. Set `webhook.hmacSecret` to also
require `X-Hook-Signature: sha256=<hmac of the raw body>`.

Every delivery, accepted or refused, is kept in `/api/hooks/log` and shown in the
dispatcher's **Connections** tab — which is what you actually need the first time
someone's integration sends the wrong thing.

## API

    GET  /                   the dispatcher UI (Setup tab included)
    GET  /api/setup          current settings (never returns the Connecteam key)
    POST /api/setup/check    try a calendar link and report what's in it
    POST /api/setup/property add or update one   /property/delete to remove
    POST /api/setup/cleaner  add one (link generated)  /cleaner/newlink  /cleaner/delete
    POST /api/setup/webhook  turn on/off, make a new address
    POST /api/setup/connecteam, /api/setup/general
    GET  /c/<token>          a cleaner's phone view
    GET  /api/state          doors, jobs, changes, feed health, cleaner links, hook log
    POST /api/poll           poll every feed now
    POST /api/sync           push due turnovers to Connecteam  {"dryRun":true} supported
    POST /api/linen          {doorId, status, where, note}   onsite|offsite|dirtyout|unknown
    POST /api/c/<token>/linen  same, restricted to that cleaner's own doors
    POST /hooks/linen/<secret> inbound from another app
    GET  /api/hooks/log      recent webhook deliveries
    POST /api/changes/seen   clear the change list

## What it gets right (and why it matters)

- **`DTEND` is exclusive.** It is checkout day, not the last night. Read it the other
  way and every clean lands a day early, with the guest still in bed.
- **Owner blocks don't fake a same-day turn.** The hard window comes from the next
  *guest* arrival; a block on checkout day means nobody is coming, so there is slack.
- **A first poll is a baseline, not a pile of changes.** Only the second poll onward
  reports anything.
- **Dead feeds are counted.** A failing feed keeps serving its last good snapshot, so
  the calendar looks healthy while the data rots. `failures` tracks it.
- **Times are zone-correct.** Connecteam wants epoch *seconds*; conversion is done
  through the IANA zone so EST/EDT don't shift a shift by an hour.
- **Nothing is pushed twice.** Pushed turnover ids are remembered in the store.

## Tests

    node ../check.mjs          parser + turnover derivation (8 feeds)
    node e2e.mjs               full loop against a fake Airbnb and a fake Connecteam
    node e2e-inlets.mjs        cleaner phone view + webhook, auth, aliases, refusals

`e2e.mjs` asserts the payload shape, epoch-seconds, the 24h cap, assignee rules,
change detection, no-double-push, DST conversion, and the linen note.

## Not done

No real Connecteam account has been called — only a mock that validates the request.
Swap in a real `apiKey` and `schedulerId` and run `--once --dry-run` first.
