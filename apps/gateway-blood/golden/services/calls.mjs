// Golden cases for gateway.calls: services-calls.json. Every provider with every kind of credential, and every model at
// every one of its mappings, as the compiled TypeScript answers. Needs no server. Run through generate.sh.
import { writeFileSync } from "node:fs";

process.env.NODE_ENV = "development";
process.env.LOG_LEVEL = "fatal";
for (const name of Object.keys(process.env)) {
	if (name.startsWith("LLM_")) {
		delete process.env[name];
	}
}

const root = new URL("../../../../", import.meta.url);
const load = async (path) => await import(new URL(path, root).href);
const { models, providers, resolveVertexTokenType, getProviderDefinition } =
	await load("packages/models/dist/index.js");
const actions = await load("packages/actions/dist/index.js");
const { getUpstreamRequestId, getUpstreamClientRequestIdHeader } = await load(
	"packages/actions/dist/upstream-request-id.js",
);
const {
	getAzureCredentialBaseUrl,
	getAzureUpstreamModel,
	getCredentialSetting,
} = await load("apps/gateway/dist/chat/tools/resolve-platform-credential.js");
const { validateModelOutput } = await load(
	"apps/gateway/dist/lib/validate-model-output.js",
);
const { resolveModelDeployment } = await load(
	"apps/gateway/dist/lib/resolve-model-deployment.js",
);
const { shouldRedactProviderError } = await load(
	"apps/gateway/dist/lib/stealth-provider-errors.js",
);
const describe = await import("../../scripts/export/endpoints.mjs");
const calls = await import("../../scripts/export/calls.mjs");

const quiet = (step) => {
	try {
		return step();
	} catch (error) {
		return `! ${error.message}`;
	}
};

const SETTINGS = [
	"baseUrl",
	"project",
	"region",
	"tokenType",
	"resource",
	"accountId",
	"workspaceId",
	"unknown",
];
const VALUES = {
	baseUrl: ["https://own.example/v1//", "http://10.0.0.7:8080", "", "///"],
	project: ["project-a", ""],
	region: ["eu", "europe-west4"],
	tokenType: ["oauth", "api-key", "other"],
	resource: ["my-res", "bad.host", ""],
	accountId: ["0123456789abcdef0123456789abcdef", "nope"],
	workspaceId: ["ws-1"],
};
const OPTIONS = [
	{},
	{ azure_resource: "my-res", azure_deployment_name: "mine" },
	{ azure_resource: "bad/host", google_vertex_token_type: "oauth" },
	{ google_vertex_project_id: "project-b", google_vertex_token_type: "maybe" },
	{ azure_deployment_name: "", google_vertex_token_type: "api-key" },
];

const pick = (list, n) => list[n % list.length];

/** Rows as `tables.providerKey` has them, and requests on the environment. */
function* credentials(provider, seed) {
	for (const [i, baseUrl] of [undefined, ...VALUES.baseUrl].entries()) {
		yield {
			kind: "own",
			baseUrl,
			options: pick(OPTIONS, seed + i),
			row: { managed: false, provider, baseUrl: baseUrl ?? null },
		};
	}
	for (let i = 0; i < 5; i++) {
		const config = {};
		for (const [j, name] of Object.keys(VALUES).entries()) {
			if ((seed + i * 3 + j) % 3 === 0) {
				config[name] = pick(VALUES[name], seed + i + j);
			}
		}
		yield {
			kind: "managed",
			config,
			options: pick(OPTIONS, seed + i * 2),
			row: { managed: true, provider, baseUrl: null, config },
		};
	}
	const { required, optional } = getProviderDefinition(provider)?.env ?? {
		required: {},
	};
	const names = Object.entries({ ...required, ...optional }).filter(
		([key, name]) => key !== "apiKey" && name,
	);
	for (let i = 0; i < 6; i++) {
		const env = {};
		for (const [j, [key, name]] of names.entries()) {
			const some = VALUES[key] ?? ["x"];
			if ((seed + i + j) % 4 !== 0) {
				env[name] = pick(
					[
						pick(some, i),
						`${pick(some, i)}, ${pick(some, i + 1)}`,
						" , ",
						`a,${pick(some, i)},`,
					],
					seed + i,
				);
			}
			if ((i + j) % 3 === 0) {
				env[`${name}__${i % 2 ? "ENTERPRISE" : "PLANS"}`] = pick(some, i + 2);
			}
		}
		yield {
			kind: "environment",
			env,
			index: i % 3,
			variant: [undefined, "enterprise", "plans"][Math.floor(i / 2)],
		};
	}
}

function answer(provider, credential) {
	Object.assign(process.env, credential.env);
	try {
		const row = credential.row && { ...credential.row };
		if (row) {
			row.options = credential.options;
		}
		const source =
			credential.kind === "own"
				? { providerKey: row }
				: { managedKey: credential.kind === "managed" ? row : undefined };
		const options = {
			configIndex: credential.index ?? 0,
			variant: credential.variant,
		};
		const setting = (name) =>
			getCredentialSetting(provider, name, source, options);
		// How every endpoint puts the two together, first without and then with an address of its own.
		const [plain, regional] = [undefined, "https://region.example/"].map(
			(usual) =>
				actions.trimTrailingSlashes(
					source.providerKey?.baseUrl ??
						setting("baseUrl") ??
						usual ??
						actions.getProviderDefaultBaseUrl(provider),
				),
		);
		const tokenType = resolveVertexTokenType(
			"google-vertex",
			source.providerKey
				? (source.providerKey.options ?? undefined)
				: actions.managedCredentialOptions(source.managedKey),
			options.configIndex,
			row !== undefined,
			options.variant,
		);
		return {
			settings: Object.fromEntries(
				SETTINGS.map((name) => [name, setting(name)]).filter(
					([, value]) => value !== undefined,
				),
			),
			base: plain,
			regional,
			...(provider === "azure" && {
				azureBase: quiet(() =>
					actions.trimTrailingSlashes(
						getAzureCredentialBaseUrl(source, options),
					),
				),
				azureModel: getAzureUpstreamModel(source, "external"),
			}),
			...(provider === "google-vertex" && {
				tokenType,
				project:
					source.providerKey?.options?.google_vertex_project_id ??
					setting("project"),
			}),
		};
	} finally {
		for (const name of Object.keys(credential.env ?? {})) {
			delete process.env[name];
		}
	}
}

const ABOUTS = [
	{},
	{ requestId: "req-1" },
	{ requestId: "req-1", clientRequestId: "lgr_1" },
	{ clientRequestId: "lgr_2", tokenType: "oauth" },
	{ requestId: "req-2", decisionWireFormat: "gemini" },
];
const REQUEST_IDS = [
	null,
	"",
	" req_abc ",
	"two words",
	"a, b",
	"é",
	"x".repeat(128),
	"x".repeat(129),
];

// The last one is a carrier TypeScript has no entry for either.
const cases = [...providers.map(({ id }) => id), "some-carrier"].map(
	(id, seed) => ({
		id,
		known: id !== "some-carrier",
		stealth: shouldRedactProviderError(id),
		openAiPath: actions.getOpenAiV1Prefix?.(id),
		takesRequestId: getUpstreamClientRequestIdHeader(id) !== undefined,
		requestIds: REQUEST_IDS.map((value) =>
			getUpstreamRequestId(id, {
				get: (name) => (name === "x-request-id" ? value : null),
			}),
		),
		headers: ABOUTS.map((about) =>
			Object.entries(
				actions.getProviderHeaders(id, "$& token", {
					tokenType: "api-key",
					...about,
				}),
			),
		),
		credentials: [...credentials(id, seed)].map((credential) => {
			const { row: _, ...shown } = credential;
			return { ...shown, want: answer(id, credential) };
		}),
	}),
);

const places = [];
for (const model of models) {
	const names = [
		model.id,
		`${model.id}:`,
		`${model.id}:nowhere`,
		`x${model.id}`,
	];
	for (const [root, mapping] of model.providers.entries()) {
		names.push(...(mapping.regions ?? []).map(({ id }) => `${model.id}:${id}`));
		for (const name of new Set(names)) {
			const found = resolveModelDeployment(model, mapping, name);
			if (mapping.regions || name === model.id) {
				places.push([
					model.id,
					root,
					name,
					found
						? `${found.providerId}/${found.externalId}/${found.region ?? ""}`
						: null,
				]);
			}
		}
	}
}

const KINDS =
	"text image video embedding audio ocr transcription rerank decision search".split(
		" ",
	);
const outputs = [];
const seen = new Set();
for (const model of models) {
	const kind = JSON.stringify(model.output);
	if (!seen.has(kind)) {
		seen.add(kind);
		for (const accepted of [...KINDS.map((one) => [one]), ["image", "text"]]) {
			outputs.push([
				model.id,
				accepted,
				quiet(() => validateModelOutput(model, `p/${model.id}`, accepted)) ??
					null,
			]);
		}
	}
}
outputs.push([models[0].id, ["image"], null, "auto"]);

writeFileSync(
	`${process.env.TESTDATA}/services-calls.json`,
	`${JSON.stringify({
		abouts: ABOUTS,
		requestIds: REQUEST_IDS,
		providers: cases.map((one) => ({
			...one,
			access: one.known ? describe.describeProvider(one.id) : undefined,
			call: one.known ? calls.describe(one.id) : undefined,
		})),
		// The catalogue of the test has only what these need.
		models: models
			.filter(
				(model) =>
					model.providers.some(({ regions }) => regions) ||
					outputs.some(([id]) => id === model.id),
			)
			.map((model) => ({
				id: model.id,
				outputs: model.output,
				mappings: model.providers.map(
					({ providerId, externalId, regions, routableRoot }) => ({
						name: `${providerId}/${externalId}`,
						aggregate: Boolean(regions?.length && !routableRoot),
						regions: regions?.map((region) => [
							region.id,
							region.externalId ?? externalId,
						]),
					}),
				),
			})),
		places: places.filter(([id]) =>
			models
				.find((model) => model.id === id)
				.providers.some(({ regions }) => regions),
		),
		outputs,
	})}\n`,
);
// The packages open a Redis client on import, which would keep the process alive.
process.exit(0);
