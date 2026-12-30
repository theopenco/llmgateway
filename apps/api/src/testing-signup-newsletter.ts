import { randomInt, randomUUID } from "node:crypto";

import { vi } from "vitest";

import { drainBackgroundTasks } from "@/lib/background-tasks.js";
import { NEWSLETTER_CONFIRM_SUBJECT } from "@/lib/newsletter.js";
import { send, TEST_PASSWORD } from "@/testing-unverified.js";

/** What the mail provider's client got, below everything that could hide it. */
export interface SentMail {
	to: string[];
	subject: string;
	html?: string;
	text?: string;
}

/** Not a reserved domain, which production mail skips. */
export const newAddress = () => `newsletter-${randomUUID()}@mail-test.dev`;

/** Production mail and a configured newsletter. */
export function stubNewsletterEnv(): void {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("RESEND_API_KEY", "test");
	vi.stubEnv("RESEND_NEWSLETTER_TOPIC_ID", "topic-newsletter");
	vi.stubEnv("GATEWAY_API_KEY_HASH_SECRET", "test-hash-value");
}

/** Signs up as the form does. Every sign-up comes from its own IP address. */
export async function signUp(
	email: string,
	body: Record<string, unknown> = {},
): Promise<Response> {
	return await send(
		"POST",
		"/auth/sign-up/email",
		{ email, password: TEST_PASSWORD, name: "New Member", ...body },
		{ "x-forwarded-for": `198.18.${randomInt(256)}.${randomInt(1, 255)}` },
	);
}

/** Every mail sent so far, once the work behind the answers is done. */
export async function sentMails(
	provider: ReturnType<typeof vi.fn>,
): Promise<SentMail[]> {
	await drainBackgroundTasks(3000);
	return provider.mock.calls.map(([mail]) => mail as SentMail);
}

/** Who got the newsletter's confirmation mail, in order. */
export async function newsletterRecipients(
	provider: ReturnType<typeof vi.fn>,
): Promise<string[]> {
	return (await sentMails(provider))
		.filter(({ subject }) => subject === NEWSLETTER_CONFIRM_SUBJECT)
		.flatMap(({ to }) => to);
}
