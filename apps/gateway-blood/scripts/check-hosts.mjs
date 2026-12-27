/**
 * Shakes hands with every provider host in `catalogue.json` with what `tls_client.blood` offers and names those that
 * refuse, and what Node.js gets from them. Sends no request.
 *
 * Usage: node scripts/check-hosts.mjs [host ...]
 */
import { readFileSync } from "node:fs";
import tls from "node:tls";

const catalogue = readFileSync(
	new URL("../catalogue.json", import.meta.url),
	"utf8",
);
const named = [
	...catalogue.matchAll(/https:\/\/([a-z0-9.-]+\.[a-z]+)(?=[/"])/g),
];
const hosts = [
	...new Set([...named.map(([, host]) => host), ...process.argv.slice(2)]),
].toSorted();

const CIPHERS = [
	"TLS_AES_128_GCM_SHA256",
	"TLS_AES_256_GCM_SHA384",
	"TLS_CHACHA20_POLY1305_SHA256",
	...["ECDSA", "RSA"].flatMap((key) =>
		["AES128-GCM-SHA256", "AES256-GCM-SHA384", "CHACHA20-POLY1305"].map(
			(cipher) => `ECDHE-${key}-${cipher}`,
		),
	),
].join(":");

const shake = async (host, options) =>
	await new Promise((resolve) => {
		const socket = tls.connect({
			host,
			port: 443,
			servername: host,
			ALPNProtocols: ["http/1.1"],
			timeout: 8000,
			...options,
		});
		const done = (outcome) => {
			socket.destroy();
			resolve(outcome);
		};
		socket.on("secureConnect", () => done(socket.getProtocol()));
		socket.on("error", (error) => done(error.code ?? error.message));
		socket.on("timeout", () => done("timeout"));
	});

let fine = 0;
await Promise.all(
	Array.from({ length: 6 }, async () => {
		for (let host = hosts.shift(); host; host = hosts.shift()) {
			const outcome = await shake(host, {
				ciphers: CIPHERS,
				ecdhCurve: "X25519MLKEM768:X25519:P-256:P-384",
			});
			if (outcome.startsWith("TLSv1")) {
				fine++;
			} else {
				process.stdout.write(
					`${host}: ${outcome}, Node.js: ${await shake(host, {})}\n`,
				);
			}
		}
	}),
);
process.stdout.write(`${fine} hosts are fine\n`);
