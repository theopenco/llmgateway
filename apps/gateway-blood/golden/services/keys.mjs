// Golden scenarios for gateway.svc_keys: services-keys.json. Each has rows, an environment and requests of several steps;
// recorded are what the compiled TypeScript answers to every step and all it asks of the database and of Redis, with the
// replies. Both are stubbed, so no server is needed. Run through generate.sh. GOLDEN_SCALE and GOLDEN_SEED try more.
// With OWN_CALLS=1 the requests are the gateway's own, see gateway.safety_keys: services-own-calls.json.
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

const root = new URL("../../../../", import.meta.url);
const SECRET = "golden-secret";
process.env.NODE_ENV = "production";
process.env.GATEWAY_API_KEY_HASH_SECRET = SECRET;
process.env.LOG_LEVEL = "fatal";

const stub = { rows: {}, log: [], reply: () => null };
globalThis.keysStub = stub;
registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		return url.endsWith("/gateway/dist/lib/cached-queries.js")
			? {
					...loaded,
					source: String(loaded.source)
						.replaceAll(/\bswrWrap\(/g, "globalThis.keysStub.query(")
						.replace(
							"return await getEffectiveRateLimit(",
							"return await globalThis.keysStub.limit(",
						),
				}
			: loaded;
	},
});
// Lookups of the same rows at the same time are one, as they are in swrWrap.
const under = new Map();
stub.query = async (name) => {
	if (!under.has(name)) {
		stub.log.push([["rows", name]]);
		under.set(
			name,
			Promise.resolve().then(() => under.delete(name)),
		);
	}
	await under.get(name);
	return structuredClone(stub.rows[name] ?? []);
};
stub.limit = async (organization, provider, model) => {
	stub.log.push([
		["rows", `rateLimit:${organization}:${provider}:${model}:cc`],
	]);
	const rule = stub.rule ?? {};
	const cap = (value) => ({
		limit: value ?? 0,
		source: value === undefined ? "none" : "org-provider-model",
	});
	const [rpm, rpd, tpm, tpd] = ["rpm", "rpd", "tpm", "tpd"].map((name) =>
		cap(rule[name]),
	);
	const mode = rule.mode ?? "strict";
	return {
		maxRpm: rpm.limit,
		rpmSource: rpm.source,
		maxRpd: rpd.limit,
		rpdSource: rpd.source,
		maxTpm: tpm.limit,
		tpmSource: tpm.source,
		maxTpd: tpd.limit,
		tpdSource: tpd.source,
		...Object.fromEntries(
			["rpm", "rpd", "tpm", "tpd"].map((name) => [`${name}Mode`, mode]),
		),
	};
};

const load = async (path) => await import(new URL(path, root).href);
const gateway = async (path) => await load(`apps/gateway/dist/${path}.js`);
const { redisClient } = await load("packages/cache/dist/index.js");
const { encryptProviderKey } = await load(
	"packages/shared/dist/provider-key-crypto.js",
);
const { dice, describeProvider } =
	await import("../../scripts/export/endpoints.mjs");
const { getProviderDefaultBaseUrl } = await load(
	"packages/actions/dist/index.js",
);
const cached = await gateway("lib/cached-queries");
const health = await gateway("lib/api-key-health");
const spread = await gateway("lib/moderation-key-spread");
const { withManagedKeySelection } = await gateway("lib/managed-key-selection");
const { prepareProviderKeyReservation, recordProviderKeyUsage } = await gateway(
	"lib/provider-key-rate-limit",
);
const internal = await gateway("chat/tools/content-filter-credential");
const OWN_CALLS = process.env.OWN_CALLS === "1";
const {
	checkProviderRateLimit,
	describeProviderRateLimitRejection,
	getProviderRateLimitBypassReason,
	peekProviderRateLimit,
} = await gateway("lib/provider-rate-limit");
const { resolvePlatformCredential } = await gateway(
	"chat/tools/resolve-platform-credential",
);
const { assertProviderKeysNotRateLimited } = await gateway(
	"chat/tools/provider-key-rate-limit-error",
);
const { buildByokKeyFilter } = await gateway(
	"chat/tools/resolve-provider-context",
);
const { getProviderEnv } = await gateway("chat/tools/get-provider-env");

// Redis answers what `stub.reply` says and nothing goes out.
redisClient.disconnect();
redisClient.on("error", () => {});
Object.defineProperty(redisClient, "status", { value: "ready" });
const ask = async (args) => {
	const reply = stub.reply(args);
	stub.log.push([args, reply instanceof Error ? "error" : reply]);
	if (reply instanceof Error) {
		throw reply;
	}
	return reply;
};
for (const name of "eval get set zadd expire hincrby hgetall hdel".split(" ")) {
	redisClient[name] = async (...given) => {
		const reply = await ask([name, ...given.map(String)]);
		return name === "hgetall"
			? Object.fromEntries(
					Array.from({ length: reply.length / 2 }, (_, i) =>
						reply.slice(i * 2, i * 2 + 2),
					),
				)
			: reply;
	};
}
// Counts what the gateway's own calls came to, behind their backs.
redisClient.pipeline = () => {
	const chain = {
		hincrby: () => chain,
		expire: () => chain,
		exec: async () => [],
	};
	return chain;
};
redisClient.multi = () => {
	const queue = [];
	const chain = {
		zrem(...args) {
			queue.push(["zrem", ...args]);
			return chain;
		},
		async exec() {
			for (const args of [["multi"], ...queue, ["exec"]]) {
				// All of it is sent whatever becomes of it.
				await ask(args).catch(() => {});
			}
		},
	};
	return chain;
};

const NOW = 1_798_000_000_000;
const RealDate = Date;
globalThis.Date = class extends RealDate {
	constructor(...args) {
		super(...(args.length ? args : [NOW]));
	}
	static now() {
		return NOW;
	}
};

const roll = dice(Number(process.env.GOLDEN_SEED ?? 20261225));
const scale = Number(process.env.GOLDEN_SCALE ?? 1);
const pick = (list) => list[Math.floor(roll() * list.length)];
const chance = (share) => roll() < share;
const some = (most, make) =>
	Array.from({ length: Math.floor(roll() * (most + 1)) }, make);

const MODEL = "model-a";
const ORGANIZATION = "org-1";

// Every row TypeScript selects has all columns. Only what differs from this is written down.
const DEFAULTS = {
	name: null,
	description: null,
	baseUrl: null,
	options: null,
	config: null,
	managed: false,
	variant: "default",
	dedicatedOrganizationIds: null,
	audience: null,
	dedicatedFallback: false,
	trafficScope: "all",
	region: null,
	allowedModels: null,
	maxRpm: null,
	maxRpd: null,
	maxTpm: null,
	maxTpd: null,
	rateLimitMode: "strict",
	modelRateLimits: null,
	selectionStrategy: "ordered",
	organizationId: null,
	forwardSafetyIdentifier: true,
	forwardCacheControl: false,
};
const snake = (name) => name.replaceAll(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const shown = (row) =>
	Object.fromEntries(
		Object.entries(row)
			.filter(([name, value]) => value !== DEFAULTS[name])
			.map(([name, value]) => [snake(name), value]),
	);

let ids = 0;
function keyRow(fields) {
	const id = `key-${ids++}`;
	const caps = chance(0.5)
		? {
				maxRpm: pick([null, 5]),
				maxRpd: pick([null, null, 50]),
				maxTpm: pick([null, 100]),
				maxTpd: pick([null, null, 1000]),
				rateLimitMode: pick(["strict", "soft", "lax"]),
				modelRateLimits: pick([
					null,
					null,
					{ [MODEL]: { maxRpm: 3, maxTpd: 70 } },
				]),
			}
		: {};
	const row = {
		...DEFAULTS,
		id,
		allowedModels: pick([null, null, null, [], [MODEL], ["model-b"]]),
		...caps,
		...fields,
	};
	row.tokenCiphertext = encryptProviderKey(
		`sk-${id}`,
		id,
		row.organizationId ?? "llmgateway:managed",
	);
	return row;
}

const managedRow = (provider, regions, isCalm) =>
	keyRow({
		provider,
		managed: true,
		region: isCalm ? null : pick(regions),
		...(isCalm
			? {}
			: {
					variant: pick(["default", "default", "enterprise"]),
					dedicatedOrganizationIds: pick([
						null,
						null,
						[ORGANIZATION],
						["org-2"],
					]),
					dedicatedFallback: chance(0.6),
					trafficScope: pick(["all", "all", "customer", "internal"]),
					audience: pick([null, null, null, ["default"], ["enterprise"]]),
				}),
		...(isCalm ? { allowedModels: null } : {}),
		// Whose kind an organization is of is asked of the database.
		...(OWN_CALLS && {
			audience: null,
			config: pick([null, null, { baseUrl: "https://managed.example//" }]),
		}),
		selectionStrategy: pick(["ordered", "round_robin"]),
	});

/** Windows of the keys and providers in `full` have no room, the others hold little. */
function redisOf(full, cursor, isDown) {
	let turn = cursor;
	return (args) => {
		if (isDown && chance(0.5)) {
			return new Error("away");
		}
		const [name, script] = args;
		if (name === "eval" && script.includes("INCR")) {
			return cursor === null ? pick([null, "odd"]) : turn++;
		}
		const isFull = full.some((id) =>
			args.some((arg) => arg.includes(`:${id}`)),
		);
		if (name === "eval" && script.includes("tonumber(ARGV[2*i+2])")) {
			return isFull && args.at(-1) && !args.includes("1", 4) ? 12 : 0;
		}
		if (name === "eval") {
			// Half a second more, so that the seconds are the same when the replay takes a moment.
			return isFull
				? [90, pick([String(NOW - 29_500), String(NOW - 9_500), "odd"])]
				: [1];
		}
		if (name === "hgetall") {
			const isShort = args[1].includes(":tpm:");
			const [near, far] = isShort
				? [NOW - 40_000, NOW - 80_000]
				: [NOW - 36_000_000, NOW - 90_000_000];
			return [
				...(chance(0.4) ? [String(far), "5000"] : []),
				...(chance(0.7) || isFull ? [String(near), isFull ? "9000" : "9"] : []),
			];
		}
		return 1;
	};
}

const PROVIDERS = ["openai", "openai", "alibaba", "aws-bedrock", "cohere"];

function scenario(n) {
	const provider = n % 11 === 0 ? "some-carrier" : pick(PROVIDERS);
	const access =
		provider === "some-carrier" ? undefined : describeProvider(provider);
	const regions = access?.region
		? [null, null, access.region.default, pick(access.region.known)]
		: [null];
	const isCalm = chance(0.5);
	const managed = chance(0.75)
		? some(4, () => managedRow(provider, regions, isCalm))
		: [];
	const own = some(3, () =>
		keyRow({
			provider,
			organizationId: ORGANIZATION,
			baseUrl: pick([null, null, null, "https://own.example"]),
		}),
	);
	const custom = some(2, () =>
		keyRow({
			provider: "custom",
			name: "mine",
			organizationId: ORGANIZATION,
			baseUrl: "https://own.example",
		}),
	);
	const env = {};
	if (access && chance(0.8)) {
		env[access.apiKey] = pick(["e1", "e1,e2", "e1, e2 ,e3"]);
		if (chance(0.3)) {
			env[`${access.apiKey}__ENTERPRISE`] = "x1,x2";
		}
		if (OWN_CALLS && access.variables.baseUrl && chance(0.3)) {
			env[access.variables.baseUrl] =
				"https://one.example/,https://two.example";
		}
	}
	const all = [...managed, ...own, ...custom].map(({ id }) => id);
	const full = [...all, "openai"].filter(() => chance(0.3));
	const rule = chance(0.6)
		? {
				rpm: pick([0, 5]),
				rpd: pick([5, 50]),
				tpm: pick([undefined, 100]),
				tpd: pick([undefined, 1000]),
				mode: pick(["strict", "soft", "lax"]),
			}
		: undefined;
	const setting = chance(0.5)
		? { spreadModerationKeys: chance(0.7) }
		: undefined;
	const scope = pick([MODEL, "upstream-a"]);

	const anyKey = () =>
		chance(0.3) && Object.keys(env).length > 0
			? { variable: Object.keys(env)[0], index: pick([0, 0, 1, 2]) }
			: { id: pick(all.length > 0 ? all : ["key-none"]) };
	const options = () => ({
		scope,
		model: chance(0.8) ? MODEL : undefined,
		variant: pick([undefined, undefined, "enterprise"]),
		organization: chance(0.9) ? ORGANIZATION : undefined,
		zone: access?.region && chance(0.5) ? pick(access.region.known) : undefined,
		excludedIds: all.filter(() => chance(0.12)),
		excludedIndexes: [0, 1, 2].filter(() => chance(0.12)),
		...pick([{}, {}, { inSession: true }, { named: true }]),
		...(chance(0.15) && { advances: false }),
	});
	const makes = {
		find: () => ({
			scope,
			model: MODEL,
			capped: chance(0.5),
			excludedIds: all.filter(() => chance(0.15)),
			...pick([{}, { inSession: true }, { named: true }]),
		}),
		platform: options,
		has: () => ({ organization: pick([ORGANIZATION, undefined]) }),
		report: () => ({
			key: anyKey(),
			status: pick([0, 429, 500, 500, 500, 401, 403, 400]),
			text: pick(["", "", "no such model", "invalid api key"]),
			scope: pick([scope, scope, ""]),
			times: pick([1, 3]),
		}),
		success: () => ({ key: anyKey(), scope }),
		healthy: () => ({ key: anyKey(), scope }),
		env: () => ({
			scope,
			variant: pick([undefined, "enterprise"]),
			excludedIndexes: [0, 1, 2].filter(() => chance(0.2)),
			index: chance(0.3) ? pick([0, 1, 5]) : undefined,
		}),
		check: () => pick([{}, { inSession: true }, { named: true }]),
		peek: () => ({}),
		usage: () => ({
			id: pick(all.length > 0 ? all : [undefined]),
			tokens: pick([0, 12.5, 300]),
		}),
		reserve: () => ({
			id: pick(all.length > 0 ? all : [undefined]),
			...pick([{}, { inSession: true }]),
		}),
		moderation: () => ({
			...options(),
			model: undefined,
			zone: undefined,
			spreads: chance(0.8),
		}),
		passed: () => ({ ...options(), model: undefined, spreads: true }),
		untried: () => ({
			scope,
			variable: Object.keys(env)[0],
			tried: [0, 1, 2].filter(() => chance(0.3)),
			spreads: chance(0.8),
		}),
		rests: () => ({ key: anyKey(), wait: pick([undefined, 0, 30_000]) }),
		spreads: () => ({}),
		own: () => ({
			scope,
			avoid: [...all, "env:0", "env:1"].filter(() => chance(0.2)),
			limited: pick([
				undefined,
				undefined,
				[],
				[...all, "env:0", "env:1"].filter(() => chance(0.3)),
			]),
		}),
		ownHas: () => ({}),
		ownReport: () => ({
			key: { id: pick([...all, "env:0"]) },
			internal: chance(0.7),
			status: pick([0, 200, 429, 500, 401, 400]),
			times: pick([1, 3]),
		}),
		ownRest: () => ({
			key: { id: pick([...all, "env:0", "env:1"]) },
			wait: pick([undefined, 0, 60_000]),
		}),
		custom: () => ({ scope, excludedIds: all.filter(() => chance(0.15)) }),
		full: () => ({
			model: MODEL,
			custom: chance(0.2) ? "mine" : undefined,
			excludedIds: all.filter(() => chance(0.2)),
			...pick([{}, { named: true }]),
		}),
	};
	const kinds = OWN_CALLS
		? "own own own own own ownHas ownReport ownReport ownRest report healthy".split(
				" ",
			)
		: [
				..."find find platform platform platform platform report report success".split(
					" ",
				),
				..."has healthy env check peek usage reserve custom full".split(" "),
				...(provider === "openai"
					? "moderation moderation moderation passed untried rests rests spreads".split(
							" ",
						)
					: []),
			];
	const requests = Array.from({ length: pick([1, 2, 3]) }, () =>
		Array.from({ length: pick([1, 2, 3, 4]) }, () => {
			const op = pick(kinds);
			return { op, ...makes[op]() };
		}),
	).map((steps) =>
		steps.filter(
			(step) =>
				!(["usage", "reserve"].includes(step.op) && step.id === undefined) &&
				!(step.op === "untried" && step.variable === undefined),
		),
	);
	return {
		provider,
		managed,
		own,
		custom,
		env,
		rule,
		setting,
		redis: redisOf(full, pick([0, 1, 5, 5, null]), chance(0.05)),
		requests,
	};
}

const exemptionOf = (step) =>
	step.inSession || step.named
		? () => ({
				sessionPinned: step.inSession === true,
				explicitProvider: step.named === true,
			})
		: undefined;
const setOf = (list) => (list?.length ? new Set(list) : undefined);

async function run({ provider, managed, own, custom }, step) {
	const optionsOf = () => ({
		selectionScope: step.scope,
		model: step.model,
		variant: step.variant,
		organizationId: step.organization,
		region: step.zone,
		requiresServiceTier: false,
		excludedEnvIndices: setOf(step.excludedIndexes),
		excludedProviderKeyIds: setOf(step.excludedIds),
		rateLimitExemption: exemptionOf(step),
		advanceRoundRobin: step.advances,
	});
	const told = (found) =>
		found?.managedKey
			? `${found.managedKey.id} ${found.token}`
			: found
				? `${found.envVarName}#${found.configIndex} ${found.token}`
				: "-";
	const rowOf = (id) =>
		[...managed, ...own, ...custom].find((row) => row.id === id);
	switch (step.op) {
		case "find":
			return (
				(
					await cached.findProviderKey(
						ORGANIZATION,
						provider,
						step.scope,
						setOf(step.excludedIds),
						buildByokKeyFilter(step.model),
						exemptionOf(step),
						step.capped ? step.model : undefined,
					)
				)?.id ?? "-"
			);
		case "custom":
			return (
				(
					await cached.findCustomProviderKey(
						ORGANIZATION,
						"mine",
						step.scope,
						setOf(step.excludedIds),
					)
				)?.id ?? "-"
			);
		case "full":
			await assertProviderKeysNotRateLimited(
				ORGANIZATION,
				step.custom ? "custom" : provider,
				{
					customProviderName: step.custom,
					filter: buildByokKeyFilter(step.model),
					excludedKeyIds: setOf(step.excludedIds),
					rateLimitExemption: exemptionOf(step),
					model: step.model,
				},
			);
			return "-";
		case "platform":
			return told(await resolvePlatformCredential(provider, optionsOf()));
		case "own": {
			const found = await internal.resolveContentFilterCredential(
				provider,
				"/v1/x",
				step.scope,
				ORGANIZATION,
				new Set(step.avoid),
				{ spreadPastIds: step.limited && new Set(step.limited) },
			);
			return `${found.id} ${found.providerToken} ${found.url} ${found.internalOnly === true}`;
		}
		case "ownHas":
			return String(
				await internal.hasContentFilterCredential(provider, ORGANIZATION),
			);
		case "ownReport":
			for (let i = 0; i < step.times; i++) {
				internal.reportContentFilterCredentialResult(
					{ id: step.key.id, internalOnly: step.internal },
					MODEL,
					step.status,
					"",
				);
			}
			return "-";
		case "ownRest":
			internal.markContentFilterCredentialRateLimited(step.key.id, step.wait);
			return "-";
		case "has":
			return String(
				await cached.hasManagedProviderCredential(provider, step.organization),
			);
		case "report":
			for (let i = 0; i < step.times; i++) {
				if (step.key.id) {
					health.reportTrackedKeyError(
						step.key.id,
						step.status,
						step.text,
						step.scope,
					);
				} else {
					health.reportKeyError(
						step.key.variable,
						step.key.index,
						step.status,
						step.text,
						step.scope,
					);
				}
			}
			return "-";
		case "success":
			if (step.key.id) {
				health.reportTrackedKeySuccess(step.key.id, step.scope);
			} else {
				health.reportKeySuccess(step.key.variable, step.key.index, step.scope);
			}
			return "-";
		case "healthy":
			return String(
				step.key.id
					? health.isTrackedKeyHealthy(step.key.id, step.scope)
					: health.isKeyHealthy(step.key.variable, step.key.index, step.scope),
			);
		case "env":
			return told(
				(({ token, configIndex, envVarName }) => ({
					token,
					configIndex,
					envVarName,
				}))(
					getProviderEnv(provider, {
						selectionScope: step.scope,
						variant: step.variant,
						excludedIndices: setOf(step.excludedIndexes),
						configIndex: step.index,
					}),
				),
			);
		case "check":
		case "peek": {
			const found = await (step.op === "peek"
				? peekProviderRateLimit(ORGANIZATION, provider, MODEL)
				: checkProviderRateLimit(
						ORGANIZATION,
						provider,
						MODEL,
						exemptionOf(step)?.(),
					));
			if (found.allowed) {
				return "true";
			}
			const headers = [];
			const context = {
				header: (name, value) => {
					// The one that is a time tells how far away it is.
					const seconds = name.startsWith("X-")
						? value - Math.floor(Date.now() / 1000)
						: value;
					headers.push(`${name.toLowerCase()}: ${seconds}`);
				},
			};
			const message = describeProviderRateLimitRejection(context, found);
			const passes = getProviderRateLimitBypassReason(found, {
				explicitProvider: true,
			});
			return `false @${found.retryAfter ?? 0} ${passes !== undefined} ${message} ${headers.sort().join(", ")}`;
		}
		case "usage":
			await recordProviderKeyUsage(rowOf(step.id), step.tokens, MODEL);
			return "-";
		case "reserve": {
			const reserve = prepareProviderKeyReservation(
				rowOf(step.id),
				MODEL,
				exemptionOf(step) ?? (() => ({})),
			);
			const release = await reserve?.();
			await release?.();
			return release ? "reserved" : "-";
		}
		case "moderation":
			return told(
				await spread.resolveModerationCredential(step.spreads, optionsOf()),
			);
		case "passed":
			return told(
				await spread.resolvePassedOverModerationKey(step.spreads, optionsOf()),
			);
		case "untried":
			return [
				...spread.getExcludedModerationEnvIndices(
					step.spreads,
					step.variable,
					step.scope,
					new Set(step.tried),
				),
			].join();
		case "rests":
			spread.markModerationKeyRateLimited(
				step.key.id ??
					spread.moderationEnvKeyId(step.key.variable, step.key.index),
				step.wait,
			);
			return "-";
		case "spreads":
			return String(await spread.isModerationKeySpreadEnabled());
		default:
			throw new Error(step.op);
	}
}

const scenarios = [];
for (let n = 0; n < (OWN_CALLS ? 130 : 170) * scale; n++) {
	const made = scenario(n);
	const { provider, managed, own, custom, env, rule, setting } = made;
	for (const name of Object.keys(process.env)) {
		if (name.startsWith("LLM_")) {
			delete process.env[name];
		}
	}
	Object.assign(process.env, env);
	health.resetKeyHealth();
	spread.resetModerationKeySpread();
	internal.resetContentFilterCredentialCooldowns();
	stub.rule = rule;
	stub.rows = {
		[`providerKey:managed:${provider}`]: managed,
		[`providerKey:${ORGANIZATION}:${provider}`]: own,
		[`providerKey:custom:${ORGANIZATION}:mine`]: custom,
		"systemSetting:content_filter": setting ?? {},
	};
	stub.reply = made.redis;
	const requests = [];
	for (const steps of made.requests) {
		const answers = await withManagedKeySelection(async () => {
			const list = [];
			for (const step of steps) {
				stub.log = [];
				let want;
				try {
					want = await run(made, step);
				} catch (error) {
					want = error.status
						? `! ${error.status} ${error.message} @${error.retryAfter ?? 0}`
						: "! 500 Internal Server Error @0";
				}
				list.push({ ...step, want, log: stub.log });
			}
			return list;
		});
		requests.push(answers);
	}
	scenarios.push({
		provider,
		managed: managed.map(shown),
		own: own.map(shown),
		custom: custom.map(shown),
		env,
		rule,
		setting,
		requests,
	});
}

// The scripts of Redis stand once.
const scripts = [];
for (const { requests } of scenarios) {
	for (const { log } of requests.flat()) {
		for (const [args] of log) {
			if (args[0] === "eval") {
				if (!scripts.includes(args[1])) {
					scripts.push(args[1]);
				}
				args[1] = `script ${scripts.indexOf(args[1])}`;
			}
		}
	}
}

writeFileSync(
	`${process.env.TESTDATA}/services-${OWN_CALLS ? "own-calls" : "keys"}.json`,
	`${JSON.stringify({
		now: NOW,
		secret: SECRET,
		model: MODEL,
		organization: ORGANIZATION,
		scripts,
		providers: [...new Set(PROVIDERS)].map((id) => ({
			id,
			credentials: describeProvider(id),
			baseUrl: OWN_CALLS ? getProviderDefaultBaseUrl(id) : undefined,
		})),
		scenarios,
	})}\n`,
);
process.exit(0);
