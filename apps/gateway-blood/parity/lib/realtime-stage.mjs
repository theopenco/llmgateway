// Two gateways that serve realtime sessions themselves, each with a Redis of its own, one database, and a place for the provider.
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { Monitor } from "./monitor.mjs";
import {
	REALTIME_TENANTS,
	withdrawGrant,
	seedEndUser,
} from "./realtime-tenants.mjs";
import { connectDatabase, SECRET, seed } from "./seed.mjs";
import {
	connectRedis,
	LOCALHOST_ONLY,
	portsOf,
	PRELOAD,
	privateDatabase,
	SCRATCH,
	WORKTREE,
} from "./stack.mjs";

export const { WebSocket, WebSocketServer } = createRequire(
	`${WORKTREE}/apps/gateway/package.json`,
)("ws");
const first = portsOf(0).redis.main - 521 + 920;
const REDIS = [first, first + 1];
const GATEWAYS = [first + 3, first + 4];
const METRICS = [first + 5, first + 6];
/** Two below it is the port for what is meant to be encrypted, see `preload.mjs`. */
export const PROVIDER = first + 12;
export const base = `http://127.0.0.1:${PROVIDER}`;
export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ENVIRONMENT = {
	NODE_ENV: "production",
	HOSTED: "true",
	PAID_MODE: "true",
	CLIENT_IP_HEADER: "x-forwarded-for",
	GATEWAY_API_KEY_HASH_SECRET: SECRET,
	REDIS_HOST: "127.0.0.1",
	STORAGE_REDIS_HOST: "127.0.0.1",
	LOG_LEVEL: "warn",
	TZ: "UTC",
	OTEL_SAMPLE_RATE: "0",
	OTEL_ERROR_SAMPLE_RATE: "0",
	REALTIME_INLINE: "true",
	REALTIME_MAX_MESSAGE_BYTES: "200000",
	REALTIME_UPSTREAM_HANDSHAKE_TIMEOUT_MS: "1500",
	ALLOW_INSECURE_PROVIDER_URLS: "true",
	ALLOW_PROVIDER_BASE_URL_OVERRIDE: "true",
	LLM_OPENAI_API_KEY: "sk-one",
	LLM_AZURE_API_KEY: "sk-azure",
	LLM_AZURE_RESOURCE: "res-1",
	LLM_GOOGLE_AI_STUDIO_API_KEY: "sk-google",
	LLM_X_AI_API_KEY: "sk-xai",
	LLM_ELEVENLABS_API_KEY: "sk-eleven",
};

const started = [];
let drop = async () => {};

/** Ends everything that was started and drops the database. */
export async function clean() {
	await drop();
	for (const child of started) {
		child.kill("SIGKILL");
	}
}

// Whatever ends this process, nothing it started goes on.
process.on("exit", () => {
	for (const child of started) {
		child.kill("SIGKILL");
	}
});
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => process.exit(1));
}

export async function openDatabase(more = {}) {
	const { url, lock } = await privateDatabase(8);
	const db = await connectDatabase(url);
	drop = async () => {
		await db.end().catch(() => {});
		await lock.query(
			`drop database if exists ${new URL(url).pathname.slice(1)} with (force)`,
		);
		await lock.end();
	};
	await seed(db, 1, {
		isPrivate: true,
		more: { ...REALTIME_TENANTS, ...more },
	});
	await withdrawGrant(db);
	await seedEndUser(db);
	return { db, url };
}

export async function redisFor(side) {
	const port = REDIS[side];
	const flags = [
		"--port",
		port,
		"--bind",
		"127.0.0.1",
		"--save",
		"",
		"--appendonly",
		"no",
	];
	started.push(spawn("redis-server", flags.map(String), { stdio: "ignore" }));
	const client = connectRedis(port);
	client.on("error", () => {});
	for (let i = 0; i < 100; i++) {
		if ((await client.ping().catch(() => "")) === "PONG") {
			const monitor = new Monitor(port);
			await monitor.start();
			monitor.ignore(client.stream.localPort);
			return { client, monitor };
		}
		await pause(50);
	}
	throw new Error(`no Redis on port ${port}`);
}

/** Starts a gateway, `kind` ts or blood, and waits until it answers. */
export async function gateway(kind, side, url, more, isDirect) {
	const port = GATEWAYS[side];
	const env = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		...ENVIRONMENT,
		...more,
		DATABASE_URL: url,
		REDIS_PORT: String(REDIS[side]),
		STORAGE_REDIS_PORT: String(REDIS[side]),
		GATEWAY_PORT: String(port),
		PORT: String(port),
		METRICS_PORT: String(METRICS[side]),
	};
	const cwd = path.join(SCRATCH, "run");
	mkdirSync(cwd, { recursive: true });
	const program =
		kind === "blood"
			? [process.env.GATEWAY_BLOOD_BIN]
			: [
					"node",
					...(isDirect ? [] : ["--import", PRELOAD]),
					`${WORKTREE}/apps/gateway/dist/serve.js`,
				];
	// Neither reaches anything but this machine.
	const child = spawn("sandbox-exec", ["-p", LOCALHOST_ONLY, ...program], {
		cwd,
		env: {
			...env,
			...(kind === "blood"
				? {
						GATEWAY_CATALOGUE: process.env.GATEWAY_CATALOGUE,
						...(isDirect ? {} : { GATEWAY_PROVIDER_PROXY: base }),
					}
				: { UPSTREAM_PORT: String(PROVIDER) }),
		},
	});
	started.push(child);
	let notes = "";
	for (const stream of [child.stdout, child.stderr]) {
		stream.on("data", (data) => {
			notes = (notes + data).slice(-200_000);
		});
	}
	const made = {
		child,
		port,
		told: () => notes,
		stop: () => child.kill("SIGTERM"),
	};
	for (let i = 0; i < 1_200 && child.exitCode === null; i++) {
		const isUp = await fetch(`http://127.0.0.1:${port}/livez`).then(
			({ ok }) => ok,
			() => false,
		);
		if (isUp) {
			return made;
		}
		await pause(100);
	}
	throw new Error(`${kind} does not start: ${notes.slice(-2_000)}`);
}

/** With what a process ended, once it has. */
export async function endOf(child) {
	for (
		let i = 0;
		i < 300 && child.exitCode === null && child.signalCode === null;
		i++
	) {
		await pause(100);
	}
	return child.exitCode ?? child.signalCode ?? "still running";
}
/** A key and a certificate for `name`, and where the authority is that signed it. */
export function certified(name = "localhost", folder = "pki") {
	const cwd = path.join(SCRATCH, folder);
	mkdirSync(cwd, { recursive: true });
	const openssl = (line) =>
		execFileSync("openssl", line.split(" "), { cwd, stdio: "ignore" });
	const fresh = "-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes";
	openssl(
		`req -x509 ${fresh} -days 30 -keyout ca-priv.pem -out ca.pem -subj /CN=parity -addext keyUsage=critical,keyCertSign,cRLSign`,
	);
	openssl(`req ${fresh} -keyout priv.pem -out leaf.csr -subj /CN=${name}`);
	writeFileSync(
		path.join(cwd, "ext"),
		`subjectAltName=DNS:${name}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature\n`,
	);
	openssl(
		"x509 -req -in leaf.csr -CA ca.pem -CAkey ca-priv.pem -CAcreateserial -days 30 -extfile ext -out leaf.pem",
	);
	return {
		key: readFileSync(path.join(cwd, "priv.pem")),
		cert: readFileSync(path.join(cwd, "leaf.pem")),
		authority: path.join(cwd, "ca.pem"),
	};
}
