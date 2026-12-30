import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const api = process.env.PW_API_URL ?? "http://localhost:4002";
const org = "test-org-id";

const deepinfra = "deepinfra/qwen3-tts-1.7b";
const together = "together-ai/qwen3-tts-1.7b";
const orpheus = "groq/orpheus-v1-english";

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

const voicePicker = (page: Page) =>
	page.getByRole("combobox", { name: "Voice", exact: true });

async function open(page: Page, model: string) {
	await page.goto(`/audio?orgId=${org}&model=${model}`);
	await expect(voicePicker(page)).toContainText("Vivian");
}

async function pickSerena(page: Page) {
	await voicePicker(page).click();
	await page.getByRole("option", { name: /^Serena/ }).click();
	await expect(voicePicker(page)).toContainText("Serena");
}

async function sentRequest(page: Page) {
	const sent: { model: string; voice: string }[] = [];
	await page.route("**/api/audio", (route) => {
		const { model, voice } = route.request().postDataJSON();
		sent.push({ model, voice });
		return route.fulfill({ status: 503, json: { error: "No audio" } });
	});
	const box = page.getByRole("textbox", { name: "Speech text" });
	await box.fill("A short test clip");
	await box.press("Enter");
	await expect.poll(() => sent.length).toBe(1);
	return sent[0];
}

for (const [title, from, to, voice] of [
	["keeps the voice, DeepInfra to Together", deepinfra, together, "serena"],
	["keeps the voice, Together to DeepInfra", together, deepinfra, "Serena"],
	["without the voice picks its default", deepinfra, orpheus, "troy"],
] as const) {
	test("switching to a model " + title, async ({ page }) => {
		await open(page, from);
		await pickSerena(page);
		await page.getByRole("combobox", { name: /^Select model:/ }).click();
		await page.getByRole("button", { name: "Filter models" }).click();
		await page.getByRole("switch", { name: "One row per model" }).click();
		await page.keyboard.press("Escape");
		await page
			.getByRole("combobox", { name: "Search models" })
			.fill(to.split("/")[1]);
		await page.locator(`[role="option"][data-model="${to}"]`).click();
		await expect(page).toHaveURL((url) => url.searchParams.get("model") === to);
		await expect(voicePicker(page)).toContainText(new RegExp(voice, "i"));
		expect(await sentRequest(page)).toEqual({ model: to, voice });
	});
}

// The clip's own provider is gone, so the page restores the selected one.
for (const [title, model, saved, picksSerena, voice] of [
	["restores its voice on DeepInfra", deepinfra, "serena", false, "Serena"],
	["restores its voice on Together", together, "Serena", false, "serena"],
	["never sets a missing voice", deepinfra, "alloy", true, "Serena"],
] as const) {
	test("reopening a clip " + title, async ({ page }) => {
		const entry = {
			id: "saved-clip",
			prompt: "Saved intro",
			createdAt: new Date().toISOString(),
			voice: saved,
			models: [
				{
					modelId: "retired/qwen3-tts-1.7b",
					modelName: "Former voice",
					audio: { base64: "YQ==", mediaType: "audio/mpeg" },
					voice: saved,
				},
			],
		};
		await page.route("**/playground/audio-history**", (route) =>
			route.fulfill({ json: { items: [entry] } }),
		);
		await open(page, model);
		if (picksSerena) {
			await pickSerena(page);
		}
		await page.getByText(entry.prompt).click();
		await expect(page).toHaveURL(
			(url) => url.searchParams.get("id") === entry.id,
		);
		await expect(
			page.getByRole("button", { name: "Download Former voice audio" }),
		).toBeVisible();
		await expect(voicePicker(page)).toContainText("Serena");
		expect(await sentRequest(page)).toEqual({ model, voice });
	});
}
