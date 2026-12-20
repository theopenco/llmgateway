/* eslint-disable no-console */
/**
 * Send a one-off email to a DevPass audience:
 *
 *   active     Everyone whose plan still runs, including a cancelled plan
 *              inside its paid period. The default.
 *   past       People who paid for a plan once and have none now (win-back).
 *   past-due   Running plans whose last renewal payment failed.
 *
 * Every audience leaves out deactivated users, unverified addresses, and
 * organizations that are disabled, deleted or flagged as high risk. Recipients
 * are de-duplicated by email, and addresses that unsubscribed from marketing
 * email are skipped.
 *
 * Usage:
 *   # dry run: print the resolved recipient list and exit without sending
 *   pnpm --filter @llmgateway/scripts send-devpass --audience=past --dry-run
 *
 *   # actually send
 *   RESEND_API_KEY=re_xxx pnpm --filter @llmgateway/scripts send-devpass \
 *     --audience=past --subject="Unused DevPass allowance now carries over" \
 *     --body=body.txt
 *
 * Flags:
 *   --audience=...    active (default), past or past-due.
 *   --subject="..."   Email subject line (required to send).
 *   --body=path.txt   Path to a UTF-8 text file with the email body (required to send).
 *   --dry-run         Resolve recipients and print them, but do not send.
 *
 * Environment:
 *   RESEND_API_KEY    Required to actually send (not needed for --dry-run).
 *   DATABASE_URL      Defaults to local postgres if unset.
 */

import { readFileSync } from "fs";

import { Resend } from "resend";

import {
	parseSendArgs,
	selectDevPassAudience,
	type DevPassAudience,
	type DevPassMembership,
	type SendArgs,
} from "./devpass-audiences.js";
import { loadDevPassMemberships } from "./devpass-memberships.js";
import { sendMarketingBatch } from "./marketing-email.js";

const RATE_LIMIT_DELAY_MS = 600;

type Recipient = DevPassMembership;

function describe(recipient: Recipient, audience: DevPassAudience): string {
	if (audience === "past") {
		return "had a plan, none now";
	}
	const plan = recipient.cancelled
		? `${recipient.devPlan}, cancelled, active until ${recipient.expiresAt?.toISOString() ?? "?"}`
		: `${recipient.devPlan}, active`;
	return audience === "past-due" ? `${plan}, renewal payment failed` : plan;
}

async function main() {
	let args: SendArgs;
	try {
		args = parseSendArgs(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	}
	const { audience, subject, bodyPath, dryRun } = args;

	const recipients = selectDevPassAudience(
		await loadDevPassMemberships(),
		audience,
		new Date(),
	);
	console.log(`Found ${recipients.length} "${audience}" DevPass recipient(s).`);

	if (dryRun) {
		for (const r of recipients) {
			console.log(`- ${r.email} (${describe(r, audience)})`);
		}
		console.log("\nDry run: no emails sent.");
		return;
	}

	if (!subject) {
		console.error('Missing --subject. Pass --subject="..." to send.');
		process.exit(1);
	}
	if (!bodyPath) {
		console.error("Missing --body. Pass --body=path/to/body.txt to send.");
		process.exit(1);
	}
	if (!process.env.RESEND_API_KEY) {
		console.error("Missing RESEND_API_KEY environment variable.");
		process.exit(1);
	}

	const body = readFileSync(bodyPath, "utf-8");
	const resend = new Resend(process.env.RESEND_API_KEY);

	// Skips unsubscribed addresses and anyone sales is talking to: those go
	// through the CRM or Growth, where the send guard runs.
	const { sent, failed, skipped } = await sendMarketingBatch(
		resend,
		recipients.map((recipient) => ({
			to: recipient.email,
			subject,
			text: body,
		})),
		RATE_LIMIT_DELAY_MS,
	);

	console.log(`\nDone. Sent: ${sent}, Failed: ${failed}, Skipped: ${skipped}.`);
}

void main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
