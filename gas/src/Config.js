// Settings come from Script properties (Project Settings > Script properties in the editor).
// Everything has a sensible default except the Slack keys, which turn Slack on when set.
//
//   ADMIN_EMAILS           Comma-separated. Always admins. Everyone else is added on the Admin page.
//   ALLOWED_DOMAINS        Email domains that can be added as consultants (default scarletmail.rutgers.edu,rutgers.edu)
//   APP_URL                The staff web app link (ends in /exec). Used for links in Slack posts.
//   RETENTION_DAYS         Personal details are erased from closed walk-ins after this many days (default 90)
//   REQUIRE_TICKET         "false" lets a walk-in be resolved without a ServiceNow ticket
//   SERVICENOW_URL         Default https://ithelp.rutgers.edu
//   TV_CALLING_MINUTES     Default 2
//   SPREADSHEET_ID         Only if the script isn't bound to the Sheet
//   SLACK_BOT_TOKEN        xoxb-... Turns on the Slack post with Claim, ticket box and Resolve
//   SLACK_CHANNEL          Channel ID the walk-ins are posted to (C0123...)
//   SLACK_VERIFICATION_TOKEN  From the Slack app's Basic Information page. Checks that clicks come from Slack.
//   SLACK_TEAM_ID          Optional. Only accept clicks from this Slack workspace (T0123...).
//   SLACK_WEBHOOK_URL      Post-only alternative to the bot
function appConfig() {
  if (appConfig.cached) return appConfig.cached;
  const p = PropertiesService.getScriptProperties().getProperties();
  const list = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const num = (v, d) => (v === undefined || v === '' || isNaN(Number(v)) ? d : Number(v));
  appConfig.cached = {
    adminEmails: list(p.ADMIN_EMAILS),
    allowedDomains: list(p.ALLOWED_DOMAINS || 'scarletmail.rutgers.edu,rutgers.edu'),
    appUrl: String(p.APP_URL || '').replace(/\/$/, ''),
    retentionDays: num(p.RETENTION_DAYS, 90),
    requireTicket: p.REQUIRE_TICKET !== 'false',
    servicenowUrl: String(p.SERVICENOW_URL || 'https://ithelp.rutgers.edu').replace(/\/$/, ''),
    tvCallingMinutes: num(p.TV_CALLING_MINUTES, 2),
    slackBotToken: p.SLACK_BOT_TOKEN || '',
    slackChannel: p.SLACK_CHANNEL || '',
    slackVerificationToken: p.SLACK_VERIFICATION_TOKEN || '',
    slackTeamId: p.SLACK_TEAM_ID || '',
    slackWebhookUrl: p.SLACK_WEBHOOK_URL || '',
    slackApiUrl: String(p.SLACK_API_URL || 'https://slack.com/api').replace(/\/$/, ''), // tests only
  };
  return appConfig.cached;
}

// OIT walk-in locations in New Brunswick, as [name, campus].
const DEFAULT_LOCATIONS = [
  ['Help Desk', 'Busch'], ['ARC', 'Busch'],
  ['Academic Building', 'College Ave'], ['Alexander Library', 'College Ave'],
  ['Loree', 'Cook/Douglass'],
  ['Tillett', 'Livingston'],
];

function defaultIssues() {
  const kb = (id) => `https://ithelp.rutgers.edu/sp?id=kb_article_view&sys_kb_id=${id}`;
  return [
    { label: 'Duo / 2FA', help_url: kb('768b57413bbbc310d2a63b44c3e45aff'), help_title: 'Add, remove or rename your Duo devices' },
    { label: 'NetID Password', help_url: kb('8055e0853b168310c1df4d0864e45a84'), help_title: 'Reset a forgotten NetID password' },
    {
      label: 'Wi-Fi', options: 'eduroam,RUatHome',
      option_help: JSON.stringify({
        eduroam: { url: kb('f9348a043be8df50c1df4d0864e45ad8'), title: 'Connect to eduroam' },
        RUatHome: { url: kb('ec759eeb93ec1f101eefb2d97bba1019'), title: 'Connect your devices to RUatHome' },
      }),
    },
    { label: 'Canvas' },
    { label: 'Printing', help_url: kb('497df66bfbba0390b99ef5bef4efdcda'), help_title: 'Print from a laptop or mobile device' },
    { label: 'Software', options: 'Microsoft,Adobe,Zoom,Other' },
    { label: 'Laptop / Hardware' },
  ];
}

// Run once from the script editor (pick setupApp, press Run). Safe to run again: it only adds
// what's missing. Creates the tabs, the starter locations and issue buttons, and the timed jobs.
function setupApp() {
  Db.ensureTabs();
  Db.locked(() => {
    if (!Db.read('locations').length) DEFAULT_LOCATIONS.forEach(([name, campus]) => Db.insert('locations', { name, campus, active: 1 }));
    if (!Db.read('issues').length) {
      defaultIssues().forEach((r, i) => Db.insert('issues', Object.assign({ sort: (i + 1) * 10, active: 1 }, r)));
    }
    appConfig().adminEmails.forEach((email) => {
      if (!Db.find('users', (u) => u.email === email)) Db.insert('users', { email, role: 'admin', active: 1, created_at: nowIso() });
    });
  });
  // Erase old personal details every night, retry any Slack post that failed, and keep the cache warm.
  const have = ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction());
  if (have.indexOf('nightly') < 0) ScriptApp.newTrigger('nightly').timeBased().everyDays(1).atHour(3).create();
  if (have.indexOf('slackRetry') < 0) ScriptApp.newTrigger('slackRetry').timeBased().everyMinutes(5).create();
  if (have.indexOf('warm') < 0) ScriptApp.newTrigger('warm').timeBased().everyMinutes(5).create();
  return 'Set up. Deploy it as a web app next (see the README).';
}

function nightly() {
  purgeOld();
}
