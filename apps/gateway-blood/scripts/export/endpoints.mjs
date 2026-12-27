/**
 * Where a mapping is reached and how its credential travels, found by calling `getProviderEndpoint`,
 * `getProviderHeaders` and `getUpstreamModelId` with marker values.
 *
 * `describe(model, mapping)` gives a mapping's plan, `describeProvider(id)` the settings its
 * placeholders are filled from. `evaluate` is the reference for `src/endpoint.blood`: a plan is only
 * exported when it agrees with the TypeScript for random credentials.
 */
import { answersWithPictures } from "./images.mjs";

const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);

const {
	getCredentialInferenceLocation,
	getProviderDefinition,
	getProviderEnvVar,
	getRegionEnvVarSuffix,
	getRegionScopedDefaultRegion,
	regionEndpointRequiresWorkspaceId,
} = await importPackage("models/dist/index.js");
const { getProviderEndpoint } = await importPackage(
	"actions/dist/get-provider-endpoint.js",
);
const { getProviderHeaders } = await importPackage(
	"actions/dist/get-provider-headers.js",
);
const { providerCredentialSupportsServiceTier } = await importPackage(
	"actions/dist/apply-service-tier.js",
);
const { getProviderApiTransport, getUpstreamModelId } = await importPackage(
	"actions/dist/provider-api-format.js",
);
const { resolveVertexTokenType } = await importPackage(
	"models/dist/provider.js",
);

/**
 * Where each setting comes from, first hit first:
 * - `own`: the base URL stored with an organization's key
 * - `option.<name>`, `config.<name>`: what is stored with a key from the database
 * - `env.<key>`: the provider's variable for that key, for a credential from the environment
 * - `always.<key>`: the same, but read for every credential
 * - `zone.<key>`: the variable of the mapping's region first, then `env.<key>`
 * - `token.project_id`: the project named in the service account that is the credential
 * - `service.project_id`: the one named in the variable that holds the service account
 * - `=<text>`: a default
 * `:a,b` behind a source accepts only those values from it.
 *
 * `values` are the ones TypeScript treats differently, `host` marks a setting that picks the host
 * only, and `shape` what a value must look like to be used there. With `checked` it has to look like
 * that even where a base URL from the environment takes its place.
 */
const VERTEX_SITE = {
	host: true,
	shape: "label",
	checked: true,
	values: ["global", "eu", "us"],
};
const SETTINGS = {
	"google-vertex": {
		site: {
			from: [
				"option.google_vertex_region",
				"config.region:eu,us",
				"env.region:eu,us",
			],
			...VERTEX_SITE,
		},
		project: {
			from: [
				"config.project",
				"option.google_vertex_project_id",
				"env.project",
				"found.project",
			],
		},
		location: {
			from: [
				"config.region",
				"option.google_vertex_region",
				"env.region",
				"=global",
			],
		},
		tokenType: {
			from: [
				"option.google_vertex_token_type:api-key,oauth",
				"config.tokenType:api-key,oauth",
				"env.tokenType:api-key,oauth",
				"=api-key",
			],
			values: ["oauth"],
		},
	},
	quartz: {
		project: {
			from: [
				"config.project",
				"option.google_vertex_project_id",
				"env.project",
			],
		},
		location: { from: ["config.region", "env.region", "=global"] },
	},
	"vertex-openai": {
		project: {
			from: [
				"config.project",
				"option.vertex_openai_project_id",
				"token.project_id",
				"env.project",
			],
		},
		location: {
			from: [
				"config.region",
				"option.vertex_openai_region",
				"always.region",
				"=global",
			],
		},
	},
	"vertex-anthropic": {
		site: {
			from: [
				"config.region",
				"option.vertex_anthropic_region",
				"always.region",
				"=global",
			],
			...VERTEX_SITE,
		},
		project: {
			from: [
				"config.project",
				"env.project",
				"token.project_id",
				"service.project_id",
			],
		},
		location: {
			from: [
				"config.region",
				"option.vertex_anthropic_region",
				"always.region",
				"=global",
			],
		},
	},
	alibaba: {
		workspace: {
			from: [
				"config.workspaceId",
				"option.alibaba_workspace_id",
				"zone.workspaceId",
			],
			host: true,
			shape: "label",
		},
	},
	"aws-bedrock": {
		prefix: { from: ["option.aws_bedrock_region_prefix"] },
		commonPrefix: { from: ["config.region", "env.region", "=global."] },
	},
	"aws-mantle": {
		region: {
			from: ["config.region", "env.region", "=us-east-1"],
			host: true,
			values: ["global", "us"],
		},
	},
	azure: {
		resource: {
			from: ["config.resource", "option.azure_resource", "env.resource"],
			host: true,
			shape: "label",
		},
		deploymentType: {
			from: [
				"option.azure_deployment_type",
				"config.deploymentType",
				"always.deploymentType",
				"=ai-foundry",
			],
			values: ["openai"],
		},
		apiVersion: {
			from: [
				"option.azure_api_version",
				"config.apiVersion",
				"always.apiVersion",
				"=2024-10-21",
			],
		},
		useResponsesApi: {
			from: ["config.useResponsesApi", "always.useResponsesApi", "=true"],
			values: ["false"],
		},
		deployment: { from: ["option.azure_deployment_name"], model: true },
	},
	"azure-anthropic": {
		resource: {
			from: [
				"config.resource",
				"option.azure_anthropic_resource",
				"env.resource",
			],
			host: true,
			shape: "label",
		},
	},
	cloudflare: {
		account: {
			from: [
				"config.accountId",
				"option.cloudflare_account_id",
				"env.accountId",
			],
			host: true,
			shape: "account",
		},
	},
};

const VERTEX = "google-vertex";
/** What another provider that speaks Vertex' API goes by: Vertex' own variables (`buildVertexCompatibleEndpoint`). */
const VERTEX_GUEST = {
	vertexProject: {
		from: [
			"config.project",
			"option.google_vertex_project_id",
			"env.vertexProject",
		],
	},
	vertexLocation: {
		from: [
			"config.region",
			"option.google_vertex_region",
			"env.vertexRegion",
			"=global",
		],
	},
};

/** Takes the place of `apiVersion` where Azure is asked for pictures. */
const IMAGE_SETTINGS = {
	azure: {
		imageApiVersion: {
			from: [
				"option.azure_api_version",
				"config.apiVersion",
				"always.apiVersion",
				"=2025-04-01-preview",
			],
		},
	},
};

/** Whether the credential is a service account, for which Google hands out an access token. */
const isServiceAccount = (providerId) =>
	SETTINGS[providerId]?.project?.from.includes("token.project_id") ?? false;

/** What a base URL may contain for TypeScript to build on it differently. */
const BASE_PARTS = ["/openai/v1", "bedrock-mantle.", "bedrock-runtime."];

const WIRES = [
	["responses", /\/responses$/],
	["anthropic", /\/v1\/messages$|:(raw|streamRaw)Predict$/],
	["google", /:(generate|streamGenerate)Content$/],
	["converse", /\/converse(-stream)?$/],
	["agent", /\/v1\/agent$/],
];

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const TOKEN = "m-key/m";

const envKeys = (providerId) => {
	const { required, optional } = getProviderDefinition(providerId).env;
	if (providerId === VERTEX) {
		return { ...required, ...optional };
	}
	const { project, region } = envKeys(VERTEX);
	return {
		...required,
		...optional,
		vertexProject: project,
		vertexRegion: region,
	};
};

/** Gives every setting a provider demands from the environment a harmless value, unless it has one. */
export function prepareProbe(providers) {
	for (const { env } of providers) {
		for (const [key, name] of Object.entries(env.required)) {
			if (key !== "apiKey" && name) {
				process.env[name] ??=
					key === "baseUrl"
						? "http://probe"
						: key === "accountId"
							? ACCOUNT
							: "probe";
			}
		}
	}
}

/** Runs `body` with exactly `values` set of all the variables the provider reads. */
function withEnv(providerId, values, body) {
	const names = Object.values(envKeys(providerId)).filter(Boolean);
	const before = {};
	for (const name of Object.keys(process.env)) {
		if (names.some((own) => name === own || name.startsWith(`${own}__`))) {
			before[name] = process.env[name];
			delete process.env[name];
		}
	}
	Object.assign(process.env, values);
	try {
		return body();
	} finally {
		for (const name of Object.keys(values)) {
			delete process.env[name];
		}
		Object.assign(process.env, before);
	}
}

/**
 * What the chat handler asks for one attempt with `credential`: `{ kind: "environment" | "own" |
 * "managed", key, baseUrl, options, config, index, variant, env }`.
 */
export function ask(model, mapping, credential, stream) {
	const { providerId, region } = mapping;
	const database = credential.kind !== "environment";
	const options =
		credential.config && Object.keys(credential.config).length > 0
			? { ...credential.options, env_config: credential.config }
			: credential.options;
	const { index, variant } = credential;
	const transport = getProviderApiTransport(providerId, mapping.apiFormat);
	return withEnv(providerId, credential.env ?? {}, () => {
		const tokenType =
			transport !== "google-vertex"
				? undefined
				: providerId === "google-vertex"
					? resolveVertexTokenType(
							providerId,
							options,
							index,
							database,
							variant,
						)
					: "api-key";
		const upstream =
			(providerId === "azure" && options?.azure_deployment_name) ||
			getUpstreamModelId(providerId, model.id, mapping.externalId, region, {
				providerKeyOptions: options,
				skipEnvVars: database,
				configIndex: index,
				variant,
			});
		const google = ["google-ai-studio", "google-vertex", "quartz"];
		const url = getProviderEndpoint(
			providerId,
			credential.baseUrl,
			upstream,
			google.includes(transport) || isServiceAccount(providerId)
				? credential.key
				: undefined,
			stream,
			mapping.reasoning === true,
			false, // hasExistingToolCalls
			options,
			index,
			mapping.imageGenerations === true,
			region,
			database,
			model.id,
			tokenType,
			variant,
			mapping.apiFormat,
		);
		const {
			"x-request-id": _request,
			"Content-Type": _type,
			...headers
		} = getProviderHeaders(transport, credential.access ?? credential.key, {
			requestId: "request",
			tokenType,
		});
		return {
			url,
			model: upstream,
			headers: Object.entries(headers)
				.map(([name, value]) => `\r\n${name}: ${value}`)
				.join(""),
		};
	});
}

const attempt = (body) => {
	try {
		return body();
	} catch {
		return undefined;
	}
};

const FORMATS = new Set([
	...[undefined, "provider-native", "openai-chat-completions"],
	...["openai-responses", "google-vertex", "anthropic-messages"],
]);
/**
 * What `chat.ts` does with an `apiFormat` it does not know: the request goes to the provider's own address in OpenAI's words, and
 * the answer is read as OpenAI's.
 */
export const isUnknownFormat = (apiFormat) => !FORMATS.has(apiFormat);

const wireOf = (url, draws, apiFormat) => {
	if (draws) {
		return "image";
	}
	if (isUnknownFormat(apiFormat)) {
		return url.includes("/responses") ? "responses" : "openai";
	}
	const path = url.replace(/\?.*$/s, "");
	return WIRES.find(([, end]) => end.test(path))?.[0] ?? "openai";
};

/** The settings of a provider, or of these the ones that matter to a mapping that `draws` or does not. */
function settingsOf(providerId, draws, apiFormat) {
	const base = ["own", "config.baseUrl"];
	if (readsBaseUrl(providerId)) {
		base.push("env.baseUrl");
	}
	const { apiVersion, ...settings } = SETTINGS[providerId] ?? {};
	const addresses = {
		base: { from: base },
		// The region of a mapping that fits into no host is found out before the variable is read.
		...(settings.site && { ownBase: { from: ["own", "config.baseUrl"] } }),
	};
	if (apiFormat === VERTEX && providerId !== VERTEX) {
		return {
			...addresses,
			...Object.fromEntries(
				Object.entries(settings).filter(
					([name]) => name !== "project" && name !== "location",
				),
			),
			...VERTEX_GUEST,
		};
	}
	return {
		...addresses,
		...settings,
		...(apiVersion && draws !== true && { apiVersion }),
		...(draws !== false && IMAGE_SETTINGS[providerId]),
	};
}

const envBase = new Map();

/** Some providers declare a variable for their base URL that a chat never reads. */
function readsBaseUrl(providerId) {
	const name = envKeys(providerId).baseUrl;
	if (!envBase.has(providerId)) {
		const url =
			name &&
			withEnv(providerId, { [name]: "http://m-base-m" }, () =>
				attempt(() =>
					getProviderEndpoint(
						providerId,
						undefined,
						"model",
						'{"project_id":"p"}',
						false,
						false,
						false,
						{
							google_vertex_project_id: "p",
							azure_deployment_type: "ai-foundry",
						},
						0,
						false,
						undefined,
						false,
					),
				),
			);
		envBase.set(providerId, url?.startsWith("http://m-base-m") ?? false);
	}
	return envBase.get(providerId);
}

// Reference for `src/endpoint.blood`.

function projectOf(json) {
	const id = attempt(() => JSON.parse(json))?.project_id;
	return typeof id === "string" && id !== "" ? id : undefined;
}

/** One entry of a variable, `getProviderEnvValue`. */
function envValue(credential, name) {
	const { env = {}, index = 0, variant } = credential;
	const special = variant && env[`${name}__${variant.toUpperCase()}`];
	const values = (special || env[name] || "")
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
	return values[Math.min(index, values.length - 1)];
}

function read(source, mapping, credential) {
	const [place, only] = source.startsWith("=") ? [source] : source.split(":");
	if (place.startsWith("=")) {
		return place.slice(1);
	}
	const at = place.indexOf(".");
	const kind = at < 0 ? place : place.slice(0, at);
	const key = place.slice(at + 1);
	const environment = credential.kind === "environment";
	const name = envKeys(mapping.providerId)[key];
	let value;
	if (kind === "own") {
		value = credential.baseUrl;
	} else if (kind === "option") {
		value = credential.options?.[key];
	} else if (kind === "config") {
		value = credential.config?.[key];
	} else if (kind === "found") {
		value = credential.found;
	} else if (kind === "token") {
		value = projectOf(credential.key);
	} else if (kind === "service") {
		const { env = {}, variant } = credential;
		const own = envKeys(mapping.providerId).apiKey;
		value = projectOf(
			(variant && env[`${own}__${variant.toUpperCase()}`]) || env[own],
		);
	} else if (name && (environment || kind === "always")) {
		const { variant } = credential;
		const zone =
			kind === "zone" && mapping.region
				? `__${getRegionEnvVarSuffix(mapping.region)}`
				: undefined;
		const special = zone && variant && `${name}__${variant.toUpperCase()}`;
		value =
			(special &&
				envValue({ ...credential, variant: undefined }, special + zone)) ??
			(zone && envValue({ ...credential, variant: undefined }, name + zone)) ??
			envValue(credential, name);
	}
	return only && !only.split(",").includes(value) ? undefined : value;
}

const SHAPES = { label: /^[a-zA-Z0-9-]{1,64}$/, account: /^[0-9a-f]{32}$/ };

/** The first case whose tests hold, filled in; `{ error, isSetting }` when TypeScript throws. */
function fill(cases, settings, lookup, misshapen = {}) {
	const found = cases.find(({ when = [] }) =>
		when.every((test) => {
			const [, name, op, text] = /^(\w+)(?:([=~])(.*))?$/.exec(test);
			const value = lookup(name);
			if (value === undefined) {
				return false;
			}
			return op === "=" ? value === text : !op || value.includes(text);
		}),
	);
	if (found?.text === undefined) {
		return { error: found?.error, isSetting: found?.isSetting ?? false };
	}
	let refused;
	const text = found.text.replace(/\{(%?)(\w+)\}/g, (_, encoded, name) => {
		const value = lookup(name);
		const shape = SHAPES[settings[name]?.shape];
		if (value === undefined || (shape && !shape.test(value))) {
			refused ??= refusalOf(misshapen, name, value);
		}
		return encoded ? encodeURIComponent(value) : value;
	});
	return refused ?? { ...found, text };
}

/** What TypeScript says of a setting that has another shape than it must have. */
function refusalOf(misshapen, name, value) {
	const { error, isSetting = false } = misshapen[name] ?? {};
	return { error: error?.replaceAll(`{${name}}`, value), isSetting };
}

export function evaluate(plan, settings, mapping, credential, stream) {
	const lookup = (name) => {
		if (name === "key") {
			return credential.key;
		}
		if (name === "access") {
			return credential.access ?? credential.key;
		}
		for (const source of settings[name].from) {
			const value = read(source, mapping, credential);
			if (value) {
				return name === "base" ? value.replace(/\/+$/, "") : value;
			}
		}
		return undefined;
	};
	const picksHost = (name) =>
		plan.hosts.some(
			({ when = [], text = "" }) =>
				text.includes(`{${name}}`) ||
				when.some((test) => test.startsWith(`${name}=`)),
		);
	for (const [name, { shape, checked }] of Object.entries(settings)) {
		const value =
			checked &&
			picksHost(name) &&
			!credential.baseUrl &&
			!credential.config?.baseUrl &&
			lookup(name);
		if (value && !SHAPES[shape].test(value)) {
			return refusalOf(plan.misshapen ?? {}, name, value);
		}
	}
	const host = fill(plan.hosts, settings, lookup, plan.misshapen);
	if (host.text === undefined) {
		return host;
	}
	const url = fill(
		stream ? (plan.streams ?? plan.urls) : plan.urls,
		settings,
		(name) => (name === "host" ? host.text : lookup(name)),
	);
	if (url.text === undefined) {
		return url;
	}
	const headers = fill(plan.headers, settings, lookup);
	const model = plan.models
		? fill(plan.models, settings, lookup)
		: { text: mapping.externalId };
	return { url: url.text, model: model.text, headers: headers.text };
}

// Probing.

const marker = (name, shape) =>
	shape === "account" ? ACCOUNT : shape ? `m-${name}-m` : `m-${name}/m`;

/** Turns the markers in `text` back into placeholders. */
function template(text, settings) {
	let out = text;
	for (const [name, { shape }] of Object.entries({ ...settings, key: {} })) {
		const value = marker(name, shape);
		out = out
			.replaceAll(value, `{${name}}`)
			.replaceAll(encodeURIComponent(value), `{%${name}}`);
	}
	return out;
}

/** The values of a setting worth trying, special ones first: `{ test, value }`. */
function statesOf(name, { from, values = [], shape }) {
	const fallback = from.find((source) => source.startsWith("="))?.slice(1);
	const special = values.map((value) => ({ test: `${name}=${value}`, value }));
	const only = from[0].split(":")[1]?.split(",");
	if (only) {
		return [...special, { value: fallback }];
	}
	const any = { test: fallback ? undefined : name, value: marker(name, shape) };
	return fallback ? [...special, any] : [...special, any, {}];
}

const product = (settings) =>
	settings.reduce(
		(rows, setting) =>
			rows.flatMap((row) =>
				statesOf(...setting).map(({ test, value }) => ({
					when: test ? [...row.when, test] : row.when,
					values: { ...row.values, [setting[0]]: value },
				})),
			),
		[{ when: [], values: {} }],
	);

/** A database credential in which each of `values` stands where TypeScript looks first. */
function credentialWith(settings, values, baseUrl) {
	const credential = {
		kind: "managed",
		key: TOKEN,
		index: 0,
		baseUrl,
		options: {},
		config: {},
	};
	for (const [name, value] of Object.entries(values)) {
		if (value !== undefined) {
			const [place, key] = settings[name].from[0].split(":")[0].split(".");
			credential[place === "option" ? "options" : "config"][key] = value;
		}
	}
	return credential;
}

/** Leaves out every test and case that the later cases make superfluous. */
function shorten(rows) {
	const pick = (cases, values) =>
		cases.find(({ when }) =>
			when.every((test) => {
				const [name, value] = test.split("=");
				return value === undefined
					? values[name] !== undefined
					: values[name] === value;
			}),
		);
	const agrees = (cases) =>
		rows.every(({ values, text, error }) => {
			const found = pick(cases, values);
			return found && found.text === text && found.error === error;
		});
	let cases = rows.map(({ when, text, error, isSetting }) => ({
		when,
		text,
		error,
		isSetting,
	}));
	for (let at = 0; at < cases.length;) {
		const without = cases.toSpliced(at, 1);
		if (agrees(without)) {
			cases = without;
			continue;
		}
		for (const test of cases[at].when) {
			const looser = cases.with(at, {
				...cases[at],
				when: cases[at].when.filter((other) => other !== test),
			});
			if (agrees(looser)) {
				cases = looser;
			}
		}
		at++;
	}
	return cases;
}

const compact = (cases) =>
	cases.map(({ when, text, wire, error, isSetting }) => ({
		...(when.length > 0 && { when }),
		...(text !== undefined && { text }),
		...(wire && { wire }),
		...(error !== undefined && { error }),
		...(isSetting && { isSetting }),
	}));

export function probe(model, mapping, settings) {
	const own = Object.entries(settings).filter(
		([name]) => name !== "base" && name !== "ownBase",
	);
	const onPath = own.filter(([, setting]) => !setting.host);
	const rows = product(onPath);
	const answer = (values, baseUrl, stream) =>
		outcome(() =>
			ask(model, mapping, credentialWith(settings, values, baseUrl), stream),
		);
	const pathOf = (values, baseUrl, stream) => {
		const found = answer(values, baseUrl, stream);
		if (found.url === undefined) {
			return found;
		}
		const path = found.url.startsWith(baseUrl)
			? `{host}${found.url.slice(baseUrl.length)}`
			: found.url;
		return { text: template(path, settings) };
	};
	const urls = (stream) => {
		const usual = shorten(
			rows.map((row) => ({
				...row,
				...pathOf(row.values, "http://m-base", stream),
			})),
		);
		const odd = BASE_PARTS.flatMap((part) => {
			const base = part.startsWith("/")
				? `http://m-base${part}`
				: `http://${part}m-base`;
			const cases = shorten(
				rows.map((row) => ({ ...row, ...pathOf(row.values, base, stream) })),
			);
			return JSON.stringify(cases) === JSON.stringify(usual)
				? []
				: cases.map((found) => ({
						...found,
						when: [`base~${part}`, ...found.when],
					}));
		});
		return [...odd, ...usual].map((found) => ({
			...found,
			wire:
				found.text &&
				wireOf(found.text, answersWithPictures(mapping), mapping.apiFormat),
		}));
	};
	const plain = urls(false);
	const streams = urls(true);

	// The host is what stands before the path that a base URL of one's own would get.
	const base = "http://m-base";
	const first = rows.find(({ values }) => answer(values, base, false).url);
	if (!first) {
		return undefined;
	}
	const hosts = shorten(
		product(own.filter(([, setting]) => setting.host)).map((row) => {
			const values = { ...first.values, ...row.values };
			const path = answer(values, base, false).url.slice(base.length);
			const found = answer(values, undefined, false);
			if (!found.url?.endsWith(path)) {
				return { ...row, ...found };
			}
			const host = found.url.slice(0, found.url.length - path.length);
			return { ...row, text: template(host, settings) };
		}),
	);

	const said = rows
		.map((row) => ({ ...row, answer: answer(row.values, base, false) }))
		.filter((row) => row.answer.url);
	// What it says of a setting whose shape it does not take.
	const misshapen = Object.fromEntries(
		own
			.filter(([, { shape }]) => shape)
			.map(([name]) => {
				const values = { ...first.values, [name]: "m.odd" };
				const { error, isSetting } = answer(values, undefined, false);
				return [
					name,
					{
						error: error?.replaceAll("m.odd", `{${name}}`),
						...(isSetting && { isSetting }),
					},
				];
			})
			.filter(([, { error }]) => error !== undefined),
	);
	const models = shorten(
		said.map((row) => ({
			...row,
			text: template(row.answer.model, settings),
		})),
	);
	const headers = shorten(
		said.map((row) => ({
			...row,
			text: row.answer.headers.replaceAll(TOKEN, "{access}"),
		})),
	);
	return {
		hosts: compact([{ when: ["base"], text: "{base}" }, ...hosts]),
		urls: compact(plain),
		...(JSON.stringify(plain) !== JSON.stringify(streams) && {
			streams: compact(streams),
		}),
		...((models.length !== 1 || models[0].text !== mapping.externalId) && {
			models: compact(models),
		}),
		headers: compact(headers),
		...(Object.keys(misshapen).length > 0 && { misshapen }),
	};
}

/** `x-request-id` is sent to every provider, this one only to those that document it. */
function clientRequestIdHeader(mapping) {
	const transport = getProviderApiTransport(
		mapping.providerId,
		mapping.apiFormat,
	);
	const headers = getProviderHeaders(transport, TOKEN, {
		clientRequestId: "m-client",
	});
	return Object.keys(headers).find((name) => headers[name] === "m-client");
}

/** A generator of numbers below 1 that gives the same ones on every run. */
export function dice(seed) {
	let state = seed;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

const SAMPLES = {
	project_id: ["proj-token"],
	baseUrl: ["https://one.example.com/", "https://two.example.com/x"],
	region: ["eu", "us", "global", "us-west-2", "europe-west4", "bad.region"],
	tokenType: ["oauth", "api-key", "other"],
	deploymentType: ["openai", "ai-foundry"],
	useResponsesApi: ["false", "true"],
	apiVersion: ["2025-01-01", "a b/c"],
	accountId: [ACCOUNT, "not-an-account"],
	resource: ["my-resource", "bad.resource"],
	workspaceId: ["ws-1", "bad.workspace"],
	aws_bedrock_region_prefix: ["us.", "eu."],
};

/** Any credential the mapping's provider could have, drawn with `roll`. */
export function randomCredential(mapping, settings, roll) {
	const { providerId, region } = mapping;
	const pick = (list) => list[Math.floor(roll() * list.length)];
	const sample = (key) =>
		pick(
			SAMPLES[key] ??
				Object.entries(SAMPLES).find(([name]) =>
					key.endsWith(name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)),
				)?.[1] ?? [`some-${key.replaceAll("_", "-")}`],
		);
	const share = roll();
	const some = (keys) =>
		Object.fromEntries(
			keys.filter(() => roll() < share).map((key) => [key, sample(key)]),
		);
	const kind = pick(["environment", "own", "managed"]);
	const own = envKeys(providerId);
	const names = Object.keys(own).filter((key) => key !== "apiKey");
	const account = (project) =>
		JSON.stringify(project && { project_id: project });
	const service = isServiceAccount(providerId);
	const env = {};
	for (const key of names) {
		for (const suffix of [
			"",
			"__ENTERPRISE",
			...(region ? [`__${getRegionEnvVarSuffix(region)}`] : []),
		]) {
			if (own[key] && roll() < share) {
				env[own[key] + suffix] =
					roll() < 0.3 ? `${sample(key)}, ${sample(key)}` : sample(key);
			}
		}
	}
	if (service && roll() < 0.5) {
		env[own.apiKey] = account("proj-service");
	}
	const optionNames = Object.values(settings)
		.flatMap(({ from }) => from)
		.filter((source) => source.startsWith("option."))
		.map((source) => source.slice(7).split(":")[0]);
	return {
		kind,
		key: service
			? roll() < 0.5
				? account("proj-token")
				: account(null)
			: `sk-${Math.floor(roll() * 1e6)}`,
		...(service && { access: "ya29.token" }),
		index: kind === "environment" ? pick([0, 0, 1, 2]) : 0,
		variant: roll() < 0.3 ? "enterprise" : undefined,
		env,
		...(kind === "own" && {
			...(roll() < 0.3 && { baseUrl: sample("baseUrl") }),
			options: some([...new Set(optionNames)]),
		}),
		...(kind === "managed" && {
			...(roll() < 0.3 && { options: some([...new Set(optionNames)]) }),
			config: some([...new Set([...names, "baseUrl"])]),
		}),
	};
}

/** Whether filling in the plan gives what the TypeScript gives. */
function agrees(model, mapping, plan, settings, rounds = 80) {
	const roll = dice(mapping.externalId.length + 7);
	for (let round = 0; round < rounds; round++) {
		const credential = randomCredential(mapping, settings, roll);
		const stream = round % 2 === 1;
		const wanted = outcome(() => ask(model, mapping, credential, stream));
		const got = evaluate(plan, settings, mapping, credential, stream);
		if (JSON.stringify(wanted) !== JSON.stringify(got)) {
			if (process.env.DEBUG_ENDPOINTS) {
				console.error(mapping.providerId, mapping.region, model.id, {
					credential,
					wanted,
					got,
				});
			}
			return false;
		}
	}
	return true;
}

/**
 * How to reach `mapping`, one of `expandAllProviderRegions`: cases for the host, the URL (`streams`
 * only when they go elsewhere), the credential's header lines and the model name sent, or `undefined`
 * when the settings above do not explain what TypeScript does.
 */
export function describe(model, mapping) {
	// A carrier the catalogue does not know is called like an organization's own provider, at the address of its claim.
	if (!getProviderDefinition(mapping.providerId)) {
		return describe(model, { ...mapping, providerId: "custom" });
	}
	const settings = settingsOf(
		mapping.providerId,
		mapping.imageGenerations === true,
		mapping.apiFormat,
	);
	const plan = probe(model, mapping, settings);
	if (
		plan?.models &&
		mapping.providerId === "aws-bedrock" &&
		mapping.apiFormat === VERTEX
	) {
		// One setting is both the place in Vertex' address and what stands before the name, which no API changes.
		const { models } = describe(model, {
			...mapping,
			apiFormat: "openai-responses",
		});
		return { ...plan, models, clientRequestIdHeader: undefined };
	}
	if (plan && settings.ownBase && !agrees(model, mapping, plan, settings)) {
		plan.hosts = plan.hosts.map((one) =>
			one.text === "{base}" ? { ...one, when: ["ownBase"] } : one,
		);
	}
	if (!plan || !agrees(model, mapping, plan, settings)) {
		return undefined;
	}
	const [platform, own] = ["platform", "byok"].map((source) =>
		getCredentialInferenceLocation(mapping.providerId, mapping.region, {
			source,
		}),
	);
	const whole = "https://whole.example/x/chat/completions/";
	return {
		...plan,
		takesWholeUrls:
			attempt(() => ask(model, mapping, { key: TOKEN, baseUrl: whole }, false))
				?.url === whole || undefined,
		clientRequestIdHeader: clientRequestIdHeader(mapping),
		...(own !== platform &&
			mapping.providerId !== "llmgateway" && { ownInferenceLocation: own }),
	};
}

/** Whether a credential of another than the default region carries no processing tier. */
export const bindsTiers = (providerId) =>
	!providerCredentialSupportsServiceTier(providerId, { region: "elsewhere" });

/** A provider's credentials: its variables, where its settings come from and how regions bind keys. */
export function describeProvider(providerId) {
	const { env, regionConfig } = getProviderDefinition(providerId);
	const { apiKey, ...required } = env.required;
	if (!apiKey) {
		// Only an organization's own keys reach it.
		return providerId === "custom"
			? {
					apiKey: "",
					required: [],
					settings: {
						...settingsOf(providerId),
						// Its keys never come out of a variable.
						...Object.fromEntries(
							Object.entries(VERTEX_GUEST).map(([name, { from }]) => [
								name,
								{ from: from.filter((source) => !source.startsWith("env.")) },
							]),
						),
					},
					serviceAccount: false,
				}
			: undefined;
	}
	const { apiKey: _, ...variables } = envKeys(providerId);
	return {
		apiKey,
		fallbackApiKey: env.fallbackApiKey,
		required: Object.values(required).filter(Boolean),
		variables: Object.fromEntries(
			Object.entries(variables).filter(([, name]) => name),
		),
		settings: {
			...settingsOf(providerId),
			...(providerId !== VERTEX && VERTEX_GUEST),
		},
		serviceAccount: isServiceAccount(providerId),
		bindsTiers: bindsTiers(providerId) || undefined,
		...(regionConfig && {
			region: {
				option: regionConfig.optionsKey,
				default: regionConfig.defaultRegion,
				scoped: getRegionScopedDefaultRegion(providerId) !== undefined,
				known: regionConfig.regions.map(({ id }) => id),
				needsWorkspace: regionConfig.regions
					.map(({ id }) => id)
					.filter((id) => regionEndpointRequiresWorkspaceId(providerId, id)),
			},
		}),
	};
}

/** What TypeScript throws when it looks for the address of a mapping, whatever is set for its provider. */
export function whyNowhere(model, mapping) {
	const settings = settingsOf(mapping.providerId, false, mapping.apiFormat);
	const values = Object.fromEntries(
		Object.keys(settings).map((name) => [name, "p"]),
	);
	const credential = credentialWith(settings, values, "http://probe");
	const { error } = outcome(() => ask(model, mapping, credential, true));
	if (error === undefined) {
		throw new Error(`${mapping.providerId} has an address after all`);
	}
	return error;
}

export { getProviderEnvVar, settingsOf };
/** What `body` gives, or what it says when it throws and whether it blames a setting of the key. */
function outcome(body) {
	try {
		return body();
	} catch (error) {
		return {
			error: error.message,
			isSetting: error.name === "ProviderConfigError",
		};
	}
}
