// Slack, in one of two modes:
//
//  - "bot":     each new walk-in is posted with a Claim button. Once claimed, the post shows who
//               has it, a ServiceNow ticket box (type the INC and press Enter) and a Resolve button.
//               The post stays up to date whether a change was made in Slack or on the dashboard.
//               Slack sends button presses to this script's doPost (the Slack link deployment).
//               The bot never reads channel messages.
//  - "webhook": post only, with a link to the walk-in.
//
// Walk-ins are always saved first. A failed post is retried every few minutes, so a Slack
// outage never loses a walk-in.

function slackMode() {
  const c = appConfig();
  if (c.slackBotToken && c.slackChannel) return 'bot';
  if (c.slackWebhookUrl) return 'webhook';
  return 'off';
}

const slackEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const ticketUrl = (t) => `${appConfig().servicenowUrl}/nav_to.do?uri=${encodeURIComponent('task.do?sysparm_query=number=' + t)}`;
const walkinUrl = (id) => `${appConfig().appUrl}?p=${encodeURIComponent('/w/' + id)}`;

// ---------- Message ----------
function slackMessage(w, buttons) {
  const link = walkinUrl(w.id);
  let who;
  if (w.purged_at) who = '_Personal details erased (retention policy)_';
  else if (w.netid) who = `*NetID:* \`${slackEsc(w.netid)}\``;
  else who = `*Name:* ${slackEsc(w.name || '')}   *Email:* ${slackEsc(w.email || '')}`;
  const issue = [w.issue_type, w.description].filter(Boolean).map(slackEsc).join(' – ');
  const text = `New walk-in at ${w.location}: ${w.purged_at ? '#' + w.id : w.netid || w.name}`;
  const blocks = [
    { type: 'section', text: { type: 'mrkdwn', text: `:wave: *New walk-in at ${slackEsc(w.location)}*\n${who}\n*Issue:* ${issue || '_none given_'}` } },
  ];
  if (!buttons) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `<${link}|Open walk-in #${w.id} to claim and add the ticket>` }] });
    return { text, blocks };
  }

  const by = slackEsc(w.claimed_by_name || w.claimed_by || '');
  const ticket = w.ticket ? `<${ticketUrl(w.ticket)}|${slackEsc(w.ticket)}>` : '_no ticket yet_';
  const status = {
    waiting: ':hourglass_flowing_sand: Waiting',
    claimed: `:raising_hand: Claimed by *${by}* · ${ticket}`,
    resolved: `:white_check_mark: Resolved by *${slackEsc(w.closed_by_name || w.closed_by || by)}* · ${ticket}`,
    left: w.close_reason === 'self_solved' ? ':bulb: Fixed it themselves with the self-help guide' : ':door: Left before being helped',
  }[w.status];
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `${status}   ·   <${link}|Open walk-in #${w.id}>` }] });

  if (w.status === 'waiting') {
    blocks.push({ type: 'actions', block_id: `act-${w.id}`, elements: [
      { type: 'button', action_id: 'claim', value: String(w.id), style: 'primary', text: { type: 'plain_text', text: 'Claim' } },
    ] });
  } else if (w.status === 'claimed') {
    // The ticket box sits right in the post. Pressing Enter sends it; no pop-up to open.
    // A new block_id each time makes Slack show the saved ticket instead of old typing.
    blocks.push({
      type: 'input', block_id: `ticket-${w.id}-${Date.now().toString(36)}`, dispatch_action: true,
      label: { type: 'plain_text', text: 'ServiceNow ticket (press Enter to save)' },
      element: {
        type: 'plain_text_input', action_id: 'ticket', max_length: 20,
        placeholder: { type: 'plain_text', text: 'INC0012345' },
        dispatch_action_config: { trigger_actions_on: ['on_enter_pressed'] },
        initial_value: w.ticket || undefined,
      },
    });
    blocks.push({ type: 'actions', block_id: `act-${w.id}`, elements: [
      { type: 'button', action_id: 'resolve', value: String(w.id), style: 'primary', text: { type: 'plain_text', text: 'Resolve' } },
    ] });
  }
  return { text, blocks };
}

// ---------- Slack Web API ----------
function slackApi(method, body) {
  const r = UrlFetchApp.fetch(`${appConfig().slackApiUrl}/${method}`, {
    method: 'post', contentType: 'application/json; charset=utf-8', muteHttpExceptions: true,
    headers: { Authorization: `Bearer ${appConfig().slackBotToken}` },
    payload: JSON.stringify(body || {}),
  });
  let data;
  try { data = JSON.parse(r.getContentText()); } catch (e) { data = { ok: false, error: `HTTP ${r.getResponseCode()}` }; }
  if (!data.ok) throw new Error(`Slack ${method}: ${data.error || r.getResponseCode()}`);
  return data;
}

// ---------- Sending and updating posts ----------
function slackSend(id) {
  const mode = slackMode();
  if (mode === 'off') return;
  const w = decorate(findWalkin(id));
  if (!w || w.slack_status === 'sent') return;
  try {
    if (mode === 'bot') {
      const r = slackApi('chat.postMessage', Object.assign({ channel: appConfig().slackChannel, unfurl_links: false }, slackMessage(w, true)));
      Db.locked(() => Db.update('walkins', findWalkin(id), { slack_status: 'sent', slack_channel: r.channel, slack_ts: r.ts }));
    } else {
      const r = UrlFetchApp.fetch(appConfig().slackWebhookUrl, { method: 'post', contentType: 'application/json', payload: JSON.stringify(slackMessage(w, false)), muteHttpExceptions: true });
      if (r.getResponseCode() >= 300) throw new Error(`HTTP ${r.getResponseCode()}`);
      Db.locked(() => Db.update('walkins', findWalkin(id), { slack_status: 'sent' }));
    }
  } catch (e) {
    console.warn(`Slack post for walk-in ${id} failed: ${e.message}`);
    Db.locked(() => {
      const row = findWalkin(id);
      const tries = (row.slack_tries || 0) + 1;
      Db.update('walkins', row, { slack_tries: tries, slack_status: tries >= 10 ? 'failed' : 'pending' });
    });
  }
}

// Run once from the Apps Script editor (pick slackTestPost, press Run) after pasting the Slack
// keys into Script Properties. Posts one short test message, so you can see it reaches the channel.
function slackTestPost() {
  const mode = slackMode();
  if (mode === 'off') throw new Error('Slack is off. Add SLACK_WEBHOOK_URL (or the bot keys) in Project Settings > Script Properties first.');
  const msg = { text: `:white_check_mark: Walk-in tracker test post. New walk-ins will show up here with the NetID and a link: ${appConfig().appUrl}` };
  if (mode === 'bot') {
    slackApi('chat.postMessage', Object.assign({ channel: appConfig().slackChannel, unfurl_links: false }, msg));
  } else {
    const r = UrlFetchApp.fetch(appConfig().slackWebhookUrl, { method: 'post', contentType: 'application/json', payload: JSON.stringify(msg), muteHttpExceptions: true });
    // Slack answers a bad webhook with a short reason (no_service, channel_is_archived, ...).
    if (r.getResponseCode() >= 300) throw new Error(`Slack said ${r.getResponseCode()} ${r.getContentText()}`);
  }
  console.log(`Slack test post sent (${mode}).`);
  return 'sent';
}

// Bring an existing post up to date after any change.
function slackRefresh(id) {
  if (slackMode() !== 'bot') return;
  const w = decorate(findWalkin(id));
  if (!w || !w.slack_ts) return;
  try {
    slackApi('chat.update', Object.assign({ channel: w.slack_channel, ts: w.slack_ts }, slackMessage(w, true)));
    if (w.slack_status === 'stale') Db.locked(() => Db.update('walkins', findWalkin(id), { slack_status: 'sent' }));
  } catch (e) {
    console.warn(`Slack update for walk-in ${id} failed: ${e.message}`);
    if (!/message_not_found|channel_not_found|cant_update_message/.test(e.message)) {
      Db.locked(() => Db.update('walkins', findWalkin(id), { slack_status: 'stale' }));
    }
  }
}

// Timed job: send anything that didn't go out, and fix posts that missed an update.
function slackRetry() {
  if (slackMode() === 'off') return;
  Db.read('walkins', RECENT_ROWS).filter((w) => w.slack_status === 'pending').slice(0, 20).forEach((w) => slackSend(w.id));
  Db.read('walkins', RECENT_ROWS).filter((w) => w.slack_status === 'stale').slice(0, 20).forEach((w) => slackRefresh(w.id));
}

// ---------- Who pressed the button? ----------
// Link Slack's member ID to a consultant on our list: 1) already linked to that ID, else
// 2) Slack profile email matches their sign-in email, else 3) same NetID across @rutgers.edu and
// @scarletmail.rutgers.edu. Admins can link anyone by hand on the Admin page.
const NETID_DOMAINS = ['rutgers.edu', 'scarletmail.rutgers.edu'];
function consultantForSlack(slackUserId) {
  const users = Db.read('users');
  const linked = users.filter((u) => u.slack_user_id === slackUserId)[0];
  if (linked) return linked.active ? linked : null;
  let email = '';
  try {
    const info = slackApi('users.info', { user: slackUserId });
    email = String((info.user && info.user.profile && info.user.profile.email) || '').toLowerCase();
  } catch (e) {
    console.warn(`Slack user lookup failed: ${e.message}`);
  }
  if (!email) return null;
  const free = users.filter((u) => u.active && !u.slack_user_id);
  let matches = free.filter((u) => u.email === email);
  const parts = email.split('@');
  if (!matches.length && NETID_DOMAINS.indexOf(parts[1]) >= 0) {
    matches = free.filter((u) => NETID_DOMAINS.some((d) => u.email === `${parts[0]}@${d}`));
  }
  if (matches.length !== 1) return null;
  const email0 = matches[0].email;
  Db.locked(() => Db.update('users', Db.find('users', (u) => u.email === email0), { slack_user_id: slackUserId }));
  return matches[0];
}

const NOT_LINKED = "Your Slack account isn't linked to a walk-in tracker consultant. Ask an admin to add you, or to link your Slack member ID on the Admin page.";

// A private note to the person who clicked, under the post.
function slackTell(payload, text) {
  try {
    if (payload.response_url) {
      UrlFetchApp.fetch(payload.response_url, {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        payload: JSON.stringify({ response_type: 'ephemeral', replace_original: false, text }),
      });
    } else {
      slackApi('chat.postEphemeral', { channel: (payload.channel && payload.channel.id) || appConfig().slackChannel, user: payload.user.id, text });
    }
  } catch (e) {
    console.warn(`Slack private note failed: ${e.message}`);
  }
}

// Is this request really from our Slack app? Apps Script can't see request headers, so Slack's
// signature can't be checked here. Instead: the app's verification token (inside every payload)
// must match, and (if set) so must the workspace ID. The clicker must also be on the consultant list.
function slackTrusted(payload) {
  const c = appConfig();
  if (!c.slackVerificationToken || payload.token !== c.slackVerificationToken) return false;
  if (c.slackTeamId && !(payload.team && payload.team.id === c.slackTeamId)) return false;
  return true;
}

// A button press or Enter in the ticket box.
function slackInteraction(payload) {
  if (payload.type !== 'block_actions') return;
  const action = (payload.actions || [])[0];
  if (!action) return;
  let id;
  if (action.action_id === 'ticket') id = Number(String(action.block_id || '').split('-')[1]);
  else id = Number(action.value);
  if (!id) return;

  const me = consultantForSlack(payload.user.id);
  if (!me) return slackTell(payload, NOT_LINKED);

  const r = Db.locked(() => {
    const w = findWalkin(id);
    if (!w) return { error: 'That walk-in no longer exists.' };
    if (action.action_id === 'claim') return actOn(id, 'claim', me.email, {}, 'slack', me.role);
    const no = notAllowed('update', w, me.email, me.role);
    if (no) return { error: no };
    if (action.action_id === 'ticket') return actOn(id, 'update', me.email, { ticket: action.value || '' }, 'slack', me.role);
    if (action.action_id === 'resolve') {
      if (!w.ticket && appConfig().requireTicket) return { error: 'Type the ServiceNow ticket in the box and press Enter first.' };
      return actOn(id, 'resolve', me.email, {}, 'slack', me.role);
    }
    return {};
  });
  slackRefresh(id);
  if (r.error) slackTell(payload, r.error);
}
