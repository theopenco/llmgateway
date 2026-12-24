// Downloads of videos where the comparison of both gateways does not reach: over TLS, for clients that read
// slowly, during a stop, and from addresses a provider should not name. The database is that of the second shard
// of parity/.
// Usage: bash apps/gateway-blood/dev/check.sh downloads
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import {
	connectDatabase,
	orgId,
	seed,
	token,
	upsert,
} from "../../parity/lib/seed.mjs";
import { privateDatabase } from "../../parity/lib/stack.mjs";

const { WT, BLOOD_BIN, SCRATCH } = process.env;
const MB = 1_048_576;
const VIDEO = randomBytes(64 * MB);
const SUM = createHash("sha256").update(VIDEO).digest("hex");
const BLOCK = 262_144;
/** What a gateway may need on top for one download, however slowly it is read. */
const MOST_KB = 8_000;

const pki = `${SCRATCH}/pki`;
mkdirSync(pki, { recursive: true });
const certify = (name, subject, extensions, ...signer) =>
	execFileSync(
		"openssl",
		[
			..."req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30".split(
				" ",
			),
			...["-keyout", `${name}-priv.pem`, "-out", `${name}.pem`],
			...["-subj", `/CN=${subject}`],
			...extensions.flatMap((extension) => ["-addext", extension]),
			...signer,
		],
		{ cwd: pki, stdio: ["ignore", "ignore", "pipe"] },
	);
certify("ca", "gateway-blood test CA", ["keyUsage=critical,keyCertSign"]);
certify(
	"server",
	"localhost",
	[
		"subjectAltName=DNS:localhost,DNS:localtest.me",
		"basicConstraints=critical,CA:FALSE",
		"extendedKeyUsage=serverAuth",
	],
	...["-CA", "ca.pem", "-CAkey", "ca-priv.pem"],
);

/** How the provider answers next. */
let answer;
const head = (length) => ({
	"content-type": "video/mp4",
	...(length && { "content-length": length }),
});
const answers = {
	sized: (res) => {
		res.writeHead(200, head(VIDEO.length));
		res.end(VIDEO);
	},
	chunked: (res) => {
		res.writeHead(200, head());
		res.end(VIDEO);
	},
	cut: (res) => {
		res.writeHead(200, head(VIDEO.length));
		res.write(VIDEO.subarray(0, 3 * MB), () =>
			setTimeout(() => res.socket.destroy(), 100),
		);
	},
	/** Eight blocks in about three seconds. */
	paced: async (res) => {
		res.writeHead(200, head(8 * BLOCK));
		for (let i = 0; i < 8; i++) {
			res.write(VIDEO.subarray(i * BLOCK, (i + 1) * BLOCK));
			await sleep(400);
		}
		res.end();
	},
};
let asked = 0;
const provider = (req, res) => {
	asked++;
	answers[answer](res);
};
https
	.createServer(
		{
			key: readFileSync(`${pki}/server-priv.pem`),
			cert: readFileSync(`${pki}/server.pem`),
		},
		provider,
	)
	.listen(14270, "127.0.0.1");
http.createServer(provider).listen(14273, "127.0.0.1");

const { url, lock } = await privateDatabase(1);
const database = await connectDatabase(url);
await seed(database, 14273, { isPrivate: true });
const TENANT = "t04";
const owner = {
	organization_id: orgId(TENANT),
	project_id: `parity-project-${TENANT}`,
	api_key_id: `parity-key-${TENANT}`,
	request_id: "check-downloads",
	mode: "credits",
	used_mode: "credits",
	used_model: "sora-2",
};
let videos = 0;
/** A finished video, with a row of its own because gateways remember them for a moment. */
async function video(columns = {}) {
	const id = `check-video-${++videos}`;
	await database.query(
		upsert("log", {
			...owner,
			id,
			duration: 1,
			requested_model: "sora-2",
			used_provider: "openai",
			response_size: 0,
		}),
	);
	await database.query(
		upsert("video_job", {
			...owner,
			id,
			log_id: id,
			model: "sora-2",
			used_provider: "openai",
			provider_config_index: 0,
			upstream_id: "video_1",
			prompt: "A cat",
			status: "completed",
			...columns,
		}),
	);
	return id;
}
const downloadsOf = async (id) =>
	(
		await database.query(
			"select video_download_count as count from log where id = $1",
			[id],
		)
	).rows[0].count;

const children = [];
process.on("exit", () =>
	children.forEach(({ child }) => child.kill("SIGKILL")),
);
async function start(name, env) {
	const port = name === "ts" ? 14271 : 14272;
	const [command, args] =
		name === "ts"
			? ["node", [`${WT}/apps/gateway/dist/serve.js`]]
			: [BLOOD_BIN, []];
	const child = spawn(command, args, {
		cwd: SCRATCH,
		env: {
			...process.env,
			DATABASE_URL: url,
			LLM_OPENAI_BASE_URL: "https://localhost:14270",
			NODE_EXTRA_CA_CERTS: `${pki}/ca.pem`,
			GATEWAY_PORT: String(port),
			METRICS_PORT: "19271",
			GATEWAY_CATALOGUE: `${WT}/apps/gateway-blood/catalogue.json`,
			GATEWAY_DEBUG_PATH: "1",
			GATEWAY_FALLBACK_URL: "http://127.0.0.1:14271",
			...env,
		},
		stdio: "ignore",
	});
	const gateway = { child, port, name };
	gateway.over = new Promise((resolve) =>
		child.on("exit", (code, signal) => resolve(signal ?? code)),
	);
	children.push(gateway);
	for (let i = 0; i < 200; i++) {
		const isUp = await fetch(`http://127.0.0.1:${port}/livez`).then(
			(response) => response.ok,
			() => false,
		);
		if (isUp) {
			return gateway;
		}
		await sleep(100);
	}
	throw new Error(`${name} did not start`);
}

/** Downloads a video. A client with `pauseMs` rests that long after every piece. */
function download({ port }, id, pauseMs = 0) {
	return new Promise((resolve) => {
		const socket = net.connect(port, "127.0.0.1");
		const digest = createHash("sha256");
		let start = "";
		let length = 0;
		let last;
		socket.write(
			`GET /v1/videos/${id}/content HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token(TENANT)}\r\nConnection: close\r\n\r\n`,
		);
		socket.on("data", async (piece) => {
			let bytes = piece;
			if (!start) {
				const end = bytes.indexOf("\r\n\r\n");
				start = bytes.subarray(0, end).toString("latin1");
				bytes = bytes.subarray(end + 4);
			}
			digest.update(bytes);
			length += bytes.length;
			last = bytes;
			if (pauseMs) {
				socket.pause();
				await sleep(pauseMs);
				socket.resume();
			}
		});
		socket.on("error", () => {});
		socket.on("close", () =>
			resolve({
				status: Number(start.split(" ")[1]),
				path: /x-gateway-path: (\w+)/.exec(start)?.[1] ?? "typescript",
				length,
				// Chunks do not show in a sum, so those only have to be complete.
				whole: /transfer-encoding: chunked/i.test(start)
					? length > VIDEO.length &&
						last.toString("latin1").endsWith("0\r\n\r\n")
					: digest.digest("hex") === SUM,
			}),
		);
	});
}

let failed = 0;
function verdict(what, ok, detail) {
	failed += ok ? 0 : 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}: ${JSON.stringify(detail)}`);
}
const residentKB = ({ child }) =>
	Number(execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)]));

let ts = await start("ts");
let blood = await start("blood");
answer = "sized";
for (const gateway of [ts, blood, blood]) {
	const id = await video();
	const got = await download(gateway, id);
	const count = await downloadsOf(id);
	verdict(
		`${gateway.name}: 64 MB over TLS`,
		got.whole && count === 1 && got.path !== "deferred",
		{ ...got, count },
	);
}
for (const kind of ["sized", "chunked"]) {
	answer = kind;
	const before = residentKB(blood);
	const running = download(blood, await video(), 3);
	let most = 0;
	let over = false;
	void running.then(() => (over = true));
	while (!over) {
		most = Math.max(most, residentKB(blood));
		await sleep(50);
	}
	const got = await running;
	verdict(
		`blood: a slow client, ${kind}, needs little memory`,
		got.whole && got.path === "blood" && most - before < MOST_KB,
		{ ...got, before, most },
	);
}
answer = "cut";
for (const gateway of [ts, blood]) {
	const got = await download(gateway, await video());
	verdict(
		`${gateway.name}: a provider that breaks off shows`,
		got.status === 200 && !got.whole && got.length <= 3 * MB,
		got,
	);
}

answer = "sized";
{
	// The count waits for this lock, so the client is gone before it is done.
	const id = await video();
	const other = await connectDatabase(url);
	await other.query("begin");
	await other.query("select 1 from log where id = $1 for update", [id]);
	const socket = net.connect(blood.port, "127.0.0.1");
	socket.on("error", () => {});
	socket.write(
		`GET /v1/videos/${id}/content HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token(TENANT)}\r\n\r\n`,
	);
	await sleep(500);
	socket.resetAndDestroy();
	await sleep(200);
	await other.query("commit");
	await other.end();
	await sleep(300);
	const next = await download(blood, await video());
	const count = await downloadsOf(id);
	verdict(
		"blood: a client that leaves while its download is counted",
		next.whole && next.path === "blood" && count === 1,
		{ next, count },
	);
}

answer = "paced";
for (const [graceMs, isWhole] of [
	[10_000, true],
	[1000, false],
]) {
	blood.child.kill("SIGTERM");
	await blood.over;
	blood = await start("blood", { SHUTDOWN_GRACE_PERIOD_MS: String(graceMs) });
	const id = await video();
	const running = Array.from({ length: 20 }, () => download(blood, id));
	await sleep(1200);
	const stoppedAt = Date.now();
	blood.child.kill("SIGTERM");
	const all = await Promise.all(running);
	const code = await blood.over;
	const ms = Date.now() - stoppedAt;
	const whole = all.filter(({ length }) => length === 8 * BLOCK).length;
	verdict(
		`blood: a stop with ${graceMs} ms of grace ${isWhole ? "lets downloads finish" : "ends them after that"}`,
		code === 0 && whole === (isWhole ? 20 : 0) && ms < 5000,
		{ whole, code, ms },
	);
}

// From here on addresses are checked, as in production.
ts.child.kill("SIGTERM");
await ts.over;
const guarded = { ALLOW_INSECURE_PROVIDER_URLS: "false" };
ts = await start("ts", guarded);
blood = await start("blood", guarded);
answer = "sized";
const own = await download(blood, await video());
verdict(
	"blood: the platform's own base URL may be internal",
	own.whole && own.path === "blood",
	own,
);
for (const contentUrl of [
	"https://localhost:14270/1.mp4",
	"https://127.0.0.1:14270/1.mp4",
	"http://127.0.0.1:14273/1.mp4",
	// A public name of 127.0.0.1. Without a network it has no address, and the answer is the same.
	"https://localtest.me:14270/1.mp4",
	"https://nobody.invalid/1.mp4",
]) {
	const before = asked;
	const seen = [];
	for (const gateway of [ts, blood]) {
		seen.push(
			await download(gateway, await video({ content_url: contentUrl })),
		);
	}
	verdict(
		`${contentUrl} is not called`,
		asked === before && seen.every(({ status }) => status === 502),
		seen.map(({ status, path }) => `${path} ${status}`),
	);
}
for (const { child, over } of [ts, blood]) {
	child.kill("SIGTERM");
	await over;
}
await database.end();
await lock.end();
process.exit(failed ? 1 : 0);
