// Goldens for the rules endpoints and chats share: address ranges, IAM, compliance, the licence and the EU.
import { generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";

import { describeProvider, euHosts } from "../../scripts/export/rules.mjs";

const { WT, TESTDATA } = process.env;
const dist = async (path) => await import(`${WT}/${path}`);

const { ipMatchesCidr, isIpAllowedByIamRules } = await dist(
	"packages/shared/dist/client-ip.js",
);
const licences = await dist("packages/shared/dist/enterprise-license.js");
const { validateRequestModelAccess } = await dist(
	"apps/gateway/dist/lib/iam.js",
);
const compliance = await dist("apps/gateway/dist/lib/compliance.js");
const eu = await dist("apps/gateway/dist/lib/eu-mode.js");
const residency = await dist("packages/actions/dist/index.js");
const account = await dist("apps/gateway/dist/lib/organization-access.js");
const sessions = await dist("apps/gateway/dist/lib/end-user-session.js");
const { validateSource } = await dist(
	"apps/gateway/dist/chat/tools/validate-source.js",
);
const db = await dist("packages/db/dist/index.js");
const { getModelAliases, getModelDenyRefs, models, providers } = await dist(
	"packages/models/dist/index.js",
);

const SCALE = Number(process.env.GOLDEN_SCALE ?? 1);
let state = Number(process.env.GOLDEN_SEED ?? 7);
const random = () => {
	state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
	return state / 2_147_483_648;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const some = (list, chance = 0.4) => list.filter(() => random() < chance);
const save = (name, value) => {
	const text = `${JSON.stringify(value)}\n`;
	writeFileSync(`${TESTDATA}/services-${name}.json`, text);
	console.log(`services-${name}: ${text.length} bytes`);
};
/** What a call throws, as the caller sees it. */
const refusal = (step) => {
	try {
		return { value: step() ?? null };
	} catch (error) {
		return {
			status: error.status,
			message: error.message,
			code: error.code ?? null,
		};
	}
};

// Address ranges.
const V4 = [
	"10.0.0.1",
	"010.0.0.1",
	"0x0a.0.0.1",
	"10.1",
	"10.0.1",
	"167772161",
];
const ADDRESSES = [
	...V4,
	...["0", "00", "08.1.1.1", "0x", "0x1", "256.1.1.1", "1.2.3.4.5", "1..2.3"],
	...["", " 10.0.0.1", "4294967295", "4294967296", "1.16777215", "1.16777216"],
	...["1.2.65535", "1.2.65536", "0x7f.1", "203.0.113.7", "1.2.3.4%eth0", "a"],
	...["::", "::1", "1::", "::ffff:10.0.0.1", "::10.0.0.1", "::ffff:a00:1"],
	...["2001:db8::1", "2001:DB8:0:0:0:0:0:1", "2001:db8:::1", "1::2::3", ":1"],
	...[
		"1:2:3:4:5:6:7:8",
		"1:2:3:4:5:6:7:8:",
		"1:2:3:4:5:6:7",
		"1:2:3:4::5:6:7:8",
	],
	...["::1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7:8::", "1:2:3:4:5:6:7:8:9", "00001::"],
	...[
		"12345::",
		"fe80::1%eth0",
		"fe80::1%",
		"fe80::1%e-0",
		"1:2:3:4:5:6:1.2.3.4",
	],
	...["1::1.2.3.4", "::ffff:010.0.0.1", "::ffff:0x0a.0.0.1", "::1:1.2.3.4"],
	...["::ffff:1.2.3", "::ffff:1.2.3.256", "1:2:3:4:5:6:7:1.2.3.4", "1.2.3.4::"],
	...["::ffff:1.2.3.4%x", "::1.2.3.4%x", "::fffe:1.2.3.4", "g::", "1:", "::1:"],
];
const PREFIXES = [
	"0",
	"8",
	"24",
	"32",
	"33",
	"128",
	"129",
	"",
	" 8 ",
	"-1",
	"-0",
];
PREFIXES.push("2.5", "0x8", "1e1", "a", "8/9", "Infinity", "112", "96", "10.5");
const ranges = [];
for (const client of ADDRESSES) {
	ranges.push([client, `${client}/0`], [client, client]);
	for (let i = 0; i < 12; i++) {
		ranges.push([client, `${pick(ADDRESSES)}/${pick(PREFIXES)}`]);
	}
}
for (const prefix of PREFIXES) {
	for (const [client, range] of [
		["10.0.0.1", "10.0.0.2"],
		["2001:db8::1", "2001:db8::ffff"],
	]) {
		ranges.push([client, `${range}/${prefix}`]);
	}
}

// IAM.
const PROVIDERS = ["openai", "azure", "anthropic", "google-vertex", "custom"];
const CIDRS = [["203.0.113.0/24"], ["10.0.0.0/8", "::/0"], [], ["bad"], [7]];
const aliased = models.filter((model) => model.aliases?.length).slice(0, 4);
const ruleOf = (type, model) => {
	const refs = [model.id, "other", "acme/house", ...getModelAliases(model.id)];
	return {
		id: `rule-${Math.floor(random() * 90) + 10}`,
		ruleType: type,
		status: "active",
		ruleValue: {
			allow_models: () => pick([{ models: some(refs) }, {}]),
			deny_models: () => pick([{ models: some(refs, 0.15) }, {}]),
			allow_providers: () =>
				pick([{ providers: some([...PROVIDERS, "custom:acme"], 0.6) }, {}]),
			deny_providers: () =>
				pick([{ providers: some([...PROVIDERS, "custom:acme"], 0.2) }, {}]),
			allow_pricing: () =>
				pick([
					{ pricingType: pick(["free", "paid"]) },
					{ maxInputPrice: pick([0, 1e-6, 0.5, 2, "1", null]) },
					{ maxOutputPrice: pick([0, 0.000002, 3]) },
					{},
				]),
			deny_pricing: () => pick([{ pricingType: pick(["free", "paid"]) }, {}]),
			allow_ip_cidrs: () => ({ ipCidrs: pick(CIDRS) }),
			deny_ip_cidrs: () => ({ ipCidrs: pick(CIDRS) }),
		}[type](),
	};
};
const TYPES = [
	...["allow_models", "deny_models", "allow_providers", "deny_providers"],
	...["allow_pricing", "deny_pricing", "allow_ip_cidrs", "deny_ip_cidrs"],
];
const rulesOf = (model, most) =>
	Array.from({ length: Math.floor(random() * most) }, () =>
		ruleOf(pick(TYPES), model),
	);
const asRow = (rule) => [
	rule.id,
	...[null, null, "owner", rule.ruleType, rule.ruleValue, "active"],
];
const access = [];
for (let i = 0; i < 450 * SCALE; i++) {
	const known = random() < 0.4 ? pick(aliased) : { id: "house" };
	const model = {
		id: known.id,
		free: random() < 0.3,
		providers: some(PROVIDERS, 0.6).map((providerId) => ({
			providerId,
			inputPrice: pick([undefined, "0", "0.000001", "1.50", "2"]),
			outputPrice: pick([undefined, "0", "0.000002", "4"]),
		})),
	};
	const calm = random() < 0.4;
	const iamRules = {
		team: calm ? [] : rulesOf(model, 3),
		member: calm ? [] : rulesOf(model, 3),
		key: rulesOf(model, calm ? 2 : 4),
	};
	const requestedProvider = random() < 0.4 ? pick(PROVIDERS) : undefined;
	const request = {
		requestedProvider,
		customProviderName:
			requestedProvider === "custom" && random() < 0.8 ? "acme" : undefined,
		requestedModelAlias:
			random() < 0.3
				? pick([...getModelAliases(model.id), "stranger"])
				: undefined,
		clientIp: pick([undefined, "203.0.113.7", "10.2.3.4", "::1"]),
		smartRouting: random() < 0.2,
		applicableRuleTypes:
			random() < 0.15
				? ["allow_providers", "deny_providers", "deny_ip_cidrs"]
				: undefined,
	};
	const restriction =
		random() < 0.25
			? {
					mode: pick(["allow", "deny"]),
					providers: some(PROVIDERS, 0.5),
					models: some([model.id, "other"], 0.2),
					mappings: some([`openai/${model.id}`], 0.3),
				}
			: null;
	const scope =
		random() < 0.2
			? pick([
					{ models: some([model.id, "auto", ...getModelAliases(model.id)]) },
					{},
				])
			: undefined;
	const result = await validateRequestModelAccess({
		apiKey: {
			id: "key",
			keyType: "user",
			...(scope ? { endUserSession: { scope } } : {}),
		},
		organizationId: "organization",
		providerAccessRestriction: restriction,
		requestedModel: model.id,
		activeModelInfo: model,
		iamRules,
		...request,
	});
	access.push({
		model,
		aliases: getModelAliases(model.id),
		request,
		restriction,
		session: scope ? { models: scope.models ?? null } : null,
		rules: {
			team: iamRules.team.map(asRow),
			member: iamRules.member.map(asRow),
			key: iamRules.key.map(asRow),
		},
		addressAllowed: isIpAllowedByIamRules(iamRules.key, request.clientIp),
		allowed: result.allowed,
		reason: result.allowed ? null : result.reason,
		providers: result.allowed ? [...new Set(result.allowedProviders)] : null,
	});
}
save("access", {
	ranges: ranges.map(([ip, cidr]) => [ip, cidr, ipMatchesCidr(ip, cidr)]),
	access,
});

// Compliance.
const claims = [];
const claim = (id, kind, values) =>
	claims.push({
		...{ id, kind, name: null, baseUrl: null, description: null },
		...{ website: null, termsUrl: null, privacyPolicyUrl: null },
		...{ statusPageUrl: null, legalEntity: null, headquarters: null },
		...{ apiTraining: null, promptLogging: null, retentionPeriod: null },
		...{ gdpr: null, soc2: null, iso27001: null, hipaa: null },
		...values,
	});
claim("openai", "catalogue", { gdpr: false, soc2: 0, iso27001: true });
claim("mistral", "catalogue", { hipaa: true });
claim("groq", "catalogue", {});
claim("cerebras", "catalogue", { soc2: 1, headquarters: "XX" });
claim("deepinfra", "custom", { baseUrl: "https://a.example", soc2: 2 });
claim("carrier", "custom", {
	...{ name: "Carrier", baseUrl: "https://c.example", headquarters: "DE" },
	...{ apiTraining: false, promptLogging: false, retentionPeriod: "0 days" },
	...{ gdpr: true, soc2: 2, iso27001: true },
});
claim("nowhere", "custom", { name: "Without address" });
db.cdb.select = () => ({ from: () => ({ where: async () => claims }) });
const effectiveProviders = await db.getEffectiveProviders();
const FLAGS = [
	...["requireSoc2", "requireSoc2Type2", "requireIso27001"],
	...["requireSoc2OrIso27001", "requireGdpr", "blockApiTraining"],
	...["blockPromptLogging", "zeroDataRetention", "blockStealthProviders"],
];
const judged = [
	...providers.map(({ id }) => id),
	"carrier",
	"nowhere",
	"custom",
];
const policyOf = (provider, model) => ({
	enabled: random() < 0.9,
	...Object.fromEntries(some(FLAGS, 0.15).map((flag) => [flag, true])),
	...(random() < 0.2 ? { allowedCountries: some(["US", "DE", "CN"]) } : {}),
	...(random() < 0.2
		? { blockedProviders: some([provider, "x", "custom:acme"]) }
		: {}),
	...(random() < 0.2
		? { allowedProviders: some([provider, "x", "custom:acme"], 0.6) }
		: {}),
	...(random() < 0.2
		? { blockedModels: some([...getModelDenyRefs(model), "acme/house"], 0.3) }
		: {}),
	...(random() < 0.2
		? { allowedModels: some([model, "x", "acme/house"], 0.6) }
		: {}),
});
const verdicts = [];
for (let i = 0; i < 450 * SCALE; i++) {
	const provider = judged[i % judged.length];
	const model = pick([
		"house",
		...aliased.map(({ id }) => id),
		aliased[0].aliases[0],
	]);
	const organization = {
		id: "o",
		plan: "free",
		retentionLevel: pick(["retain", "none"]),
		providerCompliancePolicy: random() < 0.8 ? policyOf(provider, model) : null,
	};
	const key = {
		providerCompliancePolicy: random() < 0.4 ? policyOf(provider, model) : null,
	};
	const policy = compliance.getActiveCompliancePolicy(organization, key);
	const isOwn = random() < 0.5;
	const context = {
		effectiveProviders,
		mappingDataPolicy: pick([
			...[undefined, undefined, { apiTraining: true }],
			{ promptLogging: false, retentionPeriod: "0 days" },
		]),
		ownKeyProviders: isOwn ? undefined : new Set(),
		...(provider === "custom" && random() < 0.8
			? { customProviderName: "acme" }
			: {}),
		customAttestation:
			provider === "custom"
				? pick([
						null,
						{ apiTraining: false, soc2: 2, headquarters: "DE" },
						{ promptLogging: false, retentionPeriod: "0 days", gdpr: true },
					])
				: undefined,
	};
	verdicts.push({
		...{ provider, model, isOwn },
		organization: organization.providerCompliancePolicy,
		key: key.providerCompliancePolicy,
		retentionLevel: organization.retentionLevel,
		mapping: context.mappingDataPolicy ?? null,
		customName: context.customProviderName ?? null,
		attestation: context.customAttestation ?? null,
		denyRefs: getModelDenyRefs(model),
		effectiveRetention: compliance.getEffectiveRetentionLevel(
			organization,
			key,
		),
		blocksTraining: compliance.blocksApiTraining(policy),
		verdict: policy && {
			provider: compliance.isProviderIdCompliant(provider, policy, context),
			model: compliance.isModelIdCompliant(model, policy, context),
			reasons: compliance.getComplianceFailureReasons(
				provider,
				model,
				policy,
				context,
			),
			ownKey:
				compliance.ownKeyBlockReason(
					[{ providerId: provider, dataPolicy: context.mappingDataPolicy }],
					policy,
					{ ...context, ownKeyProviders: undefined },
				) ?? null,
			message: compliance.complianceBlockMessage(model),
		},
	});
}
save("compliance", {
	providers: providers.map((provider) => ({
		id: provider.id,
		name: provider.name,
		rules: describeProvider(provider),
	})),
	claims: claims.map(Object.values),
	aliases: aliased.map(({ id, aliases }) => ({ id, aliases })),
	verdicts,
});

// The licence.
const pem = (key) => key.export({ type: "spki", format: "pem" });
const der = (key) =>
	key.export({ type: "spki", format: "der" }).toString("base64");
const classical = generateKeyPairSync("ed25519");
const postQuantum = generateKeyPairSync("ml-dsa-65");
const keys = {
	old: {
		ed25519: pem(classical.publicKey),
		retiresAt: "2028-01-01T00:00:00.000Z",
	},
	new: {
		ed25519: pem(classical.publicKey),
		mlDsa65: pem(postQuantum.publicKey),
	},
};
const START = 1_798_000_000;
const good = {
	iss: "https://llmgateway.io",
	aud: "llmgateway-enterprise",
	ver: 1,
	kind: "enterprise",
	jti: "licence",
	sub: "customer",
	organizationId: "o1",
	iat: START,
	exp: START + 1000,
	entitlements: ["enterprise"],
	maxSeats: 5,
};
const base64 = (value) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");
const token = (kid, claims, change = {}) => {
	const alg = change.alg ?? (kid === "new" ? "EdDSA+ML-DSA-65" : "EdDSA");
	const input = `${base64({ alg, typ: change.typ ?? "JWT", kid })}.${base64(claims)}`;
	const parts = [sign(null, Buffer.from(input), classical.privateKey)];
	if (kid === "new") {
		parts.push(sign(null, Buffer.from(input), postQuantum.privateKey));
	}
	const signature = Buffer.concat(parts);
	if (change.flip !== undefined) {
		signature[change.flip] ^= change.bit ?? 1;
	}
	return `${input}.${signature.subarray(0, change.cut).toString("base64url")}`;
};
const { organizationId: _, ...forAll } = good;
const tokens = {
	missing: "",
	noise: "a.b.c",
	short: "a.b",
	hybrid: token("new", good),
	another: token("new", { ...good, jti: "é😀" }),
	features: token("new", {
		...good,
		entitlements: ["skills", "enterprise", "sso", "unknown", "sso"],
	}),
	"first half": token("new", good, { flip: 3 }),
	challenge: token("new", good, { flip: 64 + 5 }),
	response: token("new", good, { flip: 64 + 48 + 1700, bit: 16 }),
	hints: token("new", good, { flip: 64 + 3309 - 1 }),
	cut: token("new", good, { cut: 3000 }),
	downgraded: token("new", good, { cut: 64, alg: "EdDSA" }),
	old: token("old", good),
	"old as hybrid": token("old", good, { alg: "EdDSA+ML-DSA-65" }),
	"old broken": token("old", good, { flip: 40 }),
	"old type": token("old", good, { typ: "jwt" }),
	stranger: token("other", good),
	"for all": token("old", {
		...forAll,
		kind: "white_label",
		entitlements: ["enterprise", "white_label"],
	}),
};
for (const [name, change] of Object.entries({
	"not yet": { nbf: START + 500 },
	"starts after its end": { nbf: START + 5000 },
	"float start": { nbf: 1.5 },
	"no organization": { organizationId: "" },
	"for all, named": { kind: "white_label" },
	"other kind": { kind: "trial" },
	"other issuer": { iss: "x" },
	"other audience": { aud: ["llmgateway-enterprise"] },
	"other version": { ver: 2 },
	"no id": { jti: "" },
	"no customer": { sub: 3 },
	"ends before it is issued": { exp: START - 1 },
	"no entitlement": { entitlements: [] },
	"odd entitlement": { entitlements: ["enterprise", 1] },
	"no seats": { maxSeats: 0 },
	"half a seat": { maxSeats: 1.5 },
})) {
	tokens[name] = token("old", { ...good, ...change });
}
const DAY = 86_400_000;
const TIMES = [
	...[START * 1000, (START + 600) * 1000, (START + 1000) * 1000 - 1],
	...[(START + 1000) * 1000, (START + 1000) * 1000 + 7 * DAY - 1],
	...[(START + 1000) * 1000 + 7 * DAY, Date.parse("2028-01-01T00:00:00Z")],
];
const CHOSEN = [null, [], ["sso", "skills", "nothing"], ["shared_sessions"]];
const licenceCases = Object.entries(tokens).map(([name, value]) => ({
	name,
	token: value,
	at: TIMES.map((now) => {
		const status = licences.evaluateEnterpriseLicense(
			value,
			new Date(now),
			keys,
		);
		const of = (id, plan, enterpriseFeatures, hosted) =>
			licences.getOrganizationEnterpriseFeaturesForLicense(
				status,
				{ id, plan, enterpriseFeatures },
				hosted,
			);
		return {
			now,
			status: status.status,
			enabled: status.enterpriseEnabled,
			features: status.features,
			covers: [
				["o1", "enterprise"],
				["o2", "enterprise"],
				["o1", "pro"],
			].map(([id, plan]) =>
				licences.hasOrganizationEnterpriseAccessForLicense(status, id, plan),
			),
			granted: CHOSEN.flatMap((chosen) =>
				[true, false].map((hosted) => of("o1", "enterprise", chosen, hosted)),
			),
		};
	}),
}));
save("licence", {
	keys: Object.entries(keys).map(([id, key]) => ({
		id,
		ed25519: der(classical.publicKey),
		mlDsa: key.mlDsa65 ? der(postQuantum.publicKey) : null,
		retiresMs: key.retiresAt ? Date.parse(key.retiresAt) : null,
	})),
	chosen: CHOSEN,
	cases: licenceCases,
});

// The EU.
process.env.GATEWAY_REGION = "eu";
const URLS = [
	...euHosts.map((host) => `https://${host}/v1/chat/completions`),
	...["eu-central-1", "eu-west-2", "us-east-1", "eu-south-2"].flatMap(
		(name) => [
			`https://bedrock-runtime.${name}.amazonaws.com`,
			`https://bedrock-runtime.${name}.amazonaws.com/model/eu.a.b-v1%3A0/converse`,
			`https://bedrock-runtime.${name}.amazonaws.com/model/global.a.b/invoke`,
			`https://bedrock-mantle.${name}.api.aws/v1/messages`,
		],
	),
	"https://bedrock-runtime.eu-west-1.amazonaws.com/model/a.b-v1:0/converse",
	"https://bedrock-runtime.eu-west-1.amazonaws.com/model/%zz/converse",
	"https://bedrock-runtime.eu-west-1.amazonaws.com/model/us.a",
	"https://bedrock-runtime.eu-west-1.amazonaws.com.evil.example/",
	"https://evil.example/https://api.mistral.ai/",
	"https://api.mistral.ai@evil.example/",
	"https://user:pw@api.mistral.ai/v1",
	"https:\\\\api.mistral.ai\\v1",
	" https://API.Mistral.AI/v1 ",
	"https://api.mistral.ai:8443/v1",
	"https://api.mistral.ai.:443/",
	"https://api.mistral.ai:99999/",
	"http://api.mistral.ai/v1",
	"https://trial.eu-central-1.maas.aliyuncs.com/v1",
	"https://ws1.eu-central-1.maas.aliyuncs.com/v1",
	"https://a.b.eu-central-1.maas.aliyuncs.com/v1",
	"https://aiplatform.eu.rep.googleapis.com/v1/projects/p/locations/eu/x",
	"https://aiplatform.eu.rep.googleapis.com/v1/projects/p/locations/us/x",
	"https://europe-west4-aiplatform.googleapis.com/v1/locations/europe-west4/m",
	"https://europe-west4-aiplatform.googleapis.com/v1/locations/us-central1/m",
	"https://europe-west4-aiplatform.googleapis.com/v1/locations/us/../eu/m",
	"https://europe-west2-aiplatform.googleapis.com/v1/",
	"https://aiplatform.googleapis.com/v1/",
	...["", "nonsense", "https://", "//api.mistral.ai", "ftp://api.mistral.ai"],
];
const ARN = "arn:aws:bedrock:eu-west-1:123456789012";
const BODIES = [
	...[null, "", "{", "[]", "null", "{}", '{"model":7}', '{"model":"us.a"}'],
	...['{"model":"EU.a"}', '{"model":"a.b"}', '{"model":"us-gov.a"}'],
	...[
		"foundation-model/a",
		"inference-profile/eu.a",
		"inference-profile/us.a",
	].map((name) => JSON.stringify({ model: `${ARN}:${name}` })),
	JSON.stringify({ model: `${ARN}:application-inference-profile/x` }),
	JSON.stringify({
		model: `${ARN.replace("eu-west-1", "us-east-1")}:imported-model/a`,
	}),
	JSON.stringify({
		model: "arn:aws:bedrock:eu-west-1::foundation-model/a:b/c",
	}),
	JSON.stringify({ model: "arn:x:bedrock:eu-west-1::foundation-model/a" }),
];
const requests = [];
for (const url of URLS) {
	requests.push([url, null, residency.isEuResidentUpstreamUrl(url)]);
	for (const body of url.includes("bedrock")
		? BODIES
		: ["{", '{"model":"us.a"}']) {
		requests.push([
			url,
			body,
			residency.isEuResidentUpstreamRequest(url, body ?? undefined),
		]);
	}
}
const errors = URLS.map((url) => {
	const { value, message } = refusal(() =>
		residency.assertEuResidentUpstreamUrl(url),
	);
	return [url, value === null ? null : message];
}).filter(([, message]) => message);
const ownKeys = [];
const candidates = [];
const locations = [];
for (const provider of providers) {
	const { eu: here, regionOption } = describeProvider(provider);
	const names = [
		...new Set([
			...here,
			"",
			"us-east-1",
			"eu",
			"europe-west1",
			"eu-frankfurt",
		]),
	];
	for (const region of names) {
		for (const options of regionOption
			? [
					{ [regionOption]: region },
					{ [regionOption]: region, aws_bedrock_region_prefix: "us." },
					{ [regionOption]: region, aws_bedrock_region_prefix: "eu." },
				]
			: [{}]) {
			for (const baseUrl of [null, "https://api.mistral.ai"]) {
				const key = { provider: provider.id, baseUrl, options };
				ownKeys.push([
					provider.id,
					baseUrl,
					options,
					eu.isEuResidentProviderKey(key),
				]);
			}
		}
		const mapping = { providerId: provider.id, region: region || null };
		candidates.push([provider.id, region, eu.isEuResidentCandidate(mapping)]);
		locations.push([
			...[provider.id, region],
			eu.getLogInferenceLocation(provider.id, region || null, "platform"),
			eu.getLogInferenceLocation(provider.id, region || null, "byok"),
		]);
	}
}
const distinct = (list) => [
	...new Map(list.map((item) => [JSON.stringify(item), item])).values(),
];
const managed = [
	...[{}, { baseUrl: URLS[0] }, { baseUrl: "https://a.example" }],
	{ baseUrl: "https://a.example", config: { baseUrl: URLS[0] } },
	{ baseUrl: URLS[0], config: { baseUrl: "https://a.example" } },
	{ baseUrl: "https://a.example", config: { baseUrl: "" } },
].map((key) => [key, eu.isEuResidentManagedKey(key)]);
const routes = [
	...[
		"/v1/realtime",
		"/v1/realtime/x",
		"/v1/realtimes",
		"/v1/videos/a/content",
	],
	...["/v1/files", "/v1/chat/completions", "/v1/search", "/", "/v1/batches/"],
].map((path) => [path, eu.isEuUnavailableRoute(path)]);
const base = {
	GATEWAY_REGION: "eu",
	NODE_ENV: "production",
	REDIS_HOST: "redis",
	STORAGE_REDIS_HOST: "storage",
	LLM_CONTENT_FILTER_INTERNAL_URL: "http://classifier:8000/v1",
};
const settings = [
	...[{}, { GATEWAY_REGION: "mars" }, { GATEWAY_REGION: "" }],
	...[{ GATEWAY_REGION: "us", REDIS_HOST: "" }, { REDIS_HOST: "" }],
	...[{ REDIS_HOST: "LOCALHOST" }, { STORAGE_REDIS_HOST: " ::1 " }],
	{
		NODE_ENV: "test",
		REDIS_HOST: "localhost",
		LLM_CONTENT_FILTER_INTERNAL_URL: "",
	},
	{ LLM_GOOGLE_VERTEX_REGION: "europe-west1, ,eu" },
	{ LLM_GOOGLE_VERTEX_REGION: "europe-west1,europe-west2" },
	{ LLM_VERTEX_OPENAI_REGION: "global" },
	{
		LLM_AWS_BEDROCK_BASE_URL: "https://bedrock-runtime.us-east-1.amazonaws.com",
	},
	{
		LLM_AWS_BEDROCK_BASE_URL: "https://bedrock-runtime.eu-west-1.amazonaws.com",
	},
	...[{ LLM_AWS_BEDROCK_REGION: "eu." }, { LLM_AWS_BEDROCK_REGION: "global." }],
	...[
		{ LLM_CONTENT_FILTER_METHOD: "openai" },
		{ LLM_CONTENT_FILTER_MODE: "off" },
	],
	{ LLM_CONTENT_FILTER_MODE: "enabled" },
	{ LLM_CONTENT_FILTER_MODE: "enabled", LLM_CONTENT_FILTER_METHOD: "internal" },
	{ LLM_CONTENT_FILTER_MODE: "ENABLED", LLM_CONTENT_FILTER_METHOD: "internal" },
	...[
		...[
			"",
			"nonsense",
			"http://a.example/",
			"http://ws./",
			"ftp://classifier/",
		],
		...[
			"http://a.b.svc",
			"http://a.b.svc.cluster.local.:80",
			"http://localhost",
		],
		...["http://10.0.0.1/", "https://Classifier/"],
	].map((url) => ({ LLM_CONTENT_FILTER_INTERNAL_URL: url })),
].map((change) => {
	const env = { ...base, ...change };
	const { value, message } = refusal(() => {
		residency.assertGatewayRegionConfig(env);
		eu.assertEuGatewayInfraConfig(env);
	});
	return [env, value === null ? null : message];
});
const euErrors = [
	eu.modelNotAvailableInRegionError('m"x'),
	eu.endpointNotAvailableInRegionError(),
	eu.webSearchNotAvailableInRegionError(),
].map(({ status, message, code }) => ({ status, message, code }));
delete process.env.GATEWAY_REGION;
save("eu", {
	hosts: euHosts,
	providers: providers.map((provider) => ({
		id: provider.id,
		rules: describeProvider(provider),
	})),
	...{ requests, errors, managed, routes, settings },
	ownKeys: distinct(ownKeys),
	candidates: distinct(candidates),
	locations: distinct(locations),
	refusals: euErrors,
});

// Accounts.
const organizations = [];
for (const status of ["active", "inactive", "deleted"]) {
	for (const blockReason of [
		...[null, "", "child_safety_review", " child_safety_review ", "staff note"],
		"A payment dispute on this account",
	]) {
		for (const riskFlagged of [false, true]) {
			const organization = { status, blockReason, riskFlagged };
			organizations.push([
				...[status, blockReason, riskFlagged],
				refusal(() => account.assertOrganizationUsable(organization)),
			]);
		}
	}
}
const NODE_ENV = process.env.NODE_ENV;
process.env.NODE_ENV = "development";
const variants = [];
for (const plan of ["free", "pro", "enterprise"]) {
	for (const kind of ["default", "devpass", "chat"]) {
		for (const devPlan of ["none", "lite"]) {
			for (const chatPlan of ["none", "starter"]) {
				const organization = { id: "o", plan, kind, devPlan, chatPlan };
				variants.push([
					...[plan, kind, devPlan, chatPlan],
					licences.getLicensedOrganizationEnvVariant(organization) ?? null,
				]);
			}
		}
	}
}
process.env.NODE_ENV = NODE_ENV;
const FUTURE = new Date(START * 1000 + 1e12);
const live = {
	id: "s",
	walletId: "",
	expiresAt: FUTURE,
	endCustomerStatus: "active",
	projectStatus: "active",
	walletStatus: "active",
};
const refusedSessions = [];
for (const change of [
	{ expiresAt: new Date(1000) },
	{ endCustomerStatus: "blocked", projectStatus: "deleted" },
	{ projectStatus: "deleted", walletStatus: "frozen" },
	...[{ walletStatus: "frozen" }, {}],
]) {
	const session = { ...live, ...change };
	const outcome = await sessions
		.loadEndUserWallet({ endUserSession: session })
		.catch(({ status, message }) => ({ status, message }));
	refusedSessions.push([
		{ ...session, expiresAt: session.expiresAt.getTime() },
		outcome,
	]);
}
const origins = [];
for (const origin of [
	undefined,
	"",
	"https://a.example",
	"https://b.example",
]) {
	for (const allowedOrigins of [null, [], ["https://a.example"]]) {
		const context = { req: { header: () => origin } };
		origins.push([
			...[origin ?? null, allowedOrigins ?? []],
			refusal(() => sessions.assertOriginAllowed(context, { allowedOrigins })),
		]);
	}
}
const testWallet = refusal(() =>
	sessions.assertTestWalletModelAllowed({ mode: "test" }, { free: false }),
);
const sources = [];
const NAMES = [
	undefined,
	"",
	"https://www.a.example/x",
	"http://https://a",
	"a b",
];
NAMES.push(
	"www.",
	"é",
	"a-b/c.d",
	"https://",
	"HTTPS://a",
	"https://www.www.a",
);
for (const source of NAMES) {
	for (const referer of [undefined, "https://www.b.example/", "b b"]) {
		sources.push([
			...[source ?? null, referer ?? null],
			refusal(() => validateSource(source, referer)),
		]);
	}
}
save("accounts", {
	...{ organizations, variants, origins, testWallet, sources },
	sessions: refusedSessions,
	now: START * 1000,
});
process.exit(0);
