// video-scans: finished videos a moderation service looks at before their bytes go out, and those whose hashes are kept. The id of
// the request that made a video says what the service answers, see `screen` in lib/judges.mjs.
import { dropBeforeHeaders, reply } from "../lib/answers.mjs";
import { inAWeek, jobSecret, videoToken } from "../lib/links.mjs";
import { judge } from "../lib/judges.mjs";
import { sleep } from "../lib/stack.mjs";
import { forgetHashes, hashed } from "./media.mjs";
import { forget, written } from "./safety.mjs";
import { file, video } from "./videos.mjs";

const TENANT = "pinnedtier";
const MB = 1_048_576;
const KEEPS = {
	preserveFlaggedImages: true,
	childSafetyReview: { enabled: true, autoSuspend: true },
};
const ENFORCED = { enforce: true };

/** Whoever has the video, and the service that is asked about it. */
const served =
	(provider = file(), serviceMs = 0) =>
	async (call) => {
		const verdict = judge(call);
		if (verdict && serviceMs) {
			await sleep(serviceMs);
		}
		await (verdict ?? provider)(call);
	};

/**
 * One request for a video nobody has looked at. `word` is what the service says, `safety` the settings for videos, `rows` how many
 * rows of hashes there have to be. `serviceMs` is how long the service takes.
 */
function scan(
	name,
	word,
	safety,
	{ rest = {}, job, provider, serviceMs, rows, ...options } = {},
) {
	const slug = name.replaceAll(/[^a-z0-9]+/g, "-");
	video(`scan/${name}`, {
		env: "scanned",
		tenant: TENANT,
		coldOnly: true,
		filter: {
			...KEEPS,
			...rest,
			videoSafety: { enabled: true, timeoutMs: 1500, ...safety },
		},
		job: { request_id: `scan-${word}-${slug}`, ...job },
		upstream: served(provider, serviceMs),
		// What goes on in the background is over by then.
		settleMs: safety?.enforce ? 300 : 700,
		ready: forget,
		found: async (database) => [
			await written(database),
			...(rows === undefined ? [] : await hashed(database, rows)),
		],
		after: async (_, database) => {
			await forget(database);
			await forgetHashes(database);
		},
		...options,
	});
}

// What the service says --------------------------------------------------------------------------

for (const [word, status] of Object.entries({
	...{ clear: 200, match: 403, unconfirmed: 403, suspected: 403, weak: 200 },
	...{ allowed: 200, listed: 200, incomplete: 200, unknown: 200, missing: 200 },
	...{ blockonly: 403, undecided: 200, 500: 200, page: 200, null: 200 },
	...{ reset: 200, redirect: 200, late: 200 },
})) {
	scan(
		`hashes/${word}`,
		word,
		{ ...ENFORCED, sendVideos: false },
		{ expect: status },
	);
	const isLate = word === "late";
	scan(
		`watches/${word}`,
		word,
		{ sendVideos: false },
		{
			expect: 200,
			...(isLate && { settleMs: 2_000 }),
		},
	);
}
for (const word of ["clear", "match", "suspected", "500"]) {
	scan(`files/${word}`, word, ENFORCED, {
		expect: word === "clear" || word === "500" ? 200 : 403,
	});
	scan(`watches-files/${word}`, word, {}, { expect: 200 });
}
for (const [word, status] of [
	["clear", 200],
	["match", 403],
	["500", 503],
	["late", 503],
]) {
	scan(
		`closed/${word}`,
		word,
		{ ...ENFORCED, failMode: "closed" },
		{ expect: status },
	);
}
// This tenant counts as new.
scan(
	"low-trust",
	"500",
	{ ...ENFORCED, failMode: "closed_low_trust" },
	{ expect: 503 },
);
scan("closed-and-only-watched", "500", { failMode: "closed" }, { expect: 200 });
scan("nothing-kept", "match", ENFORCED, {
	rest: { preserveFlaggedPayloads: false },
	expect: 403,
});

// Who is looked at -------------------------------------------------------------------------------

scan("exempt", "match", ENFORCED, { tenant: "filterexempt", expect: 200 });
scan("switched-off", "match", { ...ENFORCED, enabled: false }, { expect: 200 });
scan("unfinished", "match", ENFORCED, {
	job: { status: "in_progress", progress: 40, completed_at: null },
	expect: 409,
});
const kept = (word) => ({
	prepare: (redis, { id }) => redis.set(`video-safety:output:${id}`, word),
});
scan("kept/blocked", "clear", ENFORCED, { ...kept("block"), expect: 403 });
scan("kept/failed-open", "match", ENFORCED, {
	...kept("failed_open"),
	expect: 200,
});
scan(
	"kept/failed-open-is-no-decision",
	"match",
	{ ...ENFORCED, failMode: "closed" },
	{
		...kept("failed_open"),
		expect: 403,
	},
);
scan(
	"kept/failed-open-and-only-watched",
	"match",
	{ failMode: "closed" },
	{
		...kept("failed_open"),
		expect: 200,
	},
);
scan("kept/nonsense", "match", ENFORCED, { ...kept("maybe"), expect: 403 });

// The ways to a video ----------------------------------------------------------------------------

const RANGE = { Range: "bytes=5-20" };
scan("part", "clear", ENFORCED, { headers: RANGE, expect: 206 });
scan("trace", "clear", ENFORCED, {
	headers: {
		traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
	},
	callerIds: ["0af7651916cd43dd8448eb211c80319c"],
	expect: 200,
});
const json = (value) => JSON.stringify(value);
const inline = json({
	response: {
		videos: [
			{
				bytesBase64Encoded: Buffer.from("0123456789".repeat(300)).toString(
					"base64",
				),
				mimeType: "video/webm",
			},
		],
	},
});
const google = {
	used_provider: "google-vertex",
	used_model: "veo-3",
	provider_config_index: null,
};
const SOURCES = {
	inline: { job: { ...google, upstream_status_response: inline } },
	bucket: {
		job: {
			...google,
			storage_uri: "gs://parity-videos/org/1.mp4",
			content_type: "video/webm",
		},
		provider: file(undefined, { type: null }),
	},
	address: {
		job: {
			used_provider: "fal-ai",
			content_url: "https://cdn.example.com/1.mp4",
		},
	},
	"google-ai-studio": {
		job: {
			used_provider: "google-ai-studio",
			used_model: "veo-3",
			upstream_status_response: json({
				google_ai_studio_file_name: "files/a-1",
			}),
		},
	},
	minimax: {
		job: {
			used_provider: "minimax",
			used_model: "hailuo",
			upstream_status_response: json({ file_id: "file 1&2" }),
		},
		provider: async (call) =>
			await (
				call.req.url.includes("/files/retrieve")
					? reply({ file: { download_url: "https://files.example.com/1.mp4" } })
					: file()
			)(call),
	},
	"no-type": { provider: file(undefined, { type: null }) },
	"typed-with-more": {
		provider: file(undefined, { type: "video/mp4; codecs=avc1" }),
	},
};
for (const [name, source] of Object.entries(SOURCES)) {
	scan(`source/${name}`, "clear", ENFORCED, { ...source, expect: 200 });
	scan(
		`source-hashed/${name}`,
		"match",
		{ ...ENFORCED, sendVideos: false },
		{ ...source, expect: 403 },
	);
}
const id = (name) => `${`scan/${name}`.replaceAll(/[^a-z0-9]+/g, "-")}`;
for (const [word, status] of [
	["clear", 200],
	["match", 403],
]) {
	const log = `parity-log-${id(`log/${word}`)}`;
	scan(`log/${word}`, word, ENFORCED, {
		path: () => `/v1/videos/logs/${log}/content`,
		query: `?token=${videoToken({ l: log, exp: inAWeek() })}`,
		headers: { Authorization: null },
		expect: status,
	});
	const job = `parity-video-${id(`asset/${word}`)}`;
	scan(`asset/${word}`, word, ENFORCED, {
		path: () => `/v1/video-assets/jobs/${job}/content`,
		query: `?token=${videoToken({ j: job, exp: inAWeek() }, { secret: jobSecret() })}`,
		headers: { Authorization: null },
		expect: status,
	});
}

// Videos that cannot be looked at ----------------------------------------------------------------

/** A file that says it is that large. A part of it is as large as asked for. */
const large = (bytes) => (call) => {
	if (call.req.headers.range) {
		return file()(call);
	}
	call.res.writeHead(200, {
		"content-type": "video/mp4",
		"content-length": bytes,
	});
	call.res.write("0".repeat(1000));
};
const CLOSED = { ...ENFORCED, failMode: "closed" };
const missing = reply("gone", { status: 404 });
for (const [name, provider, open, closed] of [
	["missing", missing, 502, 503],
	["silent", dropBeforeHeaders(), 502, 503],
	["empty", file(Buffer.alloc(0)), 200, 503],
	["no-content", reply("", { status: 204 }), 502, 503],
]) {
	scan(
		`lost/${name}`,
		"clear",
		{ ...ENFORCED, sendVideos: false },
		{ provider, expect: open },
	);
	scan(
		`lost-closed/${name}`,
		"clear",
		{ ...CLOSED, sendVideos: false },
		{ provider, expect: closed },
	);
	scan(`lost-file/${name}`, "clear", CLOSED, {
		provider,
		expect: name === "empty" ? 200 : 503,
	});
}
scan("lost/no-key", "clear", CLOSED, {
	job: { provider_config_index: 7 },
	expect: 503,
});
scan("too-large/for-files", "clear", ENFORCED, {
	provider: large(65 * MB),
	headers: RANGE,
	expect: 206,
});
scan("too-large/for-files-closed", "clear", CLOSED, {
	provider: large(65 * MB),
	headers: RANGE,
	expect: 503,
});
scan(
	"too-large/not-for-hashes",
	"clear",
	{ ...CLOSED, sendVideos: false, timeoutMs: 20_000 },
	{
		provider: file(Buffer.alloc(65 * MB, "0123456789abcdef")),
		headers: RANGE,
		// Hashing takes about as long as the cached row of the job lasts. By then it is gone on both sides.
		settleMs: 3_000,
		expect: 206,
		timeoutMs: 60_000,
	},
);
scan(
	"too-large/for-hashes",
	"clear",
	{ ...CLOSED, sendVideos: false },
	{
		provider: large(257 * MB),
		headers: RANGE,
		expect: 503,
	},
);

// More than one request --------------------------------------------------------------------------

scan("again/blocked", "match", ENFORCED, {
	steps: [{ expect: 1 }, { again: true }, { expect: 2 }],
	expect: "403,403",
});
scan("again/failed-closed", "500", CLOSED, {
	steps: [{ expect: 1 }, { again: true }, { expect: 2 }],
	expect: "503,503",
});
for (const [word, status] of [
	["clear", 200],
	["match", 403],
]) {
	scan(`two-at-once/${word}`, word, ENFORCED, {
		serviceMs: 700,
		steps: [{ sleep: 250 }, { beside: true }, { expect: 1 }],
		expect: `${status},${status}`,
	});
}
scan(
	"two-at-once/watched",
	"match",
	{},
	{
		serviceMs: 700,
		steps: [{ sleep: 250 }, { beside: true }, { expect: 1 }],
		expect: "200,200",
		settleMs: 1_000,
	},
);
// TypeScript goes on without the client: the decision is kept, and the content is asked for and counted.
for (const word of ["clear", "match"]) {
	scan(`client-leaves/${word}`, word, ENFORCED, {
		serviceMs: 600,
		steps: [{ hangUpAfter: { ms: 250 } }],
		settleMs: 1_200,
	});
}

// Hashes that are kept ---------------------------------------------------------------------------

const STORES = { storeVideoHashes: true };
const OFF = { enabled: false };
/** The rows come later than the answer. */
const store = (name, rows, options = {}) =>
	scan(`stored/${name}`, "clear", OFF, {
		rest: STORES,
		rows,
		expect: 200,
		...options,
	});
store("whole", 1);
store("part", 1, { headers: RANGE, expect: 206 });
store("twice", 1, {
	steps: [{ expect: 1 }, { again: true }, { expect: 2 }],
	expect: "200,200",
});
store("claimed", 0, {
	prepare: (redis, { id: job }) => redis.set(`video-hash:output:${job}`, "1"),
});
store("unfinished", 0, {
	job: { status: "in_progress", progress: 40, completed_at: null },
	expect: 409,
});
store("of-an-enterprise", undefined, { tenant: "enterprise" });
store("of-an-exempt-organization", undefined, { tenant: "filterexempt" });
store("beside-a-scan", 1, {
	filter: {
		...KEEPS,
		...STORES,
		videoSafety: { enabled: true, enforce: true, timeoutMs: 1500 },
	},
	job: { request_id: "scan-match-stored" },
	expect: 403,
});
// The two steps of MiniMax cannot be told apart from those of the download beside them.
const { minimax: _, ...ONE_STEP } = SOURCES;
for (const [name, source] of Object.entries(ONE_STEP)) {
	store(`source/${name}`, 1, source);
}
store("missing", 1, { provider: missing, expect: 502 });
store("empty", 1, { provider: file(Buffer.alloc(0)) });
store("too-large", 1, {
	provider: large(257 * MB),
	headers: RANGE,
	expect: 206,
});
