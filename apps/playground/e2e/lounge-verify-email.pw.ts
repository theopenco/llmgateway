import { expect, test } from "@playwright/test";

import {
	EMAIL_NOT_VERIFIED_CODE,
	EMAIL_NOT_VERIFIED_MESSAGE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
} from "@llmgateway/shared/unverified-accounts";

import type { Page, Route } from "@playwright/test";

const api = process.env.PW_API_URL ?? "http://localhost:4002";
const context = "orgId=test-org-id&projectId=test-project-id";
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

/** Shows the seeded, verified account to the page as it needs to be. */
async function setVerified(page: Page, emailVerified: boolean) {
	await page.route("**/user/me", async (route) => {
		if (route.request().method() !== "GET") {
			await route.fallback();
			return;
		}
		const response = await route.fetch();
		const body = await response.json();
		await route.fulfill({
			response,
			json: { ...body, user: { ...body.user, emailVerified } },
		});
	});
}

test.beforeEach(async ({ page, baseURL }) => {
	test.skip(
		!/^http:\/\/(localhost|127\.0\.0\.1):/.test(baseURL ?? ""),
		"Requires a seeded local stack",
	);
	const signIn = await page.request.post(`${api}/auth/sign-in/email`, {
		data: { email: "admin@example.com", password: "admin@example.com" },
	});
	expect(signIn.ok()).toBe(true);
	await setVerified(page, false);
});

const dialogOf = (page: Page) =>
	page.getByRole("dialog", { name: /Verify your email|Change your email/ });

const stream = (route: Route, chunks: object[]) =>
	route.fulfill({
		contentType: "text/event-stream",
		headers: { "x-vercel-ai-ui-message-stream": "v1" },
		body: `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
	});

const refuseInStream = (route: Route, errorText: string) =>
	stream(route, [{ type: "start" }, { type: "error", errorText }]);

/** The composer sends nothing until the account has loaded. */
const accountLoaded = (page: Page) =>
	expect(
		page.getByRole("button", { name: /admin@example\.com/ }),
	).toBeVisible();

async function send(page: Page, text: string) {
	await accountLoaded(page);
	const box = page.getByPlaceholder("Message").first();
	await box.fill(text);
	await box.press("Enter");
}

/** Long enough for a dialog that should not open. */
async function expectNoDialog(page: Page) {
	await page.waitForTimeout(500);
	await expect(dialogOf(page)).toHaveCount(0);
}

/** A member reads about their own address, not about an API key. */
async function expectOwnWording(page: Page) {
	await expect(
		page.getByText(EMAIL_NOT_VERIFIED_MESSAGE).first(),
	).toBeVisible();
	await expect(page.getByText(KEY_EMAIL_NOT_VERIFIED_MESSAGE)).toHaveCount(0);
}

async function chatIdOf(page: Page) {
	await expect(page).toHaveURL(/[?&]id=/);
	return new URL(page.url()).searchParams.get("id");
}

async function storedRoles(page: Page, chatId: string | null) {
	const stored = await page.request.get(`${api}/chats/${chatId}`);
	const { messages } = await stored.json();
	return messages.map(({ role }: { role: string }) => role);
}

/** How the Lounge's own routes pass on that the gateway refused the key. */
const refuseFromRoute = (route: Route) =>
	route.fulfill({
		status: 403,
		json: { error: KEY_EMAIL_NOT_VERIFIED_MESSAGE },
	});

for (const [when, refuse] of [
	[
		"in the reply stream",
		(route: Route) => refuseInStream(route, KEY_EMAIL_NOT_VERIFIED_MESSAGE),
	],
	[
		"before the reply",
		(route: Route) =>
			route.fulfill({
				status: 400,
				body: JSON.stringify({ error: EMAIL_NOT_VERIFIED_MESSAGE }),
			}),
	],
] as const) {
	test(`a chat refused ${when} opens the dialog and keeps the prompt`, async ({
		page,
	}) => {
		let refused = true;
		await page.route("**/api/chat", (route) =>
			refused
				? refuse(route)
				: stream(route, [
						{ type: "start" },
						{ type: "text-start", id: "reply" },
						{ type: "text-delta", id: "reply", delta: "Sow the beans." },
						{ type: "text-end", id: "reply" },
						{ type: "finish", finishReason: "stop" },
					]),
		);
		await page.goto(`/?${context}`);
		const prompt = `Plan the garden ${Date.now()}`;
		await send(page, prompt);
		await expect(dialogOf(page).getByText("admin@example.com")).toBeVisible();
		await page.keyboard.press("Escape");

		const log = page.getByRole("log");
		await expect(log.getByRole("alert")).toContainText(
			EMAIL_NOT_VERIFIED_MESSAGE,
		);
		await expect(log.getByText(prompt)).toBeVisible();
		expect(await storedRoles(page, await chatIdOf(page))).toEqual(["user"]);

		refused = false;
		await log.getByRole("button", { name: "Retry", exact: true }).click();
		await expect(log.getByText("Sow the beans.")).toBeVisible();
		await expectNoDialog(page);
	});
}

test("a refusal in a chat that is off screen opens the dialog once", async ({
	page,
}) => {
	const held: Route[] = [];
	await page.route("**/api/chat", (route) => {
		held.push(route);
	});
	await page.goto(`/?${context}`);
	await send(page, "Plan the pond");
	await expect.poll(() => held.length).toBe(1);
	const chatId = await chatIdOf(page);
	await page
		.getByRole("navigation", { name: "Studios" })
		.getByRole("link", { name: "Image Studio", exact: true })
		.click();
	await expect(page).toHaveURL(/\/image/);
	await expect(page.getByRole("log")).toHaveCount(0);

	await refuseInStream(held[0], KEY_EMAIL_NOT_VERIFIED_MESSAGE);
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
	await page.keyboard.press("Escape");
	await expectNoDialog(page);
	expect(await storedRoles(page, chatId)).toEqual(["user"]);
});

test("refused comparison panels open one dialog and keep the typed address", async ({
	page,
}) => {
	const held: Route[] = [];
	await page.route("**/api/chat", (route) => {
		held.push(route);
	});
	await page.goto(
		`/?${context}&model=auto,openai/gpt-5.4-nano,openai/gpt-4o-mini&compare=1`,
	);
	await expect(page.getByPlaceholder("Message")).toHaveCount(3);
	await send(page, "Compare the harvest");
	await expect.poll(() => held.length).toBe(3);
	await refuseInStream(held[1], KEY_EMAIL_NOT_VERIFIED_MESSAGE);
	const dialog = dialogOf(page);
	await dialog.getByRole("button", { name: "Change email address" }).click();
	const address = dialog.getByLabel("New email address");
	await address.fill("right@example.com");
	const loaded = page.waitForResponse("**/user/me");
	await Promise.all(
		[held[0], held[2]].map((route) =>
			refuseInStream(route, KEY_EMAIL_NOT_VERIFIED_MESSAGE),
		),
	);
	await expect(page.getByRole("alert", { includeHidden: true })).toContainText(
		Array(3).fill(EMAIL_NOT_VERIFIED_MESSAGE),
	);
	await Promise.race([loaded, page.waitForTimeout(500)]);
	await expect(address).toHaveValue("right@example.com");
	await page.keyboard.press("Escape");
	await expectNoDialog(page);
});

test("a verified account reads why its request was refused", async ({
	page,
}) => {
	await setVerified(page, true);
	await page.route("**/api/chat", (route) =>
		refuseInStream(route, KEY_EMAIL_NOT_VERIFIED_MESSAGE),
	);
	await page.goto(`/?${context}`);
	await accountLoaded(page);
	const lookedUp = page.waitForResponse("**/user/me");
	await send(page, "Plan the garden");
	await expect(page.getByRole("log").getByRole("alert")).toContainText(
		KEY_EMAIL_NOT_VERIFIED_MESSAGE,
	);
	await lookedUp;
	await expectNoDialog(page);

	await startCouncil(page);
	await expect(
		page.getByRole("alert").filter({ hasText: KEY_EMAIL_NOT_VERIFIED_MESSAGE }),
	).toBeVisible();
	await expectNoDialog(page);
});

test("another refusal keeps its own message and opens no dialog", async ({
	page,
}) => {
	const message = "This model is not allowed for your key.";
	await page.route("**/api/chat", (route) =>
		route.fulfill({ status: 403, body: JSON.stringify({ error: message }) }),
	);
	await page.goto(`/?${context}`);
	await send(page, "Plan the garden");
	await expect(page.getByRole("log").getByRole("alert")).toContainText(message);
	await expectNoDialog(page);

	await startCouncil(page);
	await expect(
		page.getByRole("alert").filter({ hasText: message }),
	).toBeVisible();
	await expectNoDialog(page);
});

async function startCouncil(page: Page) {
	await page.goto(`/group?${context}`);
	for (const [model, name] of [
		["gpt-4o-mini", "GPT-4o Mini"],
		["gpt-4o", "GPT-4o"],
	]) {
		await page
			.getByRole("combobox")
			.filter({ hasText: "Invite a model…" })
			.click();
		await page.getByPlaceholder("Search models...").fill(model);
		await page
			.getByRole("dialog")
			.getByText(name, { exact: true })
			.first()
			.click();
	}
	await page
		.getByRole("textbox", { name: "Bring a question to the table" })
		.fill("Debate whether to launch early.");
	await page.getByRole("button", { name: "Start discussion" }).click();
}

for (const [when, refuse] of [
	[
		"before the reply",
		(route: Route) =>
			route.fulfill({
				status: 403,
				body: JSON.stringify({ error: KEY_EMAIL_NOT_VERIFIED_MESSAGE }),
			}),
	],
	[
		"in the reply stream",
		(route: Route) => refuseInStream(route, KEY_EMAIL_NOT_VERIFIED_MESSAGE),
	],
] as const) {
	test(`council opens the verification dialog when refused ${when}`, async ({
		page,
	}) => {
		let requests = 0;
		await page.route("**/api/chat", (route) => {
			requests++;
			return refuse(route);
		});
		await startCouncil(page);
		await expect(dialogOf(page)).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(
			page.getByRole("alert").filter({ hasText: EMAIL_NOT_VERIFIED_MESSAGE }),
		).toBeVisible();
		const log = page.getByRole("log");
		await expect(log).toContainText("Debate whether to launch early.");

		await page.getByRole("button", { name: "Continue discussion" }).click();
		await expect(dialogOf(page)).toBeVisible();
		expect(requests).toBe(2);
	});
}

test("a refused document can be sent again until it is read", async ({
	page,
}) => {
	let answer: "refused" | "unavailable" | "read" = "refused";
	const documents: string[] = [];
	await page.route("**/api/ocr", (route) => {
		documents.push(route.request().postDataJSON().document.document_name);
		if (answer === "read") {
			return route.fulfill({
				json: { pages: [{ markdown: "Sow in April." }] },
			});
		}
		return answer === "refused"
			? route.fulfill({
					status: 403,
					json: { error: { message: KEY_EMAIL_NOT_VERIFIED_MESSAGE } },
				})
			: route.fulfill({
					status: 502,
					json: { error: { message: "Try again later" } },
				});
	});
	await page.goto(`/?${context}&model=mistral-ocr-latest`);
	await page
		.locator('input[type="file"]')
		.first()
		.setInputFiles({
			name: "plan.pdf",
			mimeType: "application/pdf",
			buffer: Buffer.from("%PDF-1.4"),
		});
	await expect(page.getByText("plan.pdf")).toBeVisible();
	await accountLoaded(page);
	await page.locator('form button[type="submit"]').click();
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
	await page.keyboard.press("Escape");

	const log = page.getByRole("log");
	const retry = log.getByRole("button", { name: "Retry", exact: true });
	answer = "unavailable";
	await retry.click();
	await expect(log.getByRole("alert")).toContainText("Try again later");
	answer = "read";
	await retry.click();
	await expect(log.getByText("Sow in April.")).toBeVisible();
	await expect(retry).toHaveCount(0);
	await expect(log.getByText("plan.pdf")).toHaveCount(1);
	expect(documents).toEqual(Array(3).fill("plan.pdf"));
});

/** How the API passes on that the gateway refused the account's key. */
const refuseFromApi = (route: Route) =>
	route.request().method() === "POST"
		? route.fulfill({
				status: 403,
				headers: {
					"Access-Control-Allow-Origin": new URL(route.request().frame().url())
						.origin,
					"Access-Control-Allow-Credentials": "true",
				},
				json: {
					error: true,
					status: 403,
					message: KEY_EMAIL_NOT_VERIFIED_MESSAGE,
				},
			})
		: route.fallback();

test("a refused skill generation keeps the description", async ({ page }) => {
	await page.route("**/skills/generate", refuseFromApi);
	await page.goto(`/skills?${context}`);
	await page
		.getByRole("button", { name: /New Skill/ })
		.first()
		.click();
	await page.getByRole("menuitem", { name: "Generate with AI" }).click();
	const description = page.getByRole("dialog").getByRole("textbox");
	await description.fill("Plan a vegetable garden");
	await page.getByRole("button", { name: "Generate & save" }).click();
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
	await page.keyboard.press("Escape");
	await expect(dialogOf(page)).toHaveCount(0);
	await expect(description).toHaveValue("Plan a vegetable garden");
});

async function createProject(page: Page) {
	await page.goto(`/projects?${context}`);
	await page
		.getByRole("button", { name: /new project|create your first project/i })
		.first()
		.click();
	const create = page.getByRole("dialog");
	await create.getByLabel("Name").fill(`Garden ${Date.now()}`);
	await create.getByRole("button", { name: /create/i }).click();
}

test("a refused project file opens the dialog", async ({ page }) => {
	await page.route("**/chat-projects/*/files", refuseFromApi);
	await createProject(page);
	await expect(
		page.getByText("Upload PDF, CSV, text, or markdown files"),
	).toBeVisible();
	await page.locator('input[type="file"]').setInputFiles({
		name: "beds.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("Beans"),
	});
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
});

/** The API keeps the reason with the file it could not index. */
const listRefusedFile = (page: Page) =>
	page.route(/\/chat-projects\/[^/?]+(\?|$)/, async (route) => {
		if (route.request().method() !== "GET") {
			await route.fallback();
			return;
		}
		const response = await route.fetch();
		const file = {
			id: "refused-file",
			name: "beds.txt",
			mimeType: "text/plain",
			size: 5,
			status: "error",
			error: KEY_EMAIL_NOT_VERIFIED_MESSAGE,
			chunkCount: 0,
			createdAt: new Date().toISOString(),
		};
		await route.fulfill({
			response,
			json: { ...(await response.json()), files: [file] },
		});
	});

test("the file list names the member's own address too", async ({ page }) => {
	await listRefusedFile(page);
	await createProject(page);
	await expect(page.getByText("beds.txt")).toBeVisible();
	await expectOwnWording(page);
});

test("the file list keeps the gateway's words for an unknown account", async ({
	page,
}) => {
	await listRefusedFile(page);
	await createProject(page);
	await expect(page.getByText("beds.txt")).toBeVisible();
	const looked = page.waitForRequest("**/user/me");
	await page.route("**/user/me", (route) => route.fulfill({ status: 500 }));
	await page.reload();
	await looked;
	await expect(page.getByText("beds.txt")).toBeVisible();
	await expect(page.getByText(KEY_EMAIL_NOT_VERIFIED_MESSAGE)).toBeVisible();
	await expect(page.getByText(EMAIL_NOT_VERIFIED_MESSAGE)).toHaveCount(0);
});

test("a refused image keeps the prompt and the attached picture", async ({
	page,
}) => {
	await page.route("**/api/image", (route) =>
		route.fulfill({
			contentType: "application/x-ndjson",
			body: `${JSON.stringify({ error: KEY_EMAIL_NOT_VERIFIED_MESSAGE, status: 403 })}\n`,
		}),
	);
	await page.goto(`/image?${context}&model=gemini-3-pro-image-preview`);
	await page
		.locator('input[type="file"]')
		.setInputFiles({ name: "beds.png", mimeType: "image/png", buffer: png });
	const attached = page.getByRole("button", { name: "Remove attachment" });
	await expect(attached).toHaveCount(1);
	const prompt = page.getByRole("textbox").first();
	await prompt.fill("Add a scarecrow");
	await prompt.press("Enter");
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
	await page.keyboard.press("Escape");
	await expect(prompt).toHaveValue("Add a scarecrow");
	await expect(attached).toHaveCount(1);
});

test("a refused clip keeps the text", async ({ page }) => {
	await page.route("**/api/audio", refuseFromRoute);
	await page.goto(`/audio?${context}`);
	await accountLoaded(page);
	const text = page.getByRole("textbox", { name: "Speech text" });
	await text.fill("Water the beans");
	await text.press("Enter");
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
	await page.keyboard.press("Escape");
	await expect(text).toHaveValue("Water the beans");
});

test("a refused decision keeps the input", async ({ page }) => {
	await page.route("**/api/decisions", refuseFromRoute);
	await page.goto(`/decisions?${context}`);
	await accountLoaded(page);
	await page.getByRole("button", { name: /Triage a support ticket/ }).click();
	const input = page.getByLabel("Input to decide on");
	await input.fill("The beans have not sprouted");
	await page.getByRole("button", { name: "Decide", exact: true }).click();
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
	await page.keyboard.press("Escape");
	await expect(input).toHaveValue("The beans have not sprouted");
});

test("a refused canvas can be generated again", async ({ page }) => {
	const prompts: string[] = [];
	await page.route("**/api/canvas/generate", (route) => {
		prompts.push(route.request().postDataJSON().prompt);
		return refuseFromRoute(route);
	});
	await page.goto(`/canvas?${context}`);
	const prompt = page.getByPlaceholder("Describe the UI you want to build...");
	await prompt.fill("A seed packet");
	await expect(page.getByRole("button", { name: "Submit" })).toBeEnabled();
	await prompt.press("Enter");
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Retry", exact: true }).click();
	await expect(dialogOf(page)).toBeVisible();
	expect(prompts).toEqual(["A seed packet", "A seed packet"]);
});

test("a refused Escape turn opens the dialog", async ({ page }) => {
	await page.route("**/api/escape/move", refuseFromRoute);
	await page.goto(`/escape?${context}`);
	await page.getByRole("button", { name: "One step", exact: true }).click();
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
});

test("a refused video keeps the prompt and the frame", async ({ page }) => {
	await page.route("**/api/video", refuseFromRoute);
	await page.goto(`/video?${context}&model=kling-v4-5-preview`);
	await accountLoaded(page);
	const button = (name: string) =>
		page.getByRole("button", { name, exact: true });
	await button("Use with first frame").click();
	await expect(button("Replace first")).toBeVisible();
	const prompt = page.getByRole("textbox", { name: "Video prompt" });
	await prompt.fill("The beans climb the pole");
	await page.getByRole("button", { name: /^Generate/ }).click();
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
	await page.keyboard.press("Escape");
	await expect(prompt).toHaveValue("The beans climb the pole");
	await expect(button("Replace first")).toBeVisible();
});

for (const [studio, refusedModel, answeringModel, answer] of [
	[
		"image",
		"cogview-4",
		"gemini-3-pro-image-preview",
		{ images: [{ base64: png.toString("base64"), mediaType: "image/png" }] },
	],
	[
		"audio",
		"groq/orpheus-v1-english",
		"deepinfra/qwen3-tts-1.7b",
		{ audio: { base64: "AAAA", mediaType: "audio/mpeg" } },
	],
	[
		"decisions",
		"jev-1.13.0",
		"jev-1.14.0",
		{ answers: [{ type: "predicate", name: "urgent", probability: 0.9 }] },
	],
	[
		"video",
		"veo-3.1-fast-generate-preview",
		"muse-video-2.0",
		{ id: "beans", status: "completed", progress: 100, expires_at: 1 },
	],
] as const) {
	test(`the ${studio} history keeps the gateway's own words`, async ({
		page,
	}) => {
		await page.route(`**/api/${studio}`, (route) =>
			route.request().postDataJSON().model === refusedModel
				? refuseFromRoute(route)
				: route.fulfill({ json: answer }),
		);
		await page.route("**/video/beans", (route) =>
			route.fulfill({ json: answer }),
		);
		const saved = page.waitForResponse(
			(response) =>
				/\/playground\/\w+-history/.test(response.url()) &&
				["POST", "PATCH"].includes(response.request().method()) &&
				!!response.request().postData()?.includes('"error":"'),
		);
		await page.goto(
			`/${studio}?${context}&model=${refusedModel},${answeringModel}&compare=1`,
		);
		await accountLoaded(page);
		if (studio === "decisions") {
			await page
				.getByRole("button", { name: /Triage a support ticket/ })
				.click();
			await page.getByRole("button", { name: "Decide", exact: true }).click();
		} else {
			await page.getByRole("textbox").first().fill("The beans climb the pole");
			await page.getByRole("button", { name: "Generate", exact: true }).click();
		}
		await expect(dialogOf(page)).toBeVisible();
		await expectOwnWording(page);

		const response = await saved;
		expect(response.ok()).toBe(true);
		expect(
			response
				.request()
				.postDataJSON()
				.models.map(({ error }: { error?: string }) => error)
				.filter(Boolean),
		).toEqual([KEY_EMAIL_NOT_VERIFIED_MESSAGE]);

		await expect(page).toHaveURL(/[?&]id=/);
		await setVerified(page, true);
		await page.reload();
		await expect(
			page.getByText(KEY_EMAIL_NOT_VERIFIED_MESSAGE).first(),
		).toBeVisible();
		await expect(page.getByText(EMAIL_NOT_VERIFIED_MESSAGE)).toHaveCount(0);
	});
}

test("a refusal reads the account that loaded meanwhile", async ({ page }) => {
	const account = Promise.withResolvers<null>();
	await page.route("**/user/me", async (route) => {
		await account.promise;
		await route.fallback();
	});
	const held: Route[] = [];
	await page.route("**/api/video", (route) => {
		held.push(route);
	});
	await page.goto(`/video?${context}&model=muse-video-2.0`);
	const generate = page.getByRole("button", { name: "Generate", exact: true });
	await expect(async () => {
		await page
			.getByRole("textbox", { name: "Video prompt" })
			.fill("The beans climb the pole");
		await expect(generate).toBeEnabled({ timeout: 500 });
	}).toPass();
	await generate.click();
	await expect.poll(() => held.length).toBe(1);

	account.resolve(null);
	await accountLoaded(page);
	await refuseFromRoute(held[0]);
	await expect(dialogOf(page)).toBeVisible();
	await expect(page.locator("[data-sonner-toast]")).toContainText(
		EMAIL_NOT_VERIFIED_MESSAGE,
	);
	await expectOwnWording(page);
});

test("a late image refusal keeps pictures from a model without them", async ({
	page,
}) => {
	const held: Route[] = [];
	await page.route("**/api/image", (route) => {
		held.push(route);
	});
	await page.goto(`/image?${context}&model=gemini-3-pro-image-preview`);
	await page
		.locator('input[type="file"]')
		.setInputFiles({ name: "beds.png", mimeType: "image/png", buffer: png });
	const prompt = page.getByRole("textbox").first();
	await prompt.fill("Add a scarecrow");
	await prompt.press("Enter");
	await expect.poll(() => held.length).toBe(1);
	await page
		.getByRole("combobox")
		.filter({ hasText: "Gemini 3 Pro Image" })
		.click();
	await page.getByPlaceholder("Search models...").fill("cogview-4");
	await page.getByRole("dialog").getByText("CogView-4").first().click();
	await held[0].fulfill({
		contentType: "application/x-ndjson",
		body: `${JSON.stringify({ error: KEY_EMAIL_NOT_VERIFIED_MESSAGE, status: 403 })}\n`,
	});
	await expect(dialogOf(page)).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(prompt).toHaveValue("Add a scarecrow");
	await expect(
		page.getByRole("button", { name: "Generate", exact: true }),
	).toBeEnabled();
});

test("a late video refusal keeps the frame dropped meanwhile", async ({
	page,
}) => {
	const held: Route[] = [];
	await page.route("**/api/video", (route) => {
		held.push(route);
	});
	await page.goto(`/video?${context}&model=seedance-2-0`);
	await page
		.getByPlaceholder("Reference video URL (https://)")
		.fill("https://example.com/garden.mp4");
	await page.getByTitle("Add an HTTPS reference video URL").click();
	const reference = page.getByRole("button", {
		name: "Remove reference video",
	});
	await expect(reference).toHaveCount(1);
	const prompt = page.getByRole("textbox", { name: "Video prompt" });
	await prompt.fill("The beans climb the pole");
	await page.getByRole("button", { name: /^Generate/ }).click();
	await expect.poll(() => held.length).toBe(1);
	await prompt.evaluate((element, bytes) => {
		const data = new DataTransfer();
		data.items.add(
			new File([new Uint8Array(bytes)], "pond.png", { type: "image/png" }),
		);
		element.dispatchEvent(
			new DragEvent("drop", { bubbles: true, dataTransfer: data }),
		);
	}, Array.from(png));
	const frame = page.getByRole("button", { name: /^Remove .* frame$/ });
	await expect(frame).toHaveCount(1);
	await refuseFromRoute(held[0]);
	await expect(dialogOf(page)).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(prompt).toHaveValue("The beans climb the pole");
	await expect(frame).toHaveCount(1);
	await expect(reference).toHaveCount(0);
});

const silenceMicrophone = (page: Page) =>
	page.addInitScript(() => {
		navigator.mediaDevices.getUserMedia = async () =>
			new AudioContext().createMediaStreamDestination().stream;
	});

test("a call refused before it starts opens the dialog", async ({ page }) => {
	await page.route("**/api/realtime/session", refuseFromRoute);
	await silenceMicrophone(page);
	await page.goto(`/realtime?${context}`);
	await page.getByRole("button", { name: "Start call" }).click();
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
});

test("a call refused while it runs opens the dialog", async ({ page }) => {
	await page.route("**/api/realtime/session", (route) =>
		route.fulfill({
			json: { client_secret: "fixture", ws_url: "ws://localhost:9/realtime" },
		}),
	);
	await page.routeWebSocket(/\/realtime\?/, (socket) => {
		socket.send(
			JSON.stringify({
				type: "error",
				error: {
					code: EMAIL_NOT_VERIFIED_CODE,
					message: KEY_EMAIL_NOT_VERIFIED_MESSAGE,
				},
			}),
		);
	});
	await silenceMicrophone(page);
	await page.goto(`/realtime?${context}`);
	await page.getByRole("button", { name: "Start call" }).click();
	await expect(dialogOf(page)).toBeVisible();
	await expectOwnWording(page);
});

test("preparing the next page does not open the dialog again", async ({
	page,
}) => {
	let slow = false;
	const release = Promise.withResolvers<null>();
	await page.route("**/api/ensure-playground-key", async (route) => {
		if (slow) {
			await release.promise;
		}
		await route.fulfill({
			status: 403,
			json: { error: "Failed to ensure key", code: EMAIL_NOT_VERIFIED_CODE },
		});
	});
	await page.goto(`/?${context}`);
	await expect(dialogOf(page)).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialogOf(page)).toHaveCount(0);

	const prepared = page.waitForResponse("**/api/ensure-playground-key");
	await page.getByRole("link", { name: /Image/ }).first().click();
	await page.waitForURL(/\/image/);
	await (await prepared).finished();
	await expectNoDialog(page);

	// The message joins the request that the page already sent on its own.
	slow = true;
	const preparing = page.waitForRequest("**/api/ensure-playground-key");
	await page.goBack();
	await preparing;
	await send(page, "Plan the garden");
	release.resolve(null);
	await expect(dialogOf(page)).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByPlaceholder("Message")).toHaveValue("Plan the garden");
});
