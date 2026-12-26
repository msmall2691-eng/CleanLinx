# CleanLinx product and deployment review

The application currently identifies itself as Turn Board. Its connection model is an invitation from an owner or manager to a known cleaner. Cleaners receive a private schedule link. There is no public job board, cleaner discovery, bidding or payment between parties.

## Journey findings and changes

| Journey | Finding | Change |
| --- | --- | --- |
| Visitor | The homepage assumed every job began with a rental booking. Loading Google libraries could delay even an email login. | Explain home visits and private links. Load Firebase on demand or on return from Google. |
| Paid signup | Start Pro ended on Schedule. | Continue to Billing for plan review. No automatic charge. |
| Homeowner | A calendar URL was required. | Choose dated visits, duration, address, instructions and a cleaner. Edit dates under Properties. |
| Rental host | A free owner saw duplicate upgrade messages after property creation. | Show the schedule and next actions after setup. Keep existing Airbnb, Vrbo and multi-feed import. |
| Cleaner | Account creation was easy to confuse with opening an assignment. | Explain the private link on the homepage and show home cleaning windows without guest language on the cleaner page. |
| Admin | Repeatable actions were divided by daily visitor totals and capped at 100%. | Show activity counts and separate residential totals. The real-user filter applies to workspace totals. Site-wide activity is not cohort conversion. |

## Operational boundaries

- A home supports one visit per day, with a shared start time and duration. Visits must fit before 8 PM. Change dates manually. Dates are stored in workspace configuration and represented internally as one-night calendar entries with stable IDs. Some exports, templates and external integrations may still use rental terminology.
- The cleaner page covers today plus 13 days. A visit outside that range appears when it enters the window. The private URL grants access to assigned job details. Share it only with the intended cleaner.
- A schedule edit updates the private page. Do not assume a separate notification was delivered. Confirm schedule changes directly until external delivery is verified.
- Existing automated tests cover hosted accounts, isolation, team permissions, calendar handling, cleaner access, billing logic, notifications, integrations and admin controls. New coverage checks invalid dates, consecutive visits, free limits, private schedule edits and admin classification. Local browser checks used Chromium at 390 CSS pixels. These checks do not establish accessibility conformance or compatibility with every device.

## Production checks still needed

Verify the Railway service tracks this repository's main branch and uses hosted mode, persistent storage and a stable session secret. Check the deployed revision, /healthz and data persistence across a restart. Test Google redirect on iOS and Android, real email delivery, Stripe checkout in test mode, database backups and restore, and assistive technology with representative users. Confirm external analytics consent and retention settings against applicable privacy requirements. No production credentials or customer records were used for local testing.
