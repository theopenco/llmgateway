import { expect, test } from "@playwright/test";

import { applyMove, createGame } from "@llmgateway/shared/sandbox-escape";

import type { ApiModel } from "../src/lib/fetch-models";
import type { Page, Route } from "@playwright/test";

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

test("Canvas ignores a retired model cookie and only exports a real spec", async ({
	page,
	baseURL,
}) => {
	await page.context().addCookies([
		{
			name: "llmgateway_model_canvas",
			value: encodeURIComponent("anthropic/claude-sonnet-4-20250514"),
			url: baseURL!,
		},
	]);
	await page.goto(`/canvas?orgId=${org}`);
	const prompt = page.getByPlaceholder("Describe the UI you want to build...");
	await expect(prompt).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Export", exact: true }),
	).toBeDisabled();
	let model: string | undefined;
	await page.route("**/api/canvas/generate", async (route) => {
		model = route.request().postDataJSON().model;
		await route.fulfill({ status: 503, json: { error: "Try another model" } });
	});
	await prompt.fill("A pricing card");
	await prompt.press("Enter");
	await expect(page.getByText("Try another model")).toBeVisible();
	expect(model).toBeTruthy();
	expect(model).not.toContain("claude-sonnet-4-20250514");
	await expect(prompt).toHaveValue("A pricing card");
});

test("model search picks the visible match, not a media variant", async ({
	page,
}) => {
	await page.goto(`/?orgId=${org}`);
	await page.getByRole("combobox").first().click();
	const search = page.getByPlaceholder("Search models...");
	await search.fill("gpt");
	const list = page.getByRole("listbox", { name: "Models" });
	const top = list.getByRole("option").first();
	await expect(top).toBeVisible();
	await expect(search).toHaveAttribute(
		"aria-activedescendant",
		(await top.getAttribute("id"))!,
	);
	const model = await top.getAttribute("data-model");
	await search.press("Enter");
	await expect(search).toBeHidden();
	await expect
		.poll(() => new URL(page.url()).searchParams.get("model"))
		.toBe(model);
	await page.getByRole("combobox").first().click();
	await expect(search).toHaveValue("");
	await search.fill("kling v4 5 preview");
	await expect(page.getByText("No models found.")).toBeVisible();
});

test("search opens a chat by keyboard from the composer", async ({ page }) => {
	const title = `Find this seeded conversation by keyboard ${Date.now()}`;
	const result = await page.request.post(`${api}/chats`, {
		data: { title, model: "auto", organizationId: org },
	});
	expect(result.status()).toBe(201);
	const { chat } = (await result.json()) as { chat: { id: string } };
	try {
		await page.goto(`/?orgId=${org}`);
		await expect(
			page.getByRole("button", { name: /Search Chats/ }),
		).toBeEnabled();
		await page
			.getByRole("textbox", { name: "Message", exact: true })
			.press("Control+k");
		const search = page.getByPlaceholder("Search chats...");
		await search.fill(title);
		await expect(page.getByRole("dialog").getByText(title)).toBeVisible();
		await search.press("ArrowDown");
		await search.press("Enter");
		await expect(page).toHaveURL(new RegExp(`id=${chat.id}`));
	} finally {
		await page.request.delete(`${api}/chats/${chat.id}`);
	}
});

test("earlier replies survive retries and a failed edit", async ({ page }) => {
	const title = `Original meeting notes ${Date.now()}`;
	const response = await page.request.post(api + "/chats", {
		data: { title, model: "auto", organizationId: org },
	});
	expect(response.status()).toBe(201);
	const { chat } = (await response.json()) as { chat: { id: string } };
	for (const [role, content] of [
		["user", "Short summary"],
		["assistant", "Original reply"],
		["assistant", ""],
		["assistant", "Replacement reply"],
		["user", "Add an example"],
		["assistant", "The example"],
	]) {
		const message = await page.request.post(
			api + "/chats/" + chat.id + "/messages",
			{
				data: {
					role,
					...(content
						? { content }
						: {
								images: JSON.stringify([
									{
										type: "image_url",
										image_url: {
											url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
										},
									},
								]),
							}),
					...(role === "assistant"
						? { metadata: { usage: { totalCost: 0.01 } } }
						: {}),
				},
			},
		);
		expect(message.status()).toBe(201);
	}
	await page.route("**/api/chat", (route) =>
		route.fulfill({ status: 503, json: { error: "No response available" } }),
	);
	await page.goto("/?orgId=" + org + "&id=" + chat.id);
	const log = page.getByRole("log");
	await log.getByText("Previous replies").click();
	await expect(log.getByText("Original reply")).toBeVisible();
	await expect(log.locator('details img[alt="Generated image"]')).toBeVisible();
	await expect(page.getByText("Chat total: $0.04")).toBeVisible();
	await log.getByRole("button", { name: "Edit and retry" }).first().click();
	await log.getByRole("textbox").fill("Revised summary");
	await log.getByRole("button", { name: "Send", exact: true }).click();
	await expect(log.getByText("Revised summary")).toBeVisible();
	const backup = page.getByTitle(`${title} v2`, { exact: true });
	await expect(backup).toContainText("6 messages");
	await expect(log.getByRole("alert")).toBeVisible();
	await backup.click();
	await expect
		.poll(() => new URL(page.url()).searchParams.get("id"))
		.not.toBe(chat.id);
	await expect(log.getByText("The example")).toBeVisible();
});

test("Escape ranks replayed scores without displaying unverified costs", async ({
	page,
}) => {
	await page.route("**/public/escape/leaderboard*", (route) =>
		route.fulfill({
			json: {
				entries: [
					{
						rank: 1,
						model: "openai/gpt-4o-mini",
						runs: 2,
						escapes: 1,
						successRate: 0.5,
						avgScore: 450,
						bestScore: 900,
						bestSteps: 10,
						avgCost: 4242,
					},
				],
				totalRuns: 2,
				totalEscapes: 1,
			},
		}),
	);
	await page.goto("/escape?orgId=" + org);
	const row = page.getByRole("row").filter({ hasText: "openai/gpt-4o-mini" });
	await expect(row).toBeVisible();
	await expect(row).not.toContainText("$");
	await expect(row.getByRole("cell", { name: "900" })).toBeVisible();
});

test("temporary chat explains retention separately from Lounge history", async ({
	page,
}) => {
	await page.goto("/?orgId=" + org);
	const toggle = page.getByRole("button", { name: "Toggle temporary chat" });
	await expect(toggle).toHaveAttribute("aria-pressed", "false");
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-pressed", "true");
	await expect(
		page.getByRole("link", { name: "What gets saved?" }),
	).toHaveAttribute("href", /\/learn\/playground#temporary-chats$/);
});

function complete(
	route: Route,
	parts: Record<string, unknown>[] = [
		{ type: "text-start", id: "reply" },
		{ type: "text-delta", id: "reply", delta: "A sample answer" },
		{ type: "text-end", id: "reply" },
	],
) {
	const chunks = [
		{ type: "start" },
		{ type: "start-step" },
		...parts,
		{ type: "finish-step" },
		{ type: "finish", finishReason: "stop" },
	];
	return route.fulfill({
		contentType: "text/event-stream",
		headers: { "x-vercel-ai-ui-message-stream": "v1" },
		body:
			chunks
				.map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n")
				.join("") + "data: [DONE]\n\n",
	});
}

async function sendPrompt(page: Page) {
	await expect(
		page.getByRole("button", { name: /admin@example\.com/ }),
	).toBeAttached();
	const box = page.getByPlaceholder("Message", { exact: true }).first();
	await box.fill("An example prompt");
	await expect(
		page.getByRole("button", { name: "Submit", exact: true }).first(),
	).toBeEnabled();
	await box.press("Enter");
}

test("a restored comparison on a phone sends just one request and can be exited", async ({
	page,
}) => {
	const create = async (parentChatId?: string) => {
		const response = await page.request.post(api + "/chats", {
			data: {
				title: "Restored comparison",
				model: "auto",
				organizationId: org,
				parentChatId,
				comparisonEnabled: !parentChatId,
			},
		});
		expect(response.status()).toBe(201);
		return (await response.json()).chat.id as string;
	};
	const id = await create();
	try {
		await create(id);
		let turns = 0;
		await page.route("**/api/chat", (route) => {
			turns++;
			return complete(route);
		});
		await page.goto("/?orgId=" + org + "&id=" + id);
		await expect(page.getByPlaceholder("Message", { exact: true })).toHaveCount(
			2,
			{ timeout: 20000 },
		);
		await expect(
			page.getByRole("switch", { name: "Comparison mode" }),
		).toBeEnabled({ timeout: 20000 });
		await page.setViewportSize({ width: 390, height: 844 });
		await expect(
			page.getByRole("textbox", { name: "Message", exact: true }),
		).toHaveCount(1);
		const box = page.getByPlaceholder("Message", { exact: true }).first();
		await box.fill("One request, not two");
		await expect(
			page.getByRole("button", { name: "Submit", exact: true }).first(),
		).toBeEnabled();
		await box.press("Enter");
		await expect(page.getByText("A sample answer").first()).toBeVisible();
		const toggle = page.getByRole("switch", { name: "Comparison mode" });
		await expect(toggle).toBeEnabled();
		expect(turns).toBe(1);
		await expect
			.poll(() =>
				page
					.getByRole("log")
					.evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom)),
			)
			.toBeGreaterThan(50);
		await toggle.press("Space");
		await expect(page).not.toHaveURL(/compare=1/);
		await expect
			.poll(
				async () =>
					(await (await page.request.get(api + "/chats/" + id)).json()).chat
						.comparisonEnabled,
			)
			.toBe(false);
		await page.setViewportSize({ width: 1440, height: 900 });
		await expect(page.getByPlaceholder("Message", { exact: true })).toHaveCount(
			1,
		);
		await page.reload();
		await expect(page.getByText("A sample answer")).toBeVisible();
		await expect(toggle).not.toBeChecked();
		await expect(page.getByPlaceholder("Message", { exact: true })).toHaveCount(
			1,
		);
		await toggle.press("Space");
		await expect
			.poll(
				async () =>
					(await (await page.request.get(api + "/chats/" + id)).json()).chat
						.comparisonEnabled,
			)
			.toBe(true);
		await page.reload();
		await expect(page.getByPlaceholder("Message", { exact: true })).toHaveCount(
			2,
		);
		expect(turns).toBe(1);
		const disabled = await page.request.patch(api + "/chats/" + id, {
			data: { comparisonEnabled: false },
		});
		expect(disabled.ok()).toBe(true);
		await box.fill("Only this model");
		await box.press("Enter");
		await expect(
			page.getByRole("log").getByText("A sample answer"),
		).toHaveCount(2);
		await expect(toggle).not.toBeChecked();
		expect(turns).toBe(2);
		await expect(toggle).toBeEnabled();
		await toggle.press("Space");
		await expect(page.getByPlaceholder("Message", { exact: true })).toHaveCount(
			2,
		);
		await page.setViewportSize({ width: 390, height: 844 });
		expect(
			(
				await page.request.patch(api + "/chats/" + id, {
					data: { comparisonEnabled: false },
				})
			).ok(),
		).toBe(true);
		await box.fill("Still one");
		await box.press("Enter");
		await expect(
			page.getByRole("log").getByText("A sample answer"),
		).toHaveCount(3);
		await expect(
			page.getByText("Other replies are saved.", { exact: false }),
		).toBeVisible();
		await expect(toggle).toBeHidden();
		await page.setViewportSize({ width: 1440, height: 900 });
		await expect(toggle).not.toBeChecked();
		expect(turns).toBe(3);
	} finally {
		await page.request.delete(api + "/chats/" + id);
	}
});

test("retry refreshes connector choices and a report excludes conversation text", async ({
	page,
}) => {
	let enabled = true;
	const ids: string[][] = [];
	await page.route("**/connectors", (route) =>
		route.fulfill({
			json: {
				connectors: [
					{
						id: "gmail",
						name: "Gmail",
						description: "Mail",
						enabled,
						available: true,
						connected: true,
					},
				],
			},
		}),
	);
	await page.route("**/api/chat", (route) => {
		ids.push(route.request().postDataJSON().connector_ids);
		return ids.length === 1
			? route.fulfill({ status: 503, json: { error: "Try later" } })
			: complete(route);
	});
	await page.goto("/?orgId=" + org);
	await expect(
		page.getByRole("button", { name: "Connectors, 1 enabled" }),
	).toBeVisible();
	await sendPrompt(page);
	await expect(page.getByRole("log").getByRole("alert")).toContainText(
		"Try later",
	);
	enabled = false;
	await page.getByRole("button", { name: "Retry", exact: true }).click();
	await expect(page.getByText("A sample answer")).toBeVisible();
	expect(ids).toEqual([["gmail"], []]);
	await page.getByRole("button", { name: "Report reply" }).click();
	await page.getByLabel("What went wrong?").fill("Incorrect dates");
	const link = page.getByRole("link", { name: "Open email draft" });
	await expect(link).toHaveAttribute("href", /Incorrect%20dates/);
	await expect(link).toHaveAttribute(
		"href",
		/^mailto:contact@llmgateway\.io\?/,
	);
	expect(
		decodeURIComponent((await link.getAttribute("href")) ?? ""),
	).not.toMatch(/An example prompt|A sample answer/);
});

test("unsynced comparison drafts survive mobile suspension without being sent", async ({
	page,
}) => {
	let turns = 0;
	await page.route("**/api/chat", (route) => {
		turns++;
		return complete(route);
	});
	await page.goto("/?orgId=" + org + "&model=auto,auto&compare=1");
	const boxes = page.getByRole("textbox", { name: "Message", exact: true });
	await expect(boxes).toHaveCount(2);
	await page.getByRole("button", { name: "On", exact: true }).click();
	await boxes.nth(1).fill("Unsent panel draft");
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(boxes).toHaveCount(1);
	await expect(boxes.first()).toBeEmpty();
	await page.setViewportSize({ width: 1440, height: 900 });
	await expect(boxes.nth(1)).toHaveValue("Unsent panel draft");
	expect(turns).toBe(0);
});

test("resizing keeps the primary attachment and secondary response settings", async ({
	page,
}) => {
	await page.goto(
		"/?orgId=" +
			org +
			"&model=openai/gpt-4o-mini,openai/gpt-6.3-astra&compare=1",
	);
	const effort = page.getByLabel("Reasoning effort").last();
	await effort.click();
	await page.getByRole("option", { name: "High", exact: true }).click();
	const files = page.locator('input[type="file"][aria-label="Upload files"]');
	const upload = {
		name: "draft.png",
		mimeType: "image/png",
		buffer: Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
			"base64",
		),
	};
	await files.first().setInputFiles(upload);
	await files.last().setInputFiles({ ...upload, name: "panel.png" });
	const attachment = page
		.getByRole("button", { name: "Remove attachment" })
		.first();
	await expect(attachment).toBeAttached();
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(page.getByText(/Comparison paused/)).toBeVisible();
	await expect(attachment).toBeAttached();
	await page.setViewportSize({ width: 1440, height: 900 });
	await expect(effort).toContainText("High");
	await expect(
		page.getByRole("button", { name: "Remove attachment" }),
	).toHaveCount(2);
	const image = page.locator('img[src^="blob:"]').last();
	await expect
		.poll(
			async () =>
				await image.evaluate(async (node) => {
					try {
						return (await (await fetch(node.getAttribute("src")!)).blob()).size;
					} catch {
						return 0;
					}
				}),
		)
		.toBe(upload.buffer.length);
});

const pixel =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

test("image-only comparison replies survive a reload", async ({ page }) => {
	const saves: number[] = [];
	page.on("response", (response) => {
		if (
			response.request().method() === "POST" &&
			response.url().endsWith("/messages") &&
			response.request().postDataJSON().role === "assistant"
		) {
			saves.push(response.status());
		}
	});
	await page.route("**/api/chat", (route) =>
		complete(route, [{ type: "file", mediaType: "image/png", url: pixel }]),
	);
	await page.goto("/?orgId=" + org + "&model=auto,auto&compare=1");
	await expect(page.getByPlaceholder("Message", { exact: true })).toHaveCount(
		2,
	);
	await sendPrompt(page);
	await expect.poll(() => saves, { timeout: 20000 }).toEqual([201, 201]);
	await expect(page).toHaveURL(/[?&]id=/);
	await page.reload();
	await expect(
		page.getByRole("log").locator('img[src^="data:image/png"]'),
	).toHaveCount(2, { timeout: 15000 });
});

for (const [studio, label] of [
	["audio", "No audio yet"],
	["image", "No images yet"],
	["video", "Shot library"],
	["decisions", "No decisions yet"],
]) {
	test(
		studio + " keeps the gallery available below one dollar",
		async ({ page, context, baseURL }) => {
			await context.addCookies([
				{ name: "llmgateway_chat_context", value: "1", url: baseURL! },
			]);
			let loaded = false;
			await page.route("**/chat-plans/status", async (route) => {
				const response = await route.fetch();
				loaded = true;
				await route.fulfill({
					response,
					json: {
						...(await response.json()),
						chatPlan: "pro",
						chatPlanCreditsLimit: "60",
						regularCredits: "0",
						chatPlanCreditsRemaining: "0.25",
					},
				});
			});
			await page.goto("/" + studio);
			await expect.poll(() => loaded).toBe(true);
			await expect(page.getByText(/0\.25 of/).first()).toBeVisible();
			await expect(page.getByText(label, { exact: true })).toBeVisible();
		},
	);
}

for (const studio of ["image", "video"]) {
	test(
		studio + " rejects stale models from a URL and saved preferences",
		async ({ page, context, baseURL }) => {
			const live =
				studio === "image" ? "gemini-3.1-flash-image" : "kling-v4-5-preview";
			await context.addCookies([
				{
					name: "llmgateway_model_" + studio,
					value: encodeURIComponent("retired/removed," + live),
					url: baseURL!,
				},
			]);
			await page.goto("/" + studio + "?orgId=" + org + "&model=removed");
			await expect
				.poll(() => new URL(page.url()).searchParams.get("model"))
				.toBe(live);
			await expect
				.poll(
					async () =>
						(await context.cookies()).find(
							(c) => c.name === "llmgateway_model_" + studio,
						)?.value,
				)
				.toBe(live);
		},
	);
}

test("voice previews and clip prices follow the chosen voice and survive reopening audio history", async ({
	page,
}) => {
	const id = "gpt-4o-mini-tts";
	const requests: { voice: string; model: string }[] = [];
	let release!: () => void;
	const wait = new Promise<null>((resolve) => {
		release = () => resolve(null);
	});
	await page.route("**/api/audio", async (route) => {
		requests.push(route.request().postDataJSON());
		await wait;
		return await route.fulfill({
			json: {
				audio: { mediaType: "audio/mpeg", base64: "YWJj" },
				cost: 0.000123,
			},
		});
	});
	await page.route("https://cdn.openai.com/**", (route) =>
		route.fulfill({ contentType: "audio/wav", body: "audio" }),
	);
	await page.goto("/audio?orgId=" + org + "&model=" + id);
	await page.getByRole("combobox", { name: "Voice", exact: true }).click();
	const voice = page.getByRole("option", { name: /Onyx/ });
	await expect(voice).toContainText(/deep/i);
	await voice.click();
	await page.getByRole("button", { name: /Play Onyx sample/ }).click();
	expect(requests).toHaveLength(0);
	const box = page.getByRole("textbox", { name: "Speech text" });
	await box.fill("Welcome to the first edition of our podcast.");
	await expect(page.getByText(/Estimated.*\$/)).toBeVisible();
	await box.press("Enter");
	await expect.poll(() => requests.length).toBe(1);
	const picker = page.getByRole("combobox", { name: "Voice", exact: true });
	await picker.click();
	await page.getByRole("option", { name: /Nova/ }).click();
	release();
	await expect(page.getByText("Clip cost: $0.000123")).toBeVisible();
	expect(requests).toEqual([
		expect.objectContaining({ voice: "onyx", model: id }),
	]);
	await page.waitForURL(/[?&]id=/);
	await expect(page.locator("[id^=gallery-]").first()).toHaveAttribute(
		"id",
		"gallery-" + new URL(page.url()).searchParams.get("id"),
	);
	await expect(picker).toContainText("Nova");
	await page.reload();
	await expect(page.getByText("Clip cost: $0.000123")).toBeVisible();
	await expect(picker).toContainText("Onyx");
	await expect(
		page.getByRole("button", { name: /Download .* audio/ }),
	).toBeVisible();
});
test("audio history keeps old clips playable but never selects a retired route", async ({
	page,
}) => {
	const retired = "retired/gpt-4o-mini-tts";
	const entry = {
		id: "legacy-clip",
		prompt: "Old intro",
		createdAt: new Date().toISOString(),
		voice: "alloy",
		models: [
			{
				modelId: retired,
				modelName: "Former voice",
				audio: { base64: "YQ==", mediaType: "audio/mpeg" },
			},
		],
	};
	await page.route("**/playground/audio-history**", (route) =>
		route.fulfill({ json: { items: [entry] } }),
	);
	await page.goto(
		"/audio?orgId=" + org + "&model=gpt-4o-mini-tts&id=" + entry.id,
	);
	await expect(
		page.getByRole("button", { name: "Download Former voice audio" }),
	).toBeVisible();
	let selected = "";
	await page.route("**/api/audio", (route) => {
		selected = route.request().postDataJSON().model;
		return route.fulfill({ status: 503, json: { error: "No audio" } });
	});
	const box = page.getByRole("textbox", { name: "Speech text" });
	await box.fill("A new intro");
	await box.press("Enter");
	await expect.poll(() => selected).not.toBe("");
	expect(selected).not.toBe(retired);
});
for (const studio of ["image", "audio"] as const) {
	test(
		studio +
			" saves both slots when the same model succeeds once and fails once",
		async ({ page }) => {
			const model = studio === "image" ? "gpt-image-2" : "gpt-4o-mini-tts";
			let calls = 0;
			const result =
				studio === "image"
					? {
							images: [
								{
									mediaType: "image/png",
									base64:
										"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
								},
							],
						}
					: {
							audio: { base64: "YQ==", mediaType: "audio/mpeg" },
							cost: 0.000012,
						};
			await page.route("**/api/" + studio, (route) =>
				++calls === 1
					? route.fulfill({ json: result })
					: route.fulfill({
							status: 503,
							json: { error: "Second request failed" },
						}),
			);
			await page.goto(
				"/" +
					studio +
					"?orgId=" +
					org +
					"&model=" +
					model +
					"," +
					model +
					"&compare=1",
			);
			const box = page.locator("textarea").first();
			await box.fill("Two takes");
			const saved = page.waitForRequest(
				(req) =>
					req.url().includes("/" + studio + "-history") &&
					req.method() === "POST",
				{ timeout: 15000 },
			);
			await box.press("Enter");
			const slots = (await saved).postDataJSON().models;
			expect(calls).toBe(2);
			expect(slots).toHaveLength(2);
			expect(slots.filter((s: { error?: string }) => s.error)).toHaveLength(1);
			expect(slots).toContainEqual(expect.objectContaining(result));
		},
	);
}

for (const [model, ...voices] of [
	["orpheus-v1-english", "troy"],
	["orpheus-arabic-saudi", "fahad"],
	// Its providers spell the voice differently, and seeded mappings share one
	// createdAt, so either provider can come first. The gateway accepts both.
	["qwen3-tts-1.7b", "vivian", "Vivian"],
]) {
	test(
		"speech uses the offered voice and format for " + model,
		async ({ page }) => {
			let request: unknown;
			await page.route("**/api/audio", (route) => {
				request = route.request().postDataJSON();
				return route.fulfill({ status: 503, json: { error: "No audio" } });
			});
			await page.goto("/audio?orgId=" + org + "&model=" + model);
			const picker = page.getByRole("combobox", { name: "Voice", exact: true });
			await expect(picker).toContainText(new RegExp(voices[0], "i"));
			await expect(
				page.getByRole("button", { name: /Play Alloy sample/ }),
			).toHaveCount(0);
			const box = page.getByRole("textbox", { name: "Speech text" });
			await box.fill("A short test clip");
			await box.press("Enter");
			await expect
				.poll(() => request)
				.toMatchObject({
					model,
					voice: expect.stringMatching("^(" + voices.join("|") + ")$"),
					response_format: "wav",
				});
		},
	);
}

test("a panel retry honors a comparison disabled elsewhere", async ({
	page,
}) => {
	let calls = 0;
	await page.route("**/api/chat", (route) => {
		calls++;
		return complete(route);
	});
	await page.goto("/?orgId=" + org + "&model=auto,auto&compare=1");
	await expect(page.getByPlaceholder("Message", { exact: true })).toHaveCount(
		2,
	);
	await sendPrompt(page);
	const log = page.getByRole("log");
	await expect(log.getByText("A sample answer")).toHaveCount(2);
	const retry = log.last().getByRole("button", { name: "Retry", exact: true });
	await expect(retry).toBeEnabled();
	await page.waitForURL(/[?&]id=/);
	const id = new URL(page.url()).searchParams.get("id");
	expect(id).toBeTruthy();
	try {
		expect(
			(
				await page.request.patch(api + "/chats/" + id, {
					data: { comparisonEnabled: false },
				})
			).ok(),
		).toBe(true);
		await retry.click();
		await expect(
			page.getByRole("switch", { name: "Comparison mode" }),
		).not.toBeChecked();
		expect(calls).toBe(2);
	} finally {
		await page.request.delete(api + "/chats/" + id);
	}
});

for (const mode of ["primary", "secondary", "stop"] as const) {
	test(
		"retry recovery keeps the last answer in context: " + mode,
		async ({ page }) => {
			const comparing = mode === "secondary";
			const requests: { role: string; parts: unknown[] }[][] = [];
			let hold!: () => void;
			const held = new Promise<null>((resolve) => {
				hold = () => resolve(null);
			});
			let retrying = false;
			await page.route("**/api/chat", async (route) => {
				requests.push(route.request().postDataJSON().messages);
				if (retrying) {
					retrying = false;
					if (mode === "stop") {
						await held;
						await route.abort();
						return;
					}
					await route.fulfill({
						status: 503,
						json: { error: "Retry offline" },
					});
					return;
				}
				await complete(route);
			});
			await page.goto(
				"/?orgId=" + org + (comparing ? "&model=auto,auto&compare=1" : ""),
			);
			if (comparing) {
				await expect(
					page.getByPlaceholder("Message", { exact: true }),
				).toHaveCount(2);
			}
			await sendPrompt(page);
			const count = comparing ? 2 : 1;
			await expect(
				page.getByRole("log").getByText("A sample answer"),
			).toHaveCount(count, { timeout: 15_000 });
			const log = page.getByRole("log").last();
			const retry = log.getByRole("button", { name: "Retry", exact: true });
			await expect(retry).toBeEnabled();
			if (comparing) {
				await page.getByRole("button", { name: "On", exact: true }).click();
			}
			retrying = true;
			await retry.click();
			await expect.poll(() => requests.length).toBe(count + 1);
			if (mode === "stop") {
				await page.getByRole("button", { name: "Stop", exact: true }).click();
				hold();
			} else {
				await expect(log.getByRole("alert")).toContainText("Retry offline");
				await expect(
					log.getByRole("button", { name: "Fork chat" }),
				).toBeEnabled();
			}
			await expect(log.getByText("A sample answer")).toBeVisible();
			const input = page.getByPlaceholder("Message", { exact: true }).last();
			await input.fill("What comes next?");
			await input.press("Enter");
			await expect.poll(() => requests.length).toBe(count + 2);
			expect(requests.at(-1)?.map((message) => message.role)).toEqual([
				"user",
				"assistant",
				"user",
			]);
			expect(requests.at(-1)?.[1].parts).toContainEqual(
				expect.objectContaining({ type: "text", text: "A sample answer" }),
			);
		},
	);
}

for (const [studio, model] of [
	["audio", "gpt-4o-mini-tts"],
	["image", "gpt-image-2"],
	["video", "muse-video-2.0"],
]) {
	test(
		studio + " studio exit survives reload without hiding saved results",
		async ({ page }) => {
			const id = "saved-" + studio;
			const slot = {
				modelId: model,
				modelName: "Saved model",
				audio: { base64: "YQ==", mediaType: "audio/mpeg" },
				imageCount: 0,
				mediaTypes: [],
				error: "Earlier run",
				videoUrl: null,
				jobId: null,
			};
			const entry = {
				id,
				prompt: "A winter sky",
				createdAt: new Date().toISOString(),
				models: [slot, slot],
				inputImageCount: 0,
				referenceImageCount: 0,
			};
			await page.route("**/playground/" + studio + "-history**", (route) =>
				route.fulfill({ json: { items: [entry] } }),
			);
			await page.goto(
				"/" +
					studio +
					"?orgId=" +
					org +
					"&model=" +
					model +
					"," +
					model +
					"&compare=1&id=" +
					id,
			);
			const gallery = page.locator("#gallery-" + id);
			await expect(gallery.getByText("Earlier run")).toHaveCount(2);
			const toggle = page.getByRole("switch", { name: "Comparison mode" });
			await expect(toggle).toBeChecked();
			await toggle.press("Space");
			await expect
				.poll(() => new URL(page.url()).searchParams.get("compare"))
				.toBeNull();
			await page.reload();
			await expect(gallery.getByText("Earlier run")).toHaveCount(2);
			await expect(toggle).not.toBeChecked();
			await expect(
				page.getByRole("button", { name: "Remove model 2" }),
			).toHaveCount(0);
			let calls = 0;
			await page.route("**/api/" + studio, (route) => {
				calls++;
				return route.fulfill({ status: 503, json: { error: "One slot" } });
			});
			const input = page.locator("textarea").first();
			await input.fill("One prompt");
			await input.press("Enter");
			await expect.poll(() => calls).toBe(1);
			await expect(page.getByText("One slot").first()).toBeVisible();
			expect(calls).toBe(1);
		},
	);
}

test("video reset removes the reference requirement of a hidden secondary model", async ({
	page,
}) => {
	const model = "muse-video-2.0";
	const calls: string[] = [];
	await page.route("**/api/video", (route) => {
		calls.push(route.request().postDataJSON().model);
		return route.fulfill({ status: 503, json: { error: "Stopped here" } });
	});
	await page.goto(
		"/video?orgId=" +
			org +
			"&model=" +
			model +
			",grok-imagine-video-1-5&compare=1",
	);
	await expect(
		page.getByRole("button", { name: "Remove model 2" }),
	).toBeVisible();
	await page
		.getByRole("button", { name: /New Generation/ })
		.first()
		.click();
	await expect(
		page.getByRole("switch", { name: "Comparison mode" }),
	).not.toBeChecked();
	const input = page.getByRole("textbox", { name: "Video prompt" });
	await input.fill("A red kite");
	const generate = page.getByRole("button", { name: "Generate", exact: true });
	await expect(generate).toBeEnabled();
	await generate.click();
	await expect.poll(() => calls).toEqual([model]);
});

test("image comparisons respect the strictest reference limit before any request", async ({
	page,
}) => {
	const requests: number[] = [];
	await page.route("**/api/image", (route) => {
		requests.push(route.request().postDataJSON().input_images.length);
		return route.fulfill({ status: 503, json: { error: "No result" } });
	});
	await page.goto(
		"/image?orgId=" +
			org +
			"&model=grok-imagine-image-2-0,grok-imagine-image&compare=1",
	);
	await expect(
		page.getByRole("button", { name: "Remove model 2" }),
	).toBeVisible();
	const file = {
		name: "ref.png",
		mimeType: "image/png",
		buffer: Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			"base64",
		),
	};
	await page
		.locator('input[type="file"]')
		.first()
		.setInputFiles([file, { ...file, name: "second.png" }]);
	await expect(
		page.getByText(/at most 1 reference image/i).first(),
	).toBeVisible();
	expect(requests).toEqual([]);
	await page.locator('input[type="file"]').first().setInputFiles(file);
	await expect(
		page.getByRole("button", { name: "1/1", exact: true }),
	).toBeDisabled();
	const input = page.locator("textarea").first();
	await input.fill("A red kite");
	await input.press("Enter");
	await expect.poll(() => requests).toEqual([1, 1]);
});

test("audio save recovery survives reset and reload without generating twice", async ({
	page,
}) => {
	let generations = 0;
	const saves: string[] = [];
	let offline = true;
	await page.route("**/api/audio", (route) => {
		generations++;
		return route.fulfill({
			json: {
				audio: { mediaType: "audio/mpeg", base64: "YWJj" },
				cost: 0.000123,
			},
		});
	});
	await page.route("**/playground/audio-history**", async (route) => {
		if (route.request().method() !== "POST") {
			await route.continue();
			return;
		}
		saves.push(route.request().postDataJSON().id);
		if (offline) {
			await route.fulfill({ status: 503, json: { message: "Busy" } });
			return;
		}
		await route.continue();
	});
	await page.goto("/audio?orgId=" + org + "&model=gpt-4o-mini-tts");
	const text = "An unsaved podcast " + Date.now();
	const input = page.getByRole("textbox", { name: "Speech text" });
	await input.fill(text);
	await input.press("Enter");
	const retry = page.getByRole("button", { name: "Retry saving audio" });
	await expect(retry).toBeVisible({ timeout: 8000 });
	expect(saves).toHaveLength(2);
	await expect(page.getByText("Clip cost: $0.000123").first()).toBeVisible();
	await page
		.getByRole("button", { name: /New Generation/ })
		.first()
		.click();
	await page.reload();
	await expect(retry).toBeVisible();
	await expect(page.getByText(text).first()).toBeVisible();
	offline = false;
	await retry.click();
	await expect(retry).toHaveCount(0);
	await expect
		.poll(async () => {
			const res = await page.request.get(
				api + "/playground/audio-history?organizationId=" + org,
			);
			return (await res.json()).items.filter(
				(i: { prompt: string }) => i.prompt === text,
			).length;
		})
		.toBe(1);
	expect(generations).toBe(1);
	expect(saves[0]).toBeTruthy();
	expect(new Set(saves).size).toBe(1);
});

test("Seedream sends the 1K resolution shown in the estimate", async ({
	page,
}) => {
	await page.goto("/image?orgId=" + org + "&model=seedream-5-0-pro");
	const size = page.getByRole("combobox", { name: "Resolution" });
	for (const value of ["2K", "1K"]) {
		await size.click();
		await page.getByRole("option", { name: value, exact: true }).click();
	}
	await expect(page.getByText(/\$0\.045/).first()).toBeVisible();
	const sent: string[] = [];
	await page.route("**/api/image", (route) => {
		sent.push(route.request().postDataJSON().image_config.image_size);
		return route.fulfill({ status: 503, json: { error: "No charge" } });
	});
	const input = page.locator("textarea").first();
	await input.fill("A red kite");
	await input.press("Enter");
	await expect.poll(() => sent.length).toBe(1);
	expect(sent).toEqual(["1K"]);
});
test("reset preserves late image results without taking over a newer run", async ({
	page,
}) => {
	const first = "An earlier image " + Date.now();
	const second = "A newer image " + Date.now();
	const held = Promise.withResolvers<null>();
	let calls = 0;
	await page.route("**/api/image", async (route) => {
		calls++;
		if (route.request().postDataJSON().prompt === first) {
			await held.promise;
		}
		await route.fulfill({
			json: {
				images: [
					{
						mediaType: "image/png",
						base64:
							"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
					},
				],
			},
		});
	});
	await page.goto("/image?orgId=" + org + "&model=gpt-image-2");
	const input = page.locator("textarea").first();
	await input.fill(first);
	await input.press("Enter");
	await expect.poll(() => calls).toBe(1);
	await page
		.getByRole("button", { name: /New Generation/ })
		.first()
		.click();
	await input.fill(second);
	await input.press("Enter");
	await expect(page).toHaveURL(/[?&]id=/);
	const selected = page.url();
	held.resolve(null);
	await expect
		.poll(async () => {
			const res = await page.request.get(
				api + "/playground/image-history?organizationId=" + org,
			);
			const rows: { prompt: string; models: { imageCount: number }[] }[] = (
				await res.json()
			).items;
			return rows
				.filter((row) => [first, second].includes(row.prompt))
				.map((row) => row.models[0].imageCount);
		})
		.toEqual([1, 1]);
	await expect(page.getByRole("button", { name: first }).first()).toBeVisible();
	await expect(page).toHaveURL(selected);
	expect(calls).toBe(2);
});
test("a delivered audio slot survives reload while its peer is pending", async ({
	page,
}) => {
	const text = "Partial comparison " + Date.now();
	let calls = 0;
	const held = Promise.withResolvers<null>();
	await page.route("**/api/audio", async (route) => {
		calls++;
		if (calls === 1) {
			await held.promise;
			await route.abort();
			return;
		}
		await route.fulfill({
			json: {
				audio: { mediaType: "audio/mpeg", base64: "YWJj" },
				cost: 0.000123,
			},
		});
	});
	await page.goto(
		"/audio?orgId=" + org + "&model=gpt-4o-mini-tts,gpt-4o-mini-tts&compare=1",
	);
	const input = page.getByRole("textbox", { name: "Speech text" });
	await input.fill(text);
	await input.press("Enter");
	await expect(page.getByText("Clip cost: $0.000123").first()).toBeVisible();
	await page.reload();
	held.resolve(null);
	const pending = page.getByRole("region", { name: "Unsaved audio" });
	await expect(pending.getByText(text)).toBeVisible();
	await expect(pending.locator("audio")).toHaveCount(1);
	await pending.getByRole("button", { name: "Retry saving audio" }).click();
	await expect(pending).toHaveCount(0);
	const res = await page.request.get(
		api + "/playground/audio-history?organizationId=" + org,
	);
	const rows = (await res.json()).items.filter(
		(row: { prompt: string }) => row.prompt === text,
	);
	expect(rows).toHaveLength(1);
	expect(rows[0].models.filter((m: { audio: unknown }) => m.audio)).toEqual([
		expect.objectContaining({
			audio: { mediaType: "audio/mpeg", base64: "YWJj" },
			cost: 0.000123,
		}),
	]);
	expect(calls).toBe(2);
});

for (const locks of ["available", "missing", "denied"]) {
	test(
		"audio comparisons keep both clips across tabs with Web Locks " + locks,
		async ({ page, context }) => {
			if (locks === "missing") {
				await context.addInitScript(() => {
					const put = Storage.prototype.setItem;
					Storage.prototype.setItem = function (key, value) {
						if (key.startsWith("lounge-audio:")) {
							throw new DOMException("Full", "QuotaExceededError");
						}
						return put.call(this, key, value);
					};
				});
			}
			if (locks !== "available") {
				await context.addInitScript(
					(mode) =>
						Object.defineProperty(navigator, "locks", {
							value:
								mode === "missing"
									? undefined
									: {
											request: async () => {
												throw new DOMException(
													"Access denied",
													"SecurityError",
												);
											},
										},
						}),
					locks,
				);
			}
			const text = "One complete pair " + Date.now();
			const url =
				"/audio?orgId=" +
				org +
				"&model=gpt-4o-mini-tts,gpt-4o-mini-tts&compare=1";
			const storing = Promise.withResolvers<null>();
			const finish = Promise.withResolvers<null>();
			await page.route("**/playground/audio-history**", async (route) => {
				if (route.request().method() === "POST") {
					storing.resolve(null);
					await finish.promise;
				}
				await route.continue();
			});
			const held = Promise.withResolvers<null>();
			let calls = 0;
			await page.route("**/api/audio", async (route) => {
				const slot = ++calls;
				if (slot === 2) {
					await held.promise;
				}
				await route.fulfill({
					json: {
						audio: {
							mediaType: "audio/mpeg",
							base64: slot === 1 ? "YQ==" : "Yg==",
						},
						cost: 0.000123,
					},
				});
			});
			await page.goto(url);
			const input = page.getByRole("textbox", { name: "Speech text" });
			await input.fill(text);
			await input.press("Enter");
			await expect(
				page.getByText("Clip cost: $0.000123").first(),
			).toBeVisible();
			const peer = await context.newPage();
			try {
				const history = peer.waitForResponse(
					(response) =>
						response.url().includes("/playground/audio-history") &&
						response.request().method() === "GET",
				);
				await peer.goto(url);
				await history;
				await expect(
					peer.getByRole("textbox", { name: "Speech text" }),
				).toBeEnabled();
				const unsaved = peer.getByRole("region", { name: "Unsaved audio" });
				await expect(unsaved).toHaveCount(0);
				held.resolve(null);
				await storing.promise;
				await peer.reload();
				await expect(
					peer.getByRole("textbox", { name: "Speech text" }),
				).toBeEnabled();
				await expect(unsaved).toHaveCount(0);
			} finally {
				held.resolve(null);
				finish.resolve(null);
				await peer.close();
			}
			await expect(page).toHaveURL(/[?&]id=/);
			const res = await page.request.get(
				api + "/playground/audio-history?organizationId=" + org,
			);
			const rows = (await res.json()).items.filter(
				(row: { prompt: string }) => row.prompt === text,
			);
			expect(rows).toHaveLength(1);
			expect(
				rows[0].models
					.map((m: { audio: { base64: string } }) => m.audio.base64)
					.sort(),
			).toEqual(["YQ==", "Yg=="]);
			expect(calls).toBe(2);
		},
	);
}

test("image generation waits for the account that will own the result", async ({
	page,
}) => {
	const lookup = Promise.withResolvers<null>();
	const release = Promise.withResolvers<null>();
	await page.route("**/user/me", async (route) => {
		lookup.resolve(null);
		await release.promise;
		await route.continue();
	});
	let calls = 0;
	await page.route("**/api/image", (route) => {
		calls++;
		return route.fulfill({ status: 503, json: { error: "No charge" } });
	});
	const input = page.locator("textarea").first();
	try {
		await page.goto("/image?orgId=" + org + "&model=gpt-image-2");
		await lookup.promise;
		await expect(input).toBeDisabled();
		expect(calls).toBe(0);
	} finally {
		release.resolve(null);
	}
	await input.fill("A red kite");
	await input.press("Enter");
	await expect.poll(() => calls).toBe(1);
});

test("discard clears an early audio backup if the complete copy exceeded browser storage", async ({
	page,
}) => {
	await page.addInitScript(() => {
		const put = IDBObjectStore.prototype.put;
		IDBObjectStore.prototype.put = function (value, key) {
			if (
				this.name === "clips" &&
				value.models?.every((slot: { audio: unknown }) => slot.audio)
			) {
				throw new DOMException("Full", "QuotaExceededError");
			}
			return put.call(this, value, key);
		};
	});
	await page.route("**/playground/audio-history**", (route) =>
		route.request().method() === "POST"
			? route.fulfill({ status: 503, json: { message: "Busy" } })
			: route.continue(),
	);
	let calls = 0;
	await page.route("**/api/audio", (route) => {
		calls++;
		return route.fulfill({
			json: { audio: { mediaType: "audio/mpeg", base64: "YQ==" } },
		});
	});
	await page.goto(
		"/audio?orgId=" + org + "&model=gpt-4o-mini-tts,gpt-4o-mini-tts&compare=1",
	);
	const input = page.getByRole("textbox", { name: "Speech text" });
	await input.fill("Lighthouse stories");
	await input.press("Enter");
	const pending = page.getByRole("region", { name: "Unsaved audio" });
	await expect(pending.locator("audio")).toHaveCount(2);
	await page.evaluate(() => {
		const get = IDBObjectStore.prototype.get;
		IDBObjectStore.prototype.get = function (key) {
			if (this.name === "clips") {
				IDBObjectStore.prototype.get = get;
				throw new DOMException("Busy", "UnknownError");
			}
			return get.call(this, key);
		};
	});
	page.once("dialog", async (dialog) => {
		await dialog.accept();
	});
	await pending.getByRole("button", { name: "Discard" }).click();
	await expect(
		page.getByText("Could not remove this browser copy.").first(),
	).toBeVisible();
	await expect(pending).toBeVisible();
	page.once("dialog", async (dialog) => {
		await dialog.accept();
	});
	await pending.getByRole("button", { name: "Discard" }).click();
	await expect(pending).toHaveCount(0);
	const count = await page.evaluate(
		() =>
			new Promise<number>((resolve, reject) => {
				const open = indexedDB.open("lounge-unsaved-audio");
				open.onerror = () => reject(new Error("Audio storage did not open"));
				open.onsuccess = () => {
					const db = open.result;
					const count = db.transaction("clips").objectStore("clips").count();
					count.onerror = () =>
						reject(new Error("Could not count saved clips"));
					count.onsuccess = () => {
						db.close();
						resolve(count.result);
					};
				};
			}),
	);
	expect(count).toBe(0);
	expect(calls).toBe(2);
});

test("a lost image history acknowledgment retries one save, not generation", async ({
	page,
}) => {
	const text = "One image " + Date.now();
	const saves: string[] = [];
	let calls = 0;
	await page.route("**/api/image", (route) => {
		calls++;
		return route.fulfill({
			json: {
				images: [
					{
						mediaType: "image/png",
						base64:
							"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
					},
				],
			},
		});
	});
	await page.route("**/playground/image-history/owned", async (route) => {
		if (route.request().method() !== "POST") {
			await route.continue();
			return;
		}
		saves.push(route.request().postDataJSON().id);
		if (saves.length === 1) {
			const result = await route.fetch();
			expect(result.status()).toBe(201);
			await route.fulfill({
				status: 503,
				json: { message: "Lost acknowledgment" },
			});
			return;
		}
		await route.continue();
	});
	await page.goto("/image?orgId=" + org + "&model=gpt-image-2");
	const input = page.locator("textarea").first();
	await input.fill(text);
	await input.press("Enter");
	await expect(page).toHaveURL(/[?&]id=/, { timeout: 10000 });
	const history = await page.request.get(
		api + "/playground/image-history?organizationId=" + org,
	);
	const rows = (await history.json()).items.filter(
		(row: { prompt: string }) => row.prompt === text,
	);
	expect(rows).toHaveLength(1);
	expect(saves).toEqual([rows[0].id, rows[0].id]);
	expect(calls).toBe(1);
});

test("an abandoned audio backup appears when ownership expires without another reload", async ({
	page,
	context,
}) => {
	await context.addInitScript(() =>
		Object.defineProperty(navigator, "locks", { value: undefined }),
	);
	const producer = await context.newPage();
	await producer.addInitScript(() =>
		window.addEventListener(
			"pagehide",
			(event) => event.stopImmediatePropagation(),
			true,
		),
	);
	const url =
		"/audio?orgId=" + org + "&model=gpt-4o-mini-tts,gpt-4o-mini-tts&compare=1";
	const held = Promise.withResolvers<null>();
	let calls = 0;
	await producer.route("**/api/audio", async (route) => {
		if (++calls === 2) {
			await held.promise;
			await route.abort();
			return;
		}
		await route.fulfill({
			json: {
				audio: { mediaType: "audio/mpeg", base64: "YQ==" },
				cost: 0.000123,
			},
		});
	});
	try {
		await producer.goto(url);
		const input = producer.getByRole("textbox", { name: "Speech text" });
		await input.fill("Late afternoon");
		await input.press("Enter");
		await expect(
			producer.getByText("Clip cost: $0.000123").first(),
		).toBeVisible();
		await producer.evaluate(
			() =>
				new Promise<null>((resolve, reject) => {
					const open = indexedDB.open("lounge-unsaved-audio");
					open.onerror = () => reject(new Error("Open failed"));
					open.onsuccess = () => {
						const db = open.result;
						const tx = db.transaction("clips", "readwrite");
						const store = tx.objectStore("clips");
						const cursor = store.openCursor();
						cursor.onsuccess = () => {
							const row = cursor.result;
							if (!row) {
								return;
							}
							if (!row.value.models) {
								row.continue();
								return;
							}
							const id = crypto.randomUUID();
							const key = row.key as string[];
							store.put({ ...row.value, id, prompt: "Already waiting" }, [
								key[0],
								id,
							]);
						};
						tx.oncomplete = () => {
							db.close();
							resolve(null);
						};
						tx.onabort = () =>
							reject(new Error("Control clip could not be stored"));
					};
				}),
		);
	} finally {
		await producer.close();
		held.resolve(null);
	}
	await page.clock.install();
	await page.goto(url);
	const unsaved = page.getByRole("region", { name: "Unsaved audio" });
	await expect(unsaved.filter({ hasText: "Already waiting" })).toBeVisible();
	const pending = unsaved.filter({ hasText: "Late afternoon" });
	await expect(pending).toHaveCount(0);
	await page.clock.fastForward(125000);
	await expect(pending.locator("audio")).toHaveCount(1);
	page.once("dialog", async (d) => {
		await d.accept();
	});
	await pending.getByRole("button", { name: "Discard" }).click();
	await expect(pending).toHaveCount(0);
	expect(calls).toBe(2);
});

for (const renew of [false, true]) {
	test(
		"audio ownership cannot be revived after " +
			(renew
				? "a renewed producer blocks stale discard"
				: "another tab discards"),
		async ({ page, context }) => {
			await context.addInitScript(() =>
				Object.defineProperty(navigator, "locks", { value: undefined }),
			);
			const producer = await context.newPage();
			const url =
				"/audio?orgId=" +
				org +
				"&model=gpt-4o-mini-tts,gpt-4o-mini-tts&compare=1";
			const held = Promise.withResolvers<null>();
			let calls = 0,
				saves = 0;
			await producer.route("**/playground/audio-history**", async (route) => {
				if (route.request().method() === "POST") {
					saves++;
				}
				await route.continue();
			});
			await producer.route("**/api/audio", async (route) => {
				const slot = ++calls;
				if (slot === 2) {
					await held.promise;
				}
				await route.fulfill({
					json: {
						audio: {
							mediaType: "audio/mpeg",
							base64: slot === 1 ? "YQ==" : "Yg==",
						},
						cost: 0.000123,
					},
				});
			});
			await producer.clock.install();
			await producer.goto(url);
			const input = producer.getByRole("textbox", { name: "Speech text" });
			await input.fill("Two voices");
			await input.press("Enter");
			await expect(
				producer.getByText("Clip cost: $0.000123").first(),
			).toBeVisible();
			await page.clock.install({ time: new Date(Date.now() + 125000) });
			await page.goto(url);
			const pending = page.getByRole("region", { name: "Unsaved audio" });
			await expect(pending.locator("audio")).toHaveCount(1);
			try {
				if (renew) {
					await producer.clock.fastForward(130000);
				}
				page.once("dialog", async (d) => {
					await d.accept();
				});
				await pending.getByRole("button", { name: "Discard" }).click();
				if (renew) {
					await expect(
						page.getByText("Could not remove this browser copy.").first(),
					).toBeVisible();
				} else {
					await expect(pending).toHaveCount(0);
					await producer.clock.fastForward(130000);
				}
			} finally {
				held.resolve(null);
			}
			if (renew) {
				await expect(producer).toHaveURL(/[?&]id=/);
				expect(saves).toBe(1);
			} else {
				await expect(
					producer.getByText(/Another tab recovered this recording/),
				).toBeVisible();
				expect(saves).toBe(0);
				await page.reload();
				await expect(
					page.getByRole("textbox", { name: "Speech text" }),
				).toBeEnabled();
				await expect(pending).toHaveCount(0);
			}
			expect(calls).toBe(2);
			await producer.close();
		},
	);
}

test("Escape keeps a saved text model that also outputs images", async ({
	page,
	baseURL,
}) => {
	const catalogue = await page.request.get(`${api}/internal/models`);
	expect(catalogue.ok()).toBe(true);
	const { models } = (await catalogue.json()) as { models: ApiModel[] };
	const now = Date.now();
	const model = models
		.filter(
			({ status, output }) =>
				status === "active" &&
				output?.includes("text") &&
				output.includes("image"),
		)
		.flatMap(({ id, mappings }) =>
			mappings
				.filter(
					({ status, deactivatedAt }) =>
						status === "active" &&
						(!deactivatedAt || Date.parse(deactivatedAt) > now),
				)
				.map(({ providerId }) => `${providerId}/${id}`),
		)[0];
	expect(
		model,
		"active text-and-image model in the seeded catalogue",
	).toBeTruthy();

	const name = "llmgateway_model_escape";
	const value = encodeURIComponent(model);
	const context = page.context();
	await context.addCookies([{ name, value, url: baseURL! }]);
	const readPreference = async () =>
		(await context.cookies(baseURL!)).find((cookie) => cookie.name === name)
			?.value;

	const levelId = 2;
	await page.route("**/api/escape/move", (route) =>
		route.fulfill({
			json: {
				move: "wait",
				thought: "Wait one turn",
				understood: true,
				state: applyMove(createGame(levelId), "wait"),
				usedModel: model,
				usage: { cost: 0.001, promptTokens: 10, completionTokens: 2 },
			},
		}),
	);
	await page.goto(`/escape?orgId=${org}`);
	const step = page.getByRole("button", { name: "One step", exact: true });
	await expect(step).toBeEnabled();
	expect(await readPreference()).toBe(value);

	await page
		.getByRole("button", { name: "Level 2 Rate Limited", exact: true })
		.click();
	await expect(page).toHaveURL(/[?&]level=2(?:&|$)/);
	const move = page.waitForRequest("**/api/escape/move");
	await step.click();
	expect((await move).postDataJSON()).toEqual({ levelId, moves: [], model });
	expect(await readPreference()).toBe(value);
});

test("an unanswered image chat can be forked and retried after reopening", async ({
	page,
}) => {
	let turns = 0;
	await page.route("**/api/chat", (route) => {
		turns++;
		return turns === 2
			? route.fulfill({ status: 503, json: { error: "No reply available" } })
			: complete(route);
	});
	await page.goto("/?orgId=" + org + "&model=anthropic/claude-opus-5-6");
	await page
		.locator('input[aria-label="Upload files"]')
		.first()
		.setInputFiles({
			name: "pixel.png",
			mimeType: "image/png",
			buffer: Buffer.from(pixel.split(",")[1]!, "base64"),
		});
	const log = page.getByRole("log");
	const fork = log.getByRole("button", { name: "Fork chat" });
	await sendPrompt(page);
	await expect(fork).toBeEnabled();
	await page.waitForURL(/[?&]id=/);
	await page.reload();
	await expect(log.getByText("A sample answer")).toBeVisible();
	const prompt = page.getByPlaceholder("Message", { exact: true });
	const followUp = page.waitForRequest("**/api/chat");
	await prompt.fill("Describe the same image");
	await prompt.press("Enter");
	const history = (await followUp).postDataJSON().messages;
	expect(history[0].parts).toContainEqual(
		expect.objectContaining({ type: "file", url: pixel }),
	);
	await expect(log.getByRole("alert")).toContainText("No reply available");
	await expect(fork).toBeVisible();
	const original = new URL(page.url()).searchParams.get("id");
	const staleSettings = await page.request.patch(`${api}/chats/${original}`, {
		data: { model: "mistral-ocr-latest" },
	});
	expect(staleSettings.ok()).toBe(true);
	await page.reload();
	await page.waitForURL(/[?&]model=mistral-ocr-latest/);
	await expect(log.getByText("Describe the same image")).toBeVisible();
	await fork.click();
	await page.waitForURL(
		(url) =>
			!!url.searchParams.get("id") && url.searchParams.get("id") !== original,
	);
	await expect(log.getByText("Describe the same image")).toBeVisible();
	const picker = page.getByRole("combobox").first();
	await expect(picker).toContainText("Mistral OCR");
	await picker.click();
	await page.locator('[data-model="auto"]').click();
	await expect(picker).toContainText("Auto Route");
	await expect(
		log.getByRole("button", { name: "Retry", exact: true }),
	).toBeVisible();
	const retried = page.waitForRequest("**/api/chat");
	await log.getByRole("button", { name: "Retry", exact: true }).click();
	const { messages } = (await retried).postDataJSON();
	expect(messages).toHaveLength(3);
	expect(messages[0].parts).toEqual(history[0].parts);
	await expect(log.getByText("A sample answer")).toHaveCount(2);
});

test("a saved unanswered OCR upload can be forked without retrying as chat", async ({
	page,
}) => {
	await page.route("**/api/ocr", (route) =>
		route.fulfill({ status: 503, json: { error: "OCR offline" } }),
	);
	await page.goto("/?orgId=" + org + "&model=mistral-ocr-latest");
	await expect(
		page.getByRole("button", { name: /admin@example\.com/ }),
	).toBeVisible();
	await page
		.locator('input[aria-label="Upload files"]')
		.first()
		.setInputFiles({
			name: "note.pdf",
			mimeType: "application/pdf",
			buffer: Buffer.from("%PDF-1.4"),
		});
	await expect(page.getByText("note.pdf")).toBeVisible();
	await page.getByRole("button", { name: "Submit", exact: true }).click();
	const log = page.getByRole("log");
	await expect(log.getByRole("alert")).toContainText("OCR offline");
	await expect(
		log.getByRole("button", { name: "Retry", exact: true }),
	).toBeEnabled();
	await page.waitForURL(/[?&]id=/);
	await page.reload();
	const original = new URL(page.url()).searchParams.get("id");
	await log.getByRole("button", { name: "Fork chat" }).click();
	await page.waitForURL(
		(url) =>
			!!url.searchParams.get("id") && url.searchParams.get("id") !== original,
	);
	await expect(log.getByText("note.pdf")).toBeVisible();
	const retry = log.getByRole("button", { name: "Retry", exact: true });
	await expect(retry).toHaveCount(0);
	await page.getByRole("combobox").first().click();
	await page.locator('[data-model="auto"]').click();
	await expect(page.getByRole("combobox").first()).toContainText("Auto Route");
	await expect(retry).toHaveCount(0);
	const copy = new URL(page.url()).searchParams.get("id");
	const staleSettings = await page.request.patch(`${api}/chats/${copy}`, {
		data: { model: "auto" },
	});
	expect(staleSettings.ok()).toBe(true);
	await page.reload();
	await expect(log.getByText("note.pdf")).toBeVisible();
	await expect(page.getByRole("combobox").first()).toContainText("Auto Route");
	await expect(retry).toHaveCount(0);
	await expect(log.getByRole("button", { name: "Edit and retry" })).toHaveCount(
		0,
	);
});

test("a failed comparison panel keeps Fork but not chat Retry on an OCR model", async ({
	page,
}) => {
	await page.route("**/api/chat", (route) =>
		route.fulfill({ status: 503, json: { error: "Offline" } }),
	);
	await page.goto("/?orgId=" + org + "&model=auto,auto&compare=1");
	const log = page.getByRole("log");
	await expect(log).toHaveCount(2);
	await sendPrompt(page);
	const panel = log.last();
	const retry = panel.getByRole("button", { name: "Retry", exact: true });
	await expect(retry).toBeEnabled();
	const picker = page.getByRole("combobox").last();
	await picker.click();
	await page.getByPlaceholder("Search models...").fill("mistral-ocr-latest");
	await page
		.getByRole("option", { name: /Mistral OCR/ })
		.first()
		.click();
	await expect(picker).toContainText("Mistral OCR");
	await expect(retry).toHaveCount(0);
	await expect(panel.getByRole("button", { name: "Fork chat" })).toBeEnabled();
});

test("an older upload without a known request type can be forked but not replayed as chat", async ({
	page,
}) => {
	const response = await page.request.post(api + "/chats", {
		data: { title: "Older scan", model: "auto", organizationId: org },
	});
	expect(response.status()).toBe(201);
	const { chat } = await response.json();
	const saved = await page.request.post(
		api + "/chats/" + chat.id + "/messages",
		{
			data: {
				role: "user",
				images: JSON.stringify([{ image_url: { url: pixel } }]),
			},
		},
	);
	expect(saved.status()).toBe(201);
	await page.goto("/?orgId=" + org + "&id=" + chat.id);
	const log = page.getByRole("log");
	await expect(log.getByRole("button", { name: "Fork chat" })).toBeVisible();
	await expect(
		log.getByRole("button", { name: "Retry", exact: true }),
	).toHaveCount(0);
	await expect(page.getByPlaceholder("Message", { exact: true })).toBeEnabled();
});

test("a synced text prompt never becomes an OCR upload", async ({ page }) => {
	await page.goto(
		"/?orgId=" + org + "&model=mistral-ocr-latest,auto&compare=1",
	);
	await expect(page.getByRole("log")).toHaveCount(2);
	await expect(
		page.getByRole("button", { name: /admin@example\.com/ }),
	).toBeVisible();
	const prompt = page.getByPlaceholder("Message", { exact: true }).last();
	await prompt.fill("Compare the letters");
	await prompt.press("Enter");
	await expect(
		page.getByText(
			"Choose a chat model in the first pane or turn off Sync prompt input.",
		),
	).toBeVisible();
	await expect(prompt).toHaveValue("Compare the letters");
	await expect(page.getByRole("log").getByRole("article")).toHaveCount(0);
});

test("an image-only chat revision stays retryable after a failed reply and reload", async ({
	page,
}) => {
	const response = await page.request.post(api + "/chats", {
		data: { title: "Revised image", model: "auto", organizationId: org },
	});
	expect(response.status()).toBe(201);
	const { chat } = await response.json();
	const saved = await page.request.post(
		api + "/chats/" + chat.id + "/messages",
		{
			data: {
				role: "user",
				content: "Check the picture",
				images: JSON.stringify([{ image_url: { url: pixel } }]),
				metadata: { ocr: false },
			},
		},
	);
	expect(saved.status()).toBe(201);
	await page.route("**/api/chat", (route) =>
		route.fulfill({ status: 503, json: { error: "Offline" } }),
	);
	await page.goto("/?orgId=" + org + "&id=" + chat.id);
	const log = page.getByRole("log");
	const edit = log.getByRole("button", { name: "Edit and retry" });
	await edit.click();
	await log.getByRole("textbox").fill("");
	await log.getByRole("button", { name: "Send", exact: true }).click();
	await expect(log.getByRole("alert")).toContainText("Offline");
	await page.reload();
	await expect(
		log.getByRole("button", { name: "Retry", exact: true }),
	).toBeVisible();
	await expect(edit).toBeEnabled();
});

test("a fork waits for its history when the detail arrives before navigation", async ({
	page,
}) => {
	await page.route("**/api/chat", (route) => complete(route));
	await page.goto("/?orgId=" + org + "&model=anthropic/claude-opus-5-6");
	await uploadPixel(page);
	await sendPrompt(page);
	const log = page.getByRole("log");
	const fork = log.getByRole("button", { name: "Fork chat" });
	await expect(fork).toBeEnabled();
	await page.waitForURL(/[?&]id=/);
	const source = new URL(page.url()).searchParams.get("id");
	const navigation = Promise.withResolvers<null>();
	await page.route(
		(url) =>
			url.searchParams.has("_rsc") &&
			!!url.searchParams.get("id") &&
			url.searchParams.get("id") !== source,
		async (route) => {
			await navigation.promise;
			await route.continue();
		},
	);
	const detail = page.waitForResponse((response) => {
		const path = new URL(response.url()).pathname;
		return (
			response.request().method() === "GET" &&
			/^\/chats\/[^/]+$/.test(path) &&
			path !== "/chats/" + source
		);
	});
	const box = page.getByPlaceholder("Message", { exact: true });
	const submit = page.getByRole("button", { name: "Submit", exact: true });
	await box.fill("Describe that picture again");
	try {
		await fork.click();
		const response = await detail;
		expect(response.ok()).toBe(true);
		await response.finished();
		await expect(box).toBeDisabled();
		await expect(submit).toBeDisabled();
		await expect(box).toHaveValue("Describe that picture again");
	} finally {
		navigation.resolve(null);
	}
	await expect(log.getByText("A sample answer")).toBeVisible();
	await expect(submit).toBeEnabled();
	const sending = page.waitForRequest("**/api/chat");
	await submit.click();
	const { messages } = (await sending).postDataJSON();
	expect(messages).toHaveLength(3);
	expect(messages[0].parts).toContainEqual(
		expect.objectContaining({ type: "file", url: pixel }),
	);
	expect(messages[1].parts).toContainEqual(
		expect.objectContaining({ text: "A sample answer" }),
	);
});

async function uploadPixel(page: Page) {
	await page
		.locator('input[aria-label="Upload files"]')
		.last()
		.setInputFiles({
			name: "pixel.png",
			mimeType: "image/png",
			buffer: Buffer.from(pixel.split(",")[1]!, "base64"),
		});
	await expect(
		page.getByRole("button", { name: "Remove attachment" }).last(),
	).toBeAttached();
}

for (const text of ["Explain this image", ""]) {
	test(
		"an independent image prompt survives failure and " +
			(text ? "reload" : "fork"),
		async ({ page }) => {
			await page.route("**/api/chat", (route) => complete(route));
			await page.goto(
				"/?orgId=" + org + "&model=auto,anthropic/claude-opus-5-6&compare=1",
			);
			const logs = page.getByRole("log");
			await expect(logs).toHaveCount(2);
			await sendPrompt(page);
			await expect(logs.getByRole("button", { name: "Fork chat" })).toHaveCount(
				2,
			);
			await page.waitForURL(/[?&]id=/);
			await page.getByRole("button", { name: "On", exact: true }).click();
			await uploadPixel(page);
			await page.getByPlaceholder("Message", { exact: true }).last().fill(text);
			await page.route(
				"**/api/chat",
				(route) => route.fulfill({ status: 503, json: { error: "Offline" } }),
				{ times: 1 },
			);
			const sending = page.waitForRequest("**/api/chat", { timeout: 10000 });
			await page
				.getByRole("button", { name: "Submit", exact: true })
				.last()
				.click();
			const initial = (await sending).postDataJSON().messages.at(-1);
			expect(initial.parts).toContainEqual(
				expect.objectContaining({ type: "file", url: pixel }),
			);
			await expect(logs.last().getByRole("alert")).toContainText("Offline");
			if (text) {
				await page.reload();
				await expect(logs).toHaveCount(2);
				await expect(logs.last().getByText(text)).toBeVisible();
			} else {
				const draft = page.getByPlaceholder("Message", { exact: true }).last();
				await draft.fill("A follow-up for this pane");
				await logs.last().getByRole("button", { name: "Fork chat" }).click();
				await expect(logs).toHaveCount(1);
				await expect(logs.getByText("No reply saved.")).toBeVisible();
				await expect(draft).toHaveValue("A follow-up for this pane");
			}
			const retried = page.waitForRequest("**/api/chat");
			await logs
				.last()
				.getByRole("button", { name: "Retry", exact: true })
				.click();
			const { messages } = (await retried).postDataJSON();
			expect(messages).toHaveLength(3);
			expect(messages[2].parts).toContainEqual(
				expect.objectContaining({ type: "file", url: pixel }),
			);
			await expect(logs.last().getByText("A sample answer")).toHaveCount(2);
		},
	);
}

test("a fork can retry loading its history without submitting the draft", async ({
	page,
}) => {
	await page.route("**/api/chat", (route) => complete(route));
	await page.goto("/?orgId=" + org);
	await sendPrompt(page);
	const log = page.getByRole("log");
	const fork = log.getByRole("button", { name: "Fork chat" });
	await expect(fork).toBeEnabled();
	await page.waitForURL(/[?&]id=/);
	const source = new URL(page.url()).searchParams.get("id");
	let offline = true;
	await page.route("**/chats/*", (route) => {
		const request = route.request();
		if (
			offline &&
			request.method() === "GET" &&
			!request.url().endsWith("/" + source)
		) {
			return route.fulfill({ status: 503, json: { message: "Offline" } });
		}
		return route.continue();
	});
	const box = page.getByPlaceholder("Message", { exact: true });
	await box.fill("A draft for the copy");
	await fork.click();
	const retry = page.getByRole("button", { name: "Retry loading chat" });
	await expect(retry).toBeVisible();
	await expect(box).toBeDisabled();
	offline = false;
	await retry.click();
	await expect(log.getByText("A sample answer")).toBeVisible();
	await expect(box).toBeEnabled();
	await expect(box).toHaveValue("A draft for the copy");
});

test("selecting another chat wins over a delayed fork response", async ({
	page,
}) => {
	const title = "Selected chat " + Date.now();
	const other = await page.request.post(api + "/chats", {
		data: { model: "auto", title, organizationId: org },
	});
	const { chat } = await other.json();
	await page.route("**/api/chat", (route) => complete(route));
	await page.goto("/?orgId=" + org);
	await sendPrompt(page);
	const fork = page.getByRole("log").getByRole("button", { name: "Fork chat" });
	await expect(fork).toBeEnabled();
	await page.waitForURL(/[?&]id=/);
	const held = Promise.withResolvers<Route>();
	const navigating = Promise.withResolvers<Route>();
	await page.route("**/chats/*/fork", (route) => held.resolve(route));
	await page.route(
		(url) =>
			url.searchParams.has("_rsc") && url.searchParams.get("id") === chat.id,
		(route) => navigating.resolve(route),
		{ times: 1 },
	);
	await fork.click();
	const forkRequest = await held.promise;
	await page.getByTitle(title, { exact: true }).click();
	const visit = await navigating.promise;
	const refreshed = page.waitForResponse(
		(r) =>
			r.request().method() === "GET" && new URL(r.url()).pathname === "/chats",
	);
	await forkRequest.continue();
	await refreshed;
	await visit.continue();
	await expect
		.poll(() => new URL(page.url()).searchParams.get("id"))
		.toBe(chat.id);
	await expect(page.getByTitle(title, { exact: true })).toHaveAttribute(
		"aria-current",
		"page",
	);
});

test("independent comparison files stay local and survive reload", async ({
	page,
}) => {
	await page.route("**/api/chat", (route) => complete(route));
	await page.goto(
		"/?orgId=" +
			org +
			"&model=auto,google-ai-studio/gemini-3-flash-preview&compare=1",
	);
	const logs = page.getByRole("log");
	await expect(logs).toHaveCount(2);
	await sendPrompt(page);
	await expect(logs.getByRole("button", { name: "Fork chat" })).toHaveCount(2);
	const files = [
		{
			name: "scan.pdf",
			mimeType: "application/pdf",
			buffer: Buffer.from("%PDF-1.4"),
		},
		{ name: "memo.wav", mimeType: "audio/wav", buffer: Buffer.from("RIFF") },
	];
	await page
		.locator('input[aria-label="Upload files"]')
		.last()
		.setInputFiles(files);
	const box = page.getByPlaceholder("Message", { exact: true }).last();
	await box.fill("Read these together");
	await box.press("Enter");
	await expect(
		page.getByText("Turn off Sync prompt input to send files from this pane."),
	).toBeVisible();
	await expect(box).toHaveValue("Read these together");
	await box.fill("Use the revised instructions");
	await box.press("Enter");
	await box.fill("Use the latest instructions");
	await page.getByRole("button", { name: "On", exact: true }).click();
	await expect(box).toHaveValue("Use the latest instructions");
	await page.route(
		"**/api/chat",
		(route) => route.fulfill({ status: 503, json: { error: "Offline" } }),
		{ times: 1 },
	);
	await box.fill("");
	await page
		.getByRole("button", { name: "Submit", exact: true })
		.last()
		.click();
	await expect(logs.last().getByRole("alert")).toContainText("Offline");
	await page.reload();
	await expect(logs).toHaveCount(2);
	await expect(logs.last().getByText("scan.pdf")).toBeVisible();
	await expect(logs.first().getByText("scan.pdf")).toHaveCount(0);
	const retried = page.waitForRequest("**/api/chat");
	await logs.last().getByRole("button", { name: "Retry", exact: true }).click();
	const { messages } = (await retried).postDataJSON();
	for (const file of files) {
		expect(messages.at(-1).parts).toContainEqual(
			expect.objectContaining({
				type: "file",
				mediaType: file.mimeType,
				url:
					"data:" + file.mimeType + ";base64," + file.buffer.toString("base64"),
			}),
		);
	}
});
