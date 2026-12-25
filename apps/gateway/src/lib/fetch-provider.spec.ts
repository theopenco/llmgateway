import { createServer } from "node:http";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { EuResidencyError } from "@llmgateway/actions";
import { ResponseTooLargeError } from "@llmgateway/shared/limit-response";

import { fetchProvider, fetchProviderIssuedUrl } from "./fetch-provider.js";
import { closeUpstreamDispatcher } from "./upstream-dispatcher.js";

import type { Server } from "node:http";

describe("fetchProvider answer size", () => {
	const MEGABYTE = 1024 * 1024;
	const tenant = "http://127.0.0.1";
	let server: Server;
	let url: string;

	beforeAll(async () => {
		// Declares what the path names and sends it when it is small.
		server = createServer((req, res) => {
			const size = Number(req.url!.slice(1)) * MEGABYTE;
			res.writeHead(200, { "content-length": String(size) });
			if (size <= 2 * MEGABYTE) {
				res.end(Buffer.alloc(size, "a"));
			} else {
				res.flushHeaders();
			}
		});
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("server has no port");
		}
		url = `http://127.0.0.1:${address.port}`;
	});

	beforeEach(() => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		vi.stubEnv("MAX_STREAMING_BUFFER_MB", "1");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	});

	it("bounds what a tenant's server sends unless told otherwise", async () => {
		await expect(
			(await fetchProvider(`${url}/2`, {}, tenant)).text(),
		).rejects.toThrow(ResponseTooLargeError);
		await expect(
			(await fetchProviderIssuedUrl(`${url}/2`)).text(),
		).rejects.toThrow(ResponseTooLargeError);
		const fits = await fetchProvider(`${url}/1`, {}, tenant);
		expect((await fits.text()).length).toBe(MEGABYTE);
	});

	it("takes more of a stream, up to its own limit", async () => {
		const stream = (size: number) =>
			fetchProvider(`${url}/${size}`, {}, tenant, "long");
		expect((await (await stream(2)).text()).length).toBe(2 * MEGABYTE);
		await expect((await stream(129)).text()).rejects.toThrow(
			ResponseTooLargeError,
		);
	});

	it("leaves operator endpoints and unlimited reads alone", async () => {
		const operator = await fetchProvider(`${url}/2`);
		expect((await operator.text()).length).toBe(2 * MEGABYTE);
		const proxied = await fetchProvider(`${url}/2`, {}, tenant, "unlimited");
		expect((await proxied.text()).length).toBe(2 * MEGABYTE);
	});
});

describe("fetchProvider tenant base URLs", () => {
	let server: Server;
	let url: string;
	let hits = 0;

	beforeAll(async () => {
		server = createServer((_req, res) => {
			hits++;
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
		});
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("server has no port");
		}
		url = `http://localhost:${address.port}/v1/chat/completions`;
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		hits = 0;
	});

	afterAll(async () => {
		await closeUpstreamDispatcher();
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	});

	it("refuses to connect when a tenant host resolves to a private address", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");

		await expect(
			fetchProvider(url, { method: "POST" }, "https://tenant.example"),
		).rejects.toThrow();
		expect(hits).toBe(0);
	});

	it("leaves operator-configured endpoints on the shared dispatcher", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");

		const res = await fetchProvider(url, { method: "POST" });

		expect(res.status).toBe(200);
		expect(hits).toBe(1);
	});

	it("skips the check when the provider URL guard is disabled", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");

		const res = await fetchProvider(
			url,
			{ method: "POST" },
			"http://localhost",
		);

		expect(res.status).toBe(200);
		expect(hits).toBe(1);
	});

	it("refuses provider-issued download URLs pointing at internal hosts", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");

		const port = new URL(url).port;
		for (const target of [
			url,
			`http://127.0.0.1:${port}/`,
			"https://127.0.0.1/",
			"https://169.254.169.254/",
			"https://metadata.google.internal/",
		]) {
			await expect(fetchProviderIssuedUrl(target)).rejects.toThrow();
		}
		expect(hits).toBe(0);
	});

	it("refuses a non-EU Bedrock body model in EU mode before fetching", async () => {
		vi.stubEnv("GATEWAY_REGION", "eu");
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		await expect(
			fetchProvider(
				"https://bedrock-mantle.eu-central-1.api.aws/anthropic/v1/messages",
				{
					method: "POST",
					body: JSON.stringify({ model: "global.anthropic.claude-opus-5-5" }),
				},
			),
		).rejects.toThrow(EuResidencyError);
		expect(fetchSpy).not.toHaveBeenCalled();
		fetchSpy.mockRestore();
	});

	it("fetches provider-issued URLs when the guard is disabled", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");

		const res = await fetchProviderIssuedUrl(url);

		expect(res.status).toBe(200);
		expect(hits).toBe(1);
	});
});
