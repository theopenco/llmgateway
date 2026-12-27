// The compiled TypeScript of the audio endpoints, embeddings and moderations, with what lies around them (database, Redis, the
// provider) replaced by `stage`, so that a whole request runs without a server. Import this first.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

process.env.NODE_ENV = "production";
process.env.LOG_LEVEL = "fatal";
// Only fingerprints of keys come from it, and none are recorded.
process.env.GATEWAY_API_KEY_HASH_SECRET = "golden";
for (const name of Object.keys(process.env)) {
	if (name.startsWith("LLM_")) {
		delete process.env[name];
	}
}

const root = process.env.WT
	? pathToFileURL(`${process.env.WT}/`)
	: new URL("../../../../", import.meta.url);
export const load = async (path) => await import(new URL(path, root).href);
export const gateway = async (path) =>
	await load(`apps/gateway/dist/${path}.js`);

/** What a request finds, set by each case, and what it leaves behind. */
export const stage = { rows: [], key: {}, project: {}, organization: {} };
globalThis.audioStage = stage;

/** Functions of these modules the endpoints call, replaced by the bodies here. */
const STUBS = {
	"lib/cached-queries.js": {
		findApiKeyByToken: "async () => audioStage.key",
		findProjectById: "async () => audioStage.project",
		findOrganizationById: "async () => audioStage.organization",
		findProviderKey: "async () => audioStage.providerKey",
		getContentFilterSettings: "async () => ({})",
		findAirsidePairsByBareName: "async () => ({ listings: [], unlisted: [] })",
		findEffectiveDiscount:
			'async () => ({ discount: audioStage.discount ?? "0" })',
	},
	"lib/api-key-usage-limits.js": {
		assertApiKeyWithinUsageLimits: "() => {}",
		assertMemberProjectAccess: "async () => {}",
		assertMemberWithinBudget: "async () => {}",
		assertProjectWithinBudget: "async () => {}",
	},
	"lib/iam.js": {
		validateRequestModelAccess: "async () => ({ allowed: true })",
	},
	"lib/end-user-session.js": {
		applyEndUserSession:
			"async (c, key, project, organization) => ({ project, organization, wallet: null })",
	},
	"lib/compliance.js": {
		assertProviderCompliant: "async () => {}",
		getEffectiveRetentionLevel: '() => "none"',
	},
	"lib/provider-rate-limit.js": {
		checkProviderRateLimit: "async () => ({ allowed: true })",
	},
	"lib/spend-limit.js": { assertSpendLimit: "async () => {}" },
	"lib/logs.js": {
		insertLog: "async (row) => { audioStage.rows.push(row); }",
	},
	"lib/api-key-health.js": {
		reportKeyError: "() => {}",
		reportKeySuccess: "() => {}",
		reportTrackedKeyError: "() => {}",
		reportTrackedKeySuccess: "() => {}",
	},
	"chat/tools/resolve-platform-credential.js": {
		resolvePlatformCredential:
			'async () => ({ token: "platform-key", configIndex: 0, envVarName: "LLM_PROBE_API_KEY" })',
	},
	"lib/moderation-key-spread.js": {
		isModerationKeySpreadEnabled: "async () => false",
		resolveModerationCredential:
			'async () => ({ token: "platform-key", configIndex: 0, envVarName: "LLM_PROBE_API_KEY" })',
	},
	"moderations/rate-limit.js": {
		hasModerationRateLimitRoom: "async () => true",
		enforceModerationRateLimit: "async () => {}",
	},
	"chat/tools/tiered-content-filter.js": {
		resolveTieredContentFilterPlan: "async () => null",
	},
};
/** What the endpoints keep to themselves and the golden data is about. */
const SHOWN = {
	"rerank/rerank.js": ["rerankRequestSchema"],
	"ocr/ocr.js": ["ocrRequestSchema"],
	"search/search.js": ["searchRequestSchema"],
	"images/images.js": [
		"imageGenerationsRequestSchema",
		"imageEditsRequestSchema",
	],
	"speech/speech.js": [
		...["speechRequestSchema", "isElevenLabsVoiceAccessDenied", "usageCount"],
		...["extractUpstreamErrorMessage", "float32PcmToInt16", "pcmToWav"],
		...["extractWavPcm", "parseSampleRate", "findSpeechMapping"],
	],
	"decisions/decisions.js": ["decisionRequestSchema"],
	"systemone/systemone.js": ["systemOneRequestSchema"],
	"transcriptions/transcriptions.js": [
		...["findTranscriptionMapping", "transcriptionFormSchema"],
	],
	"embeddings/embeddings.js": ["embeddingRequestSchema"],
	"moderations/moderations.js": ["moderationRequestSchema"],
};

registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		const path = url.split("/apps/gateway/dist/")[1];
		const stubs = STUBS[path];
		if (stubs) {
			let source = String(loaded.source);
			for (const [name, body] of Object.entries(stubs)) {
				const start = new RegExp(`export (async )?function ${name}\\(`);
				if (!start.test(source)) {
					throw new Error(`${path} has no ${name}`);
				}
				source = source.replace(
					start,
					`export const ${name} = ${body};\n$1function original_${name}(`,
				);
			}
			return { ...loaded, source };
		}
		return SHOWN[path]
			? {
					...loaded,
					source: `${String(loaded.source)}\nexport { ${SHOWN[path].join(", ")} };\n`,
				}
			: loaded;
	},
});

/** The same numbers in every run. */
let state = 1;
export const random = (below) => {
	state = (state * 48271) % 2147483647;
	return state % below;
};
export const pick = (list) => list[random(list.length)];
export const base64 = (bytes) => Buffer.from(bytes).toString("base64");
