// What the check runs on: two Redis, a database and a gateway of its own.
import { execFileSync, spawn } from "node:child_process";
import {
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { LINK_SECRET } from "../../../parity/lib/links.mjs";
import { MIX_TENANTS } from "../../../parity/lib/mix-seed.mjs";
import {
	FOUR_PROVIDERS,
	providerEnvironment,
	SERVICE_ACCOUNT,
} from "../../../parity/lib/providers.mjs";
import { stageOf } from "../../../parity/lib/runner.mjs";
import {
	connectDatabase,
	orgId,
	seed,
	SPONSOR_SECRET,
	upsert,
} from "../../../parity/lib/seed.mjs";
import {
	LOCALHOST_ONLY,
	portInUse,
	PRELOAD,
	privateDatabase,
	WORKTREE,
} from "../../../parity/lib/stack.mjs";
import { TENANTS, videoOf } from "./traffic.mjs";

const { SCRATCH, BLOOD_BIN, CHECK_PORTS } = process.env;
const first = Number(CHECK_PORTS) + 20;
export const PORTS = {
	redis: first,
	storage: first + 1,
	provider: first + 4,
	gateway: first + 6,
	metrics: first + 7,
};
const dir = `${SCRATCH}/run`;
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

const children = [];
process.on("exit", () => children.forEach((child) => child.kill("SIGKILL")));
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => process.exit(1));
}

function start(command, args, options = {}) {
	const child = spawn(command, args, { cwd: dir, stdio: "ignore", ...options });
	children.push(child);
	child.ended = new Promise((done) =>
		child.once("exit", (code, signal) => done((child.end = { code, signal }))),
	);
	return child;
}

/** A Redis that can be killed and comes back with nothing in it. */
export function redisAt(port, more = []) {
	const args = [
		...more,
		"--port",
		port,
		"--bind",
		"127.0.0.1",
		"--save",
		"",
		"--appendonly",
		"no",
		"--dir",
		dir,
	];
	const begin = () => start("redis-server", args.map(String));
	let child = begin();
	return {
		async restart(pause) {
			child.kill("SIGKILL");
			await child.ended;
			await sleep(pause);
			child = begin();
		},
		ask: (...words) =>
			execFileSync("redis-cli", ["-p", String(port), ...words], {
				encoding: "utf8",
				maxBuffer: 1 << 28,
			}).trim(),
	};
}

export async function database() {
	// Two checks can run beside each other on ports of their own.
	const { url, lock } = await privateDatabase(
		Number(process.env.CHECK_DATABASE ?? 9),
	);
	const client = await connectDatabase(url);
	client.on("error", () => {});
	await seed(client, PORTS.provider, {
		isPrivate: true,
		more: { ...MIX_TENANTS, ...TENANTS },
	});
	const now = new Date().toISOString();
	for (const tenant of Object.keys(TENANTS)) {
		const { id, upstreamId } = videoOf(tenant);
		const owner = {
			organization_id: orgId(tenant),
			project_id: `parity-project-${tenant}`,
			api_key_id: `parity-key-${tenant}`,
		};
		const log = {
			id: `log-${id}`,
			request_id: id,
			...owner,
			duration: 1000,
			requested_model: "openai/sora-2",
			used_model: "openai/sora-2",
			used_provider: "openai",
			response_size: 0,
			mode: "credits",
			used_mode: "credits",
		};
		await client.query(upsert("log", log));
		await client.query(
			upsert("video_job", {
				id,
				request_id: id,
				log_id: log.id,
				...owner,
				mode: "credits",
				used_mode: "credits",
				model: "sora-2",
				used_provider: "openai",
				used_model: "sora-2",
				provider_config_index: 0,
				upstream_id: upstreamId,
				prompt: "A cat",
				status: "completed",
				progress: 100,
				completed_at: now,
			}),
		);
	}
	await client.query(
		upsert("guardrail_rule", {
			id: "chaos-rule",
			organization_id: orgId("mix_guarded"),
			created_at: now,
			updated_at: now,
			name: "Chaos",
			priority: 100,
			type: "blocked_terms",
			action: "redact",
			config: JSON.stringify({
				type: "blocked_terms",
				terms: ["foo"],
				matchType: "exact",
				caseSensitive: false,
			}),
		}),
	);
	const filter = {
		classifier: "internal",
		internalScope: "latest_turn",
		enforceProviderIds: [FOUR_PROVIDERS[0]],
		providerIds: ["openai"],
	};
	await client.query(
		"insert into system_setting (id, enabled, value) values ('content_filter', true, $1) on conflict (id) do update set value = excluded.value",
		[JSON.stringify(filter)],
	);
	return {
		url,
		client,
		/** Ends some of the gateway's connections, busy or not. */
		cut: async (share) =>
			(
				await client.query(
					"select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and random() < $1",
					[share],
				)
			).rowCount,
		drop: async () => {
			await client.end().catch(() => {});
			await lock.query(
				`drop database if exists ${new URL(url).pathname.slice(1)} with (force)`,
			);
			await lock.end();
		},
	};
}

/** Starts a gateway, `blood` or `ts`. */
export async function gateway(kind, url, more = {}) {
	const credentials = `${dir}/service-account.json`;
	writeFileSync(credentials, SERVICE_ACCOUNT);
	const provider = `http://127.0.0.1:${PORTS.provider}`;
	const env = {
		...process.env,
		...providerEnvironment(),
		NODE_ENV: stageOf("mix_licensed"),
		LLM_OPENAI_BASE_URL: provider,
		LLM_CONTENT_FILTER_INTERNAL_URL: `${provider}/classifier/`,
		LLM_CONTENT_FILTER_MODE: "enabled",
		LLM_CONTENT_FILTER_KEYWORDS: "Forbidden",
		EXA_AI_API_KEY: "chaos-exa",
		ONBOARDING_SPONSOR_SECRET: SPONSOR_SECRET,
		GOOGLE_APPLICATION_CREDENTIALS: credentials,
		LLM_VIDEO_CONTENT_JWT_SECRET: LINK_SECRET,
		API_BACKEND_URL: provider,
		GATEWAY_BACKEND_URL: `http://127.0.0.1:${PORTS.gateway}`,
		GATEWAY_URL: "https://gateway.example.com",
		DATABASE_URL: url,
		REDIS_PORT: String(PORTS.redis),
		STORAGE_REDIS_PORT: String(PORTS.storage),
		GATEWAY_PORT: String(PORTS.gateway),
		PORT: String(PORTS.gateway),
		METRICS_PORT: String(PORTS.metrics),
		UPSTREAM_PORT: String(PORTS.provider),
		OTEL_SAMPLE_RATE: "0",
		OTEL_ERROR_SAMPLE_RATE: "0",
		AI_STREAMING_TIMEOUT_MS: "4000",
		AI_TIMEOUT_MS: "4000",
		GATEWAY_MAX_INFLIGHT_REQUESTS: "100000",
		GATEWAY_DESK_THREADS: "300",
		GATEWAY_ERRAND_THREADS: "300",
		REALTIME_ENABLED: "true",
		REALTIME_INLINE: "true",
		REALTIME_UPSTREAM_HANDSHAKE_TIMEOUT_MS: "1500",
		...(kind === "blood" && {
			GATEWAY_PROVIDER_PROXY: provider,
			GATEWAY_CATALOGUE:
				process.env.GATEWAY_CATALOGUE ??
				`${WORKTREE}/apps/gateway-blood/catalogue.json`,
		}),
		...more,
	};
	const program =
		kind === "blood"
			? [BLOOD_BIN]
			: ["node", "--import", PRELOAD, `${WORKTREE}/apps/gateway/dist/serve.js`];
	const journal = `${dir}/${kind}.log`;
	const out = openSync(journal, "w");
	const child = start("sandbox-exec", ["-p", LOCALHOST_ONLY, ...program], {
		env,
		stdio: ["ignore", out, out],
	});
	while (!(await portInUse(PORTS.gateway))) {
		if (child.end) {
			throw new Error(
				`${kind} did not start: ${readFileSync(journal, "utf8").slice(-1500)}`,
			);
		}
		await sleep(50);
	}
	return {
		child,
		journal: () => readFileSync(journal, "utf8"),
		/** What the process has to itself in MB. macOS counts out of resident memory what it has compressed. */
		memory: () => {
			if (process.platform !== "darwin") {
				return Math.round(
					Number(
						/^RssAnon:\s+(\d+)/m.exec(
							readFileSync(`/proc/${child.pid}/status`, "utf8"),
						)[1],
					) / 1024,
				);
			}
			const [, size, unit] = /(\d+)([KMG])\S*\s*$/.exec(
				execFileSync(
					"top",
					["-l", "1", "-pid", String(child.pid), "-stats", "mem"],
					{ encoding: "utf8" },
				).trim(),
			);
			return Math.round(Number(size) * { K: 1 / 1024, M: 1, G: 1024 }[unit]);
		},
		/** Resident memory in MB. */
		resident: () =>
			Math.round(
				Number(
					execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], {
						encoding: "utf8",
					}),
				) / 1024,
			),
		threads: () =>
			execFileSync(
				"ps",
				process.platform === "darwin"
					? ["-M", "-p", String(child.pid)]
					: ["-L", "-p", String(child.pid)],
				{ encoding: "utf8" },
			)
				.trim()
				.split("\n").length - 1,
		sockets: () => {
			try {
				return execFileSync(
					"lsof",
					["-nP", "-a", "-p", String(child.pid), "-iTCP"],
					{ encoding: "utf8" },
				)
					.trim()
					.split("\n")
					.slice(1);
			} catch {
				return [];
			}
		},
		/** Writes down beside the log where every thread is. Only macOS has this. */
		sample: () =>
			execFileSync(
				"sample",
				[String(child.pid), "1", "-file", `${dir}/threads.txt`],
				{ stdio: "ignore" },
			),
		metrics: async () =>
			await (await fetch(`http://127.0.0.1:${PORTS.metrics}/metrics`)).text(),
	};
}
