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
		["assistant", "Replacement reply"],
		["user", "Add an example"],
		["assistant", "The example"],
	]) {
		const message = await page.request.post(
			api + "/chats/" + chat.id + "/messages",
			{
				data: {
					role,
					content,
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
	await expect(page.getByText("Visible replies: $0.02")).toBeVisible();
	await log.getByRole("button", { name: "Edit and retry" }).first().click();
	await log.getByRole("textbox").fill("Revised summary");
	await log.getByRole("button", { name: "Send", exact: true }).click();
	await expect(log.getByText("Revised summary")).toBeVisible();
	const backup = page.getByTitle(`${title} v2`, { exact: true });
	await expect(backup).toContainText("5 messages");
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
