import { expect, test } from "@playwright/test";

const api = process.env.PW_API_URL ?? "http://localhost:4002";
const org = "test-org-id";

test.beforeEach(async ({ page, baseURL }) => {
	test.skip(
		!/^http:\/\/(localhost|127\.0\.0\.1):/.test(baseURL ?? ""),
		"Seeded local stack only",
	);
	const login = await page.request.post(`${api}/auth/sign-in/email`, {
		data: { email: "admin@example.com", password: "admin@example.com" },
	});
	expect(login.ok()).toBe(true);
});

const deepinfra = "deepinfra/qwen3-tts-1.7b";
const together = "together-ai/qwen3-tts-1.7b";
const orpheus = "groq/orpheus-v1-english";

for (const [title, expected] of [
	[
		"each provider gets its own spelling, DeepInfra first",
		[
			[deepinfra, "Serena"],
			[together, "serena"],
		],
	],
	[
		"each provider gets its own spelling, Together first",
		[
			[together, "serena"],
			[deepinfra, "Serena"],
		],
	],
	[
		"a model without the voice gets its default",
		[
			[deepinfra, "Serena"],
			[orpheus, "troy"],
		],
	],
] as const) {
	test("comparison sends the picked voice: " + title, async ({ page }) => {
		const sent: { model: string; voice: string }[] = [];
		await page.route("**/api/audio", (route) => {
			const { model, voice } = route.request().postDataJSON();
			sent.push({ model, voice });
			return route.fulfill({ status: 503, json: { error: "No audio" } });
		});
		const models = expected.map(([model]) => model).join(",");
		await page.goto(`/audio?orgId=${org}&model=${models}&compare=1`);
		const picker = page.getByRole("combobox", { name: "Voice", exact: true });
		await expect(picker).toContainText("Vivian");
		await picker.click();
		await page.getByRole("option", { name: /^Serena/ }).click();
		await expect(picker).toContainText("Serena");
		const box = page.getByRole("textbox", { name: "Speech text" });
		await box.fill("A short test clip");
		await box.press("Enter");
		await expect.poll(() => sent.length).toBe(expected.length);
		const byModel = Object.fromEntries(
			sent.map(({ model, voice }) => [model, voice]),
		);
		expect(byModel).toEqual(Object.fromEntries(expected));
	});
}
