import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
	vi.resetModules();
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
	vi.stubEnv("APP_URL", "https://example.com");
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

async function getMarkdown(slug = "pricing") {
	const { GET } = await import("./route");
	return await GET(new Request(`https://untrusted.example/md/${slug}`), {
		params: Promise.resolve({ slug: [slug] }),
	});
}

describe("markdown response cache", () => {
	it("reuses a successful body within the cache lifetime", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response("# Pricing"));
		vi.stubGlobal("fetch", fetchMock);
		expect(await (await getMarkdown()).text()).toBe("# Pricing");
		vi.advanceTimersByTime(59_999);
		expect(await (await getMarkdown()).text()).toBe("# Pricing");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
			"https://example.com/pricing.md",
		);
	});

	it("refreshes a body fetched from an older deployment after one minute", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response("# Previous pricing"))
			.mockResolvedValueOnce(new Response("# Current pricing"));
		vi.stubGlobal("fetch", fetchMock);
		expect(await (await getMarkdown()).text()).toBe("# Previous pricing");
		vi.advanceTimersByTime(60_000);
		expect(await (await getMarkdown()).text()).toBe("# Current pricing");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("does not cache failed responses", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(new Response("# Recovered pricing"));
		vi.stubGlobal("fetch", fetchMock);
		const failed = await getMarkdown();
		expect(failed.status).toBe(404);
		expect(failed.headers.get("Cache-Control")).toBe("no-store");
		expect(await (await getMarkdown()).text()).toBe("# Recovered pricing");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("does not serve an expired body after a failed refresh", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response("# Previous pricing"))
			.mockResolvedValueOnce(new Response(null, { status: 404 }))
			.mockResolvedValueOnce(new Response("# Current pricing"));
		vi.stubGlobal("fetch", fetchMock);
		await getMarkdown();
		vi.advanceTimersByTime(60_000);
		expect((await getMarkdown()).status).toBe(404);
		expect(await (await getMarkdown()).text()).toBe("# Current pricing");
	});

	it("does not fetch unlisted paths", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		expect((await getMarkdown("unknown")).status).toBe(404);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
