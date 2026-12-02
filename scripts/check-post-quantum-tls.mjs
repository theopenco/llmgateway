#!/usr/bin/env node
// Checks that hosts negotiate a post-quantum hybrid TLS key exchange.
//
// Our own hosts must: the check exits 1 when one of them stops offering a
// hybrid ML-KEM group. Provider hosts are reported only, since their TLS
// configuration is theirs to change.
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
		const hybrid = await handshake(host, {
			ecdhCurve: POST_QUANTUM_GROUPS,
			minVersion: "TLSv1.3",
		});
		if (hybrid.ok) {
			return { host, postQuantum: true, detail: hybrid.group };
		}
		// A refused hybrid-only handshake looks like a network error, so a
		// default handshake tells an unsupported host from an unreachable one.
		classical = await handshake(host, {});
		if (classical.ok) {
			return {
				host,
				postQuantum: false,
				detail: `${classical.group} (${classical.protocol})`,
			};
		}
	}
	return {
		host,
		postQuantum: false,
		unreachable: true,
		detail: `unreachable: ${classical.error}`,
	};
}

function providerHosts() {
	const source = readFileSync(
		fileURLToPath(
			new URL(
				"../packages/actions/src/get-provider-endpoint.ts",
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

function table(title, results) {
	return [
		`### ${title}`,
		"",
		"| Host | Post-quantum | Key exchange |",
		"| --- | --- | --- |",
		...results.map(
			(result) =>
				`| ${result.host} | ${result.postQuantum ? "yes" : "no"} | ${result.detail} |`,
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
	...(providers.length > 0 ? [table("Provider hosts (reported)", providers)] : []),
].join("\n");
process.stdout.write(`${report}\n`);
if (process.env.GITHUB_STEP_SUMMARY) {
	appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
}

const failed = own.filter((result) => !result.postQuantum);
if (failed.length > 0) {
	process.stderr.write(
		`Not negotiating a post-quantum hybrid key exchange: ${failed.map((result) => result.host).join(", ")}\n`,
	);
	process.exitCode = 1;
}
