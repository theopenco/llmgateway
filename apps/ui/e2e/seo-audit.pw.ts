import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const docs = process.env.DOCS_URL ?? "http://localhost:3005";
const code = process.env.CODE_URL ?? "http://localhost:3004";
const lounge = process.env.PLAYGROUND_URL ?? "http://localhost:3003";
const airside = process.env.AIRSIDE_URL ?? "http://localhost:3007";

async function head(page: Page, url: string) {
	await page.goto(url);
	return {
		title: await page.title(),
		description: await page
			.locator('meta[name="description"]')
			.getAttribute("content"),
		ogImage: await page
			.locator('meta[property="og:image"]')
			.first()
			.getAttribute("content"),
	};
}

test("titles that name the brand do not repeat it and stay in the snippet budget", async ({
	page,
}) => {
	for (const url of [
		"/compare/azure-ai-foundry",
		"/compare/litellm",
		"/enterprise",
		"/open-source",
		"/about",
		"/guides/cursor",
		"/guides/claude-code",
		"/guides/pi",
		`${code}/compare/opencode-zen`,
		`${lounge}/compare/claude`,
		`${lounge}/decisions`,
		`${airside}/airworthy`,
	]) {
		const { title } = await head(page, url);
		expect(title.length, url).toBeLessThanOrEqual(60);
		expect(title.match(/LLM Gateway/g)?.length ?? 0, url).toBeLessThanOrEqual(
			1,
		);
	}
});

test("docs API reference pages carry real, unique metadata", async ({
	page,
}) => {
	const reference = await head(page, `${docs}/v1_ocr`);
	const feature = await head(page, `${docs}/features/ocr`);
	expect(reference.description).not.toBe(">-");
	expect(reference.description?.length).toBeGreaterThan(50);
	expect(reference.title).toContain("API Reference");
	expect(reference.title).not.toBe(feature.title);

	const guide = await head(page, `${docs}/learn/guardrails`);
	expect(guide.title).toContain("Dashboard Guide");
});

test("airside resources expose social cards and breadcrumbs", async ({
	page,
}) => {
	for (const path of ["/resources", "/guides/list-your-llm-api"]) {
		const { ogImage } = await head(page, `${airside}${path}`);
		expect(ogImage, path).toContain("opengraph-image");
		const schema = JSON.parse(
			(await page
				.locator('script[type="application/ld+json"]')
				.first()
				.textContent()) ?? "{}",
		) as { "@graph"?: Array<{ "@type": string }> };
		expect(
			schema["@graph"]?.map((node) => node["@type"]),
			path,
		).toContain("BreadcrumbList");
	}
});

test("feature hubs and changelog tags keep a social card", async ({ page }) => {
	for (const url of ["/features", "/changelog/tag/devpass"]) {
		const { ogImage, description } = await head(page, url);
		expect(ogImage, url).toBeTruthy();
		expect(description?.length, url).toBeGreaterThanOrEqual(70);
	}
});

test("airside llms.txt is dated and links every provider resource", async ({
	request,
}) => {
	const response = await request.get(`${airside}/llms.txt`);
	expect(response.status()).toBe(200);
	const text = await response.text();
	expect(text).toMatch(/Last updated: \d{4}-\d{2}-\d{2}/);
	expect(text).toContain("/airworthy");
	expect(text).toContain("/resources");
});

test.describe("Search indexing", () => {
	async function structuredData(page: Page) {
		return await page
			.locator('script[type="application/ld+json"]')
			.evaluateAll((scripts) =>
				scripts.flatMap(
					(script) =>
						JSON.parse(script.textContent ?? "[]") as
							Record<string, unknown> | Record<string, unknown>[],
				),
			);
	}

	test("the usage dataset identifies its license", async ({ page }) => {
		await page.goto("/state-of-ai/2026");
		expect(await structuredData(page)).toContainEqual(
			expect.objectContaining({
				"@type": "Dataset",
				license: "https://llmgateway.io/legal/terms",
			}),
		);
	});

	test("pricing distinguishes a free service plan from a custom quote", async ({
		page,
	}) => {
		await page.goto("/pricing");
		const service = (await structuredData(page)).find(
			(node) => node["@type"] === "Service",
		);
		expect(service?.offers).toMatchObject([
			{ name: "Free", price: "0" },
			{ name: "Enterprise" },
		]);
		expect(service?.offers).not.toContainEqual(
			expect.objectContaining({ name: "Enterprise", price: expect.anything() }),
		);
	});

	test("previously featured comparisons stay indexable at one canonical URL", async ({
		page,
		request,
	}) => {
		const pair =
			"/models/compare/deepseek-v4.1-flash-cyber-vs-deepseek-v4.1-flash-1017";
		const response = await page.goto(pair);
		expect(response?.status()).toBe(200);
		const canonical = "https://llmgateway.io" + new URL(page.url()).pathname;
		await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
			"href",
			canonical,
		);
		await expect(
			page.locator('meta[name="robots"][content*="noindex"]'),
		).toHaveCount(0);
		expect(
			(await structuredData(page)).map((node) => node["@type"]),
		).not.toContain("Product");
		const sitemap = await request.get("/sitemap.xml");
		expect(await sitemap.text()).toContain(`<loc>${canonical}</loc>`);
	});

	test("crawlers can follow public dashboard entry URLs to a noindex login", async ({
		request,
	}) => {
		for (const [site, paths] of [
			["", ["/dashboard"]],
			[code, ["/dashboard", "/dashboard/billing"]],
		] as const) {
			const robots = await request.get(`${site}/robots.txt`);
			const [general] = (await robots.text()).split("\n\n");
			expect(general).toContain("Disallow: /api");
			for (const path of paths) {
				expect(general).toContain(`Allow: ${path}$`);
				const destination = await request.get(site + path);
				expect(new URL(destination.url()).pathname).toBe("/login");
				expect(await destination.text()).toContain(
					'name="robots" content="noindex, nofollow"',
				);
			}
		}
	});
});
