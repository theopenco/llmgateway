/**
 * Shakes hands with every provider host in `catalogue.json` the way Blood does (TLS 1.3, X25519 or P-256) and
 * names those that refuse but take Node.js. They belong into `OLD_TLS` of `export-catalogue.mjs`. Sends no
 * request.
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
				minVersion: "TLSv1.3",
				ecdhCurve: "X25519:P-256",
			});
			if (outcome === "TLSv1.3") {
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
