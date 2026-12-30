import { expect, test } from "@playwright/test";

import type { paths } from "@/lib/api/v1";
import type { Page, Route } from "@playwright/test";

// Requires a freshly seeded local stack (`pnpm setup` + dev servers): the
// seed creates the "Mistral AI" carrier (ops@mistral.ai, password == email)
// with a claimed mistral provider, two active models and a drafted one.
// Verification requests are intercepted in the browser tests so the queue UI
// is covered without making paid provider calls.

async function login(page: Page, email = "ops@mistral.ai") {
	await page.goto("/login");
	await page.fill('input[type="email"]', email);
	await page.fill('input[type="password"]', email);
	await page.click('button[type="submit"]');
	await page.waitForURL("**/dashboard**", { timeout: 45_000 });
}

function corsHeaders(route: Route) {
	return {
		"access-control-allow-origin": route.request().headers().origin ?? "*",
		"access-control-allow-credentials": "true",
		"access-control-allow-headers": "content-type",
		"access-control-allow-methods": "GET,POST,OPTIONS",
	};
}

async function openModelEditor(page: Page, modelName: string) {
	await page.getByTestId(`edit-${modelName}`).click();
	const dialog = page.getByRole("dialog", {
		name: `Edit ${modelName}`,
		exact: true,
		includeHidden: true,
	});
	await expect(dialog).toBeVisible();
	return dialog;
}

async function waitForModelEditorClosed(page: Page, modelName: string) {
	// Radix restores focus after its exit animation and portal teardown.
	await expect(page.getByRole("dialog", { includeHidden: true })).toHaveCount(
		0,
	);
	await expect(page.getByTestId(`edit-${modelName}`)).toBeFocused();
}

async function saveModelEditor(page: Page, modelName: string) {
	const response = page.waitForResponse(
		(response) =>
			response.request().method() === "PATCH" &&
			/\/airside\/models\/[^/]+$/.test(new URL(response.url()).pathname),
	);
	await page.getByTestId("edit-model-submit").click();
	expect((await response).status()).toBe(200);
	await waitForModelEditorClosed(page, modelName);
}

test("landing page shows the departure board and CTA", async ({ page }) => {
	await page.goto("/");
	await expect(page.getByText("Departures — model traffic")).toBeVisible();
	await expect(page.getByLabel("GPT-5.6-SOL")).toBeVisible();
	await expect(page.getByLabel("KIMI-K3")).toBeVisible({ timeout: 10_000 });
	await expect(
		page.getByRole("heading", {
			name: "Put your models on the departure board.",
		}),
	).toBeVisible();
	await expect(
		page.getByRole("link", { name: "Claim your carrier code" }).first(),
	).toBeVisible();
});

test("seeded carrier sees operations and its claimed provider", async ({
	page,
}) => {
	await login(page);
	const operations = page.getByTestId("operations-page");
	await expect(operations).toBeVisible({ timeout: 20_000 });
	await expect(operations).toContainText("Mistral AI");
	await expect(operations).toContainText("Mistral");
	// Seeded pending filings surface on the overview.
	await expect(operations).toContainText("mistral-large-4");
});

test("dashboard labels follow approved provider branding", async ({ page }) => {
	type CompaniesResponse =
		paths["/airside/companies"]["get"]["responses"]["200"]["content"]["application/json"];
	let providerName = "Approved Carrier";
	let pendingBranding: { name: string } | null = { name: "Pending Carrier" };
	let claimStatuses: ("active" | "pending" | "rejected")[] = [
		"active",
		"pending",
		"rejected",
	];
	await page.route("**/airside/companies", async (route) => {
		const response = await route.fetch();
		const data = (await response.json()) as CompaniesResponse;
		await route.fulfill({
			response,
			json: {
				companies: data.companies.map((company) => ({
					...company,
					name: "Original Company",
					claims: claimStatuses.map((status, index) => ({
						...company.claims[0],
						id: `branding-claim-${index}`,
						providerId: `branding-provider-${index}`,
						providerName,
						pendingBranding,
						status,
					})),
				})),
			},
		});
	});
	await login(page);
	const heading = page.getByRole("heading", { level: 1 });
	const selector = page.getByTestId("company-select");
	await expect(heading).toHaveText("Approved Carrier");
	await expect(selector).toHaveText("Approved Carrier");

	providerName = "Updated Carrier";
	pendingBranding = null;
	await expect(heading).toHaveText("Updated Carrier", { timeout: 40_000 });
	await expect(selector).toHaveText("Updated Carrier");
	await selector.click();
	await expect(
		page.getByRole("option", { name: "Updated Carrier", exact: true }),
	).toBeVisible();
	await page.keyboard.press("Escape");
	await page.reload();
	await expect(heading).toHaveText("Updated Carrier");
	await expect(selector).toHaveText("Updated Carrier");

	for (const statuses of [
		["active", "active"],
		["pending", "rejected"],
		[],
	] as const) {
		claimStatuses = [...statuses];
		await page.reload();
		await expect(heading).toHaveText("Original Company");
		await expect(selector).toHaveText("Original Company");
	}
});

test("fleet lists seeded models with their filing states", async ({ page }) => {
	await login(page);
	await page.goto("/dashboard/fleet");
	const fleet = page.getByTestId("fleet-page");
	await expect(fleet).toBeVisible({ timeout: 20_000 });

	const active = page.getByTestId("model-strip-mistral-medium-4");
	await expect(active).toContainText("In service");
	await expect(page.getByTestId("verify-mistral-medium-4")).toBeVisible();

	const draft = page.getByTestId("model-strip-mistral-large-4");
	await expect(draft).toContainText("Filed");
	await expect(draft).toContainText("Awaiting clearance");

	// codestral-3 is active with a pending fare update.
	const updating = page.getByTestId("model-strip-codestral-3");
	await expect(updating).toContainText("Fare filed");
	// A pending filing blocks a second one.
	await expect(page.getByTestId("file-fare-codestral-3")).toBeDisabled();
});

test("quantization edits persist on draft cards", async ({ page }) => {
	await login(page);
	await page.goto("/dashboard/fleet");
	const draft = page.getByTestId("model-strip-mistral-large-4");
	for (const quantization of ["FP8", "Unknown"]) {
		const dialog = await openModelEditor(page, "mistral-large-4");
		await dialog.getByLabel("Quantization", { exact: true }).click();
		await page.getByRole("option", { name: quantization, exact: true }).click();
		await saveModelEditor(page, "mistral-large-4");
		await page.reload();
		await expect(draft).toBeVisible();
		if (quantization === "Unknown") {
			await expect(draft).not.toContainText("Quant:");
		} else {
			await expect(draft).toContainText(`Quant: ${quantization}`);
		}
		await openModelEditor(page, "mistral-large-4");
		await expect(dialog.getByLabel("Quantization", { exact: true })).toHaveText(
			quantization,
		);
		await page.keyboard.press("Escape");
		await waitForModelEditorClosed(page, "mistral-large-4");
	}
});

test("quantization edits stay pending on live models and can be withdrawn", async ({
	page,
}) => {
	await login(page);
	await page.goto("/dashboard/fleet");
	const dialog = await openModelEditor(page, "mistral-medium-4");
	await dialog.getByLabel("Quantization", { exact: true }).click();
	await page.getByRole("option", { name: "BF16", exact: true }).click();
	await saveModelEditor(page, "mistral-medium-4");
	await page.reload();
	const active = page.getByTestId("model-strip-mistral-medium-4");
	await expect(active).toContainText("Change filed");
	await expect(active).not.toContainText("Quant: BF16");
	await openModelEditor(page, "mistral-medium-4");
	await expect(dialog.getByLabel("Quantization", { exact: true })).toHaveText(
		"BF16",
	);
	await dialog.getByLabel("Quantization", { exact: true }).click();
	await page.getByRole("option", { name: "Unknown", exact: true }).click();
	await saveModelEditor(page, "mistral-medium-4");
	await page.reload();
	await expect(active).toContainText("In service");
	await expect(active).not.toContainText("Change filed");
});

test("a delisted model needs a fresh preflight to relist", async ({ page }) => {
	await login(page);
	await page.goto("/dashboard/fleet");
	const status = page.getByTestId("status-codestral-3");
	await expect(page.getByTestId("relist-codestral-3")).toHaveCount(0);

	await page.getByTestId("delete-codestral-3").click();
	await page.getByTestId("confirm-delete-codestral-3").click();
	await expect(status).toContainText("Delisted by your crew");
	// A relist request needs a preflight that passed since delisting, so the
	// delisted row offers Verify next to Request relist.
	await expect(page.getByTestId("verify-codestral-3")).toBeVisible();

	await page.getByTestId("relist-codestral-3").click();
	await expect(page.getByText(/before you request a relist/)).toBeVisible({
		timeout: 15_000,
	});
	await expect(status).toContainText("Delisted by your crew");
});

test("registering a model uses one provider key for preflight and listing", async ({
	page,
}) => {
	let providerKeySaved = false;
	let verificationRuns = 0;
	await page.route("**/airside/models", async (route) => {
		if (route.request().method() === "POST") {
			await route.fulfill({
				status: 201,
				contentType: "application/json",
				headers: corsHeaders(route),
				body: "{}",
			});
		} else {
			await route.continue();
		}
	});
	type CompaniesResponse =
		paths["/airside/companies"]["get"]["responses"]["200"]["content"]["application/json"];
	await page.route("**/airside/companies", async (route) => {
		const response = await route.fetch();
		const data = (await response.json()) as CompaniesResponse;
		await route.fulfill({
			response,
			json: {
				companies: data.companies.map((company) => ({
					...company,
					claims: company.claims.map((claim) => ({
						...claim,
						kind: "custom",
						providerKey: null,
						pendingProviderKey: providerKeySaved
							? { masked: "masked", submittedAt: new Date().toISOString() }
							: null,
					})),
				})),
			},
		});
	});
	let statusReads = 0;
	await page.route("**/airside/model-verifications**", async (route) => {
		if (route.request().method() === "OPTIONS") {
			await route.fulfill({ status: 204, headers: corsHeaders(route) });
			return;
		}
		if (route.request().method() === "POST") {
			const body = route.request().postDataJSON() as Record<string, unknown>;
			expect(Object.hasOwn(body, "apiKey")).toBe(false);
			expect(body.pricing).toMatchObject({
				inputPrice: "1e-6",
				outputPrice: "3e-6",
			});
			if (verificationRuns === 1) {
				expect(Object.hasOwn(body, "providerApiKey")).toBe(false);
			} else {
				expect(
					typeof body.providerApiKey === "string" &&
						Boolean(body.providerApiKey),
				).toBe(true);
				providerKeySaved = true;
			}
			verificationRuns++;
			statusReads = 0;
		}
		const status =
			route.request().method() === "POST"
				? "queued"
				: statusReads++ === 0
					? "running"
					: "passed";
		await route.fulfill({
			status: route.request().method() === "POST" ? 202 : 200,
			contentType: "application/json",
			headers: corsHeaders(route),
			body: JSON.stringify({
				verification: {
					id: `pw-new-model-verification-${verificationRuns}`,
					status,
					checks: [
						{
							id: "basic",
							label: "Basic completion",
							status,
							...(status === "passed" ? { feedback: "Passed" } : {}),
						},
					],
					summary: status === "passed" ? "1 verification check passed." : null,
					createdAt: new Date().toISOString(),
					startedAt: status === "queued" ? null : new Date().toISOString(),
					completedAt: status === "passed" ? new Date().toISOString() : null,
				},
			}),
		});
	});
	await login(page);
	await page.goto("/dashboard/fleet");
	await expect(page.getByTestId("fleet-page")).toBeVisible({
		timeout: 20_000,
	});

	await page.getByTestId("register-model-button").click();
	await page.getByTestId("model-name-input").fill("pw-preflight-model");
	await page.getByLabel("Family").fill("playwright");
	await page.getByLabel("Quantization", { exact: true }).click();
	await page.getByRole("option", { name: "FP8", exact: true }).click();
	// Prices are entered as dollars per million tokens.
	await page.getByTestId("input-price").fill("1");
	await page.getByTestId("output-price").fill("3");
	await expect(page.getByLabel("Provider test key")).toHaveCount(0);
	await expect(page.getByTestId("register-model-submit")).toHaveText(
		"Run preflight",
	);
	await expect(page.getByTestId("verification-results")).not.toBeVisible();
	await expect(page.getByTestId("register-model-submit")).toBeDisabled();
	await expect(
		page.getByLabel("Provider key", { exact: true }),
	).toHaveAttribute("type", "password");
	await page
		.getByLabel("Provider key", { exact: true })
		.fill(["pw", "provider", "key"].join("-"));
	await page.getByTestId("register-model-submit").click();
	await expect(page.getByTestId("verification-results")).toContainText(
		"Passed",
		{ timeout: 10_000 },
	);
	await expect(page.getByTestId("register-model-submit")).toBeEnabled();
	await expect(page.getByTestId("register-model-submit")).toHaveText(
		"File for approval",
	);
	await expect(page.getByLabel("Provider key", { exact: true })).toHaveValue(
		"",
	);
	await page.getByTestId("model-name-input").fill("pw-preflight-model-retry");
	await expect(page.getByTestId("register-model-submit")).toHaveText(
		"Run preflight",
	);
	await page.getByTestId("register-model-submit").click();
	await expect(page.getByTestId("verification-results")).toContainText(
		"Passed",
		{ timeout: 10_000 },
	);
	await page
		.getByLabel("Provider key", { exact: true })
		.fill(["pw", "replacement", "key"].join("-"));
	await expect(page.getByTestId("register-model-submit")).toHaveText(
		"Run preflight",
	);
	await page.getByTestId("register-model-submit").click();
	await expect(page.getByTestId("verification-results")).toContainText(
		"Passed",
		{ timeout: 10_000 },
	);
	const listingRequest = page.waitForRequest(
		(request) =>
			request.method() === "POST" &&
			new URL(request.url()).pathname.endsWith("/airside/models"),
	);
	await page.getByTestId("register-model-submit").click();
	const listingBody = (await listingRequest).postDataJSON() as Record<
		string,
		unknown
	>;
	expect(listingBody.verificationId).toBe("pw-new-model-verification-3");
	for (const key of ["apiKey", "providerApiKey", "providerKey"]) {
		expect(Object.hasOwn(listingBody, key)).toBe(false);
	}
});

test("existing mappings report failed verification checks", async ({
	page,
}) => {
	await page.route("**/airside/models/*/verifications", async (route) => {
		if (route.request().method() === "OPTIONS") {
			await route.fulfill({ status: 204, headers: corsHeaders(route) });
			return;
		}
		// The history list shares this path; only the queueing POST is mocked.
		if (route.request().method() !== "POST") {
			await route.fallback();
			return;
		}
		await route.fulfill({
			status: 202,
			contentType: "application/json",
			headers: corsHeaders(route),
			body: JSON.stringify({
				verification: {
					id: "pw-existing-model-verification",
					status: "queued",
					checks: [
						{ id: "basic", label: "Basic completion", status: "queued" },
					],
					summary: null,
					createdAt: new Date().toISOString(),
					startedAt: null,
					completedAt: null,
				},
			}),
		});
	});
	await page.route(
		"**/airside/model-verifications/pw-existing-model-verification",
		async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				headers: corsHeaders(route),
				body: JSON.stringify({
					verification: {
						id: "pw-existing-model-verification",
						status: "failed",
						checks: [
							{
								id: "tools",
								label: "Tool calls",
								status: "failed",
								feedback: "The required tool call was not returned.",
							},
						],
						summary: "1 of 1 verification checks failed.",
						createdAt: new Date().toISOString(),
						startedAt: new Date().toISOString(),
						completedAt: new Date().toISOString(),
					},
				}),
			});
		},
	);

	await login(page);
	await page.goto("/dashboard/fleet");
	await page.getByTestId("verify-mistral-medium-4").click();
	await expect(page.getByLabel("Provider test key")).toHaveCount(0);
	const verificationRequest = page.waitForRequest(
		(request) =>
			request.method() === "POST" &&
			/\/airside\/models\/[^/]+\/verifications$/.test(
				new URL(request.url()).pathname,
			),
	);
	await page.getByRole("button", { name: "Run verification" }).click();
	expect((await verificationRequest).postDataJSON()).toEqual({});
	await expect(page.getByTestId("verification-results")).toContainText(
		"The required tool call was not returned.",
		{ timeout: 10_000 },
	);
});

test("fares page files a fare change for approval", async ({ page }) => {
	await login(page);
	await page.goto("/dashboard/fares");
	const card = page.getByTestId("fare-card-mistral");
	await expect(card).toBeVisible({ timeout: 20_000 });

	// A previous run's filing may still be pending against the same seed —
	// that locked state is itself the feature under test.
	const pendingBox = page.getByTestId("pending-fare-filing-mistral");
	if (await pendingBox.isVisible()) {
		await expect(card.getByTestId("save-fares-mistral")).toBeDisabled();
	} else {
		// Radix slider thumbs are keyboard-adjustable. Nudge away from the
		// nearer bound so repeated runs against the same seed can't ratchet the
		// value to the cap and turn the keypresses into no-ops.
		const discountThumb = card
			.getByTestId("discount-slider")
			.getByRole("slider");
		await discountThumb.focus();
		const current = Number(
			(await discountThumb.getAttribute("aria-valuenow")) ?? "0",
		);
		const key = current >= 48 ? "ArrowLeft" : "ArrowRight";
		await page.keyboard.press(key);
		await page.keyboard.press(key);

		const saveButton = card.getByTestId("save-fares-mistral");
		await expect(saveButton).toBeEnabled();
		await saveButton.click();
		await expect(page.getByText(/Fare change filed/)).toBeVisible({
			timeout: 15_000,
		});
		await expect(pendingBox).toBeVisible();
	}

	// The dispatch explainer names the routing inputs.
	await expect(page.getByTestId("fares-page")).toContainText(
		"How dispatch decides",
	);
	await expect(page.getByTestId("fares-page")).toContainText("throughput");
});

test("new provider signs up and claims by email domain", async ({ page }) => {
	const email = `pw-${Date.now()}@deepseek.com`;
	await page.goto("/signup");
	await page.fill('input[name="name"]', "Deepseek Ops");
	await page.fill('input[name="email"]', email);
	await page.fill('input[name="password"]', "a-very-long-password-1");
	await expect(page.locator('button[type="submit"]')).toBeDisabled();
	await page.getByTestId("signup-accept-terms").check();
	await page.click('button[type="submit"]');
	await page.waitForURL("**/onboarding**", { timeout: 45_000 });

	// The domain rule is stated up front, before anything is submitted.
	await expect(page.getByTestId("domain-rule-notice")).toContainText(
		"deepseek.com",
	);

	// Self-hosted dev auto-verifies email, so company creation is unlocked.
	await page.fill("#company-name", "Deepseek Test Co");
	const registerCompany = page.getByRole("button", {
		name: "Register company",
	});
	await expect(registerCompany).toBeDisabled();
	await page.getByTestId("company-accept-terms").check();
	await registerCompany.click();
	await expect(page.getByText("Registered", { exact: true })).toBeVisible({
		timeout: 15_000,
	});

	// The matched provider is listed. On the first seeded run it is
	// claimable; on re-runs a previous run's company already holds a
	// pending claim on it.
	await expect(page.getByText("deepseek · matched deepseek.com")).toBeVisible();
	const claimButton = page.getByTestId("open-claim-dialog");
	if (await claimButton.isVisible()) {
		await claimButton.click();
		// Claiming opens a dialog with the public profile links (prefilled from
		// the catalogue where known) and optional branding.
		for (const [field, url] of [
			["website", "https://www.deepseek.com"],
			["privacyPolicyUrl", "https://www.deepseek.com/privacy"],
			["termsUrl", "https://www.deepseek.com/terms"],
		] as const) {
			const input = page.getByTestId(`claim-profile-${field}`);
			if (!(await input.inputValue())) {
				await input.fill(url);
			}
		}
		await page.getByTestId("confirm-claim").click();
		// Claims are reviewed by the team before the carrier goes live.
		await expect(page.getByText("Under review")).toBeVisible({
			timeout: 15_000,
		});
	} else {
		await expect(page.getByText("Claimed by another team")).toBeVisible();
	}

	// Registering a brand-new carrier checks the endpoint domain as you type,
	// inline, instead of failing with a toast after submitting.
	await page.getByTestId("open-register-carrier").click();
	await page.getByTestId("carrier-id-input").fill(`pw-carrier-${Date.now()}`);
	await page.getByTestId("carrier-name-input").fill("Deepseek Test Carrier");
	await page.getByTestId("carrier-base-url-input").fill("https://api.wrong.io");
	await expect(page.getByTestId("carrier-base-url-hint")).toContainText(
		"Must be on deepseek.com",
	);
	await expect(page.getByTestId("confirm-register-carrier")).toBeDisabled();
	await page
		.getByTestId("carrier-base-url-input")
		.fill("https://api.deepseek.com/v1");
	await expect(page.getByTestId("carrier-base-url-hint")).toContainText(
		"Remove /v1",
	);
	await expect(page.getByTestId("confirm-register-carrier")).toBeDisabled();
	await page
		.getByTestId("carrier-base-url-input")
		.fill("https://api.deepseek.com");
	// Website, privacy policy and terms of use are required for new carriers.
	await expect(page.getByTestId("confirm-register-carrier")).toBeDisabled();
	await page
		.getByTestId("carrier-profile-website")
		.fill("https://www.deepseek.com");
	await page
		.getByTestId("carrier-profile-privacyPolicyUrl")
		.fill("https://www.deepseek.com/privacy");
	await page.getByTestId("carrier-profile-termsUrl").fill("not a url");
	await expect(page.getByTestId("confirm-register-carrier")).toBeDisabled();
	await page
		.getByTestId("carrier-profile-termsUrl")
		.fill("https://www.deepseek.com/terms");
	await expect(page.getByTestId("confirm-register-carrier")).toBeEnabled();
	await page.keyboard.press("Escape");

	// Every new carrier can ask for its shared channel with our crew; the
	// request pings us on Discord and we invite the verified address.
	await expect(page.getByTestId("crew-channel-card")).toBeVisible();
	await page.getByTestId("request-crew-invite").click();
	await expect(page.getByText("Invite requested")).toBeVisible({
		timeout: 15_000,
	});
	await expect(page.getByTestId("crew-channel-card")).toContainText(email);
});

test("verification uses the saved provider key without a separate test key", async ({
	page,
}) => {
	await login(page);
	await page.goto("/dashboard/settings");
	const card = page.getByTestId("carrier-keys-mistral");
	await expect(card).toBeVisible();
	await expect(card).toContainText("provider key");
	await expect(card.locator('input[type="password"]')).toHaveCount(0);
	await expect(card).not.toContainText("Testing key");
	await page.goto("/dashboard/fleet");
	await page.getByTestId("verify-mistral-medium-4").click();
	await expect(page.getByLabel("Provider test key")).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: "Run verification" }),
	).toBeEnabled();
});

test("brand page preview reflects a typed name before saving", async ({
	page,
}) => {
	await login(page);
	await page.goto("/dashboard/brand?carrier=mistral");
	await expect(page.getByTestId("brand-page")).toBeVisible({
		timeout: 20_000,
	});
	const preview = page.getByTestId("brand-preview");
	await expect(preview).toBeVisible();
	await expect(page.getByTestId("brand-save")).toHaveCount(0);

	await page.getByTestId("brand-name-input").fill("Preview Carrier Name");
	await expect(preview).toContainText("Preview Carrier Name API");
	await preview.getByRole("tab", { name: "Directory card" }).click();
	await expect(preview).toContainText("Preview Carrier Name");
	await expect(preview).toContainText("View models");
	await preview.getByRole("button", { name: "Dark" }).click();
	await expect(preview.getByRole("button", { name: "Dark" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);

	// Nothing is saved until the sticky save bar is used.
	await expect(page.getByTestId("brand-save")).toBeEnabled();
	await page.getByTestId("brand-discard").click();
	await expect(page.getByTestId("brand-save")).toHaveCount(0);
	await expect(preview).not.toContainText("Preview Carrier Name");
});

test("a certification is saved only with the auditor's report", async ({
	page,
}) => {
	await login(page, "ops@moonshot.ai");
	await page.goto("/dashboard/brand");
	const save = page.getByTestId("brand-save");
	const report = page.getByTestId("report-soc2");
	await page.getByTestId("profile-soc2-type2").click();
	await expect(report).toContainText("Attach it to save this certification.");
	await expect(save).toBeDisabled();

	const pdf = [
		"%PDF-1.4",
		"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
		"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
		"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj",
		"trailer << /Root 1 0 R >>",
		"%%EOF",
	].join("\n");
	await page.getByTestId("report-soc2-input").setInputFiles({
		name: "soc2-type-2.pdf",
		mimeType: "application/pdf",
		buffer: Buffer.from(pdf),
	});
	await save.click();
	const open = page.getByTestId("report-soc2-open");
	await expect(open).toContainText("soc2-type-2.pdf");
	await page.reload();
	await expect(page.getByTestId("profile-soc2-type2")).toBeChecked();
	const stored = await page.request.get((await open.getAttribute("href"))!);
	expect(await stored.text()).toBe(pdf);

	await page.getByTestId("profile-soc2-unknown").click();
	await expect(page.getByTestId("report-soc2-withdrawn")).toContainText(
		"soc2-type-2.pdf",
	);
	await save.click();
	await expect(save).toHaveCount(0);
	await page.reload();
	await expect(page.getByTestId("profile-soc2-unknown")).toBeChecked();
	await expect(report).toHaveCount(0);
});

test("model ID field suggests the catalogue-style id", async ({ page }) => {
	await login(page);
	await page.goto("/dashboard/fleet");
	await expect(page.getByTestId("fleet-page")).toBeVisible({
		timeout: 20_000,
	});
	await page.getByTestId("register-model-button").click();
	const input = page.getByTestId("model-name-input");
	await input.fill("deepseek/DeepSeek V4.1 Flash");
	await expect(page.getByTestId("model-name-error")).toBeVisible();
	await expect(input).toHaveAttribute("aria-invalid", "true");
	const suggestion = page.getByTestId("model-id-suggestion");
	await expect(suggestion).toHaveText("Use deepseek-v4.1-flash");
	await expect(page.getByTestId("register-model-submit")).toBeDisabled();
	await suggestion.click();
	await expect(input).toHaveValue("deepseek-v4.1-flash");
	await expect(page.getByTestId("model-name-error")).toHaveCount(0);
});

test("profile reminder banner and bell flag missing carrier links", async ({
	page,
}) => {
	type CompaniesResponse =
		paths["/airside/companies"]["get"]["responses"]["200"]["content"]["application/json"];
	await page.route("**/airside/companies", async (route) => {
		if (route.request().method() !== "GET") {
			await route.fallback();
			return;
		}
		const response = await route.fetch();
		const data = (await response.json()) as CompaniesResponse;
		await route.fulfill({
			response,
			json: {
				companies: data.companies.map((company) => ({
					...company,
					termsAcceptedAt: company.termsAcceptedAt ?? new Date().toISOString(),
					claims: company.claims.map((claim, index) =>
						index === 0
							? {
									...claim,
									status: "active" as const,
									profileMissing: ["privacyPolicyUrl", "termsUrl"],
								}
							: claim,
					),
				})),
			},
		});
	});
	await login(page);
	const banner = page.getByTestId("profile-reminder-banner");
	await expect(banner).toBeVisible({ timeout: 20_000 });
	await expect(banner).toContainText(
		"is missing its privacy policy and terms of use",
	);

	const bell = page.getByTestId("notifications-bell");
	await expect(bell).toHaveAccessibleName(/Notifications, \d+ unread/);
	await bell.click();
	const menu = page.getByTestId("notifications-menu");
	await expect(menu).toContainText(
		"is missing its privacy policy and terms of use",
	);
	await page.keyboard.press("Escape");

	await banner
		.getByRole("button", { name: "Dismiss reminder for this session" })
		.click();
	await expect(banner).toHaveCount(0);
	await page.reload();
	await expect(page.getByTestId("operations-page")).toBeVisible({
		timeout: 20_000,
	});
	await expect(banner).toHaveCount(0);
	await expect(bell).toHaveAccessibleName(/Notifications, \d+ unread/);
});
