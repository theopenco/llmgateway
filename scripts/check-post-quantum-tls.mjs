#!/usr/bin/env node
// Checks that hosts negotiate a post-quantum hybrid TLS key exchange.
//
// Our own hosts must: the check exits 1 when one of them answers a classical
// handshake but refuses a hybrid ML-KEM one on every attempt. A host that
// cannot be reached only warns. Provider hosts are reported only, since their
// TLS configuration is theirs to change.
//
//   node scripts/check-post-quantum-tls.mjs
//   PQ_TLS_HOSTS=api.example.com,app.example.com node scripts/check-post-quantum-tls.mjs
//   node scripts/check-post-quantum-tls.mjs --skip-providers

import { appendFileSync, readFileSync } from "node:fs";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";

const POST_QUANTUM_GROUPS =
	"X25519MLKEM768:SecP256r1MLKEM768:SecP384r1MLKEM1024";
const DEFAULT_HOSTS = [
	"llmgateway.io",
	"api.llmgateway.io",
	"internal.llmgateway.io",
	"docs.llmgateway.io",
	"devpass.llmgateway.io",
	"lounge.llmgateway.io",
	"airside.llmgateway.io",
];
const TIMEOUT_MS = 10_000;
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 2_000;

function handshake(host, options) {
	return new Promise((resolve) => {
		const socket = connect(
			{ host, port: 443, servername: host, ...options },
			() => {
				const group = socket.getEphemeralKeyInfo().name ?? "unknown";
				const protocol = socket.getProtocol();
				socket.destroy();
				resolve({ ok: true, group, protocol });
			},
		);
		socket.setTimeout(TIMEOUT_MS, () => {
			socket.destroy(new Error("timeout"));
		});
		socket.on("error", (error) => {
			resolve({ ok: false, error: error.code ?? error.message });
		});
	});
}

async function checkHost(host) {
	let classical;
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		if (attempt > 0) {
			await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
		}
		const hybrid = await handshake(host, {
			ecdhCurve: POST_QUANTUM_GROUPS,
			minVersion: "TLSv1.3",
		});
		if (hybrid.ok) {
			return { host, status: "post-quantum", detail: hybrid.group };
		}
		// A refused hybrid-only handshake looks like a network error, so only a
		// default handshake that succeeds on the same attempt, on every attempt,
		// shows the host is classical rather than briefly unreachable.
		const fallback = await handshake(host, {});
		if (!fallback.ok) {
			return {
				host,
				status: "unreachable",
				detail: `unreachable: ${fallback.error}`,
			};
		}
		if (POST_QUANTUM_GROUPS.split(":").includes(fallback.group)) {
			return { host, status: "post-quantum", detail: fallback.group };
		}
		classical = fallback;
	}
	return {
		host,
		status: "classical",
		detail: `${classical.group} (${classical.protocol})`,
	};
}

function providerHosts() {
	const source = readFileSync(
		fileURLToPath(
			new URL(
				"../packages/actions/src/provider-default-base-urls.ts",
				import.meta.url,
			),
		),
		"utf8",
	);
	const start = source.indexOf("const PROVIDER_DEFAULT_BASE_URLS");
	const block = source.slice(start, source.indexOf("\n};", start));
	const hosts = [...block.matchAll(/"https:\/\/([^/"]+)/g)].map(
		(match) => match[1],
	);
	if (start < 0 || hosts.length === 0) {
		throw new Error(
			"No provider hosts found in PROVIDER_DEFAULT_BASE_URLS; update providerHosts()",
		);
	}
	return [...new Set(hosts)].sort();
}

const STATUS_LABELS = {
	"post-quantum": "yes",
	classical: "no",
	unreachable: "unknown",
};

function table(title, results) {
	return [
		`### ${title}`,
		"",
		"| Host | Post-quantum | Key exchange |",
		"| --- | --- | --- |",
		...results.map(
			(result) =>
				`| ${result.host} | ${STATUS_LABELS[result.status]} | ${result.detail} |`,
		),
		"",
	].join("\n");
}

const ownHosts = (process.env.PQ_TLS_HOSTS ?? DEFAULT_HOSTS.join(","))
	.split(",")
	.map((host) => host.trim())
	.filter(Boolean);
const own = await Promise.all(ownHosts.map(checkHost));
const providers = process.argv.includes("--skip-providers")
	? []
	: await Promise.all(providerHosts().map(checkHost));

const report = [
	table("Our hosts (required)", own),
	...(providers.length > 0
		? [table("Provider hosts (reported)", providers)]
		: []),
].join("\n");
process.stdout.write(`${report}\n`);
if (process.env.GITHUB_STEP_SUMMARY) {
	appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
}

// An unreachable host says nothing about its key exchange, so it warns
// instead of failing the check.
const unreachable = own.filter((result) => result.status === "unreachable");
if (unreachable.length > 0) {
	const message = `Could not reach: ${unreachable.map((result) => result.host).join(", ")}`;
	process.stderr.write(
		process.env.GITHUB_ACTIONS ? `::warning::${message}\n` : `${message}\n`,
	);
}

const failed = own.filter((result) => result.status === "classical");
if (failed.length > 0) {
	process.stderr.write(
		`Not negotiating a post-quantum hybrid key exchange: ${failed.map((result) => result.host).join(", ")}\n`,
	);
	process.exitCode = 1;
}
