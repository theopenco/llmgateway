# CRM integrations (Gmail, Google Calendar)

The admin CRM (`/crm` in `ee/admin`) reads and sends mail and lists
meetings for an account without leaving the account page. Connections are made
once at `/crm/settings` and stored in `crm_integration`, sealed with the
connector cipher (`GATEWAY_API_KEY_HASH_SECRET` keyring). Mail sent from the
CRM and every held meeting with an account contact land in the account's
activity feed (`crm_activity.external_ref` keeps them idempotent).

## Gmail

- OAuth client: `CRM_GOOGLE_CLIENT_ID` / `CRM_GOOGLE_CLIENT_SECRET` (no
  fallback to the Lounge client, which lacks the CRM callback). The client
  needs `{API_URL}/admin/crm/integrations/gmail/callback` among its
  redirect URIs, the Gmail API enabled, and the `gmail.readonly` and
  `gmail.send` scopes on the consent screen. Both scopes are restricted, so
  keep the consent screen **Internal** (Workspace users only): no verification
  and no 100-user cap. Hosted uses the dedicated GCP project
  `llmgateway-crm` (Google Auth Platform → Clients → "LLM Gateway CRM
  (admin)"), not the Lounge connectors client.
- Connecting signs in as the mailbox itself. Gmail delegation is not exposed
  by the API, so a shared inbox such as `contact@` is connected by signing in
  as that account and ticking "Let teammates send from it".
- Every connected mailbox is searched for threads with the account's people
  (members, contact-form senders, billing address, hand-added contacts) and
  shown to all admins; sending needs the mailbox to be yours or shared.
- Replies keep the Gmail thread (`threadId`, `In-Reply-To`, `References`).

## Send guard and outreach routing

Every email to a known contact (CRM mail, Growth sends, contact-form replies,
admin `/send-email`) passes `apps/api/src/lib/outreach-guard.ts` first, under
a per-contact and per-account lock in Redis (held for the whole send, with no
database connection): a second send to the same contact meanwhile gets a 409.
Every recipient is checked before anything is enforced, so a 409 lists all
reasons. Send bodies reject unknown fields, so there is no Bcc. It refuses
with a 409 (`Send blocked: …`) when:

- any CRM account an address belongs to (a prospect's own account, the one
  the address resolves to, any account listing it as a contact) is `lost`, or
  a `customer` and the email starts a new thread;
- a recipient sent us a message (Gmail in any connected mailbox, the CRM
  feed, a Growth reply or a contact-form inquiry, under any address variant)
  that the compose view did not show. The view's `draftToken` lists, per
  person, the newest message it displayed: a thread view its senders, the
  account mail view each thread's last sender, the Growth panel the replies it
  lists (under whoever wrote each), the contact-form page that inquiry.
  A rejected or unconfirmed inquiry is not theirs. Auto-replies and bounces
  never count, on either side, here or below: one that follows our email does
  not end the waiting period. The guard pages back through up to 100 of them
  per mailbox to find a person's own message, and refuses if it cannot. Account email (`/send-email`) has no compose view, so
  there the newest message must be older than our last email to that person;
- for new outreach, anyone at the company wrote after our last email to it; an
  email to only an outsider, in Gmail or the CRM feed, is not one. A reply to a person's own message or inquiry is not held up by what a
  colleague wrote;
- the contact (matched by mailbox: case, `+tag` and Gmail dots ignored) was
  emailed in the last `OUTREACH_RECENT_CONTACT_DAYS` (default 3), unless they
  answered since. An email counts for the people it went to (To, Cc or Bcc),
  not for everyone on its thread. For new outreach, anyone at the company counts. A dry-run
  Growth step is no email. A CRM mail, contact-form reply or account email that
  got no clear answer counts too ("may have been emailed on …"), but never as an
  answer to a message;
- a connected mailbox could not be checked, or its latest threads with the
  contact or company (up to five pages) hold no mail that settles the points
  above.

`override: { reason }` sends anyway; who, why and to whom are noted on the
account, or on the Growth target when there is none.
An email that went out but could not be added to the CRM feed returns 200
with a `warning`, never an error that invites a resend. When Gmail gives no
clear answer to a send (a 5xx, a timeout, an unreadable success), the error says
the email may have gone out and to check the Sent folder first; Resend's unclear
answers read the same. CRM mail, contact-form replies and account email then
leave a "Send not confirmed" email with its recipients on the account, which the
guard counts; to someone no CRM account knows there is only the message. A
Growth step stays taken: the 502, and the 428 a second send that passes the
guard gets, carry the `attemptId` to check. "It went out" (`confirmsAttempt`) and "Send anyway"
(`replacesAttempt`) name that attempt, so a late answer never settles a newer
one. A note on the target keeps the address that send went to, so "It went out"
credits it even after the target's address was changed; if that note is missing
it is refused rather than credited to someone else. Growth reads the target
again right before the send and refuses (409) if its address, status, step or
campaign changed. "Mark as sent
elsewhere" is for an email written by hand and credits the current address.
A 4xx, or a failure before the send call, sent nothing: it leaves no note and
frees the step.
Server logs around all of this hold ids and error classes only, never an
address, a subject, a reason or an error's message (`lib/log-safe.ts`).
Outreach to an address whose mailbox is on the marketing suppression list is
refused even with an override; replies and account email are not.

Growth outreach to a company already in the CRM goes out from a CRM mailbox
(by default the shared one matching `GROWTH_REPLY_TO`, or `contact@llmgateway.io`
when that is unset; refused if it is not connected and shared) with the same
unsubscribe footer and `List-Unsubscribe` headers, and counts against
`GROWTH_DAILY_SEND_LIMIT`; dry-run mode sends nothing on any route. Growth
Resend only mails cold prospects. Contact-form replies go out from
`contact@llmgateway.io` only, and are refused until that mailbox is connected
and shared. `/send-email` refuses leads and Growth prospects in either category;
only customers' account email goes through it, guarded, and email to people
sales has no record of, which is not. The bulk scripts in
`packages/scripts` skip anyone sales is talking to, read from the same book
the CRM shows (`loadCrmBook` in `@llmgateway/actions/crm`).

Mail from the domain of `GROWTH_FROM_EMAIL` counts as ours, not as a lead's,
unless it is a free mail provider's domain.

Outreach replies land in `GROWTH_REPLY_TO`. `POST /admin/growth/replies/sync`
(run when the outreach page opens and before every Growth send) matches them
to contacted prospects by sender mailbox or by the Gmail thread of a CRM send,
marks the prospect replied, clears its follow-up and logs a `gmail-in:`
activity on
its CRM account, adding a cold prospect to the CRM as a lead. Auto-replies
(by header only: `Auto-Submitted`, `X-Autoreply`, `X-Autorespond`,
`Precedence: auto_reply` or a null `Return-Path`; a subject proves nothing)
are noted on the prospect, not counted; a bounce marks the prospect bounced,
unless it names another failed address (`X-Failed-Recipients`). One that names
none counts only when we are known to have mailed the prospect, and nobody
else, in that thread. Our own mail is never a reply.
An out-of-office without those headers counts as a reply on purpose: it only
stops the sequence (and makes a cold prospect a CRM lead), and nothing is sent.
The sync reads up to 1,000 messages per search. Past that it searches each
address alone, and reports an error for one that is still over the limit. A
send's thread that was deleted in Gmail is skipped.

## Google Calendar and call briefings

- The Gmail connection also asks for `calendar.events.readonly`. Mailboxes
  connected before that scope existed show "mail only" on `/crm/settings` and
  need a reconnect.
- `/crm/calls` lists events from every connected primary calendar (next 7 to
  30 days) that have at least one attendee outside the mailbox's domain, each
  matched to a CRM account through its attendees (corporate domain, contact,
  member or lead email). Unmatched companies can be added as prospects from
  the briefing.
- The account's Meetings tab searches every connected calendar for events
  with the account's people (a year back to 90 days ahead) and mirrors held
  ones into the activity feed, keyed on the event's iCalUID.
- Calendly bookings need no separate integration: Calendly writes them into
  the host's Google calendar, so connect the host's mailbox. Events that
  appear on several connected calendars are shown once (same iCalUID).
- A briefing (`/crm/calls/<integration>/<event>`) composes the account record,
  the attendees' contact and platform data, email threads with them and recent
  activity.

## AI research

- "Research company" / "Research person" on a briefing call
  `POST /admin/crm/research`, which runs a web-search-grounded prompt through
  the gateway (`tools: [{ type: "web_search" }]`) and stores the answer as a
  `note` activity titled `AI research: …` on the account, with the cited
  URLs appended.
- Config: `CRM_RESEARCH_GATEWAY_API_KEY` (a gateway API key on the company
  org; falls back to `SUPPORT_CHAT_API_KEY`) and `CRM_RESEARCH_MODEL`
  (default `openai/gpt-5.2`, any model with native web search).
