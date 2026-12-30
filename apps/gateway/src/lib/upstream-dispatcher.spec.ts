import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { REFUSED_URL_MESSAGE } from "@llmgateway/shared";

import {
	closeUpstreamDispatcher,
	getTenantUpstreamDispatcher,
	installUpstreamDispatcher,
} from "./upstream-dispatcher.js";

import type * as RoutingConfig from "@llmgateway/shared/routing-config";
import type { Server } from "node:http";
import type { Server as TlsServer } from "node:https";
import type { Dispatcher } from "undici";

const routingDefaults = vi.hoisted(() => {
	const initial = {
		gatewayMs: 1_500_000,
		streamingMs: 1_200_000,
		plainMs: 600_000,
	};
	return { initial, current: { ...initial } };
});

vi.mock("@llmgateway/shared/routing-config", async (importOriginal) => ({
	...(await importOriginal<typeof RoutingConfig>()),
	DEFAULT_ROUTING_TIMEOUTS: routingDefaults.current,
}));

// undici reads `dns.lookup` once, when it loads, so patch it before that. The
// host has a working IPv4 address and an IPv6 address no machine can reach.
vi.hoisted(() => {
	const dns = process.getBuiltinModule("node:dns");
	const { lookup } = dns;
	dns.lookup = ((hostname: string, ...args: unknown[]) => {
		if (hostname !== "dual-stack.test") {
			Reflect.apply(lookup, dns, [hostname, ...args]);
			return;
		}
		const callback = args.at(-1) as (error: null, addresses: unknown) => void;
		callback(null, [
			{ address: "127.0.0.1", family: 4 },
			{ address: "fe80::dead", family: 6 },
		]);
	}) as typeof lookup;
});

describe("upstream dispatcher", () => {
	let originalDispatcher: Dispatcher;
	let server: Server;
	let baseUrl: string;
	const clientPorts: number[] = [];

	beforeAll(async () => {
		originalDispatcher = getGlobalDispatcher();
		server = createServer((req, res) => {
			clientPorts.push(req.socket.remotePort!);
			if (req.url === "/sse") {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write("data: first\n\n");
				// keep the stream open; a later write + end completes it
				setTimeout(() => {
					res.write("data: second\n\n");
					res.end();
				}, 200);
			} else if (req.url === "/slow-headers") {
				// undici's response timers have ~1s resolution, so delay well past it
				setTimeout(() => {
					res.writeHead(200, { "content-type": "application/json" });
					res.end("{}");
				}, 3000);
			} else if (req.url === "/stalled-body") {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write("data: first\n\n");
				setTimeout(() => res.end(), 3000);
			} else {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
			}
		});
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (typeof address === "string" || !address) {
			throw new Error("expected a TCP address");
		}
		baseUrl = `http://127.0.0.1:${address.port}`;
	});

	afterEach(async () => {
		await closeUpstreamDispatcher();
		setGlobalDispatcher(originalDispatcher);
		delete process.env.UPSTREAM_KEEPALIVE_TIMEOUT_MS;
		delete process.env.GATEWAY_TIMEOUT_MS;
		delete process.env.AI_TIMEOUT_MS;
		delete process.env.AI_STREAMING_TIMEOUT_MS;
		Object.assign(routingDefaults.current, routingDefaults.initial);
		clientPorts.length = 0;
	});

	afterAll(async () => {
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
	});

	it("reuses one keep-alive socket across sequential fetches", async () => {
		installUpstreamDispatcher();
		for (let i = 0; i < 3; i++) {
			const res = await fetch(`${baseUrl}/json`);
			await res.text();
			// give the pool a tick to release the socket back
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(clientPorts).toHaveLength(3);
		expect(new Set(clientPorts).size).toBe(1);
	});

	it("stays on IPv4 when a dual-stack host has no IPv6 route", async () => {
		installUpstreamDispatcher();
		const url = baseUrl.replace("127.0.0.1", "dual-stack.test");
		for (let i = 0; i < 4; i++) {
			const res = await fetch(`${url}/json`);
			expect(await res.text()).toBe("{}");
		}
	});

	it("streams response bodies incrementally through the dispatcher", async () => {
		installUpstreamDispatcher();
		const res = await fetch(`${baseUrl}/sse`);
		const reader = res.body!.getReader();
		const start = Date.now();
		const first = await reader.read();
		const firstChunkMs = Date.now() - start;
		expect(new TextDecoder().decode(first.value)).toContain("data: first");
		// the first chunk must arrive well before the 200ms second write —
		// i.e. the dispatcher must not buffer the stream until completion
		expect(firstChunkMs).toBeLessThan(150);
		await reader.cancel();
	});

	it("serves the built-in fetch through the tenant dispatcher", async () => {
		const res = await fetch(`${baseUrl}/json`, {
			dispatcher: getTenantUpstreamDispatcher(),
		} as RequestInit);
		expect(await res.text()).toBe("{}");
	});

	it("rejects tenant hosts that resolve to private addresses", async () => {
		const url = baseUrl.replace("127.0.0.1", "localhost");
		await expect(
			fetch(`${url}/json`, {
				dispatcher: getTenantUpstreamDispatcher(),
			} as RequestInit),
		).rejects.toMatchObject({
			cause: { name: "RefusedUrlError", message: REFUSED_URL_MESSAGE },
		});
	});

	it.each([
		["global", () => undefined],
		["tenant", () => getTenantUpstreamDispatcher()],
	])(
		"bounds slow headers and stalled bodies by the gateway timeout (%s dispatcher)",
		async (_name, getDispatcher) => {
			process.env.GATEWAY_TIMEOUT_MS = "100";
			process.env.AI_TIMEOUT_MS = "100";
			process.env.AI_STREAMING_TIMEOUT_MS = "100";
			Object.assign(routingDefaults.current, {
				gatewayMs: 100,
				streamingMs: 100,
				plainMs: 100,
			});
			installUpstreamDispatcher();
			const init = { dispatcher: getDispatcher() } as RequestInit;
			await expect(
				fetch(`${baseUrl}/slow-headers`, init),
			).rejects.toMatchObject({
				cause: { code: "UND_ERR_HEADERS_TIMEOUT" },
			});
			const res = await fetch(`${baseUrl}/stalled-body`, init);
			await expect(res.text()).rejects.toMatchObject({
				cause: { code: "UND_ERR_BODY_TIMEOUT" },
			});
		},
	);

	it.each([
		["env plain timeout", { AI_TIMEOUT_MS: "10000" }, { plainMs: 100 }],
		["project override ceiling", { AI_TIMEOUT_MS: "100" }, { plainMs: 10_000 }],
	])(
		"does not undercut a request deadline longer than the gateway timeout (%s)",
		async (_name, env, ceilings) => {
			process.env.GATEWAY_TIMEOUT_MS = "100";
			process.env.AI_STREAMING_TIMEOUT_MS = "100";
			Object.assign(process.env, env);
			Object.assign(routingDefaults.current, { streamingMs: 100, ...ceilings });
			installUpstreamDispatcher();
			const res = await fetch(`${baseUrl}/slow-headers`);
			expect(res.status).toBe(200);
			await expect(res.json()).resolves.toEqual({});
		},
	);

	it("falls back to defaults on invalid env values", () => {
		process.env.UPSTREAM_KEEPALIVE_TIMEOUT_MS = "not-a-number";
		expect(() => installUpstreamDispatcher()).not.toThrow();
	});
});

describe("upstream dispatcher post-quantum-only TLS", () => {
	let originalDispatcher: Dispatcher;
	let originalCertificates: string[];
	let certificateDir: string;
	const servers: TlsServer[] = [];
	let hybridUrl: string;
	let classicalUrl: string;

	async function listen(ecdhCurve?: string): Promise<string> {
		const server = createTlsServer(
			{
				key: readFileSync(join(certificateDir, "key.pem")),
				cert: readFileSync(join(certificateDir, "cert.pem")),
				...(ecdhCurve ? { ecdhCurve } : {}),
			},
			(_req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
			},
		);
		servers.push(server);
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (typeof address === "string" || !address) {
			throw new Error("expected a TCP address");
		}
		return `https://127.0.0.1:${address.port}`;
	}

	beforeAll(async () => {
		originalDispatcher = getGlobalDispatcher();
		originalCertificates = getCACertificates("default");
		certificateDir = mkdtempSync(join(tmpdir(), "upstream-tls-"));
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:prime256v1",
				"-nodes",
				"-days",
				"1",
				"-subj",
				"/CN=127.0.0.1",
				"-addext",
				"subjectAltName=IP:127.0.0.1",
				"-keyout",
				join(certificateDir, "key.pem"),
				"-out",
				join(certificateDir, "cert.pem"),
			],
			{ stdio: "ignore" },
		);
		setDefaultCACertificates([
			...originalCertificates,
			readFileSync(join(certificateDir, "cert.pem"), "utf8"),
		]);
		hybridUrl = await listen();
		classicalUrl = await listen("X25519:prime256v1");
	});

	afterEach(async () => {
		await closeUpstreamDispatcher();
		setGlobalDispatcher(originalDispatcher);
		delete process.env.UPSTREAM_TLS_POST_QUANTUM_ONLY;
	});

	afterAll(async () => {
		setDefaultCACertificates(originalCertificates);
		await Promise.all(
			servers.map(
				(server) =>
					new Promise<void>((resolve, reject) => {
						server.close((error) => (error ? reject(error) : resolve()));
					}),
			),
		);
		rmSync(certificateDir, { recursive: true, force: true });
	});

	it("reaches classical-only providers by default", async () => {
		installUpstreamDispatcher();
		for (const url of [hybridUrl, classicalUrl]) {
			const res = await fetch(url);
			expect(await res.text()).toBe("{}");
		}
	});

	it.each([
		["global", () => undefined],
		["tenant", () => getTenantUpstreamDispatcher()],
	])(
		"refuses a provider without a hybrid ML-KEM key exchange (%s dispatcher)",
		async (_name, getDispatcher) => {
			process.env.UPSTREAM_TLS_POST_QUANTUM_ONLY = "true";
			installUpstreamDispatcher();
			const init = { dispatcher: getDispatcher() } as RequestInit;
			const res = await fetch(hybridUrl, init);
			expect(await res.text()).toBe("{}");
			await expect(fetch(classicalUrl, init)).rejects.toThrow("fetch failed");
		},
	);
});
