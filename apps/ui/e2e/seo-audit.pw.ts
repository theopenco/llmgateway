import { execFileSync } from "node:child_process";

import { expect, test } from "@playwright/test";

import type { APIRequestContext, Page } from "@playwright/test";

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
		"/guides/grok-build",
		"/integrations",
		`${code}/compare/grok-build`,
		"/guides/claude-code",
		"/guides/pi",
		`${code}/compare/opencode-zen`,
		`${lounge}/compare/claude`,
		`${lounge}/decisions`,
		`${airside}/airworthy`,
		"/rankings",
		"/blog/gpt-6-3-astra-pricing",
		"/blog/opencode-litellm",
		"/blog/omniroute-vs-openrouter",
		"/blog/opencode-go-pricing",
		"/blog/best-ai-coding-plans",
		"/blog/openrouter-alternatives",
		"/blog/litellm-alternatives",
	]) {
		const { title } = await head(page, url);
		expect(title.length, url).toBeLessThanOrEqual(60);
		expect(title.match(/LLM Gateway/g)?.length ?? 0, url).toBeLessThanOrEqual(
			1,
		);
	}
});

test("Cursor links redirect permanently to Grok Build without losing the query", async ({
	request,
}) => {
	for (const [from, to] of [
		["/guides/cursor", "/guides/grok-build"],
		["/guides/cursor/opengraph-image", "/guides/grok-build/opengraph-image"],
		["/integrations/cursor", "/guides/grok-build"],
		["/blog/cursor-alternatives", "/blog/grok-build-alternatives"],
		["/blog/cursor-alternatives.png", "/blog/grok-build-alternatives.png"],
		[`${docs}/guides/cursor`, "/guides/grok-build"],
		[
			`${docs}/docs-og/guides/cursor/image.png`,
			"/docs-og/guides/grok-build/image.png",
		],
		[`${docs}/guides/cursor.mdx`, "/guides/grok-build.mdx"],
		[`${docs}/llms.mdx/guides/cursor`, "/llms.mdx/guides/grok-build"],
		[`${code}/compare/cursor`, "/compare/grok-build"],
		[
			`${code}/compare/cursor/opengraph-image`,
			"/compare/grok-build/opengraph-image",
		],
		[`${code}/dashboard/agents/cursor`, "/dashboard/agents/grok-build"],
	] as const) {
		const response = await request.get(`${from}?ref=legacy`, {
			maxRedirects: 0,
		});
		expect(response.status(), from).toBe(308);
		const target = new URL(response.headers().location, response.url());
		expect(target.href).toBe(new URL(`${to}?ref=legacy`, response.url()).href);
	}
});

const cursorComparison = `${code}/compare/cursor`;
const cursorAlternatives = "/blog/cursor-alternatives";

test("published section bookmarks still reach their Grok Build headings", async ({
	page,
}) => {
	for (const [path, legacy, current] of [
		[`${docs}/guides/agent-skills`, "with-cursor", "with-grok-build"],
		["/blog/best-ai-coding-plans", "3-cursor", "3-grok-build-formerly-cursor"],
		[
			"/blog/github-copilot-alternatives",
			"2-cursor",
			"2-grok-build-formerly-cursor",
		],
		["/blog/kimi-k3-claude-code", "kimi-k3-in-cursor", "kimi-k3-in-grok-build"],
		["/blog/glm-5-2-claude-code", "glm-52-in-cursor", "glm-52-in-grok-build"],
		[
			cursorComparison,
			"cursor-pricing-has-more-than-one-usage-pool",
			"what-changed-for-cursor-users",
		],
		[
			cursorComparison,
			"what-a-custom-key-replaces",
			"what-does-a-custom-key-cover",
		],
		[
			cursorComparison,
			"devpass-pricing-and-limits",
			"compare-the-same-workload",
		],
		[
			cursorAlternatives,
			"what-to-look-for-in-a-cursor-alternative",
			"what-to-look-for-in-a-grok-build-alternative",
		],
		[
			cursorAlternatives,
			"comparison-table",
			"compare-nine-grok-build-alternatives",
		],
		[
			cursorAlternatives,
			"1-llm-gateway--the-agent-of-your-choice",
			"1-llm-gateway",
		],
		[cursorAlternatives, "2-windsurf", "2-devin-desktop-formerly-windsurf"],
		[cursorAlternatives, "4-vs-code--github-copilot", "4-github-copilot"],
		[cursorAlternatives, "how-to-choose", "try-one-task-before-switching"],
		[cursorAlternatives, "try-the-top-pick", "get-started-with-llm-gateway"],
	] as const) {
		await page.goto(`${path}#${legacy}`, { waitUntil: "domcontentloaded" });
		expect(new URL(page.url()).hash).toBe(`#${legacy}`);
		await expect(page.locator(`[id="${legacy}"]`)).toHaveCount(1);
		await expect(page.locator(`[id="${current}"]`)).toBeInViewport();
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
		const scripts = await page
			.locator('script[type="application/ld+json"]')
			.allTextContents();
		return scripts.flatMap<Record<string, unknown>>((text) => JSON.parse(text));
	}

	async function sitemapPaths(request: APIRequestContext, prefix: string) {
		const xml = await (await request.get("/sitemap.xml")).text();
		return Array.from(xml.matchAll(/<loc>([^<]+)<\/loc>/g), ([, url]) =>
			decodeURIComponent(new URL(url).pathname),
		).filter((path) => path.startsWith(prefix));
	}

	async function linkedPaths(page: Page, url: string) {
		await page.goto(url);
		return await page
			.locator("main a[href]")
			.evaluateAll((anchors: HTMLAnchorElement[]) =>
				anchors.map((a) => decodeURIComponent(a.pathname)),
			);
	}

	test("the provider directory and its model cards are crawlable links", async ({
		page,
	}) => {
		const linked = await linkedPaths(page, "/providers");
		const directory = (await structuredData(page)).find(
			(node) => node["@type"] === "CollectionPage",
		) as { mainEntity: { itemListElement: { url: string }[] } };
		const listed = directory.mainEntity.itemListElement.map(
			(item) => new URL(item.url).pathname,
		);
		expect(listed.length).toBeGreaterThan(0);
		expect(linked).toEqual(expect.arrayContaining(listed));
		const models = await linkedPaths(page, "/providers/anthropic");
		expect(
			models.some((path) => path.startsWith("/models/claude-")),
		).toBeTruthy();
	});

	test("the sitemap covers the provider directory and no placeholder", async ({
		page,
		request,
	}) => {
		const paths = await sitemapPaths(request, "/providers/");
		const linked = await linkedPaths(page, "/providers");
		expect(paths).toEqual(
			expect.arrayContaining(
				linked.filter((path) => /^\/providers\/./.test(path)),
			),
		);
		// Not in the directory, but their pages stay up.
		for (const path of ["/providers/nebius", "/providers/quartz"]) {
			expect(paths).toContain(path);
			const response = await request.get(path, { maxRedirects: 0 });
			expect(response.status(), path).toBe(200);
		}
		expect(paths).not.toContain("/providers/custom");
		expect(paths).not.toContain("/providers/llmgateway");
	});

	test("the Astra price article and the spec comparison link to each other", async ({
		page,
	}) => {
		const article = "/blog/gpt-6-3-astra-pricing";
		const comparison = "/models/compare/gpt-6.3-astra-vs-gpt-6.2-sol";
		expect(await linkedPaths(page, article)).toContain(comparison);
		expect(await linkedPaths(page, comparison)).toContain(article);
	});

	test("every comparison in the sitemap is linked from the hub", async ({
		page,
		request,
	}) => {
		const paths = await sitemapPaths(request, "/models/compare/");
		expect(paths.length).toBeGreaterThan(0);
		expect(await linkedPaths(page, "/models/compare")).toEqual(
			expect.arrayContaining(paths),
		);
	});

	test("changelog entries link to the entries around them", async ({
		page,
	}) => {
		const linked = await linkedPaths(page, "/changelog/claude-4-1-models");
		expect(
			linked.filter((path) => /^\/changelog\/(?!tag\/)[^/]+$/.test(path))
				.length,
		).toBeGreaterThanOrEqual(2);
	});

	test("retired pages redirect permanently to a useful page", async ({
		page,
		request,
	}) => {
		for (const [from, to] of [
			["/providers/llmgateway", "/providers"],
			["/providers/custom", "/features/custom-providers"],
			["/models/claude-opus-4-1", "/models/claude-opus-4-1-20250805"],
			["/models/seedream-4.5", "/models/seedream-4-5"],
			["/models/glm-4.7-flash", "/models/glm-4.7-flashx"],
			["/models/qwen3-coder", "/models/qwen3-coder-flash"],
			["/models/qwen3-coder-next", "/models/qwen3-coder-flash"],
			["/models/qwen3-coder-next/uptime", "/models/qwen3-coder-flash"],
			[
				"/blog/claude-fable-5-access-suspended",
				"/changelog/claude-fable-5-access-suspended",
			],
		] as const) {
			const redirect = await request.get(from, { maxRedirects: 0 });
			expect(redirect.status(), from).toBe(308);
			expect(
				new URL(redirect.headers().location, redirect.url()).pathname,
			).toBe(to);
			const target = await request.get(to, { maxRedirects: 0 });
			expect(target.status(), to).toBe(200);
		}
		for (const path of [
			"/models/glm-4.7-flashx",
			"/models/qwen3-coder-flash",
		]) {
			await page.goto(path);
			await expect(page.getByText("Model Deactivated"), path).toHaveCount(0);
			await expect(page.getByText("Live uptime").first(), path).toBeVisible();
		}
	});

	test("country pages, their links and the sitemap show the same live countries", async ({
		page,
		request,
	}) => {
		const paths = await sitemapPaths(request, "/providers/country/");
		expect(paths).toContain("/providers/country/us");
		const linked = await linkedPaths(page, "/providers");
		expect(
			new Set(linked.filter((path) => path.startsWith("/providers/country/"))),
		).toEqual(new Set(paths));
		for (const path of paths) {
			const response = await request.get(path, { maxRedirects: 0 });
			expect(response.status(), path).toBe(200);
		}
		const empty = await request.get("/providers/country/aq", {
			maxRedirects: 0,
		});
		expect(empty.status()).toBe(307);
		expect(empty.headers().location).toBe("/providers");
		for (const code of [
			"uk",
			"su",
			"an",
			"ic",
			"zz",
			"eu",
			"qq",
			"ß",
			"ıe",
			"uſ",
		]) {
			const unknown = await request.get(
				`/providers/country/${encodeURIComponent(code)}`,
			);
			expect(unknown.status(), code).toBe(404);
		}
	});

	test("API endpoints named in an article are not links", async ({ page }) => {
		await page.goto("/blog/getting-started-in-5-minutes");
		await expect(
			page.locator('a[href^="https://api.llmgateway.io/v1"]'),
		).toHaveCount(0);
	});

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
		const canonical =
			"https://llmgateway.io/models/compare/deepseek-v4.1-flash-1017-vs-deepseek-v4.1-flash-cyber";
		expect(new URL(page.url()).pathname).toBe(new URL(canonical).pathname);
		await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
			"href",
			canonical,
		);
		await expect(
			page.locator('meta[name="robots"][content*="noindex"]'),
		).toHaveCount(0);
		const schemas = await structuredData(page);
		const comparison = schemas.find((node) => node["@type"] === "WebPage");
		expect(comparison?.about).toMatchObject([
			{ "@type": "Thing" },
			{ "@type": "Thing" },
		]);
		expect(schemas.map((node) => node["@type"])).not.toContain("Product");
		const sitemap = await request.get("/sitemap.xml");
		const xml = await sitemap.text();
		expect(xml).toContain(`<loc>${canonical}</loc>`);
		expect(xml).not.toContain(`<loc>https://llmgateway.io${pair}</loc>`);
	});

	test("the directory records featured URLs but not arbitrary combinations", async ({
		page,
		request,
	}) => {
		await page.goto("/models/compare");
		const featured = await page
			.locator('a[href^="/models/compare/"]')
			.evaluateAll((anchors: HTMLAnchorElement[]) =>
				anchors.map((a) =>
					decodeURIComponent(a.pathname.slice("/models/compare/".length)),
				),
			);
		expect(featured.length).toBeGreaterThan(0);
		const publishedSlugs = JSON.parse(
			execFileSync(
				"git",
				["show", "HEAD:apps/ui/src/lib/published-model-comparisons.json"],
				{ encoding: "utf8" },
			),
		) as string[];
		expect(publishedSlugs).toEqual(expect.arrayContaining(featured));
		const [first, ...others] = Array.from(
			new Set(featured.flatMap((slug) => slug.split("-vs-"))),
		);
		const other = others.find(
			(id) =>
				!publishedSlugs.includes(first + "-vs-" + id) &&
				!publishedSlugs.includes(id + "-vs-" + first),
		);
		expect(other).toBeDefined();
		const unlisted =
			"/models/compare/" +
			encodeURIComponent(first) +
			"-vs-" +
			encodeURIComponent(other!);
		const control = await request.get(unlisted);
		expect(control.status()).toBe(200);
		expect(await control.text()).toContain(
			'name="robots" content="noindex, follow"',
		);
	});

	test("crawlers can follow public dashboard entry URLs to a noindex login", async ({
		request,
	}) => {
		for (const [site, paths] of [
			["", ["/dashboard"]],
			[code, ["/dashboard", "/dashboard/billing"]],
		] as const) {
			const robots = await request.get(`${site}/robots.txt`);
			const [general, assistants] = (await robots.text()).split("\n\n");
			const generalRules = general.split("\n");
			const assistantRules = assistants.split("\n");
			expect(generalRules).toContain("User-Agent: *");
			expect(generalRules).toContain("Disallow: /dashboard");
			expect(generalRules).toContain("Disallow: /api/");
			expect(generalRules.filter((line) => line.startsWith("Allow:"))).toEqual([
				"Allow: /",
				...paths.map((path) => `Allow: ${path}$`),
			]);
			expect(assistantRules).toContain("User-Agent: OAI-SearchBot");
			expect(assistantRules).toContain("Disallow: /dashboard");
			expect(
				assistantRules.filter((line) => line.startsWith("Allow:")),
			).toEqual(["Allow: /"]);
			for (const path of paths) {
				const destination = await request.get(site + path);
				expect(new URL(destination.url()).pathname).toBe("/login");
				expect(await destination.text()).toContain(
					'name="robots" content="noindex, nofollow"',
				);
			}
		}
	});
});
