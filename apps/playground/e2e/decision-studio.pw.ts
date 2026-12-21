import { expect, test, type Page, type Request } from "@playwright/test";

// Requires a locally running stack with a seeded database (`pnpm setup`);
// the signed-in tests log in as the seeded admin. See
// lounge-nav-gamification.pw.ts for the same convention. The decision call
// itself is answered by a route stub so the run needs no provider key; the
// request body it receives is asserted instead.

interface ForwardedRequest {
	model: string;
	input: string;
	questions: { type: string; name: string }[];
}

test("decision comparison stays off when reloading or reopening a saved run", async ({
	page,
	baseURL,
}) => {
	test.skip(requiresLocalStack(baseURL), "requires a locally seeded stack");
	await signIn(page);
	const calls: string[] = [];
	await page.route("**/api/decisions", async (route) => {
		const body = route.request().postDataJSON() as ForwardedRequest;
		calls.push(body.model);
		await route.fulfill({
			json: {
				model: body.model,
				answers: stubAnswers(body.questions),
				usage: { input_tokens: 321, output_tokens: 0, total_tokens: 321 },
			},
		});
	});
	await page.goto(
		"/decisions?orgId=test-org-id&model=jev-1.13.0,jev-1.14.0&compare=1",
	);
	await page.getByRole("button", { name: /Triage a support ticket/ }).click();
	const text = "Saved comparison " + Date.now();
	await page.getByLabel("Input to decide on").fill(text);
	const decide = page.getByRole("button", { name: "Decide", exact: true });
	await decide.click();
	await expect(page).toHaveURL(/[?&]id=/);
	expect(calls.sort()).toEqual(["jev-1.13.0", "jev-1.14.0"]);
	const toggle = page.getByRole("switch", { name: "Comparison mode" });
	await toggle.press("Space");
	await expect
		.poll(() => new URL(page.url()).searchParams.get("compare"))
		.toBeNull();
	await page.reload();
	await expect(page.getByLabel("Input to decide on")).toHaveValue(text);
	await expect(page.getByText("321 input tokens")).toHaveCount(2);
	await expect(toggle).not.toBeChecked();
	await page.goto("/decisions?orgId=test-org-id");
	await page.getByRole("button", { name: text }).first().click();
	await expect(page.getByLabel("Input to decide on")).toHaveValue(text);
	await expect(toggle).not.toBeChecked();
	await decide.click();
	await expect(page.getByText("321 input tokens")).toHaveCount(1);
	expect(calls).toEqual(["jev-1.13.0", "jev-1.14.0", "jev-1.13.0"]);
});

for (const [generationIsPending, sameOrganization] of [
	[false, false],
	[true, false],
	[false, true],
	[true, true],
]) {
	const pendingStep = generationIsPending ? "generation" : "autosave";
	const title = sameOrganization
		? `reselecting the same organization follows the saved decision after pending ${pendingStep}`
		: `switching organizations wins over a decision with pending ${pendingStep}`;
	test(title, async ({ page, baseURL }) => {
		test.skip(requiresLocalStack(baseURL), "requires a locally seeded stack");
		await signIn(page);

		const originalOrgId = "test-org-id";
		const nextOrgId = sameOrganization
			? originalOrgId
			: "test-no-retention-org-id";
		const nextOrgName = sameOrganization
			? "Test Organization"
			: "Test No Retention Organization";
		const generation = Promise.withResolvers<null>();
		const save = Promise.withResolvers<null>();
		const navigation = Promise.withResolvers<null>();
		const isSave = (request: Request) =>
			new URL(request.url()).pathname === "/playground/decision-history" &&
			request.method() === "POST";
		const isOrgNavigation = (url: URL) =>
			url.pathname === "/decisions" &&
			url.searchParams.get("orgId") === nextOrgId &&
			url.searchParams.has("_rsc") &&
			(!sameOrganization ||
				(!url.searchParams.has("projectId") && !url.searchParams.has("id")));

		await page.route("**/api/decisions", async (route) => {
			const body = route.request().postDataJSON() as ForwardedRequest;
			await generation.promise;
			await route.fulfill({
				json: { model: body.model, answers: stubAnswers(body.questions) },
			});
		});
		await page.route("**/playground/decision-history*", async (route) => {
			if (isSave(route.request())) {
				await save.promise;
			}
			await route.continue();
		});
		await page.route(isOrgNavigation, async (route) => {
			await navigation.promise;
			await route.continue();
		});

		try {
			const params = new URLSearchParams({
				orgId: originalOrgId,
				model: "jev-1.13.0",
			});
			if (sameOrganization) {
				params.set("projectId", "test-project-id");
			}
			await page.goto(`/decisions?${params}`);
			await page
				.getByRole("button", { name: /Triage a support ticket/ })
				.click();
			const prompt = `Decision before organization switch ${Date.now()}`;
			await page.getByLabel("Input to decide on").fill(prompt);
			const generating = page.waitForRequest("**/api/decisions");
			const saving = page.waitForRequest(isSave);
			await page.getByRole("button", { name: "Decide", exact: true }).click();
			await generating;
			if (!generationIsPending) {
				generation.resolve(null);
				await saving;
			}

			const navigating = page.waitForRequest((request) =>
				isOrgNavigation(new URL(request.url())),
			);
			await page
				.getByRole("button", { name: "Test Organization", exact: true })
				.click();
			await page
				.getByRole("menuitem", { name: nextOrgName, exact: true })
				.click();
			await navigating;
			if (sameOrganization && generationIsPending) {
				navigation.resolve(null);
				await expect(page).not.toHaveURL(/[?&]projectId=/);
				await expect(page).not.toHaveURL(/[?&]id=/);
			}
			generation.resolve(null);
			expect((await saving).postDataJSON()).toMatchObject({
				organizationId: originalOrgId,
				prompt,
			});

			const localRunId = await page
				.locator('[id^="gallery-"]')
				.getAttribute("id");
			const refreshed = page.waitForResponse(
				(response) =>
					new URL(response.url()).pathname === "/playground/decision-history" &&
					response.request().method() === "GET",
			);
			const saved = page.waitForResponse((response) =>
				isSave(response.request()),
			);
			save.resolve(null);
			const savedResponse = await saved;
			expect(savedResponse.ok()).toBe(true);
			await refreshed;
			await expect(page.getByRole("button", { name: prompt })).toHaveCount(1);

			if (sameOrganization) {
				const id = (await savedResponse.json()).item.id as string;
				const result = page
					.locator(`[id="gallery-${id}"]`)
					.getByText("92% yes");
				if (!generationIsPending) {
					await expect(
						page.locator(`[id="${localRunId}"]`).getByText("92% yes"),
					).toBeVisible();
					await expect(page).toHaveURL(/[?&]projectId=test-project-id(?:&|$)/);
					await expect(page).not.toHaveURL(/[?&]id=/);
					navigation.resolve(null);
				}
				await expect(page).toHaveURL(
					(url) =>
						url.searchParams.get("orgId") === originalOrgId &&
						!url.searchParams.has("projectId") &&
						url.searchParams.get("id") === id,
				);
				await expect(page.getByLabel("Input to decide on")).toHaveValue(prompt);
				await expect(result).toBeVisible();
				return;
			}
			await expect(page.locator(`[id="${localRunId}"]`)).toBeVisible();
			await expect(page).not.toHaveURL(/[?&]id=/);
		} finally {
			generation.resolve(null);
			save.resolve(null);
			navigation.resolve(null);
		}

		await expect(page).toHaveURL(new RegExp(`[?&]orgId=${nextOrgId}(?:&|$)`));
		await expect(
			page.getByRole("button", {
				name: "Test No Retention Organization",
				exact: true,
			}),
		).toBeVisible();
		await expect(page).not.toHaveURL(/[?&]id=/);
		await page.getByRole("switch", { name: "Comparison mode" }).press("Space");
		await expect(page).toHaveURL(/[?&]compare=1/);
	});
}

test("restores a saved decision's text and image after reselecting the same organization", async ({
	page,
	baseURL,
}) => {
	test.skip(requiresLocalStack(baseURL), "requires a locally seeded stack");
	await signIn(page);

	const api = process.env.PW_API_URL ?? "http://localhost:4002";
	const orgId = "test-org-id";
	const projectId = "test-project-id";
	const modelId = "jev-1.13.0";
	const prompt = `Saved decision with an image ${Date.now()}`;
	const dataUrl =
		"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
	const questions = [
		{ type: "predicate", name: "is_urgent", instructions: "Is it urgent?" },
	];
	const saved = await page.request.post(`${api}/playground/decision-history`, {
		data: {
			organizationId: orgId,
			prompt,
			inputImages: [{ dataUrl, mediaType: "image/png" }],
			questions,
			models: [
				{ modelId, modelName: "Jev 1.13", answers: stubAnswers(questions) },
			],
		},
	});
	await expect(saved).toBeOK();
	const id = (await saved.json()).item.id as string;
	const detailUrl = `${api}/playground/decision-history/${id}`;
	const detail = Promise.withResolvers<null>();
	const navigation = Promise.withResolvers<null>();
	const isOrgNavigation = (url: URL) =>
		url.pathname === "/decisions" &&
		url.searchParams.get("orgId") === orgId &&
		url.searchParams.get("id") === id &&
		!url.searchParams.has("projectId") &&
		url.searchParams.has("_rsc");
	const input = page.getByLabel("Input to decide on");
	const editorImage = page
		.getByRole("button", { name: "Remove image 1" })
		.locator("..")
		.getByRole("img", { name: "Input image 1" });

	try {
		await page.route(detailUrl, async (route) => {
			await detail.promise;
			await route.continue();
		});
		await page.route(isOrgNavigation, async (route) => {
			await navigation.promise;
			await route.continue();
		});

		const fetchingDetail = page.waitForRequest(detailUrl);
		const params = new URLSearchParams({
			orgId,
			projectId,
			model: modelId,
			id,
		});
		await page.goto(`/decisions?${params}`);
		await fetchingDetail;
		await expect(input).toBeDisabled();

		const navigating = page.waitForRequest((request) =>
			isOrgNavigation(new URL(request.url())),
		);
		await page
			.getByRole("button", { name: "Test Organization", exact: true })
			.click();
		await page
			.getByRole("menuitem", { name: "Test Organization", exact: true })
			.click();
		await navigating;

		// Prove the detail reached React before letting the navigation commit.
		detail.resolve(null);
		await expect(
			page
				.locator(`[id="gallery-${id}"]`)
				.getByRole("img", { name: "Input image 1" }),
		).toHaveAttribute("src", dataUrl);
		await expect(page).toHaveURL(/[?&]projectId=test-project-id(?:&|$)/);
		await expect(input).toHaveValue("");
		await expect(editorImage).toHaveCount(0);

		navigation.resolve(null);
		await expect(page).not.toHaveURL(/[?&]projectId=/);
		await expect(page).toHaveURL((url) => url.searchParams.get("id") === id);
		await expect(input).toHaveValue(prompt);
		await expect(editorImage).toHaveAttribute("src", dataUrl);
	} finally {
		detail.resolve(null);
		navigation.resolve(null);
		await page.request.delete(detailUrl);
	}
});

function stubAnswers(questions: ForwardedRequest["questions"]) {
	return questions.map((question) => {
		switch (question.type) {
			case "predicate":
				return { type: "predicate", name: question.name, probability: 0.92 };
			case "choice":
				return {
					type: "choice",
					name: question.name,
					choice: "billing",
					probabilities: [
						{ value: "billing", probability: 0.8 },
						{ value: "technical", probability: 0.15 },
						{ value: "sales", probability: 0.05 },
					],
					confidence: 0.75,
				};
			default:
				return {
					type: "score",
					name: question.name,
					score: 2.7,
					probabilities: [
						{ value: 0, label: "Low", probability: 0 },
						{ value: 1, label: "Medium", probability: 0.1 },
						{ value: 2, label: "High", probability: 0.1 },
						{ value: 3, label: "Imminent", probability: 0.8 },
					],
					confidence: 0.8,
				};
		}
	});
}

function requiresLocalStack(baseURL: string | undefined) {
	return (
		!/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(baseURL ?? "") &&
		!process.env.PW_TEST_EMAIL
	);
}

async function signIn(page: Page) {
	const email = process.env.PW_TEST_EMAIL ?? "admin@example.com";
	const password = process.env.PW_TEST_PASSWORD ?? email;

	await page.goto("/login");
	await page.fill('input[type="email"]', email);
	await page.fill('input[type="password"]', password);
	await page.click('button[type="submit"]');
	await page.waitForURL(/\/($|\?)/, { timeout: 45_000 });
}

test("signed-out visitors get the SEO landing for the studio", async ({
	page,
}) => {
	await page.goto("/decisions");
	await expect(
		page.getByRole("heading", { level: 1, name: /Decision Studio/ }),
	).toBeVisible();
});

test("a run answers every question with a probability and lands in history", async ({
	page,
	baseURL,
}) => {
	test.skip(
		requiresLocalStack(baseURL),
		"requires a locally seeded stack or PW_TEST_* credentials",
	);
	await signIn(page);

	// Stand in for the gateway: answer every question with a typed value.
	let forwarded: ForwardedRequest | null = null;
	await page.route("**/api/decisions", async (route) => {
		const body = route.request().postDataJSON() as ForwardedRequest;
		forwarded = body;
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				model: "typesafe/jev-1.13.0",
				answers: stubAnswers(body.questions),
				usage: { input_tokens: 321, output_tokens: 0, total_tokens: 321 },
			}),
		});
	});

	await page.goto("/decisions?orgId=test-org-id&model=jev-1.13.0");
	await expect(page.getByText("No decisions yet")).toBeVisible({
		timeout: 30_000,
	});

	// Presets fill the input and the question builder.
	await page.getByRole("button", { name: /Triage a support ticket/ }).click();
	await expect(page.getByLabel("Input to decide on")).toHaveValue(
		/charged twice/,
	);
	await expect(
		page.getByRole("button", { name: /Questions \(3\/10\)/ }),
	).toBeVisible();

	// A blank option disables the run until it is fixed.
	const firstOption = page.getByLabel("Option 1").first();
	await firstOption.fill("");
	await expect(page.getByRole("button", { name: "Decide" })).toBeDisabled();
	await expect(page.getByText(/name or remove option 1/)).toBeVisible();
	await firstOption.fill("billing");
	await expect(page.getByRole("button", { name: "Decide" })).toBeEnabled();

	await page.getByRole("button", { name: "Decide" }).click();

	// The studio sends the normalized questions with the chosen model.
	await expect.poll(() => forwarded?.model).toBe("jev-1.13.0");
	const sent = forwarded as ForwardedRequest | null;
	expect(sent?.input).toMatch(/charged twice/);
	expect(sent?.questions.map((q) => q.name)).toEqual([
		"department",
		"is_urgent",
		"churn_risk",
	]);

	// One card per question, each with its headline value.
	await expect(page.getByText("321 input tokens")).toBeVisible({
		timeout: 30_000,
	});
	await expect(page.getByText("department", { exact: true })).toBeVisible();
	await expect(page.getByText("is_urgent", { exact: true })).toBeVisible();
	await expect(page.getByText("churn_risk", { exact: true })).toBeVisible();
	await expect(page.getByText("92% yes")).toBeVisible();
	await expect(
		page.getByText("Imminent", { exact: true }).first(),
	).toBeVisible();

	// The run is persisted and shows up in the sidebar history.
	await expect(page).toHaveURL(/[?&]id=/, { timeout: 30_000 });
	await expect(
		page.getByRole("button", { name: /Hi, I was charged twice/ }).first(),
	).toBeVisible();

	// The raw answers are one toggle away.
	await page.getByRole("button", { name: "JSON" }).click();
	await expect(page.locator("pre").first()).toContainText('"answers"');
});
