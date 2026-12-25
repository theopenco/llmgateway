/* eslint-disable no-console */
// JSON Schema:
// [
//   {
//     "email": "user@example.com",
//     "first_name": "John",
//     "last_name": "Doe",
//     "email_subject": "Subject line",
//     "email_content": "Email body text"
//   }
// ]
//
// Usage: RESEND_API_KEY=re_xxx npx tsx send.ts emails.json

import { readFileSync } from "fs";

import { Resend } from "resend";
import { z } from "zod";

import { sendMarketingBatch } from "./marketing-email.js";

const resend = new Resend(process.env.RESEND_API_KEY);

const EmailRowSchema = z.object({
	email: z.string().email(),
	first_name: z.string(),
	last_name: z.string(),
	email_subject: z.string().min(1),
	email_content: z.string().min(1),
});

const EmailsSchema = z.array(EmailRowSchema);

async function sendEmails(jsonPath: string) {
	const content = readFileSync(jsonPath, "utf-8");
	const parsed = JSON.parse(content);

	const result = EmailsSchema.safeParse(parsed);
	if (!result.success) {
		console.error("Invalid JSON schema:", result.error.format());
		process.exit(1);
	}

	const rows = result.data;
	console.log(`Found ${rows.length} valid emails`);

	// Skips unsubscribed addresses and anyone sales is talking to: those go
	// through the CRM or Growth, where the send guard runs.
	const done = await sendMarketingBatch(
		resend,
		rows.map((row) => ({
			to: row.email,
			subject: row.email_subject,
			text: row.email_content,
		})),
	);
	console.log(
		`Done. Sent: ${done.sent}, Failed: ${done.failed}, Skipped: ${done.skipped}.`,
	);
}

void sendEmails(process.argv[2] || "emails.json");
