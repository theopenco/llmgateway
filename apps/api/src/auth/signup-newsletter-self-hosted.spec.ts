import { afterEach, beforeEach, expect, test, vi } from "vitest";

import {
	newAddress,
	newsletterRecipients,
	sentMails,
	signUp,
	stubNewsletterEnv,
} from "@/testing-signup-newsletter.js";
import { send, TEST_PASSWORD } from "@/testing-unverified.js";
import { deleteAll } from "@/testing.js";

// Without a confirmation step the box works as it always did: its mail goes
// out at sign-up.

vi.hoisted(() => {
	delete process.env.HOSTED;
});

const provider = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("@llmgateway/shared/email", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getResendClient: () => ({ emails: provider }),
}));

const newsletters = async () => await newsletterRecipients(provider.send);

const signIn = async (email: string) =>
	await send("POST", "/auth/sign-in/email", { email, password: TEST_PASSWORD });

beforeEach(async () => {
	await deleteAll();
	provider.send.mockReset().mockResolvedValue({ data: { id: "mail" } });
	stubNewsletterEnv();
});

afterEach(async () => {
	await sentMails(provider.send);
	vi.unstubAllEnvs();
	await deleteAll();
});

test.each([true, false])(
	"a ticked box sends one mail at sign-up (admin address: %s)",
	async (isAdmin) => {
		const address = newAddress();
		vi.stubEnv("ADMIN_EMAILS", isAdmin ? address : "");
		expect((await signUp(address, { newsletter: true })).status).toBe(200);
		expect(await newsletters()).toEqual([address]);
		expect((await signIn(address)).status).toBe(200);
		expect(await newsletters()).toEqual([address]);
	},
);

test("an empty box sends none", async () => {
	const address = newAddress();
	expect((await signUp(address, { newsletter: false })).status).toBe(200);
	expect((await signIn(address)).status).toBe(200);
	expect(await sentMails(provider.send)).toEqual([]);
});

test("sign-up works without a configured newsletter", async () => {
	vi.stubEnv("RESEND_NEWSLETTER_TOPIC_ID", "");
	expect((await signUp(newAddress(), { newsletter: true })).status).toBe(200);
	expect(await sentMails(provider.send)).toEqual([]);
});
