import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:tls";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	createQueuedModelVerificationChecks,
	hasPostQuantumTlsVerification,
} from "./model-verification.js";
import { probePostQuantumTls } from "./post-quantum-tls-probe.js";

import type { Server } from "node:tls";

describe("probePostQuantumTls", () => {
	let dir: string;
	let ca: Buffer;
	const servers: Server[] = [];

	async function listen(ecdhCurve?: string): Promise<string> {
		const server = createServer(
			{
				key: readFileSync(join(dir, "key.pem")),
				cert: ca,
				...(ecdhCurve ? { ecdhCurve } : {}),
			},
			(socket) => socket.end(),
		);
		servers.push(server);
		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (typeof address === "string" || !address) {
			throw new Error("expected a TCP address");
		}
		return `https://127.0.0.1:${address.port}/v1`;
	}

	const options = () => ({
		tls: { ca },
		attempts: 2,
		retryDelayMs: 0,
		timeoutMs: 2_000,
	});

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "pq-probe-"));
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
				join(dir, "key.pem"),
				"-out",
				join(dir, "cert.pem"),
			],
			{ stdio: "ignore" },
		);
		ca = readFileSync(join(dir, "cert.pem"));
	});

	afterAll(() => {
		for (const server of servers) {
			server.close();
		}
		rmSync(dir, { recursive: true, force: true });
	});

	it("reports a hybrid key exchange", async () => {
		const result = await probePostQuantumTls(await listen(), options());
		expect(result).toEqual({
			status: "post-quantum",
			host: "127.0.0.1",
			group: "X25519MLKEM768",
		});
	});

	it("reports a classical-only host", async () => {
		const result = await probePostQuantumTls(await listen("X25519"), options());
		expect(result).toMatchObject({ status: "classical", group: "X25519" });
	});

	it("reports an unreachable host", async () => {
		const url = await listen();
		await new Promise<void>((resolve) => {
			servers.pop()!.close(() => resolve());
		});
		const result = await probePostQuantumTls(url, options());
		expect(result).toMatchObject({ status: "unreachable" });
	});

	it("rejects plain HTTP", async () => {
		expect(await probePostQuantumTls("http://example.com/v1")).toEqual({
			status: "insecure",
			host: "example.com",
		});
	});
});

describe("post-quantum TLS verification check", () => {
	const target = {
		providerId: "acme",
		modelName: "acme-chat",
		externalId: "acme-chat",
	} as Parameters<typeof createQueuedModelVerificationChecks>[0];

	it("is queued only for carrier runs, last", () => {
		expect(
			createQueuedModelVerificationChecks(target).map(({ id }) => id),
		).not.toContain("post_quantum_tls");
		expect(
			createQueuedModelVerificationChecks(target, { postQuantumTls: true })
				.map(({ id }) => id)
				.at(-1),
		).toBe("post_quantum_tls");
	});

	it("requires a passed check", () => {
		const check = { id: "post_quantum_tls", label: "Post-quantum TLS" };
		expect(hasPostQuantumTlsVerification([])).toBe(false);
		expect(
			hasPostQuantumTlsVerification([{ ...check, status: "failed" }]),
		).toBe(false);
		expect(
			hasPostQuantumTlsVerification([{ ...check, status: "passed" }]),
		).toBe(true);
	});
});
