/**
 * Shows certificates of every kind to Node.js and to the TLS client of the gateway. Fails when the gateway trusts one that
 * Node.js refuses; those it refuses alone are listed as `stricter`.
 *
 * Usage: dev/tls/build.sh /tmp/probe && node dev/tls/certificates.mjs /tmp/probe [<part of a name>]
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

const [probe, only = ""] = process.argv.slice(2);
const PORT = Number(process.env.PORT ?? 37_100);
const folder = mkdtempSync(join(tmpdir(), "certificates-"));
const openssl = (...args) =>
	execFileSync("openssl", args, {
		cwd: folder,
		stdio: ["ignore", "pipe", "pipe"],
	});
const EC = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"];

const PAST = [
	"-not_before",
	"20200101000000Z",
	"-not_after",
	"20210101000000Z",
];
const FUTURE = [
	"-not_before",
	"20400101000000Z",
	"-not_after",
	"20410101000000Z",
];
const PLAIN = [
	"basicConstraints=critical,CA:FALSE",
	"keyUsage=critical,digitalSignature",
	"extendedKeyUsage=serverAuth",
];
const AUTHORITY = [
	"basicConstraints=critical,CA:TRUE",
	"keyUsage=critical,keyCertSign",
];
const names = (list) => `subjectAltName=${list}`;
const WIRE = names("DNS:wire.test");

let serial = 1000;
const sign = (
	name,
	extensions,
	by,
	{
		key = EC,
		subject = `/CN=${name}`,
		life = ["-days", "300"],
		more = [],
	} = {},
) => {
	writeFileSync(join(folder, `${name}.ext`), `${extensions.join("\n")}\n`);
	openssl(
		"req",
		...key,
		"-nodes",
		"-keyout",
		`${name}.key`,
		"-out",
		`${name}.csr`,
		"-subj",
		subject,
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
		"-set_serial",
		String(serial++),
		...life,
		"-extfile",
		`${name}.ext`,
		"-out",
		`${name}.pem`,
		...more,
	);
};
openssl(
	"req",
	"-x509",
	...EC,
	"-nodes",
	"-days",
	"3650",
	"-keyout",
	"ca.key",
	"-out",
	"ca.pem",
	"-subj",
	"/CN=ca",
	"-addext",
	"keyUsage=critical,keyCertSign,cRLSign",
);

/** What is wrong with it, its extensions, and what else: the name that is asked for, the links above it, options for signing. */
const kinds = [
	["plain", [...PLAIN, WIRE]],
	...[
		["DNS:*.wire.test", "a.wire.test"],
		["DNS:*.wire.test", "wire.test"],
		["DNS:*.wire.test", "a.b.wire.test"],
		["DNS:a*.wire.test", "ab.wire.test"],
		["DNS:*.test", "wire.test"],
		["DNS:*", "wire"],
		["DNS:a.*.test", "a.wire.test"],
		["DNS:WIRE.test", "wire.TEST"],
		["DNS:wire.test.", "wire.test"],
		["DNS:wire.test", "wire.test."],
		["DNS:*.wire.test", "xn--a.wire.test"],
		["DNS:other.test,DNS:wire.test", "wire.test"],
		["IP:127.0.0.1", "127.0.0.1"],
		["IP:127.0.0.2", "127.0.0.1"],
		["DNS:127.0.0.1", "127.0.0.1"],
		["IP:::1", "::1"],
		["IP:127.0.0.1", "wire.test"],
		["URI:https://wire.test", "wire.test"],
	].map(([list, name]) => [
		`${list} for ${name}`,
		[...PLAIN, names(list)],
		{ name },
	]),
	["only a common name", PLAIN, { subject: "/CN=wire.test" }],
	[
		"a common name beside another",
		[...PLAIN, names("DNS:a.test")],
		{ subject: "/CN=wire.test" },
	],
	[
		"for clients only",
		[PLAIN[0], PLAIN[1], "extendedKeyUsage=clientAuth", WIRE],
	],
	[
		"for anything",
		[PLAIN[0], PLAIN[1], "extendedKeyUsage=anyExtendedKeyUsage", WIRE],
	],
	["nothing but a name", [WIRE]],
	[
		"may not sign",
		[PLAIN[0], "keyUsage=critical,keyAgreement", PLAIN[2], WIRE],
	],
	["an authority itself", [...AUTHORITY, WIRE]],
	[
		"something critical nobody knows",
		[...PLAIN, WIRE, "1.2.3.4=critical,ASN1:UTF8String:x"],
	],
	["something nobody knows", [...PLAIN, WIRE, "1.2.3.4=ASN1:UTF8String:x"]],
	["expired", [...PLAIN, WIRE], { life: PAST }],
	["not yet valid", [...PLAIN, WIRE], { life: FUTURE }],
	["signed over SHA-1", [...PLAIN, WIRE], { more: ["-sha1"] }],
	["RSA with 1024 bits", [...PLAIN, WIRE], { key: ["-newkey", "rsa:1024"] }],
	["RSA with 2048 bits", [...PLAIN, WIRE], { key: ["-newkey", "rsa:2048"] }],
	["one link", [...PLAIN, WIRE], { links: [AUTHORITY] }],
	["two links", [...PLAIN, WIRE], { links: [AUTHORITY, AUTHORITY] }],
	[
		"a link that is not sent",
		[...PLAIN, WIRE],
		{ links: [AUTHORITY], hides: true },
	],
	["a link that is no authority", [...PLAIN, WIRE], { links: [PLAIN] }],
	[
		"a link that does not say so",
		[...PLAIN, WIRE],
		{ links: [[AUTHORITY[1]]] },
	],
	[
		"a link that may not sign",
		[...PLAIN, WIRE],
		{ links: [[AUTHORITY[0], "keyUsage=critical,digitalSignature"]] },
	],
	[
		"a link that has expired",
		[...PLAIN, WIRE],
		{ links: [AUTHORITY], linkLife: PAST },
	],
	[
		"a link that allows none below",
		[...PLAIN, WIRE],
		{
			links: [
				["basicConstraints=critical,CA:TRUE,pathlen:0", AUTHORITY[1]],
				AUTHORITY,
			],
		},
	],
	[
		"a link for clients",
		[...PLAIN, WIRE],
		{ links: [[...AUTHORITY, "extendedKeyUsage=clientAuth"]] },
	],
	[
		"a link for this name",
		[...PLAIN, WIRE],
		{
			links: [
				[...AUTHORITY, "nameConstraints=critical,permitted;DNS:wire.test"],
			],
		},
	],
	[
		"a link for other names",
		[...PLAIN, WIRE],
		{
			links: [
				[...AUTHORITY, "nameConstraints=critical,permitted;DNS:other.test"],
			],
		},
	],
	[
		"a link not for this name",
		[...PLAIN, WIRE],
		{ links: [[...AUTHORITY, "nameConstraints=excluded;DNS:test"]] },
	],
	[
		"a link for other addresses",
		[...PLAIN, names("IP:127.0.0.1")],
		{
			name: "127.0.0.1",
			links: [
				[
					...AUTHORITY,
					"nameConstraints=critical,permitted;IP:10.0.0.0/255.0.0.0",
				],
			],
		},
	],
	[
		"a link with something critical nobody knows",
		[...PLAIN, WIRE],
		{ links: [[...AUTHORITY, "1.2.3.4=critical,ASN1:UTF8String:x"]] },
	],
];

const byNode = (port, name) =>
	new Promise((done) => {
		const socket = tls.connect(
			{
				host: "127.0.0.1",
				port,
				servername: /^[\d.]+$|:/.test(name) ? "" : name,
				ca: readFileSync(join(folder, "ca.pem")),
				checkServerIdentity: (_host, shown) =>
					tls.checkServerIdentity(name, shown),
			},
			() => {
				done("open");
				socket.destroy();
			},
		);
		socket.on("error", (error) => done(error.code ?? error.message));
	});

const byBlood = (port, name) =>
	new Promise((done) => {
		const seed = randomBytes(32).toString("hex");
		const child = spawn(probe, [
			"127.0.0.1",
			String(port),
			name,
			join(folder, "ca.pem"),
			seed,
			"any",
			String(Math.floor(Date.now() / 1000)),
		]);
		let said = "";
		child.stdin.on("error", () => {});
		child.stdin.end("hello");
		child.stderr.on("data", (chunk) => (said += chunk));
		child.on("close", () => {
			try {
				const { open, end } = JSON.parse(said.trim().split("\n").at(-1));
				done(open ? "open" : end);
			} catch {
				done(`crashed: ${said.slice(0, 200)}`);
			}
		});
	});

let looser = 0;
for (const [
	i,
	[
		title,
		extensions,
		{ name = "wire.test", links = [], linkLife, hides = false, ...how } = {},
	],
] of kinds.entries()) {
	if (!title.includes(only)) {
		continue;
	}
	const above = links.map((_link, at) => `link-${i}-${at}`);
	for (const [at, link] of links.entries()) {
		sign(above[at], link, above[at - 1] ?? "ca", { life: linkLife });
	}
	sign(`leaf-${i}`, extensions, above.at(-1) ?? "ca", how);
	const read = (file) => readFileSync(join(folder, file), "utf8");
	const cert = [`leaf-${i}`, ...(hides ? [] : above.toReversed())]
		.map((file) => read(`${file}.pem`))
		.join("");
	const server = tls.createServer(
		{ key: read(`leaf-${i}.key`), cert, ciphers: "DEFAULT@SECLEVEL=0" },
		(socket) => {
			socket.on("error", () => {});
			socket.once("data", () => socket.end("hello"));
		},
	);
	await new Promise((done) => server.listen(PORT, "127.0.0.1", done));
	const [node, blood] = [await byNode(PORT, name), await byBlood(PORT, name)];
	await new Promise((done) => server.close(done));
	const isLooser =
		blood.startsWith("crashed") || (node !== "open" && blood === "open");
	looser += isLooser ? 1 : 0;
	const verdict = isLooser
		? "LOOSER"
		: (node === "open") === (blood === "open")
			? "same"
			: "stricter";
	process.stdout.write(`${verdict.padEnd(9)} ${title}: ${node} | ${blood}\n`);
}
rmSync(folder, { recursive: true });
process.exit(looser === 0 ? 0 : 1);
