import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
	installPostQuantumOnlyDispatcher,
	postQuantumOnlyTls,
} from "./post-quantum-tls.js";

import type { Server } from "node:https";
import type { Dispatcher } from "undici";

describe("post-quantum-only TLS", () => {
	let originalDispatcher: Dispatcher;
	let originalCertificates: string[];
	let certificateDir: string;
	const servers: Server[] = [];
	let installed: Agent | null = null;
	let hybridUrl: string;
	let classicalUrl: string;

	async function listen(ecdhCurve?: string): Promise<string> {
		const server = createServer(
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
		certificateDir = mkdtempSync(join(tmpdir(), "post-quantum-tls-"));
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
		setGlobalDispatcher(originalDispatcher);
		await installed?.close();
		installed = null;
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

	it("changes nothing unless the flag is set", async () => {
		expect(postQuantumOnlyTls()).toEqual({});
		installed = installPostQuantumOnlyDispatcher();
		expect(installed).toBeNull();
		expect(getGlobalDispatcher()).toBe(originalDispatcher);
		for (const url of [hybridUrl, classicalUrl]) {
			const res = await fetch(url);
			expect(await res.text()).toBe("{}");
		}
	});

	it.each(["1", "TRUE", "yes", ""])("treats %j as unset", (value) => {
		process.env.UPSTREAM_TLS_POST_QUANTUM_ONLY = value;
		expect(postQuantumOnlyTls()).toEqual({});
	});

	it("makes every fetch in the process refuse a classical key exchange", async () => {
		process.env.UPSTREAM_TLS_POST_QUANTUM_ONLY = "true";
		installed = installPostQuantumOnlyDispatcher();
		expect(installed).toBeInstanceOf(Agent);
		const res = await fetch(hybridUrl);
		expect(await res.text()).toBe("{}");
		await expect(fetch(classicalUrl)).rejects.toThrow("fetch failed");
	});
});
