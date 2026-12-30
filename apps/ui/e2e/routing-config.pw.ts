import { expect, test } from "@playwright/test";

import type { Page, Request, Route } from "@playwright/test";

const apiUrl = process.env.PW_API_URL ?? "http://localhost:4002";
const configUrl = `${apiUrl}/routing-config/config/enterprise-project-id`;

function corsHeaders(baseURL: string | undefined) {
	return {
		"access-control-allow-origin": new URL(baseURL ?? "http://localhost:3002")
			.origin,
		"access-control-allow-credentials": "true",
	};
}

async function reconnect(page: Page) {
	await page.evaluate(() => {
		window.dispatchEvent(new Event("offline"));
		window.dispatchEvent(new Event("online"));
	});
}

function holdStaleRead() {
	const started = Promise.withResolvers<Request>();
	const release = Promise.withResolvers<undefined>();
	let response: Promise<void> | undefined;
	return {
		started: started.promise,
		hold(route: Route, headers: Record<string, string>, json: object) {
			response = release.promise.then(() => route.fulfill({ headers, json }));
			started.resolve(route.request());
			return response;
		},
		release() {
			release.resolve(undefined);
			return response;
		},
	};
}

test.beforeEach(async ({ page }) => {
	const login = await page.request.post(`${apiUrl}/auth/sign-in/email`, {
		data: {
			email: "enterprise@example.com",
			password: "enterprise@example.com",
		},
	});
	expect(login.ok()).toBe(true);
});

test("reset seeds a blank routing draft despite an in-flight stale read", async ({
	page,
	baseURL,
}) => {
	const headers = corsHeaders(baseURL);
	let failRead = true;
	const staleRead = holdStaleRead();
	const reset = Promise.withResolvers<undefined>();
	await page.route(configUrl, async (route) => {
		if (failRead) {
			await route.fulfill({
				status: 500,
				headers,
				json: { message: "Read failed" },
			});
			return;
		}
		await staleRead.hold(route, headers, { id: "old-policy", enabled: true });
	});
	await page.route(`${configUrl}/reset`, async (route) => {
		await reset.promise;
		await route.fulfill({ headers, json: { ok: true } });
	});

	try {
		await page.goto(
			"/dashboard/enterprise-org-id/enterprise-project-id/settings/routing",
		);
		await expect(
			page.getByText("Failed to load routing configuration"),
		).toBeVisible();
		const save = page.getByRole("button", { name: "Save", exact: true });
		await expect(save).toBeDisabled();
		const resetRequest = page.waitForRequest(`${configUrl}/reset`);
		await page.getByRole("button", { name: "Reset all" }).click();
		await resetRequest;

		failRead = false;
		await reconnect(page);
		const staleRequest = await staleRead.started;
		const staleFailure = page.waitForEvent("requestfailed", {
			predicate: (request) =>
				request === staleRequest && request.method() === "GET",
			timeout: 5_000,
		});
		reset.resolve(undefined);
		expect((await staleFailure).failure()?.errorText).toBe("net::ERR_ABORTED");
		await staleRead.release();

		await expect(
			page.getByText("Routing configuration reset to defaults"),
		).toBeVisible();
		await expect(save).toBeEnabled();
		await expect(
			page
				.locator('[data-slot="card-header"]')
				.filter({
					hasText:
						"When disabled, this project uses the default routing values.",
				})
				.getByRole("switch"),
		).not.toBeChecked();
	} finally {
		reset.resolve(undefined);
		await staleRead.release();
	}
});

test("save cancels an in-flight stale read and preserves edits made during the PUT", async ({
	page,
	baseURL,
}) => {
	const headers = corsHeaders(baseURL);
	const loadedPolicy = {
		id: "old-policy",
		enabled: true,
		thresholds: { defaultLatency: 123 },
	};
	const staleRead = holdStaleRead();
	const put = Promise.withResolvers<undefined>();
	let holdRead = false;
	await page.route(configUrl, async (route) => {
		switch (route.request().method()) {
			case "GET":
				if (holdRead) {
					await staleRead.hold(route, headers, loadedPolicy);
				} else {
					await route.fulfill({ headers, json: loadedPolicy });
				}
				break;
			case "PUT":
				await put.promise;
				await route.fulfill({
					headers,
					json: { ...loadedPolicy, thresholds: { defaultLatency: 234 } },
				});
				break;
			default:
				await route.continue();
		}
	});

	try {
		await page.goto(
			"/dashboard/enterprise-org-id/enterprise-project-id/settings/routing",
		);
		const latency = page
			.getByText("Default Latency (ms)", { exact: true })
			.locator("xpath=../..")
			.getByRole("spinbutton");
		await expect(latency).toHaveValue("123");
		await latency.fill("234");
		const save = page.getByRole("button", { name: "Save", exact: true });
		const putRequest = page.waitForRequest(
			(request) => request.url() === configUrl && request.method() === "PUT",
		);
		await save.click();
		expect((await putRequest).postDataJSON()).toMatchObject({
			thresholds: { defaultLatency: 234 },
		});

		holdRead = true;
		await reconnect(page);
		const staleRequest = await staleRead.started;
		await latency.fill("345");
		const staleFailure = page.waitForEvent("requestfailed", {
			predicate: (request) =>
				request === staleRequest && request.method() === "GET",
			timeout: 5_000,
		});
		put.resolve(undefined);
		expect((await staleFailure).failure()?.errorText).toBe("net::ERR_ABORTED");
		await staleRead.release();

		await expect(page.getByText("Routing configuration saved")).toBeVisible();
		await expect(save).toBeEnabled();
		await expect(latency).toHaveValue("345");
	} finally {
		put.resolve(undefined);
		await staleRead.release();
	}
});
