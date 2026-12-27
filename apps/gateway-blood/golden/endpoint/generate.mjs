// Golden cases for gateway.endpoint, gateway.credentials and gateway.gcp, produced by the compiled
// TypeScript: endpoint-plans.json, endpoint-keys.json, endpoint-stored.json and endpoint-gcp.json.
// Needs no server: database rows, Redis and Google are stubbed below. Run through generate.sh.
import { createHmac, generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

const root = new URL("../../../../", import.meta.url);
const SECRETS = ["golden-secret-new", "golden-secret-old"];
process.env.NODE_ENV = "production";
process.env.GATEWAY_API_KEY_HASH_SECRET = SECRETS.join(",");
process.env.LOG_LEVEL = "fatal";
for (const name of Object.keys(process.env)) {
	if (name.startsWith("LLM_")) {
		delete process.env[name];
	}
}

// Rows come from `stub.rows` instead of the database, by the name TypeScript coalesces the query under.
const stub = { rows: {}, commands: [], reply: () => null };
globalThis.endpointStub = stub;
registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		return url.endsWith("/gateway/dist/lib/cached-queries.js")
			? {
					...loaded,
					source: `${String(loaded.source).replaceAll(
						/\bswrWrap\(/g,
						"globalThis.endpointStub.query(",
					)}\n`,
				}
			: loaded;
	},
});
stub.query = async (name) => structuredClone(stub.rows[name] ?? []);

const load = async (path) => await import(new URL(path, root).href);
const gateway = async (path) => await load(`apps/gateway/dist/${path}.js`);
const exporter = await import("../../scripts/export/endpoints.mjs");
const {
	models,
	providers,
	expandAllProviderRegions,
	getRegionSpecificEnvVarName,
	hasProviderEnvironmentToken,
	hasRegionSpecificEnvKey,
} = await load("packages/models/dist/index.js");
const { redisClient } = await load("packages/cache/dist/index.js");
const { encryptProviderKey } = await load(
	"packages/shared/dist/provider-key-crypto.js",
);
const { getApiKeyFingerprint } = await load(
	"packages/shared/dist/api-key-hash.js",
);
const { parseCommaSeparatedEnv } = await load(
	"packages/shared/dist/parse-env-list.js",
);
const { getGcpServiceAccountAccessToken } = await load(
	"packages/actions/dist/gcp-access-token.js",
);
const { resolveVertexApiKeyProject, resetVertexApiKeyProjectCache } =
	await load("packages/actions/dist/vertex-api-key-project.js");
const { readProviderKey, providerKeyLabel } = await load(
	"packages/actions/dist/provider-key/read.js",
);
const cached = await gateway("lib/cached-queries");
const health = await gateway("lib/api-key-health");
const { withManagedKeySelection } = await gateway("lib/managed-key-selection");
const { recordProviderKeyUsage, getRateLimitedProviderKeys } = await gateway(
	"lib/provider-key-rate-limit",
);
const { usesServiceAccountAccessToken } = await gateway("lib/gcp-token");
const { getLogInferenceLocation } = await gateway("lib/eu-mode");
const { getEnvKeyCount, getProviderEnv } = await gateway(
	"chat/tools/get-provider-env",
);
const { resolvePlatformCredential } = await gateway(
	"chat/tools/resolve-platform-credential",
);
const { getPlatformBackedProviders, platformCredentialCoversRegion } =
	await gateway("chat/tools/hybrid-provider-routing");
const { buildProviderLockedRegions } = await gateway("chat/chat");

// Redis answers what `stub.reply` says and nothing goes out.
redisClient.disconnect();
redisClient.on("error", () => {});
Object.defineProperty(redisClient, "status", { value: "ready" });
for (const name of "eval get set zadd expire hincrby hgetall hdel".split(" ")) {
	redisClient[name] = async (...given) => {
		const args = [name, ...given.map(String)];
		stub.commands.push(args);
		return stub.reply(args);
	};
}

const RealDate = Date;
async function at(now, run) {
	globalThis.Date = class extends RealDate {
		constructor(...args) {
			super(...(args.length ? args : [now]));
		}
		static now() {
			return now;
		}
	};
	try {
		return await run();
	} finally {
		globalThis.Date = RealDate;
	}
}

const out = process.env.GOLDEN_OUT;
const save = (name, value) =>
	writeFileSync(`${out}/${name}.json`, `${JSON.stringify(value)}\n`);
const NOW = Date.parse("2026-12-23T22:39:36.250Z");
const roll = exporter.dice(Number(process.env.GOLDEN_SEED ?? 20261224));
// More than fits into testdata, for a thorough run now and then.
const scale = Number(process.env.GOLDEN_SCALE ?? 1);
const pick = (list) => list[Math.floor(roll() * list.length)];
const chance = (share) => roll() < share;

// --- plans: every active text mapping, streamed and not ---

const now = new Date();
const active = models.flatMap((model) =>
	model.output && !model.output.includes("text")
		? []
		: expandAllProviderRegions(model.providers)
				.filter(
					(mapping) =>
						(!mapping.deactivatedAt || mapping.deactivatedAt > now) &&
						!mapping.imageGenerations &&
						!mapping.videoGenerations,
				)
				.map((mapping) => ({ model, mapping })),
);
const WIRES = [
	["responses", /\/responses$/],
	["anthropic", /\/v1\/messages$|:(raw|streamRaw)Predict$/],
	["google", /:(generate|streamGenerate)Content$/],
	["converse", /\/converse(-stream)?$/],
	["agent", /\/v1\/agent$/],
];
const wireOf = (url) =>
	WIRES.find(([, end]) => end.test(new URL(url).pathname))?.[0] ?? "openai";

/** What a client makes of the TypeScript's answer, or `null` when it threw. */
function reached(model, mapping, credential, stream) {
	let answer;
	try {
		answer = exporter.ask(model, mapping, credential, stream);
	} catch (error) {
		return {
			error: error.message,
			isSetting: error.name === "ProviderConfigError",
		};
	}
	const url = new URL(answer.url);
	return {
		wire: wireOf(answer.url),
		url: `${url.protocol}//${url.host} ${url.pathname}${url.search}`,
		...(answer.headers && { headers: answer.headers }),
		...(answer.model !== mapping.externalId && { model: answer.model }),
	};
}

const named = (text, id) => text.replaceAll(id, "<model>");
const plans = new Map();
const mappings = [];
const usedProviders = new Set();
for (const { model, mapping } of active) {
	const plan = exporter.describe(model, mapping);
	if (!plan) {
		throw new Error(`no plan for ${mapping.providerId}/${model.id}`);
	}
	usedProviders.add(mapping.providerId);
	const settings = exporter.settingsOf(mapping.providerId);
	const probe = {
		kind: "own",
		key: usesServiceAccountAccessToken(mapping.providerId)
			? '{"project_id":"proj-token"}'
			: "sk-key",
		index: 0,
		baseUrl: "https://own.example.com/base/",
		options: { google_vertex_project_id: "proj-own" },
	};
	const wire = reached(model, mapping, probe, false).wire;
	const text = named(JSON.stringify(plan), mapping.externalId);
	const key = [mapping.providerId, mapping.region, wire, text].join(" ");
	if (!plans.has(key)) {
		plans.set(key, {
			provider: mapping.providerId,
			region: mapping.region,
			wire,
			plan: text,
			cases: Array.from({ length: 6 * scale }, (_, round) => {
				const credential = exporter.randomCredential(mapping, settings, roll);
				const stream = round % 2 === 1;
				const wanted = reached(model, mapping, credential, stream);
				return {
					model: mapping.externalId,
					stream,
					credential,
					wanted,
				};
			}),
		});
	}
	const plain = reached(model, mapping, probe, false);
	const stream = reached(model, mapping, probe, true);
	mappings.push([
		[...plans.keys()].indexOf(key),
		mapping.externalId,
		plain.url.split(" ")[1],
		stream.wire === wire ? stream.url.split(" ")[1] : null,
		...["platform", "byok"].map((source) =>
			getLogInferenceLocation(mapping.providerId, mapping.region, source),
		),
	]);
}
save("endpoint-plans", {
	providers: [...usedProviders].map((id) => ({
		id,
		credentials: exporter.describeProvider(id),
	})),
	plans: [...plans.values()],
	mappings,
});
for (const { id } of providers) {
	const access = exporter.describeProvider(id);
	if (access && access.serviceAccount !== usesServiceAccountAccessToken(id)) {
		throw new Error(`service account of ${id}`);
	}
}

// --- keys: credentials from the environment ---

const lists = [
	"",
	",",
	"sk-one",
	" sk-one , sk-two ,",
	'{"a":"1,2","b":{"c":1}},{"d":"x\\",y"}',
	'sk-one,{"a":1},sk-two',
	'"quoted, text",sk-two',
	"{unclosed,sk-two",
	"},sk-one,sk-two",
	"a\\,b",
	"schlüssel-ü,sk-zwei",
].map((value) => ({ value, keys: parseCommaSeparatedEnv(value) }));

function setEnv(values) {
	for (const name of Object.keys(process.env)) {
		if (name.startsWith("LLM_")) {
			delete process.env[name];
		}
	}
	Object.assign(process.env, values);
}

const suffixOf = (region) => `__${region.toUpperCase().replaceAll("-", "_")}`;
const keyCases = [];
const keyed = [
	"openai",
	"alibaba",
	"aws-mantle",
	"aws-bedrock",
	"azure",
	"azure-anthropic",
	"google-vertex",
	"vertex-anthropic",
	"cloudflare",
	"quartz",
];
for (let round = 0; round < 260 * scale; round++) {
	const provider = keyed[round % keyed.length];
	const access = exporter.describeProvider(provider);
	const region =
		access.region && chance(0.8) ? pick(access.region.known) : undefined;
	const variant = pick([undefined, undefined, "enterprise", "plans"]);
	const env = {};
	const put = (name, share) => {
		if (chance(share)) {
			env[name] = pick([
				"sk-a",
				"sk-a,sk-b",
				" sk-a , sk-b, sk-c",
				"sk-raw , x",
				",",
			]);
		}
	};
	for (const base of [access.apiKey, access.fallbackApiKey].filter(Boolean)) {
		put(base, 0.75);
		put(`${base}__ENTERPRISE`, 0.25);
		put(`${base}__PLANS`, 0.2);
		if (region) {
			put(`${base}${suffixOf(region)}`, 0.3);
			put(`${base}__ENTERPRISE${suffixOf(region)}`, 0.2);
		}
	}
	for (const name of access.required) {
		put(name, 0.85);
	}
	if (access.variables.workspaceId) {
		put(access.variables.workspaceId, 0.3);
	}
	setEnv(env);
	const excluded = chance(0.3) ? [0] : [];
	let wanted;
	try {
		const found = getProviderEnv(provider, {
			selectionScope: "model",
			variant,
			excludedIndices: new Set(excluded),
		});
		wanted = {
			...found,
			asked: [
				found.envVarName,
				parseCommaSeparatedEnv(process.env[found.envVarName]).length,
			],
		};
		// The override chat.ts and resolve-provider-context.ts apply right after.
		const regional =
			region && getRegionSpecificEnvVarName(provider, region, variant);
		if (regional) {
			Object.assign(wanted, {
				token: process.env[regional],
				envVarName: regional,
				configIndex: 0,
			});
		}
		wanted.hash = getApiKeyFingerprint(wanted.token);
		wanted.count = getEnvKeyCount(wanted.envVarName);
	} catch (error) {
		// `app.onError` tells callers nothing of an error without a status.
		wanted = error.status
			? { status: error.status, message: error.message }
			: { status: 500, message: "Internal Server Error" };
	}
	keyCases.push({
		provider,
		region,
		variant,
		env,
		excluded,
		wanted,
		hasKey: hasProviderEnvironmentToken(provider),
		covers: region ? hasRegionSpecificEnvKey(provider, region) : false,
	});
}
setEnv({});
save("endpoint-keys", {
	secret: SECRETS[0],
	providers: keyed.map((id) => ({
		id,
		credentials: exporter.describeProvider(id),
	})),
	lists,
	cases: keyCases,
});

// --- stored: provider_key rows ---

const COLUMNS = [
	"id",
	"createdAt",
	"updatedAt",
	"tokenCiphertext",
	"tokenMasked",
	"tokenHash",
	"provider",
	"name",
	"description",
	"baseUrl",
	"options",
	"customModelsOnly",
	"forwardCacheControl",
	"forwardSafetyIdentifier",
	"complianceAttestation",
	"status",
	"deletionRequestedAt",
	"managed",
	"comment",
	"carrierSubmitted",
	"config",
	"variant",
	"dedicatedOrganizationIds",
	"audience",
	"dedicatedFallback",
	"trafficScope",
	"region",
	"usageLimit",
	"usage",
	"allowedModels",
	"modelSyncExcluded",
	"modelSyncEnabled",
	"maxRpm",
	"maxRpd",
	"maxTpm",
	"maxTpd",
	"rateLimitMode",
	"modelRateLimits",
	"sortOrder",
	"selectionStrategy",
	"organizationId",
];
const cells = (row) => COLUMNS.map((name) => row[name] ?? null);
/** The kinds of organizations a key serves. `variant` is then the first of them. */
const AUDIENCES = [
	[],
	["default"],
	["enterprise"],
	["plans"],
	["default", "enterprise"],
	["enterprise", "default"],
];
const withAudience = (row) =>
	storedRow({ ...row, variant: row.audience?.[0] ?? row.variant });
let ids = 0;
function storedRow(fields) {
	const id = `key-${String(ids++).padStart(4, "0")}`;
	return {
		id,
		createdAt: "2026-01-01 00:00:00",
		updatedAt: "2026-01-01 00:00:00",
		tokenCiphertext: "",
		tokenMasked: "sk-•••",
		tokenHash: "",
		provider: "openai",
		name: null,
		description: null,
		baseUrl: null,
		options: null,
		customModelsOnly: false,
		forwardCacheControl: false,
		forwardSafetyIdentifier: true,
		status: "active",
		managed: false,
		carrierSubmitted: false,
		config: null,
		variant: "default",
		dedicatedOrganizationIds: null,
		audience: null,
		dedicatedFallback: false,
		trafficScope: "all",
		region: null,
		usage: "0",
		allowedModels: null,
		modelSyncEnabled: true,
		rateLimitMode: "strict",
		modelRateLimits: null,
		selectionStrategy: "ordered",
		organizationId: "org-1",
		...fields,
	};
}

const opened = [];
const open = (row) => {
	try {
		return { key: readProviderKey(row) };
	} catch (error) {
		return { message: error.message };
	}
};
function encrypted(text, organizationId, secret) {
	const row = storedRow({ organizationId });
	process.env.GATEWAY_API_KEY_HASH_SECRET = secret;
	row.tokenCiphertext = encryptProviderKey(
		text,
		row.id,
		organizationId ?? "llmgateway:managed",
	);
	process.env.GATEWAY_API_KEY_HASH_SECRET = SECRETS.join(",");
	return row;
}
for (const text of ["sk-one", "", "schlüssel 🔑", "x".repeat(700)]) {
	for (const organization of ["org-1", null]) {
		for (const secret of [...SECRETS, "a secret nobody has"]) {
			opened.push(encrypted(text, organization, secret));
		}
	}
}
const sound = encrypted("sk-one", "org-1", SECRETS[0]);
const [, , , iv, ct, tag] = sound.tokenCiphertext.split(":");
for (const tokenCiphertext of [
	`llmgw:v1:${iv}:${ct}:${tag}`,
	`llmgw:v1:${iv}:${ct}`,
	`${sound.tokenCiphertext}:x`,
	sound.tokenCiphertext.replace(
		ct,
		`${ct.startsWith("A") ? "B" : "A"}${ct.slice(1)}`,
	),
	"llmgw:v3:a:b:c",
	"sk-plain",
]) {
	opened.push({ ...sound, tokenCiphertext });
}
opened.push(
	{ ...sound, organizationId: "org-2" },
	{ ...sound, id: "key-other" },
);
const openCases = opened.map((row) => ({ row: cells(row), wanted: open(row) }));

const labels = [
	{ description: "Main", name: "acme" },
	{ description: "", name: "acme" },
	{},
	{ tokenMasked: "" },
	{ managed: true, organizationId: null, description: "Ours" },
].map((fields) => {
	const row = storedRow(fields);
	return { row: cells(row), wanted: providerKeyLabel(row) ?? null };
});

/** Lets a key succeed and fail until it has the wanted standing, then reads what selection sees. */
function live(rows, scope) {
	return rows.map((row) => {
		const fate = pick(["fine", "fine", "fine", "shaky", "down", "dead"]);
		if (fate === "shaky") {
			for (let i = 0; i < 10; i++) {
				if (i % pick([2, 3, 5]) === 0) {
					health.reportTrackedKeyError(row.id, 500, undefined, scope);
				}
				health.reportTrackedKeySuccess(row.id, scope);
			}
		} else if (fate === "down") {
			for (let i = 0; i < 6; i++) {
				health.reportTrackedKeyError(row.id, 500, undefined, scope);
			}
		} else if (fate === "dead") {
			health.reportTrackedKeyError(row.id, 401, undefined, scope);
		}
		return {
			healthy: health.isTrackedKeyHealthy(row.id, scope),
			penalty: health.calculateUptimePenalty(
				health.getTrackedKeyMetrics(row.id, scope).uptime,
			),
		};
	});
}

/** Answers for windows and cursors: keys in `limited` are full, cursors count from `cursor`. */
const answer = (limited, cursor) => (args) => {
	if (args[0] === "eval" && args[1].includes("INCR")) {
		return cursor;
	}
	const full = limited.some((id) => args.some((arg) => arg.includes(id)));
	return args[0] === "eval" ? (full ? [9, String(NOW)] : [0]) : {};
};

const ORGANIZATIONS = ["org-1", "org-2"];
const MODEL = "gpt-golden";
const choices = [];
for (let round = 0; round < 150 * scale; round++) {
	const provider = pick(["openai", "alibaba", "aws-bedrock"]);
	const access = exporter.describeProvider(provider);
	const regions = access.region
		? [null, null, access.region.default, pick(access.region.known)]
		: [null];
	const special = chance(0.4);
	// Half of the pools have much in common, or keys would hardly ever take turns.
	const calm = chance(0.5);
	const named = chance(0.3);
	const rows = Array.from({ length: pick([1, 2, 3, 4, 5]) }, () =>
		withAudience({
			provider,
			managed: true,
			organizationId: null,
			region: calm ? null : pick(regions),
			variant: calm
				? "default"
				: pick(["default", "default", "default", "enterprise"]),
			audience: named ? pick(AUDIENCES) : null,
			dedicatedOrganizationIds: special
				? pick([null, null, ["org-1"], ["org-2", "org-3"]])
				: null,
			dedicatedFallback: chance(0.6),
			trafficScope: calm ? "all" : pick(["all", "all", "customer", "internal"]),
			allowedModels: calm ? null : pick([null, null, [], [MODEL], ["other"]]),
			selectionStrategy: pick(["ordered", "round_robin"]),
			maxRpm: 5,
		}),
	);
	for (const row of rows) {
		row.tokenCiphertext = encryptProviderKey(
			"sk-row",
			row.id,
			"llmgateway:managed",
		);
	}
	const scope = `${MODEL}-${round}`;
	const standings = live(rows, MODEL);
	const excluded = rows.filter(() => chance(0.15)).map((row) => row.id);
	const limited = rows.filter(() => chance(0.2)).map((row) => row.id);
	const cursor = pick([0, 1, 2, 7, null]);
	const region =
		access.region && chance(0.6) ? pick(access.region.known) : undefined;
	const variant = pick([undefined, undefined, "enterprise"]);
	const organizationId = pick(ORGANIZATIONS);
	const env = chance(0.7) ? { [access.apiKey]: "sk-env" } : {};
	setEnv(env);
	stub.rows = { [`providerKey:managed:${provider}`]: rows };
	stub.reply = answer(limited, cursor);
	stub.commands = [];
	let wanted;
	try {
		const found = await at(NOW, () =>
			withManagedKeySelection(
				async () =>
					await resolvePlatformCredential(provider, {
						selectionScope: MODEL,
						model: MODEL,
						variant,
						organizationId,
						region,
						requiresServiceTier: false,
						excludedProviderKeyIds: new Set(excluded),
					}),
			),
		);
		wanted = found.managedKey ? found.managedKey.id : "environment";
	} catch (error) {
		wanted = `${error.status} ${error.message}`;
	}
	choices.push({
		scope,
		provider,
		region,
		variant,
		organization: organizationId,
		hasEnv: Object.keys(env).length > 0,
		cursor,
		rows: rows.map(cells),
		standings: standings.map((standing, i) => ({
			...standing,
			excluded: excluded.includes(rows[i].id),
			limited: limited.includes(rows[i].id),
		})),
		cursors: stub.commands.filter((args) => args[1]?.includes("INCR")),
		wanted,
	});
}

const own = [];
for (let round = 0; round < 60 * scale; round++) {
	const rows = Array.from({ length: pick([0, 1, 2, 3, 4]) }, () =>
		storedRow({
			baseUrl: pick([null, null, "", "https://own.example.com"]),
			allowedModels: pick([null, [], [MODEL], ["other"]]),
			maxRpm: 5,
		}),
	);
	const standings = live(rows, MODEL);
	const excluded = rows.filter(() => chance(0.15)).map((row) => row.id);
	const limited = rows.filter(() => chance(0.2)).map((row) => row.id);
	const [allow, hosted] = pick([
		[undefined, undefined],
		["true", "true"],
		["false", undefined],
		[undefined, "true"],
		["yes", "true"],
	]);
	for (const [name, value] of [
		["ALLOW_PROVIDER_BASE_URL_OVERRIDE", allow],
		["HOSTED", hosted],
	]) {
		if (value === undefined) {
			delete process.env[name];
		} else {
			process.env[name] = value;
		}
	}
	stub.rows = { "providerKey:org-1:openai": rows };
	stub.reply = answer(limited, 0);
	const allows = ({ allowedModels }) =>
		!allowedModels?.length || allowedModels.includes(MODEL);
	const eligible = await cached.listEligibleProviderKeys(
		"org-1",
		"openai",
		allows,
	);
	const found = await at(NOW, () =>
		cached.findProviderKey(
			"org-1",
			"openai",
			MODEL,
			new Set(excluded),
			allows,
			undefined,
			MODEL,
		),
	);
	own.push({
		rows: rows.map(cells),
		standings: standings.map((standing, i) => ({
			...standing,
			excluded: excluded.includes(rows[i].id),
			limited: limited.includes(rows[i].id),
		})),
		allow,
		hosted,
		eligible: eligible.map(({ id }) => id),
		wanted: found?.id ?? null,
	});
}
delete process.env.ALLOW_PROVIDER_BASE_URL_OVERRIDE;
delete process.env.HOSTED;

const SCOPES = [
	"id",
	"provider",
	"variant",
	"audience",
	"dedicatedOrganizationIds",
	"dedicatedFallback",
	"region",
	"baseUrl",
	"config",
	"allowedModels",
	"maxRpm",
	"maxRpd",
	"maxTpm",
	"maxTpd",
	"rateLimitMode",
	"modelRateLimits",
];
const fleet = ["openai", "alibaba", "aws-bedrock", "google-vertex", "azure"];
const availabilities = [];
for (let round = 0; round < 60 * scale; round++) {
	const rows = Array.from({ length: pick([0, 1, 2, 4, 6]) }, () => {
		const provider = pick(fleet);
		const { region: zones } = exporter.describeProvider(provider);
		return withAudience({
			provider,
			managed: true,
			organizationId: null,
			region: zones ? pick([null, zones.default, pick(zones.known)]) : null,
			variant: pick(["default", "default", "enterprise"]),
			audience: chance(0.4) ? pick(AUDIENCES) : null,
			dedicatedOrganizationIds: pick([null, null, null, ["org-1"], ["org-3"]]),
			dedicatedFallback: chance(0.5),
			allowedModels: pick([null, null, [MODEL], ["other"]]),
		});
	});
	const limited = rows.filter(() => chance(0.15)).map((row) => row.id);
	const env = {};
	for (const id of fleet) {
		const { apiKey, region: zones } = exporter.describeProvider(id);
		if (chance(0.6)) {
			env[apiKey] = "sk-env";
		}
		if (zones && chance(0.4)) {
			env[apiKey + suffixOf(pick(zones.known))] = "sk-env";
		}
	}
	setEnv(env);
	stub.rows = { "providerKey:managedProviderScopes": rows };
	const model = chance(0.7) ? MODEL : undefined;
	const kind = pick([undefined, "enterprise"]);
	// Regions are looked at for the default variant, whatever the organization is.
	const variant = chance(0.5) ? kind : undefined;
	const found = await cached.findManagedProviderAvailability(
		variant,
		model,
		new Set(limited),
		undefined,
		"org-1",
		kind,
	);
	const covered = fleet.flatMap((id) => {
		const { region: zones } = exporter.describeProvider(id);
		return (zones ? [undefined, ...zones.known] : [undefined])
			.filter((region) => {
				// platformKeyCoversMappingRegion in chat.ts, which is not exported.
				const place = region ?? (zones?.scoped ? zones.default : undefined);
				return (
					!zones ||
					!place ||
					platformCredentialCoversRegion(
						id,
						place,
						found,
						() => place === zones.default || hasRegionSpecificEnvKey(id, place),
					)
				);
			})
			.map((region) => `${id}:${region ?? ""}`);
	});
	availabilities.push({
		rows: rows.map((row) => SCOPES.map((name) => row[name] ?? null)),
		limited: rows.map((row) => limited.includes(row.id)),
		env,
		model,
		variant,
		kind,
		configured: [...found.configured].sort(),
		usable: [...found.usable].sort(),
		defaultUsable: [...found.defaultRegionUsable].sort(),
		serves: getPlatformBackedProviders(found, fleet).sort(),
		covered,
	});
}
setEnv({});

const locks = Array.from({ length: 20 * scale }, () => {
	const rows = Array.from({ length: pick([1, 2, 3]) }, () => {
		const provider = pick(fleet);
		const { region: zones } = exporter.describeProvider(provider);
		return storedRow({
			provider,
			options: pick([
				null,
				{},
				zones ? { [zones.option]: pick(zones.known) } : { azure_resource: "x" },
			]),
		});
	});
	return {
		rows: rows.map(cells),
		wanted: [...buildProviderLockedRegions(rows)],
	};
});

const capped = [];
for (const fields of [
	{},
	{ maxRpm: 3, maxTpd: 1000 },
	{
		maxRpd: 10,
		maxTpm: 50,
		modelRateLimits: {
			[MODEL]: { maxRpm: 2, maxTpm: 0 },
			other: { maxRpd: 1 },
		},
	},
	{
		rateLimitMode: "lax",
		modelRateLimits: { [MODEL]: { maxRpd: 4, maxTpd: 9 } },
	},
]) {
	for (const [tokens, buckets, requests] of [
		[0, {}, [1]],
		[
			41.5,
			{
				[NOW - 30000]: "30",
				[NOW - 20000]: "2000",
				[NOW - 90000000]: "7",
				junk: "1",
			},
			[12, String(NOW - 5500)],
		],
		[7, { [NOW - 59500]: "60", [NOW - 1000]: "9" }, [4]],
	]) {
		const row = storedRow(fields);
		stub.commands = [];
		stub.reply = (args) =>
			args[0] === "eval"
				? requests
				: args[0] === "hgetall"
					? { ...buckets }
					: 1;
		const waits = await at(NOW, () =>
			getRateLimitedProviderKeys([row], undefined, MODEL),
		);
		const reads = stub.commands;
		stub.commands = [];
		await at(NOW, () => recordProviderKeyUsage(row, tokens, MODEL));
		const exempt = await at(NOW, () =>
			getRateLimitedProviderKeys(
				[row],
				() => ({ explicitProvider: true }),
				MODEL,
			),
		);
		capped.push({
			row: cells(row),
			tokens,
			buckets: Object.entries(buckets),
			requests,
			wait: waits.get(row.id) ?? null,
			exempt: !exempt.size && waits.size > 0,
			reads,
			writes: stub.commands.filter(([name]) =>
				/^(zadd|expire|hincrby)$/.test(name),
			),
		});
	}
}
save("endpoint-stored", {
	secrets: SECRETS,
	model: MODEL,
	now: NOW,
	providers: fleet.map((id) => ({
		id,
		credentials: exporter.describeProvider(id),
	})),
	opened: openCases,
	labels,
	choices,
	own,
	availabilities,
	locks,
	capped,
});

// --- gcp: service accounts ---

const tokens = [];
const realFetch = globalThis.fetch;
for (const [bits, form, answered] of [
	[2048, "pkcs8", { access_token: "ya29.one", expires_in: 3599 }],
	[2048, "pkcs1", { access_token: "ya29.two" }],
	[1024, "pkcs8", { access_token: 'odd "token"', expires_in: 100 }],
	[3072, "pkcs8", { access_token: "ya29.three", expires_in: 3600.5 }],
	[4096, "pkcs8", { access_token: "ya29.four", expires_in: -1 }],
	[1032, "pkcs8", { access_token: "ya29.five", expires_in: "3600" }],
]) {
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: bits });
	const pem = privateKey.export({ type: form, format: "pem" });
	const [, kind, der] = /-----BEGIN (.*)-----\n([^-]*)\n-----END/.exec(pem);
	const email = `robot-${bits}@golden.example.com`;
	let body;
	const text = JSON.stringify(answered);
	globalThis.fetch = async (_url, init) => {
		body = String(init.body);
		return new Response(text);
	};
	stub.commands = [];
	stub.reply = () => null;
	await at(NOW, () =>
		getGcpServiceAccountAccessToken(
			JSON.stringify({ client_email: email, private_key: pem }),
		),
	);
	const [, set] = stub.commands;
	tokens.push({
		kind,
		// The armour stays out of the file so that scanners do not take a throwaway key for a leak.
		der,
		email,
		now: NOW,
		body,
		answer: text,
		cacheKey: set[1],
		entry: set[2],
		ttl: Number(set[4]),
	});
}
const { privateKey: spare } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});
const account = {
	client_email: "robot@golden.example.com",
	private_key: spare.export({ type: "pkcs8", format: "pem" }),
};
const refusals = [];
for (const [status, answer] of [
	[400, '{"error":"invalid_grant","error_description":"secret"}'],
	[401, '{"error":"<script>"}'],
	[403, "not json"],
	[404, "null"],
	[500, '{"error":"invalid_grant"}'],
	[302, ""],
	[200, "{}"],
	[200, '{"access_token":""}'],
]) {
	globalThis.fetch = async () => new Response(answer, { status });
	const wanted = await getGcpServiceAccountAccessToken(
		JSON.stringify(account),
	).then(
		() => "none",
		(error) => `${error.status ?? 0} ${error.message}`,
	);
	refusals.push({ status, answer, wanted });
}
globalThis.fetch = realFetch;
save("endpoint-gcp", {
	secret: SECRETS[0],
	tokens,
	refusals,
});

console.log(
	`endpoint: ${mappings.length} mappings in ${plans.size} plans, ${keyCases.length} environments, ${choices.length} platform and ${own.length} own choices`,
);
process.exit(0);
