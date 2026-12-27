import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	assertSafeResolvedUserUrl,
	assertSafeUserContentUrl,
} from "./url-safety-node.js";

const lookupMock = vi.hoisted(() => vi.fn());

vi.mock("node:dns/promises", () => ({
	lookup: lookupMock,
}));

describe("assertSafeUserContentUrl", () => {
	const originalFlag = process.env.ALLOW_INSECURE_PROVIDER_URLS;

	afterEach(() => {
		if (originalFlag === undefined) {
			delete process.env.ALLOW_INSECURE_PROVIDER_URLS;
		} else {
			process.env.ALLOW_INSECURE_PROVIDER_URLS = originalFlag;
		}
	});

	describe("with the guard enabled", () => {
		beforeEach(() => {
			delete process.env.ALLOW_INSECURE_PROVIDER_URLS;
			lookupMock.mockReset();
			lookupMock.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
		});

		it("rejects http URLs before any DNS lookup", async () => {
			await expect(
				assertSafeUserContentUrl("http://cdn.example.com/x.png"),
			).rejects.toMatchObject({ refusal: { reason: "not https" } });
		});

		it("rejects private/reserved IP literals before any DNS lookup", async () => {
			for (const url of [
				"https://127.0.0.1/x.png",
				"https://169.254.169.254/x.png",
				"https://10.0.0.5/x.png",
				"https://[::1]/x.png",
			]) {
				await expect(assertSafeUserContentUrl(url)).rejects.toThrow();
			}
		});

		it("rejects internal hostnames before any DNS lookup", async () => {
			await expect(
				assertSafeUserContentUrl("https://metadata.google.internal/x"),
			).rejects.toMatchObject({ refusal: { reason: "internal host name" } });
		});

		it("passes through data URLs without a network fetch", async () => {
			await expect(
				assertSafeUserContentUrl("data:image/png;base64,iVBORw0KGgo="),
			).resolves.toBeUndefined();
		});

		it("rejects hostnames resolving to unsafe addresses", async () => {
			lookupMock.mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);

			await expect(
				assertSafeResolvedUserUrl("https://mcp.example.com/rpc"),
			).rejects.toMatchObject({
				refusal: {
					reason: "disallowed address",
					host: "mcp.example.com",
					address: "169.254.169.254",
				},
			});
		});

		it.each([
			["ENOTFOUND", "no DNS record", 1],
			["EAI_AGAIN", "DNS lookup failed", 2],
			["ESERVFAIL", "DNS lookup failed", 2],
		])("keeps %s as '%s' after %i lookups", async (code, reason, lookups) => {
			lookupMock.mockRejectedValue(Object.assign(new Error(code), { code }));

			await expect(
				assertSafeResolvedUserUrl("https://mcp.example.com/rpc"),
			).rejects.toMatchObject({
				name: "RefusedUrlError",
				refusal: { reason, code, host: "mcp.example.com" },
			});
			expect(lookupMock).toHaveBeenCalledTimes(lookups);
		});

		it("refuses a lookup that never answers", async () => {
			vi.useFakeTimers();
			try {
				lookupMock.mockReturnValue(new Promise(() => {}));
				const refused = expect(
					assertSafeResolvedUserUrl("https://mcp.example.com/rpc"),
				).rejects.toMatchObject({ refusal: { reason: "DNS lookup failed" } });
				await vi.advanceTimersByTimeAsync(8_000);
				await refused;
			} finally {
				vi.useRealTimers();
			}
		});

		it("asks no second time once a slow lookup was refused", async () => {
			vi.useFakeTimers();
			try {
				lookupMock.mockImplementation(
					() =>
						new Promise((_resolve, reject) => {
							setTimeout(() => reject(new Error("EAI_AGAIN")), 10_000);
						}),
				);
				const refused = expect(
					assertSafeResolvedUserUrl("https://mcp.example.com/rpc"),
				).rejects.toMatchObject({ refusal: { reason: "DNS lookup failed" } });
				await vi.advanceTimersByTimeAsync(30_000);
				await refused;
				expect(lookupMock).toHaveBeenCalledTimes(1);
			} finally {
				vi.useRealTimers();
			}
		});

		it("accepts hostnames only when every resolved address is public", async () => {
			lookupMock.mockResolvedValue([
				{ address: "8.8.8.8", family: 4 },
				{ address: "2606:4700:4700::1111", family: 6 },
			]);

			await expect(
				assertSafeResolvedUserUrl("https://mcp.example.com/rpc"),
			).resolves.toEqual(new URL("https://mcp.example.com/rpc"));
		});
	});

	describe("with the guard disabled", () => {
		beforeEach(() => {
			process.env.ALLOW_INSECURE_PROVIDER_URLS = "true";
			lookupMock.mockReset();
		});

		it("is a no-op even for http and internal targets", async () => {
			await expect(
				assertSafeUserContentUrl("http://localhost:8080/x.png"),
			).resolves.toBeUndefined();
			await expect(
				assertSafeUserContentUrl("http://169.254.169.254/x.png"),
			).resolves.toBeUndefined();
		});
	});
});
