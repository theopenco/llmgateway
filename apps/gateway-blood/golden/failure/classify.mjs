// Asks the compiled TypeScript what it makes of errors, what it would do next and which key it takes.
// Run through generate.sh; chat.js wants the environment of a gateway to be loaded.
import { writeFileSync } from "node:fs";

import { bodies, exceptions, openings, worded } from "./bodies.mjs";

const { WT, GOLDEN_OUT } = process.env;
const dist = `${WT}/apps/gateway/dist`;
const load = async (path) => await import(`${dist}/${path}`);
const { getFinishReasonFromError } = await load(
	"chat/tools/get-finish-reason-from-error.js",
);
const { extractAwsBedrockHttpError, extractAwsBedrockStreamError } = await load(
	"chat/tools/extract-aws-bedrock-error.js",
);
const retry = await load("chat/tools/retry-with-fallback.js");
const { isInvalidEncryptedContentError, isInvalidThinkingSignatureError } =
	await load("chat/tools/reasoning-credential-pin.js");
const { hasBlockedSafetyIdentifierError } = await load(
	"lib/safety-identifier-errors.js",
);
const { hasInvalidProviderCredentialError } = await load(
	"lib/provider-auth-errors.js",
);
const { hasExhaustedProviderAccountError } = await load(
	"lib/provider-funding-errors.js",
);
const { createFailedKeyTracker } = await load("lib/failed-key-tracker.js");
const { inspectImmediateStreamingProviderError } = await load("chat/chat.js");
const health = await load("lib/api-key-health.js");
const { getRoundRobinValue } = await load("lib/round-robin-env.js");

const save = (name, value) =>
	writeFileSync(`${GOLDEN_OUT}/${name}.json`, `${JSON.stringify(value)}\n`);

let seed = 20261224;
const random = () => {
	seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
	return (seed >>> 8) / 2 ** 24;
};
const pick = (list) => list[Math.floor(random() * list.length)];

// --- What an error is ---
const flags = (text) =>
	[
		hasBlockedSafetyIdentifierError(text) && "blocked",
		hasInvalidProviderCredentialError(text) && "credential",
		hasExhaustedProviderAccountError(text) && "exhausted",
		isInvalidEncryptedContentError(text) && "encrypted",
		isInvalidThinkingSignatureError(text) && "thinking",
	]
		.filter(Boolean)
		.join(" ");
const STATUSES = [
	200, 300, 400, 401, 402, 403, 404, 405, 408, 409, 413, 422, 424, 429, 500,
	529,
];
const texts = [...bodies.map(([, body]) => body), ...worded].map((text) => ({
	text,
	flags: flags(text),
	// By place in STATUSES.
	reasons: STATUSES.map((status) => getFinishReasonFromError(status, text)),
}));
const answers = bodies.map(([status, body, headers = {}]) => {
	const text = extractAwsBedrockHttpError(
		new Response(null, { headers }),
		body,
	);
	return {
		status,
		body,
		headers: Object.entries(headers)
			.map(([name, value]) => `${name}: ${value}\r\n`)
			.join(""),
		plain: [getFinishReasonFromError(status, body), retry.getErrorType(status)],
		converse: [text, getFinishReasonFromError(status, text)],
	};
});
const starts = [];
for (const chunks of openings) {
	const encoder = new TextEncoder();
	const { immediateError } = await inspectImmediateStreamingProviderError(
		new Response(
			new ReadableStream({
				start(controller) {
					for (const text of chunks) {
						controller.enqueue(encoder.encode(text));
					}
					controller.close();
				},
			}),
		),
		"openai",
	);
	starts.push({
		// Long padding is written as [count] here and filled in by the test.
		chunks: chunks.map((text) =>
			text.replace(/x{1000,}/, (pad) => `[x*${pad.length}]`),
		),
		error: immediateError,
	});
}
save("failure-errors", {
	statuses: STATUSES,
	texts,
	answers,
	starts,
	exceptions: exceptions.map((event) => {
		const error = extractAwsBedrockStreamError(event);
		return {
			event: JSON.stringify(event),
			error,
			reason:
				error && getFinishReasonFromError(error.statusCode, error.responseText),
		};
	}),
});

// --- What happens next: the loop in chat.ts, with the functions it calls ---
const decide = (run, failed, at) => {
	const steps = [];
	const retryable = retry.shouldRetryAlternateKey(failed.type, failed.status);
	if (retryable || failed.status === 0) {
		steps.push("OtherKey");
	}
	if (
		failed.status !== 0 &&
		!run.encrypted &&
		isInvalidEncryptedContentError(failed.text) &&
		at.encrypted
	) {
		run.encrypted = true;
		steps.push("DropEncrypted");
	}
	if (
		failed.status !== 0 &&
		!run.thinking &&
		isInvalidThinkingSignatureError(failed.text) &&
		at.thinking
	) {
		run.thinking = true;
		steps.push("DropThinking");
	}
	const other = retry.shouldRetryRequest({
		requestedProvider: at.named ? at.provider : undefined,
		noFallback: at.noFallback,
		providerPinned: at.pinned,
		errorType: failed.type,
		retryCount: run.fallbacks,
		remainingProviders: at.candidates - run.failed.size - 1,
		usedProvider: at.provider,
		maxRetries: run.maxRetries,
	});
	if (other) {
		steps.push("OtherProvider");
	}
	if (
		retry.shouldRetrySameKey({
			usedProvider: at.provider,
			providerPinned: at.pinned,
			errorType: failed.type,
			statusCode: failed.status,
			envVarName: at.env ? "KEYS" : undefined,
			envKeyCount: at.keys,
			hasOtherProvider: at.others,
			retryCount: run.sameKey,
			maxRetries: run.sameKeyMax,
		})
	) {
		steps.push(`SameKey ${2 ** run.sameKey * retry.SAME_KEY_RETRY_DELAY_MS}`);
	}
	return steps;
};
const TROUBLES = [
	[0, "network_error", ""],
	[0, "upstream_timeout", ""],
	...[
		[500, "down"],
		[503, "down"],
		[429, "slow down"],
		[401, "who"],
		[400, "bad"],
		[404, "gone"],
		[402, "pay"],
		[400, "failed safety check"],
		[400, '{"error":{"code":"invalid_encrypted_content"}}'],
		[500, '{"error":{"code":"invalid_encrypted_content"}}'],
		[400, "Invalid `signature` in `thinking` block"],
	].map(([status, text]) => [
		status,
		getFinishReasonFromError(status, text),
		text,
	]),
];
const runs = [];
for (let i = 0; i < 400; i++) {
	const run = {
		maxRetries: pick([2, 2, 2, 0, 1, 4]),
		sameKeyMax: pick([2, 2, 0, 3]),
		fallbacks: 0,
		sameKey: 0,
		failed: new Set(),
		encrypted: false,
		thinking: false,
	};
	const tracker = createFailedKeyTracker();
	const candidates = pick([0, 1, 2, 2, 3, 5]);
	const fixed = {
		named: random() < 0.3,
		noFallback: random() < 0.15,
		pinned: random() < 0.15,
		candidates,
		encrypted: random() < 0.5,
		thinking: random() < 0.5,
	};
	const { maxRetries, sameKeyMax } = run;
	const attempts = [];
	for (let n = 0; n < 7; n++) {
		const at = {
			...fixed,
			provider: `p${run.fallbacks}`,
			region: pick([undefined, "eu"]),
			env: random() < 0.8,
			index: Math.floor(random() * 3),
			keys: pick([1, 1, 2]),
			others: candidates > 1 && random() < 0.9,
			id: random() < 0.3 ? pick(["k1", "k2"]) : undefined,
		};
		if (random() < 0.03) {
			at.provider = pick(["custom", "llmgateway"]);
		}
		const [status, type, text] = pick(TROUBLES);
		const steps = decide(run, { status, type, text }, at);
		if (steps[0] === "OtherKey") {
			tracker.remember(at.provider, at.region, {
				envVarName: at.env ? "KEYS" : undefined,
				configIndex: at.index,
				providerKeyId: at.id,
			});
		}
		// The first proposals may turn out impossible: no other key, no quota left.
		const taken = steps.findIndex(
			(step) => step === "OtherProvider" || random() < 0.5,
		);
		attempts.push({
			at,
			status,
			type,
			text,
			steps,
			taken,
			indexes: [...(tracker.envKeyIndicesFor(at.provider, at.region) ?? [])],
			ids: [...(tracker.providerKeyIdsFor(at.provider, at.region) ?? [])],
		});
		if (taken < 0) {
			break;
		}
		if (steps[taken] === "OtherProvider") {
			run.failed.add(retry.providerRetryKey(at.provider, at.region));
			run.fallbacks++;
		} else if (steps[taken].startsWith("SameKey")) {
			run.sameKey++;
		}
	}
	runs.push({ maxRetries, sameKeyMax, attempts });
}
const choices = [];
for (let i = 0; i < 300; i++) {
	const scores = Array.from({ length: Math.floor(random() * 6) }, (_, n) => ({
		providerId: `p${Math.floor(random() * 4)}`,
		region: pick([undefined, undefined, "eu", `r${n}`]),
		score: pick([0, 0.5, 0.5, 1.25, -1]),
		...(random() < 0.4 && { meetsPerformanceTargets: random() < 0.6 }),
	}));
	const failed = scores
		.filter(() => random() < 0.3)
		.map(({ providerId, region }) => [providerId, region ?? null]);
	const chosen = retry.selectNextProvider(
		scores,
		new Set(failed.map(([id, region]) => retry.providerRetryKey(id, region))),
		scores,
	);
	choices.push({ scores, failed, chosen });
}
const limits = [
	undefined,
	"",
	"0",
	"3",
	" 4",
	"+5",
	"-1",
	"6x",
	"x",
	"1.9",
	"007",
].map((value) => {
	if (value === undefined) {
		delete process.env.SAME_KEY_MAX_RETRIES;
	} else {
		process.env.SAME_KEY_MAX_RETRIES = value;
	}
	return { value, want: retry.getSameKeyMaxRetries() };
});
save("failure-decisions", { runs, choices, limits });

// --- Health of keys ---
const real = Date.now;
let clock = 1_766_500_000_000;
Date.now = () => clock;
const STEPS = [
	["success"],
	["success"],
	["error", 500, "down"],
	["error", 500, "down"],
	["error", 0],
	["error", 429, "slow"],
	["error", 400, "bad"],
	["error", 422, "bad"],
	["error", 404, "gone"],
	["error", undefined],
	["check"],
	["check"],
	["pick"],
	["pick"],
	["pick"],
	["pick"],
];
const RARE = [
	["error", 401, "who"],
	["error", 403, "not this model"],
	["error", 400, "Incorrect API key provided"],
	["error", 400, "Insufficient Balance"],
	["error", 401, "web search is not authorized for this identity"],
	["error", 400, "identifier blocked"],
];
const histories = [];
for (let i = 0; i < 110; i++) {
	health.resetKeyHealth();
	const steps = [];
	const count = pick([1, 2, 3, 3]);
	for (let n = 0; n < (i === 0 ? 1100 : 25); n++) {
		clock += i === 0 ? 100 : pick([5, 50, 900, 900, 10_000, 31_000, 120_000]);
		const [kind, status, text] = random() < 0.06 ? pick(RARE) : pick(STEPS);
		const model = pick(["m1", "m1", "m2", ""]);
		const step = { at: clock, do: kind, model };
		if (kind === "pick") {
			step.count = count;
			step.excluded = [0, 1, 2].filter(() => random() < 0.15);
			const left = step.count - step.excluded.filter((x) => x < count).length;
			step.want =
				left > 0
					? getRoundRobinValue(
							"KEYS",
							["a", "b", "c"].slice(0, count).join(","),
							model,
							new Set(step.excluded),
						).index
					: null;
			steps.push(step);
			continue;
		}
		const id = random() < 0.2 ? "key-1" : undefined;
		const index = Math.floor(random() * count);
		Object.assign(step, id ? { id } : { index });
		if (kind === "success") {
			if (id) {
				health.reportTrackedKeySuccess(id, model);
			} else {
				health.reportKeySuccess("KEYS", index, model);
			}
		} else if (kind === "error") {
			Object.assign(step, { status, text });
			if (id) {
				health.reportTrackedKeyError(id, status, text, model);
			} else {
				health.reportKeyError("KEYS", index, status, text, model);
			}
		} else {
			const healthy = id
				? health.isTrackedKeyHealthy(id, model)
				: health.isKeyHealthy("KEYS", index, model);
			step.want = {
				healthy,
				...(id
					? health.getTrackedKeyMetrics(id, model)
					: health.getKeyMetrics("KEYS", index, model)),
			};
		}
		steps.push(step);
	}
	histories.push(steps);
}
Date.now = real;
save("failure-health", histories);
process.exit(0);
