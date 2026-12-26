/**
 * Holds the TLS client of the gateway against servers of OpenSSL in every configuration a provider may have, and
 * against broken ones. With `--record <file>` it also writes down some of the conversations, for tls_client_tests.
 *
 * Usage: dev/tls/build.sh /tmp/probe && node dev/tls/check.mjs /tmp/probe [--record <file>] [--only <part of a name>]
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [probe, ...rest] = process.argv.slice(2);
const option = (name) =>
	rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
const only = option("--only") ?? "";
const record = option("--record");
const PORT = Number(process.env.PORT ?? 36_900);

const folder = mkdtempSync(join(tmpdir(), "tls-check-"));
const openssl = (...args) =>
	execFileSync("openssl", args, {
		cwd: folder,
		stdio: ["ignore", "pipe", "pipe"],
	});

const EC = (curve) => [
	"-newkey",
	"ec",
	"-pkeyopt",
	`ec_paramgen_curve:${curve}`,
];
const authority = (name) =>
	openssl(
		"req",
		"-x509",
		...EC("prime256v1"),
		"-nodes",
		"-days",
		"3650",
		"-keyout",
		`${name}.key`,
		"-out",
		`${name}.pem`,
		"-subj",
		`/CN=${name}`,
		"-addext",
		"keyUsage=critical,keyCertSign,cRLSign",
	);
const leaf = (
	name,
	key,
	{
		by = "ca",
		names = "DNS:wire.test,DNS:*.wire.test,IP:127.0.0.1",
		ca = "FALSE",
		usage = "digitalSignature",
		life = ["-days", "3650"],
	} = {},
) => {
	writeFileSync(
		join(folder, `${name}.ext`),
		`subjectAltName=${names}\nbasicConstraints=critical,CA:${ca}\nkeyUsage=critical,${usage}\n${ca === "FALSE" ? "extendedKeyUsage=serverAuth\n" : ""}`,
	);
	openssl(
		"req",
		...key,
		"-nodes",
		"-keyout",
		`${name}.key`,
		"-out",
		`${name}.csr`,
		"-subj",
		`/CN=${name}`,
	);
	openssl(
		"x509",
		"-req",
		"-in",
		`${name}.csr`,
		"-CA",
		`${by}.pem`,
		"-CAkey",
		`${by}.key`,
		"-CAcreateserial",
		...life,
		"-extfile",
		`${name}.ext`,
		"-out",
		`${name}.pem`,
	);
};
authority("ca");
authority("stranger");
leaf("p256", EC("prime256v1"));
leaf("p384", EC("secp384r1"));
leaf("rsa", ["-newkey", "rsa:2048"]);
leaf("rsa4096", ["-newkey", "rsa:4096"]);
leaf("pss", ["-newkey", "rsa-pss", "-pkeyopt", "rsa_keygen_bits:2048"]);
leaf("ed", ["-newkey", "ed25519"]);
leaf("other", EC("prime256v1"), { names: "DNS:elsewhere.test" });
leaf("old", EC("prime256v1"), {
	life: ["-not_before", "20200101000000Z", "-not_after", "20200201000000Z"],
});
leaf("early", EC("prime256v1"), {
	life: ["-not_before", "20400101000000Z", "-not_after", "20410101000000Z"],
});
leaf("between", EC("prime256v1"), { ca: "TRUE", usage: "keyCertSign" });
leaf("below", ["-newkey", "rsa:2048"], { by: "between" });
openssl(
	"req",
	"-x509",
	...EC("prime256v1"),
	"-nodes",
	"-days",
	"30",
	"-keyout",
	"self.key",
	"-out",
	"self.pem",
	"-subj",
	"/CN=self",
	"-addext",
	"subjectAltName=DNS:wire.test",
);
const big = randomBytes(3_000_001);
writeFileSync(join(folder, "big"), big);
writeFileSync(join(folder, "small"), "hello from the other side\n");

const NOW = Math.floor(Date.now() / 1000);

/** Runs the probe: how it ended, and what it read. */
const run = async (
	port,
	{
		name = "wire.test",
		authorities = "ca",
		hybrids = false,
		request = "GET /small HTTP/1.0\r\n\r\n",
		seed = randomBytes(32).toString("hex"),
		recording = false,
		patience = 20_000,
	} = {},
) => {
	const child = spawn(
		probe,
		[
			"127.0.0.1",
			String(port),
			name,
			join(folder, `${authorities}.pem`),
			seed,
			hybrids ? "hybrids" : "any",
			String(NOW),
			...(recording ? ["record"] : []),
		],
		{ stdio: ["pipe", "pipe", "pipe"] },
	);
	child.stdin.on("error", () => {});
	child.stdin.end(request);
	const out = [];
	let err = "";
	child.stdout.on("data", (chunk) => out.push(chunk));
	child.stderr.on("data", (chunk) => (err += chunk));
	const timer = setTimeout(() => child.kill("SIGKILL"), patience);
	const code = await new Promise((done) =>
		child.on("close", (status, signal) => done(status ?? signal)),
	);
	clearTimeout(timer);
	let said;
	try {
		said = JSON.parse(err.trim().split("\n").at(-1));
	} catch {
		said = { open: false, end: `crashed: ${err.slice(0, 200)}` };
	}
	return { ...said, code, seed, body: Buffer.concat(out) };
};

let port = PORT;
/** Starts a server of OpenSSL and waits until it listens. */
const serve = async (args, { cert = "p256", chain, input } = {}) => {
	const at = port++;
	const child = spawn(
		"openssl",
		[
			"s_server",
			"-accept",
			`127.0.0.1:${at}`,
			"-cert",
			`${cert}.pem`,
			"-key",
			`${cert}.key`,
			...(chain ? ["-cert_chain", `${chain}.pem`] : []),
			...(input ? [] : ["-WWW"]),
			...args,
		],
		{ cwd: folder, stdio: ["pipe", "pipe", "pipe"] },
	);
	let log = "";
	child.stderr.on("data", (chunk) => (log += chunk));
	await new Promise((done) => {
		child.stdout.on("data", (chunk) => {
			log += chunk;
			if (log.includes("ACCEPT")) {
				done();
			}
		});
		child.on("exit", done);
	});
	return { port: at, child, stop: () => child.kill("SIGKILL"), log: () => log };
};

let good = 0;
const bad = [];
const recordings = [];
const check = (name, isFine, said) => {
	if (isFine) {
		good++;
	} else {
		bad.push(name);
		process.stdout.write(
			`FAILS ${name}: ${JSON.stringify({ ...said, heard: undefined, body: said.body?.length })}\n`,
		);
	}
};

const V3 = ["-tls1_3"];
const V2 = ["-tls1_2"];
const suite = (name) => ["-ciphersuites", name];
const cipher = (name) => ["-cipher", name];
const groups = (name) => ["-groups", name];

/** Name, arguments of the server, what else. `end` is how it has to end if not well. */
const servers = [
	["1.3 defaults", []],
	["1.3 aes128", [...V3, ...suite("TLS_AES_128_GCM_SHA256")], { keep: true }],
	["1.3 aes256", [...V3, ...suite("TLS_AES_256_GCM_SHA384")], { keep: true }],
	[
		"1.3 chacha",
		[...V3, ...suite("TLS_CHACHA20_POLY1305_SHA256")],
		{ keep: true },
	],
	["1.3 hybrid", [...V3, ...groups("X25519MLKEM768")]],
	["1.3 x25519", [...V3, ...groups("X25519")]],
	["1.3 p256 after a retry", [...V3, ...groups("P-256")], { keep: true }],
	[
		"1.3 p384 after a retry",
		[...V3, ...groups("P-384"), ...suite("TLS_AES_256_GCM_SHA384")],
	],
	["1.3 with a cookie", [...V3, "-stateless"]],
	["1.3 cert p384", V3, { cert: "p384" }],
	["1.3 cert rsa", V3, { cert: "rsa" }],
	["1.3 cert rsa 4096", V3, { cert: "rsa4096" }],
	["1.3 cert rsa pss", V3, { cert: "pss" }],
	["1.3 cert ed25519", V3, { cert: "ed" }],
	["1.3 chain of three", V3, { cert: "below", chain: "between" }],
	["1.3 wants a certificate", [...V3, "-verify", "1"], { keep: true }],
	[
		"1.3 insists on a certificate",
		[...V3, "-Verify", "1"],
		{ end: "told 116", opens: true },
	],
	["1.3 no tickets", [...V3, "-num_tickets", "0"]],
	["1.3 ten tickets", [...V3, "-num_tickets", "10"]],
	["1.3 no change of cipher", [...V3, "-no_middlebox"]],
	["1.3 small records", [...V3, "-max_send_frag", "512"], { file: "big" }],
	["1.3 padded records", [...V3, "-record_padding", "1000"]],
	["1.3 large file", V3, { file: "big" }],
	[
		"1.3 large file chacha",
		[...V3, ...suite("TLS_CHACHA20_POLY1305_SHA256")],
		{ file: "big" },
	],
	["1.3 by address", V3, { name: "127.0.0.1" }],
	["1.3 by wildcard", V3, { name: "a.wire.test" }],
	["1.3 only p521", [...V3, ...groups("P-521")], { end: "told 40" }],
	["hybrids only: x25519", V3, { hybrids: true, keep: true }],
	[
		"hybrids only: p256",
		[...V3, ...groups("SecP256r1MLKEM768")],
		{ hybrids: true, keep: true },
	],
	[
		"hybrids only: p384",
		[...V3, ...groups("SecP384r1MLKEM1024")],
		{ hybrids: true },
	],
	[
		"hybrids only: server without",
		[...V3, ...groups("X25519:P-256")],
		{ hybrids: true, end: "told 40" },
	],
	["hybrids only: 1.2", V2, { hybrids: true, end: "told 70" }],
	["1.2 defaults", V2],
	...["p256", "p384", "ed"].flatMap((cert) =>
		["AES128-GCM-SHA256", "AES256-GCM-SHA384", "CHACHA20-POLY1305"].map(
			(name) => [
				`1.2 ${cert} ${name}`,
				[...V2, ...cipher(`ECDHE-ECDSA-${name}`)],
				{ cert, keep: cert === "p256" },
			],
		),
	),
	...["rsa", "rsa4096"].flatMap((cert) =>
		["AES128-GCM-SHA256", "AES256-GCM-SHA384", "CHACHA20-POLY1305"].map(
			(name) => [
				`1.2 ${cert} ${name}`,
				[...V2, ...cipher(`ECDHE-RSA-${name}`)],
				{ cert, keep: cert === "rsa" },
			],
		),
	),
	...[
		"RSA+SHA256",
		"RSA+SHA384",
		"RSA+SHA512",
		"rsa_pss_rsae_sha256",
		"rsa_pss_rsae_sha384",
		"rsa_pss_rsae_sha512",
	].map((name) => [
		`1.2 signed ${name}`,
		[...V2, "-sigalgs", name],
		{ cert: "rsa" },
	]),
	[
		"1.2 signed with a hash of another size",
		[...V2, "-sigalgs", "ECDSA+SHA384"],
	],
	["1.2 cert rsa pss", V2, { cert: "pss" }],
	...["X25519", "P-256", "P-384"].map((name) => [
		`1.2 ${name}`,
		[...V2, ...groups(name)],
	]),
	["1.2 only p521", [...V2, ...groups("P-521")], { end: "told 40" }],
	["1.2 without extended master secret", [...V2, "-no_ems"], { keep: true }],
	["1.2 chain of three", V2, { cert: "below", chain: "between" }],
	["1.2 wants a certificate", [...V2, "-verify", "1"], { keep: true }],
	["1.2 insists on a certificate", [...V2, "-Verify", "1"], { end: "told 40" }],
	["1.2 small records", [...V2, "-max_send_frag", "512"], { file: "big" }],
	["1.2 large file", V2, { file: "big" }],
	[
		"1.2 large file rsa chacha",
		[...V2, ...cipher("ECDHE-RSA-CHACHA20-POLY1305")],
		{ cert: "rsa", file: "big" },
	],
	[
		"1.2 without forward secrecy",
		[...V2, ...cipher("AES128-GCM-SHA256")],
		{ cert: "rsa", end: "told 40" },
	],
	[
		"1.2 with cbc",
		[...V2, ...cipher("ECDHE-RSA-AES128-SHA256")],
		{ cert: "rsa", end: "told 40" },
	],
	["1.1", ["-tls1_1", ...cipher("DEFAULT@SECLEVEL=0")], { end: "told 70" }],
	...[V2, V3].flatMap((version) => [
		[
			`${version} other name`,
			version,
			{ cert: "other", end: "distrusted CertError.NameMismatch" },
		],
		[
			`${version} expired`,
			version,
			{ cert: "old", end: "distrusted CertError.Expired" },
		],
		[
			`${version} not yet valid`,
			version,
			{ cert: "early", end: "distrusted CertError.NotYetValid" },
		],
		[
			`${version} self-signed`,
			version,
			{ cert: "self", end: "distrusted CertError.CaAsLeaf" },
		],
		[
			`${version} strange authority`,
			version,
			{ authorities: "stranger", end: "distrusted CertError.UnknownIssuer" },
		],
		[
			`${version} link missing`,
			version,
			{ cert: "below", end: "distrusted CertError.UnknownIssuer" },
		],
	]),
];

for (const [
	name,
	args,
	{
		end,
		opens = false,
		keep = false,
		file = "small",
		cert,
		chain,
		...how
	} = {},
] of servers) {
	if (!name.includes(only)) {
		continue;
	}
	const server = await serve(args, { cert, chain });
	const recording = Boolean(record && keep);
	const seed = createHash("sha256").update(name).digest("hex");
	const said = await run(server.port, {
		...how,
		request: `GET /${file} HTTP/1.0\r\n\r\n`,
		seed,
		recording,
	});
	server.stop();
	const sent = readFileSync(join(folder, file));
	const isFine =
		end === undefined
			? said.open &&
				said.end === "ended" &&
				said.body.subarray(-sent.length).equals(sent)
			: said.open === opens && said.end === end;
	check(
		name,
		isFine && said.code === 0,
		end === undefined ? { ...said, log: server.log().slice(-300) } : said,
	);
	if (recording) {
		recordings.push({
			name,
			server: how.name ?? "wire.test",
			hybrids: Boolean(how.hybrids),
			seed,
			now: NOW,
			heard: said.heard,
			body: said.body.toString("latin1"),
		});
	}
}

// Servers that do things in the middle: new keys, a new handshake.
for (const [name, args, commands] of [
	[
		"1.3 new keys",
		V3,
		["k\n", "one\n", "K\n", "two\n", "K\n", "K\n", "three\n", "Q\n"],
	],
	[
		"1.2 asks for a new handshake",
		V2,
		["one\n", "r\n", "two\n", "three\n", "Q\n"],
	],
]) {
	if (!name.includes(only)) {
		continue;
	}
	const server = await serve(args, { input: true });
	const reading = run(server.port, { request: "question\n" });
	for (let i = 0; i < 100 && !server.log().includes("question"); i++) {
		await sleep(50);
	}
	for (const command of commands) {
		server.child.stdin.write(command);
		await sleep(150);
	}
	const said = await reading;
	server.stop();
	check(
		name,
		said.open &&
			said.body.toString().replace(/[^a-z\n]/g, "") === "one\ntwo\nthree\n",
		{ ...said, text: said.body.toString() },
	);
}

// What is on the other side is no TLS server, or says nothing.
for (const [name, answer, end] of [
	[
		"speaks HTTP",
		(socket) => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"),
		"foreign",
	],
	["hangs up", (socket) => socket.end(), "cut"],
	[
		"sends a huge record",
		(socket) => socket.end(Buffer.from([22, 3, 3, 255, 255, 1])),
		"broken 22",
	],
	[
		"sends empty records",
		(socket) =>
			socket.end(
				Buffer.concat(
					Array.from({ length: 99 }, () => Buffer.from([22, 3, 3, 0, 0])),
				),
			),
		"broken 10",
	],
	[
		"only warns",
		(socket) =>
			socket.end(
				Buffer.concat(
					Array.from({ length: 99 }, () =>
						Buffer.from([21, 3, 3, 0, 2, 1, 112]),
					),
				),
			),
		"broken 10",
	],
	[
		"changes ciphers at once",
		(socket) =>
			socket.end(
				Buffer.concat(
					Array.from({ length: 99 }, () => Buffer.from([20, 3, 3, 0, 1, 1])),
				),
			),
		"broken 10",
	],
]) {
	if (!name.includes(only)) {
		continue;
	}
	const at = port++;
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.once("data", () => answer(socket));
	});
	await new Promise((done) => server.listen(at, "127.0.0.1", done));
	const said = await run(at);
	server.close();
	check(name, !said.open && said.end === end && said.code === 0, said);
}

// One bit changed on the way, or all of it cut off somewhere.
for (const [name, args, cert] of [
	["1.3 changed on the way", V3, "p256"],
	["1.2 changed on the way", V2, "rsa"],
]) {
	if (!name.includes(only)) {
		continue;
	}
	const server = await serve(args, { cert });
	const seed = createHash("sha256").update(name).digest("hex");
	const whole = await run(server.port, { seed, recording: true });
	const size = whole.heard.length / 2;
	let slipped = 0;
	const crashed = [];
	for (let at = 0; at < size; at += Math.ceil(size / 120)) {
		for (const cuts of [false, true]) {
			const proxy = net.createServer((client) => {
				const up = net.connect(server.port, "127.0.0.1");
				let seen = 0;
				client.on("error", () => up.destroy());
				up.on("error", () => client.destroy());
				client.pipe(up);
				up.on("data", (chunk) => {
					if (seen <= at && at < seen + chunk.length) {
						if (cuts) {
							client.end(chunk.subarray(0, at - seen));
							up.destroy();
							return;
						}
						chunk[at - seen] ^= 0x10;
					}
					seen += chunk.length;
					client.write(chunk);
				});
				up.on("end", () => client.end());
			});
			await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
			const said = await run(proxy.address().port, { patience: 3_000 });
			proxy.close();
			// A changed length can make both sides wait for the other, which the time to connect ends.
			if (said.code !== 0 && said.code !== "SIGKILL") {
				crashed.push(`${at} ${cuts} ${said.code} ${said.end}`);
			}
			// A cut before the goodbye leaves a body the framing of HTTP finds short.
			// The version in the head of a record in the clear means nothing.
			if (
				!cuts &&
				said.open &&
				said.end === "ended" &&
				!(
					said.body.equals(whole.body) &&
					at < whole.heard.length / 2 &&
					whole.heard.slice(2 * at - 2, 2 * at + 2) === "0303"
				)
			) {
				slipped++;
			}
			if (cuts && said.end !== "cut") {
				slipped++;
			}
		}
	}
	server.stop();
	check(name, slipped === 0 && crashed.length === 0, {
		size,
		slipped,
		crashed,
	});
}

if (record) {
	writeFileSync(
		resolve(record),
		`${JSON.stringify({ authority: readFileSync(join(folder, "ca.pem"), "utf8"), cases: recordings })}\n`,
	);
}
rmSync(folder, { recursive: true });
process.stdout.write(`${good} fine, ${bad.length} not\n`);
process.exit(bad.length === 0 ? 0 : 1);
