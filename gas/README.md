# Walk-in tracker on Google Apps Script (test version)

The same app, run by Google Apps Script with a Google Sheet as its database, so there's no server
to host. Same pages, same rules, same Slack post. Google handles sign-in: the app only opens for
people signed in to a Rutgers Google account, and only people on the consultant list (Admin page)
get past the first screen.

- `gas/src/`: the Apps Script code (`.js` files become `.gs` in the editor) and the shell page.
- `gas/build.js`: builds `gas/dist/`, the folder that goes to Apps Script. It reuses the pages in
  `public/` and points their API calls at Apps Script, so every page has one copy for both versions.
- `gas/dev.js` and `gas/mock.js`: run it on your own computer with a stand-in for Apps Script.

## Try it on your computer first

```powershell
npm install
npm run gas:dev
```

Open http://localhost:3100. You're signed in as a test admin. The data starts empty each time and
Slack is off. `npm test` runs the Apps Script tests too (`test/gas.test.js`).

## Set it up in Google

Use the shared OIT Google account that should own it, not a personal one: the script and Sheet
belong to whoever creates them, and the app runs as that account.

1. **Make the Sheet.** Create a new Google Sheet (for example "OIT Walk-ins"). Then
   *Extensions > Apps Script*. In the editor, *Project Settings* (gear) shows the **Script ID**.
2. **Send the code.** On your computer, in this repository:
   ```powershell
   npx --yes @google/clasp@2.4.2 login
   copy gas\clasp.json.example .clasp.json     # then paste the Script ID into .clasp.json
   npm run gas:push
   ```
   The first time, Google asks you to turn on the Apps Script API at https://script.google.com/home/usersettings.
3. **Settings.** *Project Settings > Script properties*, add:
   - `ADMIN_EMAILS`: your email (comma-separated for more admins)
   - `ALLOWED_DOMAINS` (optional): domains consultants can be added from. Default `scarletmail.rutgers.edu,rutgers.edu`.
4. **Create the tabs.** In the editor pick `setupApp` in the function menu and press **Run**. Google
   asks for permission the first time. This makes the tabs (Walk-ins, Activity, Consultants,
   Locations, Issue buttons, Devices, Settings), the six locations, the issue buttons with their
   self-help links, and two timed jobs (nightly erase of old personal details, Slack retry every 5 minutes).
5. **Staff link.** *Deploy > New deployment*, type **Web app**.
   - Execute as: **Me**
   - Who has access: **Anyone within Rutgers** (your Google Workspace domain)

   Copy the web app link (ends in `/exec`) into a Script property named `APP_URL`. This is the
   link for everyone: the queue, reports, admin, the iPads and the TV.
6. **iPads and TVs.** Open the link on the device while signed in to Google, pick *iPad check-in*
   or *TV queue screen* and the location. Then *Share > Add to Home Screen* (iPad) or bookmark it
   (TV). The link it shows carries the device's own key, so the shortcut keeps working.

### Slack (optional)

**Simplest: incoming webhook (post only).** Each new walk-in is posted with the location, the
NetID, the issue and a link to that walk-in. No buttons; Claim and the INC happen on the dashboard.

1. In Apps Script: *Project Settings > Script Properties > Add script property*, name
   `SLACK_WEBHOOK_URL`, value the `https://hooks.slack.com/services/...` link. Treat the link as a
   password: anyone who has it can post to the channel. Don't put it in the Sheet, the repo or chat.
2. Check `APP_URL` is set to the staff web app link (ends in `/exec`), so the walk-in links work.
3. In the editor, pick `slackTestPost` and press **Run**. One test message should show up in the
   channel. If it fails, the log shows Slack's reason (`no_service` means the webhook was removed).

New walk-ins post from then on; no new deployment is needed. A failed post is retried every
5 minutes (the `slackRetry` trigger from `setupApp`).

**Full: Slack app with buttons.** Consultants can Claim, type the INC and Resolve right in the
Slack post. If the bot keys below are set, they're used instead of the webhook.

1. Create a Slack app from this manifest (*Create New App > From a manifest*), then install it and
   invite the bot to the walk-ins channel:
   ```yaml
   display_information:
     name: OIT Walk-ins
   features:
     bot_user:
       display_name: OIT Walk-ins
   oauth_config:
     scopes:
       bot: [chat:write, users:read, users:read.email]
   settings:
     interactivity:
       is_enabled: true
       request_url: https://script.google.com/macros/s/SLACK_LINK/exec
   ```
2. In Apps Script, make a **second** deployment just for Slack: *Deploy > New deployment > Web
   app*, Execute as **Me**, Who has access **Anyone**. Slack can't sign in to Google, so it needs
   its own link. That link shows no pages to anyone; it only takes Slack button presses, and only
   ones carrying your Slack app's verification token. Put this link in the Slack app's
   *Interactivity & Shortcuts > Request URL*.
3. Script properties:
   - `SLACK_BOT_TOKEN`: *OAuth & Permissions > Bot User OAuth Token* (`xoxb-...`)
   - `SLACK_CHANNEL`: the channel's ID (channel details, at the bottom, `C0...`)
   - `SLACK_VERIFICATION_TOKEN`: *Basic Information > App Credentials > Verification Token*
   - `SLACK_TEAM_ID`: the Slack workspace ID (`T0...`), so only clicks from that workspace count

The post: NetID, issue, a link to the walk-in, and **Claim**. After Claim it shows who has it, a
ServiceNow ticket box (type the INC, press Enter) and **Resolve**. Changes made on the dashboard
update the post too. People are matched to the consultant list by their Slack email; anyone who
doesn't match can be linked by Slack member ID on the Admin page.

### Updating

`npm run gas:push`, then *Deploy > Manage deployments*, edit **each** deployment (staff and Slack)
and pick *Version: New version*. Until then the links keep running the old code.

## Differences from the Node version

- **Sign-in** is the Google account the browser is signed in to. **Sign out** signs that browser
  out of Google (all its Google accounts), so the next person signs in with their own.
- **iPads and TVs** stay signed in to a Google account. The 3-second hold on the logo opens setup
  as that account, so keep Guided Access on. The check-in screen itself doesn't need the account
  to be on the consultant list. To use an iPad account that isn't on it: set the iPad up on your
  own computer, then open the link it ends up on (it has `k=` in it) on the iPad, and unlink your
  computer from setup afterwards.
- **Speed:** each click takes about half a second to a second and a half.
  The pages themselves come with the first load. Each screen only asks for what it shows: the
  iPad and TV skip the sign-in check and ask once for their form or queue, and the queue,
  TV and iPad form are served from Apps Script's shared cache, so they don't read the Sheet
  unless something just changed. Opening the queue, a walk-in or Admin takes one call. Opening a
  walk-in is logged in the background (saved before the next change, or within 5 minutes). The
  *Executions* page in the editor shows how long each call took.
- **The queue, the TV and Slack** look at the newest 600 walk-ins; reports read them all.
- **Personal details** are erased from the Sheet after `RETENTION_DAYS` (default 90), but the
  Sheet's version history still has them. Keep the Sheet shared with as few people as possible.
- **Slack** can't use the "signed request" check in Apps Script (it can't see request headers),
  so it uses the verification token, the workspace ID and the consultant list instead. If Apps
  Script is slow to start, Slack may briefly show a warning on a click; the click is still saved
  and the post still updates.

## What to check in the first real test

1. The staff link opens for a consultant and not for a student who isn't on the list.
2. Check-in, the permission form QR and the self-help QR on an actual iPad, added to the Home Screen.
3. The TV keeps refreshing for a whole day.
4. Slack: Claim, typing an INC and pressing Enter, Resolve, and how often Slack shows a timeout warning.
