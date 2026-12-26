/** Test fixture: fake name lookups in front of one local TLS server. */
import { execFileSync } from "node:child_process";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

import type { LookupAddress } from "node:dns";
import type {
	IncomingMessage,
	RequestListener,
	ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

export const PUBLIC_HOST = "public-host.example";
/** Answers every path below it with a redirect to an internal name. */
const REDIRECT_ORIGIN = `https://${PUBLIC_HOST}/redirect`;
export const INTERNAL_ADDRESS = "10.20.30.40";
const PUBLIC: LookupAddress = { address: "8.8.8.8", family: 4 };
const INTERNAL: LookupAddress = { address: INTERNAL_ADDRESS, family: 4 };

/** Has a record only through a search ending, not as an absolute name. */
export const SEARCHED_HOST = "searched-service.example";

type Answer = LookupAddress[] | string;

/** Answers of a name, one per lookup; the last one repeats. */
const NAMES: Record<string, Answer[]> = {
	[PUBLIC_HOST]: [[PUBLIC]],
	"internal-service.example": [[INTERNAL]],
	"mixed-service.example": [[PUBLIC, INTERNAL]],
	"mapped-service.example": [
		[{ address: `::ffff:${INTERNAL_ADDRESS}`, family: 6 }],
	],
	"metadata-alias.example": [[{ address: "169.254.169.254", family: 4 }]],
	"changing-service.example": [[PUBLIC], [INTERNAL]],
	"failing-lookup.example": ["EAI_AGAIN"],
	"slow-lookup.example": ["ETIMEDOUT"],
	"recovering-lookup.example": ["EAI_AGAIN", [PUBLIC]],
	[SEARCHED_HOST]: [[INTERNAL]],
};

/**
 * What tells a caller to refuse a URL: its text, one lookup of its name, or
 * only a request to it. `rebind` passes one check and fails the next.
 */
export type RefusalStage = "text" | "lookup" | "request" | "rebind";

export interface RefusedUrlCase {
	name: string;
	stage: RefusalStage;
	url: string;
}

/** URLs that must all get the same answer. `path` is appended to each. */
export function refusedUrlCases(path = "/file"): RefusedUrlCase[] {
	const at =
		(stage: RefusalStage) =>
		(name: string, origin: string): RefusedUrlCase => ({
			name,
			stage,
			url: origin + path,
		});
	const lookup = at("lookup");
	const text = at("text");
	const request = at("request");
	return [
		lookup(
			"a name with an internal address",
			"https://internal-service.example",
		),
		lookup("a name without a record", "https://missing-service.example"),
		lookup("a public name without a record", "https://missing.example.com"),
		lookup("a public and an internal address", "https://mixed-service.example"),
		lookup("a name with a search ending", `https://${SEARCHED_HOST}`),
		lookup("a mapped internal address", "https://mapped-service.example"),
		lookup(
			"a metadata address behind a name",
			"https://metadata-alias.example",
		),
		text("a metadata address", "https://169.254.169.254"),
		text("a plain IPv4 address", `https://${INTERNAL_ADDRESS}`),
		text("a plain IPv6 address", "https://[fd00::1234]"),
		text("an IPv4 address inside IPv6", `https://[::ffff:${INTERNAL_ADDRESS}]`),
		text("localhost", "https://localhost"),
		text("localhost with a dot at the end", "https://localhost."),
		text("http", `http://${PUBLIC_HOST}`),
		text("another protocol", `ftp://${PUBLIC_HOST}`),
		lookup("a lookup that fails", "https://failing-lookup.example"),
		lookup("a lookup that times out", "https://slow-lookup.example"),
		request("a login in the URL", `https://login:word@${PUBLIC_HOST}`),
		request("a redirect to an internal address", REDIRECT_ORIGIN),
		at("rebind")(
			"a name that changes after the check",
			"https://changing-service.example",
		),
	];
}

/** Details for our own log, not for an answer. */
const LOOKUP_DETAILS = [
	INTERNAL_ADDRESS,
	"169.254.169.254",
	"internal-service",
	"EACCES",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ETIMEDOUT",
	"getaddrinfo",
	"resolve",
	"unexpected redirect",
] as const;

export interface RefusedUrlAnswer extends RefusedUrlCase {
	answer: unknown;
	/** Lookup details in the answer that the caller did not send. */
	details: string[];
	/** Hosts a socket was opened to. */
	connections: string[];
}

/** Send every case of the given stages to one caller. */
export async function answerRefusedUrls(
	network: FakeNetwork,
	stages: RefusalStage[],
	path: string,
	send: (testCase: RefusedUrlCase) => Promise<unknown>,
): Promise<RefusedUrlAnswer[]> {
	const answers: RefusedUrlAnswer[] = [];
	for (const testCase of refusedUrlCases(path)) {
		if (!stages.includes(testCase.stage)) {
			continue;
		}
		network.reset();
		const answer = await send(testCase);
		const text = JSON.stringify(answer ?? null)
			.split(testCase.url)
			.join("<sent>");
		answers.push({
			...testCase,
			answer,
			details: LOOKUP_DETAILS.filter((detail) => text.includes(detail)),
			connections: [...network.connections],
		});
	}
	return answers;
}

/** The answers that differ from the first one, or hold a detail. */
export function findDifferences(answers: RefusedUrlAnswer[]): unknown[] {
	const first = JSON.stringify(answers[0]?.answer);
	return answers.filter(
		({ answer, details }) =>
			details.length > 0 || JSON.stringify(answer) !== first,
	);
}

export interface FakeNetwork {
	/** Hosts a socket was opened to, in order. */
	connections: string[];
	/** Names that were looked up, as asked. */
	lookups: string[];
	/** Start the answers of every name from the first one again. */
	reset: () => void;
	close: () => Promise<void>;
}

/**
 * Names under `.example` and `.example.com` answer from `NAMES`, or have no
 * record. A socket to any of them reaches one TLS server on this machine, after
 * the lookup of the caller has run.
 */
export async function startFakeNetwork(
	respond: RequestListener,
): Promise<FakeNetwork> {
	const directory = mkdtempSync(join(tmpdir(), "fake-network-"));
	const keyPath = join(directory, "key.pem");
	const certPath = join(directory, "cert.pem");
	execFileSync(
		"openssl",
		[
			...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
			...["-keyout", keyPath, "-out", certPath, "-subj", `/CN=${PUBLIC_HOST}`],
			"-addext",
			`subjectAltName=${Object.keys(NAMES)
				.map((name) => `DNS:${name}`)
				.join(",")},IP:${INTERNAL_ADDRESS},IP:127.0.0.1`,
		],
		{ stdio: "ignore" },
	);
	const cert = readFileSync(certPath);
	const server = createServer(
		{ key: readFileSync(keyPath), cert },
		(request: IncomingMessage, response: ServerResponse) => {
			// Every request connects, and looks its name up, anew.
			response.shouldKeepAlive = false;
			if (request.url?.startsWith("/redirect")) {
				response.writeHead(302, {
					location: "https://internal-service.example/file",
				});
				response.end();
				return;
			}
			respond(request, response);
		},
	);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const { port } = server.address() as AddressInfo;

	const connections: string[] = [];
	const lookups: string[] = [];
	const counts = new Map<string, number>();
	const isFake = (host: string) => /\.example(\.com)?\.?$/.test(host);
	const answer = (asked: string): LookupAddress[] => {
		const host = asked.replace(/\.$/, "");
		const isMissing = host === SEARCHED_HOST && asked !== host;
		const answers = (isMissing ? undefined : NAMES[host]) ?? ["ENOTFOUND"];
		const count = counts.get(host) ?? 0;
		counts.set(host, count + 1);
		const found = answers[Math.min(count, answers.length - 1)];
		if (typeof found === "string") {
			throw Object.assign(new Error(`getaddrinfo ${found} ${host}`), {
				code: found,
				syscall: "getaddrinfo",
				hostname: host,
			});
		}
		return found;
	};

	const original = {
		lookup: dns.lookup,
		lookupPromise: dnsPromises.lookup,
		connect: tls.connect,
	};
	Reflect.set(dnsPromises, "lookup", async (...args: unknown[]) => {
		const host = String(args[0]);
		lookups.push(host);
		return isFake(host)
			? answer(host)
			: await Reflect.apply(original.lookupPromise, dnsPromises, args);
	});
	Reflect.set(dns, "lookup", (...args: unknown[]) => {
		const host = String(args[0]);
		lookups.push(host);
		if (!isFake(host)) {
			return Reflect.apply(original.lookup, dns, args);
		}
		const callback = args[args.length - 1] as (...result: unknown[]) => void;
		const options = args[1] as { all?: boolean };
		queueMicrotask(() => {
			let found: LookupAddress[];
			try {
				found = answer(host);
			} catch (error) {
				callback(error, []);
				return;
			}
			if (options.all) {
				callback(null, found);
			} else {
				callback(null, found[0].address, found[0].family);
			}
		});
	});
	Reflect.set(tls, "connect", (...args: unknown[]) => {
		const options = args[0] as tls.ConnectionOptions;
		const host = String(options.host);
		// Every plain address but the ones this machine really uses.
		const isLiteral = isIP(host) !== 0 && !/^(127\.|::1$)/.test(host);
		if (!isFake(host) && !isLiteral) {
			return Reflect.apply(original.connect, tls, args);
		}
		if (isLiteral) {
			connections.push(host);
		}
		const lookup = options.lookup ?? dns.lookup;
		return original.connect(
			{
				...options,
				ca: cert,
				port,
				...(isLiteral && { host: "127.0.0.1" }),
				lookup: (hostname, lookupOptions, done) => {
					lookup(hostname, lookupOptions, (error, address, family) => {
						if (error) {
							done(error, address, family);
							return;
						}
						connections.push(host);
						if (lookupOptions.all) {
							done(null, [{ address: "127.0.0.1", family: 4 }]);
						} else {
							done(null, "127.0.0.1", 4);
						}
					});
				},
			},
			args[1] as () => void,
		);
	});
	syncBuiltinESMExports();

	return {
		connections,
		lookups,
		reset() {
			counts.clear();
			lookups.length = 0;
			connections.length = 0;
		},
		async close() {
			Reflect.set(dns, "lookup", original.lookup);
			Reflect.set(dnsPromises, "lookup", original.lookupPromise);
			Reflect.set(tls, "connect", original.connect);
			syncBuiltinESMExports();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(directory, { recursive: true, force: true });
		},
	};
}
