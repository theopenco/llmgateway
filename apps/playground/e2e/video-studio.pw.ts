import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { expect, test } from "@playwright/test";

test.use({ trace: "off", video: "off" });

const model = "kling-v4-5-preview";

test.beforeEach(async ({ page, baseURL }) => {
	test.skip(
		!/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(baseURL ?? ""),
		"Local seeded studio only",
	);
	await page.goto("/login");
	await page.fill('input[type="email"]', "admin@example.com");
	await page.fill('input[type="password"]', "admin@example.com");
	await page.click('button[type="submit"]');
	await page.waitForURL(/\/($|\?)/, { timeout: 45_000 });
	await page.goto(
		"/video?orgId=test-org-id&projectId=test-project-id&model=" + model,
	);
});

test("switching models discards pending artwork and unsupported frames leave the prompt intact", async ({
	page,
}) => {
	await page.route("**/api/video", (route) => route.abort());
	const button = (name: string) =>
		page.getByRole("button", { name, exact: true });
	const prompt = page.getByRole("textbox", { name: "Video prompt" });
	await prompt.fill("Keep this idea");
	await page.evaluate(() => {
		const decode = HTMLImageElement.prototype.decode;
		HTMLImageElement.prototype.decode = async function () {
			if (!this.src.includes("/video-studio/")) {
				return await decode.call(this);
			}
			HTMLImageElement.prototype.decode = decode;
			await new Promise<void>((resolve) =>
				window.addEventListener("resume-shot", () => resolve(), { once: true }),
			);
			await decode.call(this);
			requestAnimationFrame(() => {
				document.body.dataset.shotDecoded = "true";
			});
		};
	});
	await button("Use with first frame").click();
	const compare = page.getByRole("switch").first();
	await compare.press("Space");
	await expect(compare).toHaveAttribute("aria-checked", "true");
	await page.evaluate(() => window.dispatchEvent(new Event("resume-shot")));
	await expect(page.locator("body")).toHaveAttribute(
		"data-shot-decoded",
		"true",
	);
	await expect(prompt).toHaveValue("Keep this idea");
	await expect(button("Replace first")).toHaveCount(0);
	await compare.press("Space");
	for (const event of ["paste", "drop"] as const) {
		await prompt.evaluate((element, type) => {
			const data = new DataTransfer();
			data.items.add(
				new File(["unsupported"], "frame.webp", { type: "image/webp" }),
			);
			element.dispatchEvent(
				type === "paste"
					? new ClipboardEvent(type, { bubbles: true, clipboardData: data })
					: new DragEvent(type, { bubbles: true, dataTransfer: data }),
			);
		}, event);
		await expect(
			page.getByText("Kling 4.5 Preview frames must be PNG or JPEG.").first(),
		).toBeVisible();
		await expect(button("Replace first")).toHaveCount(0);
		await expect(prompt).toHaveValue("Keep this idea");
	}
});

test("anime shots adapt to the clip and completing a saved draft submits only its ID", async ({
	page,
}) => {
	const bodies: Record<string, unknown>[] = [];
	const status = (id: string) => ({
		id,
		model,
		status: "completed",
		object: "video",
		progress: 100,
		created_at: Math.floor(Date.now() / 1000),
		completed_at: Math.floor(Date.now() / 1000),
		expires_at: null,
		error: null,
		...(id === "shot-draft"
			? {
					draft: {
						projectId: "test-project-id",
						seconds: 12,
						estimatedCostUsd: 2.68632,
					},
				}
			: {}),
	});
	await page.route("**/api/video", async (route) => {
		bodies.push(route.request().postDataJSON());
		await route.fulfill({
			json: {
				...status(bodies.length === 1 ? "shot-draft" : "shot-final"),
				status: "queued",
				progress: 0,
			},
		});
	});
	await page.route("**/video/shot-*", async (route) => {
		const id = new URL(route.request().url()).pathname.split("/").pop()!;
		await route.fulfill({ json: status(id) });
	});
	await page.route("**/api/video/shot-*/content*", (route) =>
		route.fulfill({
			path: resolve(__dirname, "../../mobile/e2e/fixtures/test-video.mp4"),
			contentType: "video/mp4",
		}),
	);
	const button = (name: string) =>
		page.getByRole("button", { name, exact: true });
	const prompt = page.getByRole("textbox", { name: "Video prompt" });

	await button("More ideas").click();
	await button("Shuffle ideas").click();
	await button("Anime").click();
	await button("Last train home").click();
	await button("Use prompt").click();
	await expect(prompt).toHaveValue(/coastal viaduct/);
	await button("Lantern flight").click();
	await button("Use prompt").click();
	await expect(prompt).toHaveValue(/paper crane/);
	await page.getByRole("combobox", { name: "Duration" }).click();
	await page.getByRole("option", { name: "12s", exact: true }).click();
	await expect(prompt).toHaveValue(/8–12s/);
	await button("Use with first frame").click();
	await expect(button("Replace first")).toBeVisible();
	await expect(page.getByText("Matches frame")).toBeVisible();
	expect(bodies).toHaveLength(0);
	await button("Generate draft").click();
	const finish = page.getByRole("button", { name: /Finish draft at 1080p/ });
	await expect(finish).toBeVisible({ timeout: 20_000 });
	expect(bodies[0]).toMatchObject({
		model,
		seconds: 12,
		audio: true,
		size: "848x480",
		image: { image_url: expect.stringMatching(/^data:image\/png;base64,/) },
	});
	await expect(page).toHaveURL(/[?&]id=/);
	await page.reload();
	await finish.click();
	await expect(page.getByRole("alertdialog")).toContainText("$2.69");
	await button("Cancel").click();
	expect(bodies).toHaveLength(1);
	await prompt.fill("A separate idea");
	await finish.click();
	await button("Render at 1080p").click();
	await expect.poll(() => bodies.length).toBe(2);
	expect(bodies[1]).toEqual({ model, draft_id: "shot-draft" });
	await expect(prompt).toHaveValue("A separate idea");
});

test("recovers a saved clip when the player cannot stream it without generating again", async ({
	page,
}) => {
	const clip = await readFile(
		resolve(__dirname, "../../mobile/e2e/fixtures/test-video.mp4"),
	);
	const modelId = "muse-video-2.0";
	const jobId = "saved-clip";
	const videoUrl = `/api/video/${jobId}/content`;
	let generations = 0;
	let fullReads = 0;
	let available = true;
	await page.route("**/api/video", async (route) => {
		generations++;
		await route.abort();
	});
	const twoDaysMs = 48 * 60 * 60 * 1000;
	const result = {
		modelId,
		modelName: "Muse Video 2",
		jobId,
		videoUrl,
		expiresAt: null as number | null,
	};
	const saved = {
		id: "saved-shot",
		prompt: "A paper boat on a pond",
		createdAt: new Date(Date.now() - twoDaysMs).toISOString(),
		models: [result],
	};
	await page.route("**/playground/video-history?*", (route) =>
		route.fulfill({ json: { items: [saved] } }),
	);
	await page.route(`**${videoUrl}*`, (route) => {
		if (
			route.request().headers().range ||
			route.request().resourceType() === "media"
		) {
			return route.fulfill({ status: 502 });
		}
		fullReads++;
		return available
			? route.fulfill({ body: clip, contentType: "video/mp4" })
			: route.fulfill({ status: 404, json: { error: "Not ready" } });
	});
	await page.goto(`/video?orgId=test-org-id&id=saved-shot&model=${modelId}`);
	const player = page.locator("video");
	await expect(player).toHaveJSProperty("videoWidth", 640);
	const downloaded = page.waitForEvent("download");
	await page.getByRole("button", { name: "Download video" }).click();
	expect(await readFile(await (await downloaded).path())).toEqual(clip);
	expect(fullReads).toBe(1);
	available = false;
	await page.reload();
	const retry = page.getByRole("button", { name: "Retry playback" });
	await expect(retry).toBeVisible({ timeout: 20_000 });
	available = true;
	await retry.click();
	await expect(player).toHaveJSProperty("videoWidth", 640);

	available = false;
	const now = Date.now();
	await page.clock.setFixedTime(new Date(now));
	result.expiresAt = Math.floor(now / 1000) + 60;
	await page.reload();
	await expect(retry).toBeVisible();
	const readsBeforeExpiry = fullReads;
	await page.clock.setFixedTime(new Date(now + 61_000));
	await retry.click();
	await expect(page.getByText("Video expired", { exact: true })).toBeVisible();
	expect(fullReads).toBe(readsBeforeExpiry);
	expect(generations).toBe(0);
});

test("a delayed comparison job and the history handoff keep the first playable clip mounted", async ({
	page,
}) => {
	const job = (id: string, model: string) => ({
		id,
		model,
		object: "video",
		created_at: Math.floor(Date.now() / 1000),
		expires_at: null,
		error: null,
	});
	const slow = job("handoff-slow", "veo-3.1-fast-generate-preview");
	const fast = job("handoff-fast", "muse-video-2.0");
	await page.route("**/api/video", async (route) => {
		const request = route.request().postDataJSON() as { model: string };
		const current = request.model === slow.model ? slow : fast;
		if (current === slow) {
			await page.locator("video").evaluate((element) => {
				element.dataset.playing = "yes";
			});
		}
		await route.fulfill({
			json: { ...current, status: "queued", progress: 0 },
		});
	});
	for (const current of [slow, fast]) {
		await page.route(`**/video/${current.id}`, (route) =>
			route.fulfill({
				json: { ...current, status: "completed", progress: 100 },
			}),
		);
	}
	await page.route("**/api/video/handoff-*/content*", (route) =>
		route.fulfill({
			path: resolve(__dirname, "../../mobile/e2e/fixtures/test-video.mp4"),
			contentType: "video/mp4",
		}),
	);
	await page.goto(
		`/video?orgId=test-org-id&model=${slow.model}%2C${fast.model}&compare=1`,
	);
	await page
		.getByRole("textbox", { name: "Video prompt" })
		.fill("A blue paper boat");
	await page.getByRole("button", { name: "Generate", exact: true }).click();
	await page.waitForURL(/[?&]id=/);
	const savedId = new URL(page.url()).searchParams.get("id");
	const players = page.locator(`#gallery-${savedId} video`);
	await expect(players).toHaveCount(2);
	await expect(players.nth(1)).toHaveAttribute("data-playing", "yes");
	const comparison = page.getByRole("switch", { name: "Comparison mode" });
	await expect(comparison).toBeEnabled();
	await comparison.press("Space");
	await expect(comparison).not.toBeChecked();
	await expect(players).toHaveCount(2);
	await expect(players.nth(1)).toHaveAttribute("data-playing", "yes");
});

test("two jobs for one model survive the history handoff and reload", async ({
	page,
}) => {
	const model = "muse-video-2.0";
	let count = 0;
	const job = (id: string) => ({
		id,
		model,
		object: "video",
		created_at: Math.floor(Date.now() / 1000),
		expires_at: null,
		error: null,
		status: "completed",
		progress: 100,
	});
	await page.route("**/api/video", (route) =>
		route.fulfill({
			json: { ...job("take-" + ++count), status: "queued", progress: 0 },
		}),
	);
	await page.route("**/video/take-*", (route) =>
		route.fulfill({ json: job(route.request().url().split("/").at(-1)!) }),
	);
	await page.route("**/api/video/take-*/content*", (route) =>
		route.fulfill({
			path: resolve(__dirname, "../../mobile/e2e/fixtures/test-video.mp4"),
			contentType: "video/mp4",
		}),
	);
	await page.goto(
		"/video?orgId=test-org-id&model=" + model + "," + model + "&compare=1",
	);
	await page
		.getByRole("textbox", { name: "Video prompt" })
		.fill("A blue paper boat");
	await page.getByRole("button", { name: "Generate", exact: true }).click();
	await page.waitForURL(/[?&]id=/);
	const savedId = new URL(page.url()).searchParams.get("id");
	const players = page.locator("#gallery-" + savedId + " video");
	await expect(players).toHaveCount(2);
	await expect
		.poll(() =>
			players.evaluateAll(
				(nodes) => new Set(nodes.map((n) => n.getAttribute("src"))).size,
			),
		)
		.toBe(2);
	await page.reload();
	await expect(players).toHaveCount(2);
	await expect
		.poll(() =>
			players.evaluateAll(
				(nodes) => new Set(nodes.map((n) => n.getAttribute("src"))).size,
			),
		)
		.toBe(2);
	expect(count).toBe(2);
});
