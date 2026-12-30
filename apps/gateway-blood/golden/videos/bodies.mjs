// What the compiled `videos.ts` sends to every provider for a video, and what it makes of the answer. `fetch` is played
// here, so nobody is asked.

import { writeFileSync } from "node:fs";

import {
	describe,
	describeModel,
	load,
	privates,
	sizes,
} from "../../scripts/export/videos.mjs";

const { models } = await load("packages/models/dist/index.js");
const { getProviderHeaders } = await load("packages/actions/dist/index.js");

/** The same choices in every run. */
let state = 23;
const next = () => (state = (state * 48271) % 2147483647);
const pick = (list) => list[next() % list.length];
const often = (percent) => next() % 100 < percent;

process.env.GOOGLE_CLOUD_PROJECT = "store-project";
process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_PREFIX = "videos/out";

// Pictures ------------------------------------------------------------------------
const u32 = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const png = (width, height) =>
	Buffer.from([
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		0,
		0,
		0,
		13,
		0x49,
		0x48,
		0x44,
		0x52,
		...u32(width),
		...u32(height),
		8,
		2,
		0,
		0,
		0,
		1,
		2,
		3,
		4,
	]);
const jpeg = (width, height, before = [], marker = 0xc0) =>
	Buffer.from([
		0xff,
		0xd8,
		0xff,
		0xe0,
		0,
		4,
		1,
		2,
		...before,
		0xff,
		marker,
		0,
		17,
		8,
		height >> 8,
		height & 255,
		width >> 8,
		width & 255,
		3,
		1,
		1,
		1,
		1,
		1,
		1,
		1,
		1,
		1,
	]);
const gif = (width, height) =>
	Buffer.from([
		...Buffer.from("GIF89a"),
		width & 255,
		width >> 8,
		height & 255,
		height >> 8,
		0,
	]);
const webp = (kind, bytes) =>
	Buffer.from([
		...Buffer.from("RIFF\0\0\0\0WEBP"),
		...Buffer.from(kind),
		0,
		0,
		0,
		0,
		...bytes,
	]);
const heads = [
	png(1280, 720),
	png(720, 1280),
	png(0, 5),
	png(1000, 1001),
	png(4_000_000_000, 9),
	png(300, 750),
	png(300, 751),
	png(299, 400),
	png(750, 300),
	png(1280, 720).subarray(0, 32),
	png(1280, 720).subarray(0, 10),
	jpeg(800, 600),
	jpeg(600, 800, [0xff, 0xff, 0xff, 0x01, 0xff, 0xd0]),
	jpeg(600, 800, [0xff, 0xc4, 0, 2]),
	jpeg(600, 800, [], 0xcc),
	jpeg(600, 800, [], 0xc2),
	jpeg(600, 800, [0xff, 0xda]),
	jpeg(600, 800, [0xff, 0xe1, 0, 1]),
	jpeg(600, 800, [0xff, 0xe1, 0xff, 0xff]),
	jpeg(600, 800, [7]),
	jpeg(300, 300).subarray(0, 16),
	gif(640, 480),
	gif(1, 0),
	gif(640, 480).subarray(0, 9),
	webp("VP8 ", [0, 0, 0, 0x9d, 1, 0x2a, 0x80, 0x47, 0xe0, 0x81, 0, 0]),
	webp("VP8 ", [0, 0, 0, 0x9d, 1, 0x2b, 0x80, 0x47, 0xe0, 0x81, 0, 0]),
	webp("VP8L", [0x2f, 0x80, 0x47, 0xe0, 0x81, 0, 0, 0, 0, 0, 0]),
	webp("VP8L", [0x2e, 0x80, 0x47, 0xe0, 0x81, 0, 0, 0, 0, 0, 0]),
	webp("VP8X", [0, 0, 0, 0, 0x7f, 7, 1, 0xff, 4, 2, 0]),
	webp("VP8Y", [0, 0, 0, 0, 0x7f, 7, 1, 0xff, 4, 2, 0]),
	webp("VP8X", []),
	Buffer.from("text"),
	Buffer.alloc(0),
];
const refusedBy = (run) => {
	try {
		return { ok: run() };
	} catch (error) {
		return { status: error.status, message: error.message };
	}
};
const frames = heads.map((bytes) => {
	const frame = {
		bytesBase64Encoded: bytes.toString("base64"),
		mimeType: "image/png",
	};
	const info = privates.readVideoFrameInfo(frame);
	return {
		data: frame.bytesBase64Encoded,
		info: info && `${info.mediaType} ${info.width} ${info.height}`,
		preview: refusedBy(() => privates.validateKlingPreviewFrame(frame)),
	};
});
const pictures = [
	["image/png", png(1280, 720)],
	["image/png", png(720, 1280)],
	["image/jpeg", jpeg(800, 600)],
	["image/webp", Buffer.from("webp")],
	["image/gif", gif(500, 500)],
	["image/x+\u00e4", Buffer.from("odd")],
	['image/"q"', png(1000, 1001)],
	["image/svg+xml", Buffer.alloc(0)],
].map(([mimeType, bytes]) => ({
	bytesBase64Encoded: bytes.toString("base64"),
	mimeType,
}));

// Orders --------------------------------------------------------------------------
const prompts = [
	"a cat",
	'He said "go"\nand\r\nleft\rnow \\ \u2028',
	"half \ud83d here",
	"whole \ud83d\ude00",
	"<FIRST_FRAME> goes to <LAST_FRAME>",
	"the <LAST_FRAME>",
	"",
	"\u0000\u0001 tab\t",
];
const answers = {
	usual: [
		{ id: "up_1" },
		{
			id: "up_2",
			status: "in_progress",
			seconds: "9",
			size: "1x1",
			width: 7,
			height: null,
			resolution: "",
		},
		{
			request_id: "r1",
			model: "theirs",
			status: null,
			error: { message: "x" },
		},
		{ name: "op/1", done: true, response: { videos: [] } },
		{
			name: "",
			id: "",
			video_id: 5,
			task_id: "t1",
			output: { task_id: "o1", task_status: "PENDING" },
		},
		{ data: { taskId: "d1" } },
		{
			data: { task_id: "", id: "d2" },
			seconds: 4,
			width: 640.5,
			height: 480,
			size: "",
			7: "first",
		},
		{ data: ["x"], jobId: "no" },
		{
			output: { task_id: "" },
			message: "Bad thing",
			code: "InvalidParameter.X",
		},
		{ base_resp: { status_code: 0 }, task_id: "m1" },
		{},
		[],
		[{ id: "in a list" }],
		{ id: "half \ud83d", duration: "x", aspect_ratio: "1:1", sound: "yes" },
	],
	alibaba: [
		{ output: { task_id: "o2", task_status: "PENDING" }, request_id: "r2" },
		{
			task_id: 3,
			output: { task_id: "o3" },
			model: "x",
			code: "InvalidApiKey",
		},
	],
	"google-ai-studio": [
		{ id: "i1", status: "in_progress", object: "interaction" },
		{ model: "x", id: "i2", duration: 1 },
	],
	xai: [
		{
			request_id: "x1",
			status: "failed",
			error: { code: "internal", message: "Down" },
		},
		{ request_id: "x2", status: "done", errors: ["Down"] },
		{ request_id: "x3", done: true, error: {} },
		{ request_id: "x4", status: "pending", error: "Down" },
	],
};
const indexOf = (picture) => (picture ? pictures.indexOf(picture) : null);
let sentRequests = [];
let answer = {};
globalThis.fetch = async (input, init) => {
	const headers = Object.entries(init.headers);
	let { body } = init;
	if (typeof body !== "string") {
		const raw = Buffer.from(await new Response(body).arrayBuffer()).toString(
			"latin1",
		);
		const boundary = raw.slice(0, raw.indexOf("\r\n"));
		body = raw
			.split(boundary)
			.slice(1, -1)
			.map((part) => {
				const at = part.indexOf("\r\n\r\n");
				return {
					head: Buffer.from(part.slice(2, at), "latin1").toString(),
					value: Buffer.from(part.slice(at + 4, -2), "latin1").toString(
						"base64",
					),
				};
			});
	}
	sentRequests.push({ url: String(input), headers, body });
	if (String(input).endsWith("/uploadMedia")) {
		return Response.json({
			code: 200,
			data: { download_url: `https://up.example/${sentRequests.length}` },
		});
	}
	return new Response(JSON.stringify(answer), { status: 200 });
};

const known = [];
const cases = [];
for (const model of models) {
	const limits = describeModel(model);
	if (!limits) {
		continue;
	}
	const [mapping] = model.providers;
	const { providerId } = mapping;
	const video = describe(mapping);
	const shape = `${providerId} ${video.shape}`;
	const alike = known.filter(
		(entry) => `${entry.provider} ${entry.video.shape}` === shape,
	).length;
	if (alike > 1) {
		continue;
	}
	known.push({
		provider: providerId,
		externalId: mapping.externalId,
		video: { ...video, prices: [] },
	});
	for (let i = 0; i < (alike ? 3 : 11); i++) {
		const modes = [
			"none",
			"frames",
			"reference",
			...(providerId === "google-ai-studio" ? ["source"] : []),
		];
		const mode =
			video.shape === "fabric" ? "reference" : modes[i % modes.length];
		const size = mapping.supportedVideoSizes?.length
			? sizes.find((found) => found.size === pick(mapping.supportedVideoSizes))
			: pick(sizes);
		if (!size) {
			continue;
		}
		const draft =
			video.drafts && i % 4 === 3
				? pick([
						{ mode: "draft" },
						{
							mode: "finalize",
							upstreamId: "draft-1",
							durationSeconds: 9,
							includeAudio: often(50),
							hasVideoInput: often(50),
						},
					])
				: null;
		const first = mode === "frames" && i % 3 !== 2 ? pick(pictures) : null;
		const last =
			mode === "frames" && (i % 3 !== 0 || !first) ? pick(pictures) : null;
		// The lip-sync model takes one of each and nothing else.
		const least = video.shape === "fabric" && often(80) ? 1 : 0;
		const references =
			mode === "reference"
				? Array.from({ length: least + (next() % 4) }, () =>
						pick(least ? pictures.slice(0, 3) : pictures),
					)
				: [];
		const link = (picture) =>
			picture &&
			pick([
				`data:${picture.mimeType};base64,${picture.bytesBase64Encoded}`,
				// An address needs no name server.
				"https://9.9.9.9/a.png?x=1&y=\u00e4",
				{ image_url: "HTTPS://9.9.9.9/b" },
			]);
		// Pictures of these kinds pass through `processImageUrl` unchanged.
		const linked = [first, last, ...references].every(
			(picture) => !picture || !/[ä"]/.test(picture.mimeType),
		);
		if (providerId === "atlascloud" && !linked) {
			continue;
		}
		const order = {
			prompt: pick(prompts),
			seconds: pick([
				-1,
				5,
				6,
				8,
				10,
				...(mapping.supportedVideoDurationsSeconds ?? []),
			]),
			audio: often(60),
			mode: draft?.mode === "finalize" ? "draft" : mode,
			videos:
				mode === "reference"
					? Array.from(
							{ length: next() % 3 },
							(_, n) => `https://9.9.9.9/v${n}?a="b"`,
						)
					: [],
			audios:
				mode === "reference"
					? Array.from(
							{ length: least + (next() % 3) },
							(_, n) => `https://9.9.9.9/a${n}`,
						)
					: [],
			source:
				mode === "source"
					? { url: "https://9.9.9.9/s", task: pick(["edit", "extend"]) }
					: null,
			effort: pick([undefined, "low", "high"]),
			seed: pick([undefined, 0, 42]),
		};
		const inputs = {
			first: link(first) || undefined,
			last: link(last) || undefined,
			references: references.map(link),
		};
		const isVertex = providerId === "google-vertex";
		const usedMode = pick(["credits", "api-keys"]);
		if (often(60)) {
			process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET = "store";
		} else {
			delete process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET;
		}
		const context = {
			providerId,
			baseUrl: pick([
				"https://api.example",
				"https://api.example/",
				"https://proxy.example:8443/v9/x",
				"http://h.example/a/?q=1#f",
			]),
			tenantBaseUrl: null,
			token: "tok en+&/=",
			requestId: "req-1",
			usedMode,
			configIndex: 0,
			forwardsSafetyIdentifier: often(50),
			...(isVertex && {
				vertexProjectId: "own-project",
				vertexRegion: "us-central1",
				vertexTokenType: pick(["oauth", "api-key"]),
			}),
		};
		sentRequests = [];
		answer = pick(
			often(60) ? (answers[providerId] ?? answers.usual) : answers.usual,
		);
		let result;
		let recorded = null;
		try {
			const job = await privates.createUpstreamVideoJob(
				context,
				mapping,
				size,
				order.prompt,
				order.seconds,
				order.audio,
				order.mode,
				inputs.first,
				inputs.last,
				inputs.references,
				order.videos,
				order.audios,
				first,
				last,
				references,
				"video-1",
				"org-1",
				"project-1",
				order.source,
				"org-identifier",
				order.effort,
				draft,
				order.seed,
			);
			recorded = JSON.stringify(job.upstreamRequest);
			result = {
				id: job.upstreamId,
				response: JSON.stringify(job.upstreamResponse),
				size: (job.outputVideoSize ?? size).size,
			};
		} catch (error) {
			result = {
				status: error.status ?? 0,
				message: error.message,
				upstream: error.upstream !== undefined,
			};
		}
		const request = sentRequests.at(-1);
		cases.push({
			at: known.length - 1,
			size: size.size,
			...order,
			draft,
			first: indexOf(first),
			last: indexOf(last),
			references: references.map(indexOf),
			...(providerId === "atlascloud" && { inputs }),
			access: {
				base: context.baseUrl,
				own: usedMode === "api-keys",
				forwards: context.forwardsSafetyIdentifier,
				oauth: context.vertexTokenType === "oauth",
				bucket:
					usedMode === "credits"
						? (process.env.LLM_GOOGLE_VERTEX_VIDEO_OUTPUT_BUCKET ?? null)
						: null,
				headers: Object.entries(
					getProviderHeaders(providerId, context.token, {
						requestId: context.requestId,
					}),
				),
			},
			uploads: sentRequests.slice(0, -1),
			request,
			recorded:
				typeof request?.body === "string" && request.body === recorded
					? null
					: recorded,
			answer: JSON.stringify(answer),
			result,
		});
	}
}

// Failed answers --------------------------------------------------------------------
const minimax = privates.readMinimaxVideoError;
const alibaba = privates.readAlibabaVideoError;
const texts = [
	"",
	"not json",
	"5",
	"null",
	'"text"',
	"[]",
	"[1]",
	"{}",
	'{"error":"text"}',
	'{"error":{"message":"Bad size"}}',
	'{"error":{"message":5}}',
	'{"error":{"message":"Your request was rejected by the safety system."}}',
	'{"error":{"code":"content_policy_violation","message":"No"}}',
	'{"error":{"code":"safety_identifier_blocked","message":"No"}}',
	'{"error":{"code":"insufficient_quota","message":"Quota"}}',
	'{"error":{"message":"Incorrect API key provided"}}',
	'{"error":{"message":"Your credit balance is too low"}}',
	'{"error":{"message":"The model `x` does not exist"}}',
	'{"msg":"Down","code":500}',
	'{"msg":"Gone","code":404}',
	'{"msg":"Fine","code":200}',
	'{"msg":"","code":500}',
	'{"msg":"Text","code":"500"}',
	'{"msg":"Odd","code":1002}',
	'{"msg":"Safety identifier is blocked","code":403}',
	'{"msg":"Bad size","code":400}',
	'{"msg":"half \\ud83d","code":429}',
	'\ufeff{"error":{"message":"marked"}}',
	'{"error":{"message":"half \\ud83d"}}',
	'{"error":["x"]}',
	...[
		0, 1002, 1004, 1008, 1026, 1027, 1042, 2013, 2049, 2056, 1000, -1, 1.5,
	].map((code) =>
		JSON.stringify({
			base_resp: { status_code: code, status_msg: "why" },
			task_id: "t",
		}),
	),
	...[
		'"x"',
		"{}",
		"[]",
		"0",
		"null",
		'{"status_code":"0"}',
		'{"status_code":null,"status_msg":null}',
		'{"status_code":true,"status_msg":[1,null,{"a":2}]}',
		'{"status_code":1,"status_msg":"insufficient balance"}',
		'{"status_code":1026,"status_msg":"insufficient_quota"}',
	].map((base) => `{"base_resp":${base}}`),
	...[
		"InvalidApiKey",
		"Arrearage",
		"Throttling",
		"Throttling.User",
		"InvalidParameter",
		"InvalidParameter.Size",
		"DataInspectionFailed",
		"XInvalidParameter",
		"",
	].map((code) => JSON.stringify({ code, message: "Why" })),
	'{"output":{"task_id":"ok"},"code":"InvalidApiKey"}',
	'{"output":{"task_id":5}}',
	'{"output":"x","message":5}',
	'{"code":"InvalidParameter","message":"Your credit balance is too low"}',
];
const faults = [];
const failure = async (provider, reader, status, statusText, text) => {
	globalThis.fetch = async () => new Response(text, { status, statusText });
	const about = { provider, coded: !!reader, status, statusText, text };
	try {
		const body = await privates.fetchUpstreamJson(
			"https://api.example/x",
			{ method: "POST" },
			{ providerId: provider, tenantBaseUrl: null },
			reader,
		);
		faults.push({ ...about, body: JSON.stringify(body) });
	} catch (error) {
		const verdict = (source) => {
			const { retryErrorType, finishReason } = privates.classifyVideoError(
				error,
				source,
			);
			return `${retryErrorType} ${finishReason}`;
		};
		faults.push({
			...about,
			code: error.status,
			message: error.message,
			cause: error.cause ?? null,
			reason: error.upstream.statusText,
			...(error.upstream.responseText !== text && {
				raw: error.upstream.responseText,
			}),
			platform: verdict("platform"),
			own: verdict("byok"),
		});
	}
};
for (const text of texts) {
	await failure("minimax", minimax, 200, "OK", text);
	await failure("alibaba", alibaba, 200, "OK", text);
	await failure("openai", undefined, 201, "Created", text);
	for (const [status, statusText] of [
		[400, "Bad Request"],
		[401, "Nope"],
		[500, ""],
	]) {
		await failure("xai", undefined, status, statusText, text);
	}
}
for (const status of [
	402, 403, 404, 405, 408, 409, 413, 422, 424, 429, 451, 502, 503, 504, 529,
	599,
]) {
	for (const text of [
		"",
		'{"error":{"message":"No"}}',
		'{"error":{"code":"content_policy_violation","message":"No"}}',
	]) {
		await failure("openai", undefined, status, "Whatever", text);
	}
}

// Links and addresses -----------------------------------------------------------------
const uploaded = [
	{ url: "https://a.example" },
	{ data: { url: "ftp://a", temp_url: "HTTP://b.example" } },
	{ a: ["x", { b: "https://c.example" }], url: "" },
	{ a: "https://first.example", file_url: "https://second.example" },
	{
		data: { x: "https://d.example" },
		media_url: [null, ["https://e.example"]],
	},
	{},
	{ url: { url: { url: "https://f.example" } } },
	{ a: 1, b: null, c: false },
	{ a: "say https://g.example" },
].map((body) => [
	JSON.stringify(body),
	privates.extractAtlasCloudUploadedMediaUrl(body),
]);
const joined = [
	["https://a.example", "/v1/x"],
	["https://a.example/b", "/v1/x"],
	["https://a.example/b/", "v1/x"],
	["https://a.example/b?c=1", "/v1/x"],
	["https://a.example/b#c", "/v1/x"],
	["https://a.example/b//", "/v1/x"],
	["https://U:p@a.example:443", "/v1/../y?z=1#w"],
	["https://a.example", "/v1/projects/a b/locations/\u00e4"],
	["nonsense", "/v1/x"],
	["", "/x"],
	["mailto:x", "/x"],
	["HTTPS://A.example/%7e/", "/v1/x:y"],
	["https://a.example/b/../c", "/v1/./x"],
	["http://a.example:80/", "/v1//x"],
].map(([base, path]) => {
	const { ok = null } = refusedBy(() => privates.joinUrl(base, path));
	return [base, path, ok];
});

writeFileSync(
	`${process.env.TESTDATA}/videos-bodies.json`,
	`${JSON.stringify({ sizes, known, pictures, cases, frames, faults, uploaded, joined })}\n`,
);
process.stdout.write(
	`videos-bodies: ${known.length} models, ${cases.length} orders, ${cases.filter(({ result }) => result.id).length} taken, ${faults.length} answers\n`,
);
process.exit(0);
