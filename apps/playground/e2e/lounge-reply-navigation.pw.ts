import { expect, test } from "@playwright/test";

import type { Page, Request, Response, Route } from "@playwright/test";

const answer = "Rotate the beds every season.";

// Credits the mocked membership reports as left; the tests move it the way
// billing would.
let creditsLeft = "60.00";

test.beforeEach(async ({ page, context, baseURL }) => {
	test.skip(
		!/^http:\/\/(localhost|127\.0\.0\.1):/.test(baseURL ?? ""),
		"Requires a seeded local stack",
	);
	creditsLeft = "60.00";
	// The Chat plan context is where the sidebar shows the membership.
	await context.addCookies([
		{ name: "llmgateway_chat_context", value: "1", url: baseURL },
	]);
	await page.route("**/chat-plans/status", async (route) => {
		const response = await route.fetch();
		await route.fulfill({
			response,
			json: {
				...(await response.json()),
				chatPlan: "pro",
				chatPlanCreditsLimit: "60",
				regularCredits: "0",
				chatPlanCreditsRemaining: creditsLeft,
			},
		});
	});
	await page.goto("/login");
	await page.locator('input[type="email"]').fill("admin@example.com");
	await page.locator('input[type="password"]').fill("admin@example.com");
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await page.waitForURL(/[?&]model=auto(?:&|$)/);
});

// Balance refreshes run seconds after a reply, so a mocked one can still be in
// flight when the test ends; it must not fail the test.
test.afterEach(async ({ page }) => {
	await page.unrouteAll({ behavior: "ignoreErrors" });
});

function reply(route: Route) {
	const chunks = [
		{ type: "start" },
		{ type: "start-step" },
		{ type: "text-start", id: "answer" },
		{ type: "text-delta", id: "answer", delta: answer },
		{ type: "text-end", id: "answer" },
		{ type: "finish-step" },
		{ type: "finish", finishReason: "stop" },
	];
	return route.fulfill({
		status: 200,
		headers: {
			"content-type": "text/event-stream",
			"x-vercel-ai-ui-message-stream": "v1",
		},
		body: `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
	});
}

// Sends a prompt whose reply stays in flight until the returned function runs.
async function sendHeld(page: Page, respond = reply) {
	const held = Promise.withResolvers<null>();
	await page.route("**/api/chat", async (route) => {
		await held.promise;
		await respond(route);
	});
	// The page can send once the signed-in user has loaded.
	await expect(
		page.getByRole("button", { name: /admin@example\.com/ }),
	).toBeVisible();
	const prompt = `Plan the tunnels ${Date.now()}`;
	const box = page.getByPlaceholder("Message").first();
	await box.fill(prompt);
	await box.press("Enter");
	await expect(stopButton(page).first()).toBeVisible();
	return { prompt, release: () => held.resolve(null) };
}

function newChatButton(page: Page) {
	return page.getByRole("button", { name: /^New Chat (?:⌘J|Alt\+J)$/ });
}

function stopButton(page: Page) {
	return page.getByRole("button", { name: "Stop", exact: true });
}

function membership(page: Page) {
	return page.getByRole("link", { name: /membership/ });
}

function failOrganizationList(page: Page) {
	return page.route(
		(url) => url.pathname === "/orgs",
		(route) => route.fulfill({ status: 503, json: { message: "Unavailable" } }),
	);
}

function isPromptSave(request: Request) {
	return (
		request.method() === "POST" &&
		/\/chats\/[^/]+\/messages$/.test(new URL(request.url()).pathname) &&
		request.postDataJSON()?.role === "user"
	);
}

function isSavedReply(response: Response) {
	return (
		response.request().method() === "POST" &&
		/\/chats\/[^/]+\/messages$/.test(new URL(response.url()).pathname) &&
		response.request().postDataJSON().role === "assistant"
	);
}

test("a reply keeps streaming through a visit to the membership page", async ({
	page,
}) => {
	let saves = 0;
	page.on("response", (response) => {
		saves += isSavedReply(response) ? 1 : 0;
	});
	const { prompt, release } = await sendHeld(page);
	await membership(page).click();
	await expect(page).toHaveURL(/\/pricing$/);
	await page.getByRole("link", { name: "Back to chat" }).click();
	await expect(page).toHaveURL(/[?&]id=/);
	await expect(page.getByRole("log").getByText(prompt)).toBeVisible();
	await expect(stopButton(page)).toBeVisible();

	creditsLeft = "59.45";
	release();
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
	await expect(stopButton(page)).toHaveCount(0);
	await expect(membership(page)).toContainText("$59.45 of $60.00 left");
	// Saved once, by whichever page was showing the reply when it ended.
	expect(saves).toBe(1);

	await page.reload();
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
	await expect(page.getByRole("log").locator(".message-item")).toHaveCount(2);
});

test("a reply that finishes while its chat is closed is there on return", async ({
	page,
}) => {
	const { release } = await sendHeld(page);
	await membership(page).click();
	await expect(page).toHaveURL(/\/pricing$/);
	const saved = page.waitForResponse(isSavedReply);
	release();
	await saved;
	await page.getByRole("link", { name: "Back to chat" }).click();
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
	await expect(stopButton(page)).toHaveCount(0);
});

test("an unsaved reply survives pricing and retries the save, not generation", async ({
	page,
}) => {
	let generations = 0;
	page.on("request", (request) => {
		if (request.url().endsWith("/api/chat")) {
			generations++;
		}
	});
	const { release } = await sendHeld(page);
	const ids: string[] = [];
	let failing = true;
	await page.route("**/chats/*/messages", async (route) => {
		const body = route.request().postDataJSON();
		if (body.role !== "assistant") {
			await route.continue();
			return;
		}
		ids.push(body.id);
		if (failing) {
			await route.fulfill({
				status: 503,
				body: "",
				headers: { "content-length": "0" },
			});
		} else {
			await route.continue();
		}
	});
	await membership(page).click();
	await expect(page).toHaveURL(/\/pricing$/);
	const failed = page.waitForResponse(isSavedReply);
	release();
	expect((await failed).status()).toBe(503);
	await page.getByRole("link", { name: "Back to chat" }).click();
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
	const retry = page.getByRole("button", { name: "Retry save" });
	await expect.poll(() => ids.length).toBe(2);
	await expect(retry).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Submit", exact: true }),
	).toBeDisabled();
	await membership(page).click();
	await page.getByRole("link", { name: "Back to chat" }).click();
	await expect(retry).toBeVisible();
	failing = false;
	const saved = page.waitForResponse(
		(response) => isSavedReply(response) && response.ok(),
	);
	await retry.click();
	await saved;
	await expect(retry).toHaveCount(0);
	await page.reload();
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
	await expect(page.getByRole("log").locator(".message-item")).toHaveCount(2);
	expect(generations).toBe(1);
	expect(ids).toHaveLength(3);
	expect(ids[0]).toBeTruthy();
	expect(new Set(ids).size).toBe(1);
});

test("a lost assistant acknowledgement retries the same message only once", async ({
	page,
}) => {
	const { release } = await sendHeld(page);
	let saves = 0;
	await page.route("**/chats/*/messages", async (route) => {
		if (route.request().postDataJSON().role === "assistant" && ++saves === 1) {
			const saved = await route.fetch();
			expect(saved.ok()).toBe(true);
			await route.fulfill({ status: 503, json: { message: "Unavailable" } });
			return;
		}
		await route.continue();
	});
	await membership(page).click();
	await expect(page).toHaveURL(/\/pricing$/);
	const confirmed = page.waitForResponse(
		(response) => isSavedReply(response) && response.ok(),
		{ timeout: 10_000 },
	);
	release();
	await confirmed;
	await page.getByRole("link", { name: "Back to chat" }).click();
	await expect(page.getByRole("log").getByText(answer)).toHaveCount(1);
	await expect(page.getByRole("log").locator(".message-item")).toHaveCount(2);
	expect(saves).toBe(2);
});

test("a reply still being saved holds its chat on return", async ({ page }) => {
	const { release } = await sendHeld(page);
	const saving = Promise.withResolvers<Route>();
	await page.route("**/chats/*/messages", (route) =>
		route.request().postDataJSON().role === "assistant"
			? saving.resolve(route)
			: route.continue(),
	);
	await membership(page).click();
	await expect(page).toHaveURL(/\/pricing$/);
	release();
	const save = await saving.promise;
	await page.getByRole("link", { name: "Back to chat" }).click();
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();

	const submit = page.getByRole("button", { name: "Submit", exact: true });
	await page.getByPlaceholder("Message").fill("And the beds?");
	await expect(submit).toBeDisabled();
	await save.continue();
	await expect(submit).toBeEnabled();
});

test("reopening a chat from a new one resumes its reply", async ({ page }) => {
	const { prompt, release } = await sendHeld(page);
	const studios = page.getByRole("navigation", { name: "Studios" });
	await studios
		.getByRole("link", { name: "Image Studio", exact: true })
		.click();
	await expect(page).toHaveURL(/\/image/);
	await studios.getByRole("link", { name: "Chat", exact: true }).click();
	await expect(page.getByPlaceholder("Message")).toBeVisible();
	await expect(page).not.toHaveURL(/[?&]id=/);

	const chat = page.getByRole("button", { name: new RegExp(prompt) });
	await chat.click();
	await expect(stopButton(page)).toBeVisible();
	// Selecting the chat that is already open leaves its reply alone.
	await chat.click();
	await expect(stopButton(page)).toBeVisible();
	release();
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
});

test("a prompt sent before New Chat has finished navigating stays on screen", async ({
	page,
}) => {
	const earlier = await sendHeld(page);
	earlier.release();
	const log = page.getByRole("log");
	await expect(log.getByText(answer)).toBeVisible();
	await expect(page).toHaveURL(/[?&]id=/);

	// Hold the navigation New Chat starts and the chat the prompt creates, so
	// the blank URL arrives while that chat is still being created.
	const navigation = Promise.withResolvers<null>();
	const creation = Promise.withResolvers<null>();
	await page.route(
		(url) => url.searchParams.has("_rsc"),
		async (route) => {
			await navigation.promise;
			await route.continue();
		},
	);
	await page.route("**/chats", async (route) => {
		if (route.request().method() === "POST") {
			await creation.promise;
		}
		await route.continue();
	});
	await newChatButton(page).click();
	const box = page.getByPlaceholder("Message");
	await box.fill("Which beds come first?");
	await expect(
		page.getByRole("button", { name: "Submit", exact: true }),
	).toBeEnabled();
	const creating = page.waitForRequest(
		(request) =>
			request.method() === "POST" &&
			new URL(request.url()).pathname.endsWith("/chats"),
	);
	await box.press("Enter");
	// The chat is being created while the earlier chat's URL is still shown.
	await creating;
	await expect(page).toHaveURL(/[?&]id=/);
	navigation.resolve(null);
	await expect(page).not.toHaveURL(/[?&]id=/);
	const sending = page.waitForRequest("**/api/chat");
	creation.resolve(null);

	expect((await sending).postDataJSON().messages).toHaveLength(1);
	await expect(log.getByText("Which beds come first?")).toBeVisible();
	await expect(log.getByText(answer)).toBeVisible();
	await expect(log.getByText(earlier.prompt)).toHaveCount(0);
});

// A comparison panel mirrors a prompt: it creates its own chat, then saves
// its copy of the prompt there.
const panelSteps = [
	{
		step: "its chat is being created",
		holds: () => (request: Request) =>
			request.method() === "POST" &&
			new URL(request.url()).pathname.endsWith("/chats") &&
			!!request.postDataJSON()?.parentChatId,
	},
	{
		step: "its prompt is being saved",
		holds: () => {
			// The second prompt saved is the panel's copy.
			let prompts = 0;
			return (request: Request) => isPromptSave(request) && ++prompts === 2;
		},
	},
];

for (const { step, holds } of panelSteps) {
	test(`starting a new chat cancels a panel prompt while ${step}`, async ({
		page,
	}) => {
		await page.goto("/?orgId=test-org-id&model=auto,auto&compare=1");
		let replies = 0;
		page.on("request", (request) => {
			replies += request.url().endsWith("/api/chat") ? 1 : 0;
		});
		const isHeld = holds();
		const holding = Promise.withResolvers<Route>();
		await page.route("**/chats**", (route) =>
			isHeld(route.request()) ? holding.resolve(route) : route.fallback(),
		);
		const { prompt } = await sendHeld(page);
		const held = await holding.promise;
		await expect(page).toHaveURL(/[?&]id=/);

		await newChatButton(page).click();
		await expect(page).not.toHaveURL(/[?&]id=/);
		const saved = page.waitForResponse((response) =>
			isPromptSave(response.request()),
		);
		await held.continue();
		await saved;

		// Both prompts are kept, and only the primary reply was ever requested.
		await page.getByRole("button", { name: new RegExp(prompt) }).click();
		await expect(page.getByRole("log").getByText(prompt)).toHaveCount(2);
		await expect(stopButton(page)).toHaveCount(0);
		expect(replies).toBe(1);
	});
}

test("browser history leaves a reply running in the background", async ({
	page,
}) => {
	const earlier = await sendHeld(page);
	earlier.release();
	const log = page.getByRole("log");
	await expect(log.getByText(answer)).toBeVisible();
	await expect(page).toHaveURL(/[?&]id=/);
	const earlierChat = page.url();
	await newChatButton(page).click();
	await expect(page).not.toHaveURL(/[?&]id=/);

	const { prompt, release } = await sendHeld(page);
	await expect(page).toHaveURL(/[?&]id=/);
	// A history entry for the earlier chat, reached without a click in the app.
	await page.evaluate((url) => history.pushState(null, "", url), earlierChat);
	await expect(log.getByText(earlier.prompt)).toBeVisible();
	await expect(log.getByText(prompt)).toHaveCount(0);
	await expect(stopButton(page)).toHaveCount(0);

	await page.goBack();
	await expect(log.getByText(prompt)).toBeVisible();
	await expect(stopButton(page)).toBeVisible();
	release();
	await expect(log.getByText(answer)).toBeVisible();
});

for (const body of ["JSON", "empty"]) {
	test(`the change feed backs off and refreshes the balance on a 503 (${body} body)`, async ({
		page,
	}) => {
		await page.clock.install();
		const down = Promise.withResolvers<null>();
		let attempts = 0;
		await page.route("**/orgs/*/credit-changes?*", async (route) => {
			attempts++;
			await down.promise;
			await route.fulfill({
				status: 503,
				...(body === "empty"
					? { body: "", headers: { "content-length": "0" } }
					: { json: { message: "Unavailable" } }),
			});
		});
		await page.reload();
		await expect(membership(page)).toContainText("$60.00 of $60.00 left");
		creditsLeft = "55.50";
		down.resolve(null);
		await expect(membership(page)).toContainText("$55.50 of $60.00 left");
		const count = attempts;
		await page.clock.fastForward(5_000);
		expect(attempts).toBe(count);
		creditsLeft = "54.50";
		await page.clock.fastForward(30_000);
		await expect(membership(page)).toContainText("$54.50 of $60.00 left");
	});
}

test("membership recovers without interaction after the initial status read fails", async ({
	page,
}) => {
	await page.clock.install();
	let unavailable = true;
	let failures = 0;
	await page.route("**/chat-plans/status", async (route) => {
		if (unavailable) {
			failures++;
			await route.fulfill({ status: 503, json: { message: "Unavailable" } });
			return;
		}
		await route.fallback();
	});
	const charge = Promise.withResolvers<null>();
	await page.route("**/orgs/*/credit-changes?*", async (route) => {
		await charge.promise;
		await route.fulfill({ json: { changed: true } });
	});
	await page.reload();
	await expect(page.getByText("Retrying…", { exact: true })).toBeVisible();
	await expect(page.getByText(/Become a member/)).toHaveCount(0);
	const initial = failures;
	await page.clock.fastForward(5_000);
	await expect.poll(() => failures).toBeGreaterThan(initial);
	unavailable = false;
	await page.clock.fastForward(5_000);
	await expect(membership(page)).toContainText("$60.00 of $60.00 left");
	creditsLeft = "58.50";
	charge.resolve(null);
	await expect(membership(page)).toContainText("$58.50 of $60.00 left");
});

test("an empty status refresh keeps the last balance and the in-flight reply", async ({
	page,
}) => {
	const errors: Error[] = [];
	page.on("pageerror", (error) => errors.push(error));
	const charge = Promise.withResolvers<null>();
	await page.route("**/orgs/*/credit-changes?*", async (route) => {
		await charge.promise;
		await route.fulfill({ json: { changed: true } });
	});
	await page.reload();
	await expect(membership(page)).toContainText("$60.00 of $60.00 left");
	const { prompt, release } = await sendHeld(page);
	let unavailable = true;
	await page.route("**/chat-plans/status", (route) =>
		unavailable
			? route.fulfill({
					status: 503,
					body: "",
					headers: { "content-length": "0" },
				})
			: route.fallback(),
	);
	const failed = page.waitForResponse(
		(response) =>
			response.url().endsWith("/chat-plans/status") &&
			response.status() === 503,
	);
	charge.resolve(null);
	await failed;
	await membership(page).click();
	await expect(page).toHaveURL(/\/pricing$/);
	await page.getByRole("link", { name: "Back to chat" }).click();
	await expect(stopButton(page)).toBeVisible();
	await expect(page.getByRole("log").getByText(prompt)).toBeVisible();
	await expect(membership(page)).toContainText("$60.00 of $60.00 left");
	creditsLeft = "59.25";
	unavailable = false;
	await expect(membership(page)).toContainText("$59.25 of $60.00 left", {
		timeout: 12_000,
	});
	const saved = page.waitForResponse(isSavedReply);
	release();
	await saved;
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
	expect(errors).toEqual([]);
});

test("membership updates even when the organization list is unavailable", async ({
	page,
}) => {
	await failOrganizationList(page);
	const charge = Promise.withResolvers<null>();
	await page.route("**/orgs/*/credit-changes?*", async (route) => {
		await charge.promise;
		await route.fulfill({ json: { changed: true } });
	});
	await page.reload();
	await expect(membership(page)).toContainText("$60.00 of $60.00 left");
	creditsLeft = "55.50";
	charge.resolve(null);
	await expect(membership(page)).toContainText("$55.50 of $60.00 left");
});

test("a delayed membership charge appears while the next reply is thinking", async ({
	page,
}) => {
	await page.route("**/api/chat", reply);
	const box = page.getByPlaceholder("Message").first();
	await expect(membership(page)).toContainText("$60.00 of $60.00 left");
	const saved = page.waitForResponse(isSavedReply);
	await box.fill("What should I plant in spring?");
	await box.press("Enter");
	await saved;
	await expect(page).toHaveURL(/[?&]id=/);
	const charge = Promise.withResolvers<null>();
	const changes = "**/orgs/*/credit-changes?*";
	await page.route(changes, async (route) => {
		await charge.promise;
		await route.fulfill({ json: { changed: true } });
	});
	await page.reload();
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
	const { prompt, release } = await sendHeld(page);
	const id = new URL(page.url()).searchParams.get("id");
	await membership(page).click();
	await expect(page).toHaveURL(/\/pricing$/);
	await page.getByRole("link", { name: "Back to chat" }).click();
	await expect(stopButton(page)).toBeVisible();
	expect(new URL(page.url()).searchParams.get("id")).toBe(id);
	await expect(page.getByRole("log").getByText(prompt)).toBeVisible();
	await expect(membership(page)).toContainText("$60.00 of $60.00 left");
	creditsLeft = "59.9988";
	charge.resolve(null);
	await expect(membership(page)).toContainText("$59.9988 of $60.00 left");
	await page.unroute(changes);
	await expect(stopButton(page)).toBeVisible();
	const finished = page.waitForResponse(isSavedReply);
	release();
	await finished;
	await page.reload();
	await expect(page.getByRole("log").locator(".message-item")).toHaveCount(4);
	await expect(page.getByRole("log").getByText(answer)).toHaveCount(2);
});

test("browser history during a prompt save still gets its reply", async ({
	page,
}) => {
	const earlier = await sendHeld(page);
	earlier.release();
	const log = page.getByRole("log");
	await expect(log.getByText(answer)).toBeVisible();
	await expect(page).toHaveURL(/[?&]id=/);
	const earlierChat = page.url();
	await newChatButton(page).click();
	await expect(page).not.toHaveURL(/[?&]id=/);
	const current = await sendHeld(page);
	current.release();
	await expect(log.getByText(answer)).toBeVisible();
	await expect(page).toHaveURL(/[?&]id=/);

	const saving = Promise.withResolvers<Route>();
	await page.route("**/chats/*/messages", (route) =>
		isPromptSave(route.request()) ? saving.resolve(route) : route.continue(),
	);
	const box = page.getByPlaceholder("Message").first();
	await box.fill("Which beds come first?");
	await expect(
		page.getByRole("button", { name: "Submit", exact: true }),
	).toBeEnabled();
	await box.press("Enter");
	const save = await saving.promise;
	let replies = 0;
	page.on("request", (request) => {
		replies += request.url().endsWith("/api/chat") ? 1 : 0;
	});
	await page.evaluate((url) => history.pushState(null, "", url), earlierChat);
	await expect(log.getByText(earlier.prompt)).toBeVisible();
	await save.continue();
	await expect.poll(() => replies).toBe(1);

	await page.goBack();
	await expect(log.getByText("Which beds come first?")).toBeVisible();
	await expect(log.getByText(answer)).toHaveCount(2);
});

test("leaving a chat reached by history spares another chat's panel", async ({
	page,
}) => {
	const other = await sendHeld(page);
	other.release();
	const log = page.getByRole("log");
	await expect(log.getByText(answer)).toBeVisible();
	await expect(page).toHaveURL(/[?&]id=/);
	const otherChat = page.url();

	await page.goto("/?orgId=test-org-id&model=auto,auto&compare=1");
	const creating = Promise.withResolvers<Route>();
	await page.route("**/chats", (route) =>
		route.request().method() === "POST" &&
		route.request().postDataJSON()?.parentChatId
			? creating.resolve(route)
			: route.fallback(),
	);
	let replies = 0;
	page.on("request", (request) => {
		replies += request.url().endsWith("/api/chat") ? 1 : 0;
	});
	const { prompt, release } = await sendHeld(page);
	// The panel's chat is created only once the page shows another chat.
	const creation = await creating.promise;
	await expect(page).toHaveURL(/[?&]id=/);
	await page.evaluate((url) => history.pushState(null, "", url), otherChat);
	await expect(log.getByText(other.prompt)).toBeVisible();
	await creation.continue();
	await expect.poll(() => replies).toBe(2);

	// Leaving the other chat leaves the panel's reply running.
	await page.getByRole("button", { name: new RegExp(prompt) }).click();
	release();
	await expect(log.getByText(answer)).toHaveCount(2);
});

test("a delayed secondary send cannot clear the draft in another comparison", async ({
	page,
}) => {
	await page.route("**/api/chat", reply);
	const compare = "/?orgId=test-org-id&model=auto,auto&compare=1";
	const boxes = page.getByPlaceholder("Message", { exact: true });
	const create = async (prompt: string) => {
		await page.goto(compare);
		await expect(
			page.getByRole("button", { name: /admin@example\.com/ }),
		).toBeVisible();
		await expect(boxes).toHaveCount(2);
		await boxes.first().fill(prompt);
		await expect(
			page.getByRole("button", { name: "Submit", exact: true }).first(),
		).toBeEnabled();
		await boxes.first().press("Enter");
		await expect(page.getByRole("log").getByText(answer)).toHaveCount(2, {
			timeout: 15000,
		});
		await expect(
			page.getByRole("switch", { name: "Comparison mode" }),
		).toBeEnabled();
		await expect(page).toHaveURL(/[?&]id=/);
		return page.url();
	};
	const destination = await create("Destination conversation");
	await create("Source conversation");
	await page.getByRole("button", { name: "On", exact: true }).click();
	const hold = Promise.withResolvers<Route>();
	await page.route("**/chats/*/messages", (route) =>
		isPromptSave(route.request()) ? hold.resolve(route) : route.fallback(),
	);
	await boxes.nth(1).fill("Delayed secondary question");
	await expect(
		page.getByRole("button", { name: "Submit", exact: true }).nth(1),
	).toBeEnabled();
	await boxes.nth(1).press("Enter");
	const late = await hold.promise;
	await page.evaluate((url) => history.pushState(null, "", url), destination);
	await expect(
		page.getByRole("log").getByText("Destination conversation"),
	).toHaveCount(2);
	await boxes.nth(1).fill("Unsent destination draft");
	const finished = page.waitForResponse(isSavedReply);
	await late.continue();
	await finished;
	await expect(boxes.nth(1)).toHaveValue("Unsent destination draft");
});

test("starting a new chat still stops every panel's reply", async ({
	page,
}) => {
	await page.goto("/?orgId=test-org-id&model=auto,auto&compare=1");
	let stopped = 0;
	page.on("requestfailed", (request) => {
		stopped += request.url().endsWith("/api/chat") ? 1 : 0;
	});
	const { prompt } = await sendHeld(page);
	await expect(stopButton(page)).toHaveCount(2);
	await expect(page).toHaveURL(/[?&]id=/);
	await newChatButton(page).click();
	await expect.poll(() => stopped).toBe(2);
	await expect(stopButton(page)).toHaveCount(0);
	await expect(page).not.toHaveURL(/[?&]id=/);

	await page.getByRole("button", { name: new RegExp(prompt) }).click();
	await expect(page.getByRole("log").getByText(prompt).first()).toBeVisible();
	await expect(stopButton(page)).toHaveCount(0);
});

test("comparison panels resume their replies too", async ({ page }) => {
	await page.goto("/?orgId=test-org-id&model=auto,auto&compare=1");
	const { release } = await sendHeld(page);
	await expect(stopButton(page)).toHaveCount(2);
	await page.getByRole("link", { name: /points · Lv/ }).click();
	await expect(page).toHaveURL(/\/profile$/);
	await page.getByRole("link", { name: "Back to chat" }).click();
	await expect(stopButton(page)).toHaveCount(2);

	let saved = 0;
	page.on("response", (response) => {
		saved += isSavedReply(response) ? 1 : 0;
	});
	release();
	await expect(page.getByRole("log").getByText(answer)).toHaveCount(2);
	await expect(stopButton(page)).toHaveCount(0);
	await expect.poll(() => saved).toBe(2);
	await page.reload();
	await expect(page.getByRole("log").getByText(answer)).toHaveCount(2);
});

test("a delayed answer cannot attach to a prompt edited in another tab", async ({
	page,
}) => {
	const saved = page.waitForResponse((response) =>
		isPromptSave(response.request()),
	);
	const { release } = await sendHeld(page);
	const prompt = await saved;
	const { message } = await prompt.json();
	const edit = await page.request.patch(prompt.url() + "/" + message.id, {
		data: { revision: { content: "Revised in another tab" } },
	});
	expect(edit.ok()).toBe(true);
	const stale = page.waitForResponse(isSavedReply);
	release();
	expect((await stale).status()).toBe(409);
	await expect(
		page.getByText(/This chat changed in another tab/),
	).toBeVisible();
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
	await page.reload();
	await expect(
		page.getByRole("log").getByText("Revised in another tab"),
	).toBeVisible();
	await expect(page.getByRole("log").getByText(answer)).toHaveCount(0);
});

test("provider errors remain visible when the chat view has closed", async ({
	page,
}) => {
	const { release } = await sendHeld(page, (route) =>
		route.fulfill({
			status: 503,
			json: { error: "Background provider unavailable" },
		}),
	);
	await page.getByRole("link", { name: /points · Lv/ }).click();
	await expect(page).toHaveURL(/\/profile$/);
	release();
	await expect(
		page.getByText("Background provider unavailable", { exact: false }),
	).toBeVisible();
});

async function stubDecision(page: Page) {
	await page.route("**/api/decisions", (route) => {
		const { questions } = route.request().postDataJSON() as {
			questions: { type: string; name: string }[];
		};
		return route.fulfill({
			json: {
				model: "typesafe/jev-1.13.0",
				answers: questions.map(({ type, name }) => ({
					type,
					name,
					probability: 0.9,
					choice: "billing",
					score: 1,
					probabilities: [{ value: "billing", label: "Low", probability: 1 }],
					confidence: 1,
				})),
				usage: { input_tokens: 321, output_tokens: 0, total_tokens: 321 },
			},
		});
	});
}

test("the last fraction of membership credit can buy a visible decision", async ({
	page,
}) => {
	creditsLeft = "0.25";
	await stubDecision(page);
	await page.goto("/decisions?model=jev-1.13.0");
	await expect(membership(page)).toContainText("$0.25 of $60.00 left");
	await page.getByRole("button", { name: /Triage a support ticket/ }).click();
	creditsLeft = "0.00";
	await page.getByRole("button", { name: "Decide" }).click();
	await expect(membership(page)).toContainText("$0.00 of $60.00 left");
	await expect(page.getByText("321 input tokens")).toBeVisible();
	await expect(page.getByText(/upgrade to keep going/i)).toHaveCount(0);
});

// Lets a test move the seeded organization's balance the way billing would.
async function billOrganization(page: Page) {
	const billed = { credits: "" };
	await page.route(
		(url) => url.pathname === "/orgs",
		async (route) => {
			const response = await route.fetch();
			const body = await response.json();
			await route.fulfill({
				response,
				json: {
					...body,
					organizations: body.organizations.map(
						(organization: { id: string }) =>
							billed.credits && organization.id === "test-org-id"
								? { ...organization, credits: billed.credits }
								: organization,
					),
				},
			});
		},
	);
	return billed;
}

test("the server-rendered organization balance stays live after its initial lookup fails", async ({
	page,
}) => {
	await failOrganizationList(page);
	const change = Promise.withResolvers<null>();
	await page.route("**/orgs/test-org-id/credit-changes?*", async (route) => {
		await change.promise;
		await route.fulfill({ json: { changed: true } });
	});
	await page.goto("/?orgId=test-org-id");
	const balance = page.getByRole("button", { name: /^Credits/ });
	await expect(balance).toBeVisible();
	const billed = await billOrganization(page);
	billed.credits = "6.25";
	change.resolve(null);
	await expect(balance).toContainText("$6.25");
});

test("an organization's balance follows usage without a reload", async ({
	page,
}) => {
	const billed = await billOrganization(page);
	await page.goto("/?orgId=test-org-id");
	const balance = page.getByRole("button", { name: /^Credits/ });
	await expect(balance).toBeVisible();
	await expect(balance).not.toContainText("$7.25");

	const { release } = await sendHeld(page);
	billed.credits = "7.25";
	release();
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
	await expect(balance).toContainText("$7.25");
});

test("an empty organization refresh keeps the last live balance", async ({
	page,
}) => {
	const billed = await billOrganization(page);
	billed.credits = "6.71";
	await page.goto("/?orgId=test-org-id");
	const balance = page.getByRole("button", { name: /^Credits/ });
	await expect(balance).toContainText("$6.71");
	const { release } = await sendHeld(page);
	await page.route(
		(url) => url.pathname === "/orgs",
		(route) =>
			route.fulfill({
				status: 503,
				body: "",
				headers: { "content-length": "0" },
			}),
	);
	const failed = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === "/orgs" && response.status() === 503,
	);
	release();
	await failed;
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
	await expect(balance).toContainText("$6.71");
});

test("sending follows the live organization balance instead of the server copy", async ({
	page,
}) => {
	const billed = await billOrganization(page);
	billed.credits = "0";
	const funding = Promise.withResolvers<null>();
	await page.route("**/orgs/test-org-id/credit-changes?*", async (route) => {
		await funding.promise;
		await route.fulfill({ json: { changed: true } });
	});
	await page.goto("/?orgId=test-org-id");
	const balance = page.getByRole("button", { name: /^Credits/ });
	await expect(balance).toContainText("$0.00");
	await page.route("**/api/chat", reply);
	const box = page.getByPlaceholder("Message").first();
	await box.fill("Rotate the beds?");
	await box.press("Enter");
	await expect(page.getByRole("dialog")).toBeVisible();
	await page.keyboard.press("Escape");
	billed.credits = "7.25";
	funding.resolve(null);
	await expect(balance).toContainText("$7.25");
	await box.fill("Rotate the beds?");
	await box.press("Enter");
	await expect(page.getByRole("log").getByText(answer)).toBeVisible();
});

test("Escape follows the membership allowance and keeps organization credits separate", async ({
	page,
}) => {
	await page.goto("/escape");
	await expect(membership(page)).toContainText("$60.00 of $60.00 left");
	await expect(page.getByRole("button", { name: /^Credits/ })).toHaveCount(0);
	await page.goto("/escape?orgId=test-org-id");
	await expect(page.getByRole("button", { name: /^Credits/ })).toBeVisible();
	await expect(membership(page)).toHaveCount(0);
});

test("a studio run refreshes the balance in its sidebar", async ({ page }) => {
	const billed = await billOrganization(page);
	await stubDecision(page);
	await page.goto("/decisions?orgId=test-org-id&model=jev-1.13.0");
	await page.getByRole("button", { name: /Triage a support ticket/ }).click();
	const balance = page.getByRole("button", { name: /^Credits/ });
	await expect(balance).toBeVisible();
	await expect(balance).not.toContainText("$3.10");

	billed.credits = "3.10";
	await page.getByRole("button", { name: "Decide" }).click();
	await expect(page.getByText("321 input tokens")).toBeVisible();
	await expect(balance).toContainText("$3.10");
});
