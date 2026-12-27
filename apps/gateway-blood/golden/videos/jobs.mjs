// How the compiled TypeScript reads what providers say of a video, how it words their errors and how it shows a job.
// Needs no server.

import { writeFileSync } from "node:fs";

import { load, privates } from "../../scripts/export/videos.mjs";

const { clientFacingVideoJobError } = await load(
	"packages/shared/dist/video-job-errors.js",
);
const { parseGcsUri, buildGcsUri, buildVertexVideoOutputStorageUri } =
	await load("packages/shared/dist/gcs.js");

/** The same choices in every run. */
let state = 11;
const next = () => (state = (state * 48271) % 2147483647);
const pick = (list) => list[next() % list.length];
const some = (list, chance) => list.filter(() => next() % 100 < chance);

// Dates -----------------------------------------------------------------------
const dates = [
	"2025-12-24T10:00:00Z",
	"2025-12-24T10:00:00.123456Z",
	"2025-12-24T10:00:00.1+02:00",
	"2025-12-24T10:00:00-0530",
	"2025-12-24T24:00:00Z",
	"2025-12-24T24:00:01Z",
	"2025-12-24T25:00Z",
	"2025-12-24T10:00",
	"2025-12-24",
	"2025-12",
	"2025",
	"2025-02-31",
	"2025-02-31T00:00:00Z",
	"2025-13-01",
	"2025-12-24 10:00:00",
	"2025-12-24 10:00:00.5",
	"2025-12-24 10:00:00 +0800",
	"2025-12-24 10:00:00+08:00",
	"2025/12/24 10:00",
	"12/24/2025",
	"24/12/2025",
	"24.12.2025",
	"Wed, 24 Dec 2025 10:00:00 GMT",
	"Wed Dec 24 2025 10:00:00 GMT+0100 (Central European Standard Time)",
	"24 Dec 2025 10:00 PST",
	"Dec 24, 2025 11:59 pm",
	"Dec 24, 2025 12:00 am",
	"Dec 24, 2025 13:00 pm",
	"December 24",
	"Dec 24 99",
	"1 2 49",
	"1 2 50",
	"tomorrow",
	"now 1",
	"at1",
	"+002025-12-24T10:00:00Z",
	"-000000-01-01T00:00:00Z",
	"-000001-01-01T00:00:00Z",
	"+275760-09-13T00:00:00Z",
	"+275760-09-13T00:00:01Z",
	"10:00",
	"10::00 1 2 2020",
	"1 2 2020 10:20:30:40",
	"1 2 2020 10:20:30.40",
	"1 2 2020 10:20:30.x",
	"1 2 2020 10:20z",
	"1 2 2020 10:20est",
	"1 2 2020 GMT-8",
	"1 2 2020 GMT-8:30",
	"1 2 2020 GMT-12345",
	"1 2 2020 )",
	"1 2 2020 (((",
	"(1) 2 3 2020",
	"2020-1-2",
	"2020-01-2",
	"2020-01-02T1:00",
	"2020-01-02t10:00z",
	"2020-01-02T10:00:00.123456789012Z",
	"1234567890123 1 2",
	"\u00a02020-01-02",
	"é 1 2 2020",
	"1 é 2 2020",
	"",
	" ",
];
const pieces = [
	"2025",
	"12",
	"24",
	"1",
	"0",
	"31",
	"99",
	"007",
	"-",
	"-",
	"/",
	":",
	":",
	".",
	" ",
	" ",
	" ",
	"T",
	"Z",
	"+",
	"+0100",
	"-08:00",
	"Dec",
	"march",
	"Monday",
	"PM",
	"am",
	"GMT",
	"EST",
	"10:20",
	"10:20:30",
	"30.5",
	"(x)",
	",",
	"2025-12-24",
	"T10:20:30Z",
];
for (let i = 0; i < 1000; i++) {
	let text = "";
	for (let n = 1 + (next() % 7); n > 0; n--) {
		text += pick(pieces);
	}
	dates.push(text);
}
const dated = [...new Set(dates)].map((text) => {
	const ms = new Date(text).getTime();
	return [text, Number.isNaN(ms) ? null : ms];
});

// What providers answer ---------------------------------------------------------
const odd = [null, true, 0, 1, "", "x", [], {}, [null], [{ url: 3 }], -1];
const answers = [];
const answer = (body) => {
	// What came over the network has no `undefined`.
	const sent = JSON.parse(JSON.stringify(body));
	const { status, progress, url, storage, times } = {
		status: privates.normalizeVideoStatus(sent.status),
		progress: privates.extractProgress(sent),
		url: privates.extractContentUrl(sent),
		storage: privates.extractStorageUri(sent),
		times: [sent.completed_at, sent.expires_at].map((value) => {
			const date = privates.parseTimestamp(value);
			return date === null
				? null
				: Number.isNaN(date.getTime())
					? "beyond"
					: date.getTime();
		}),
	};
	answers.push({
		body: JSON.stringify(body),
		status,
		progress,
		url,
		storage,
		times,
	});
};
const statuses =
	"queued pending submitted waiting queuing in_progress in-progress processing running generating completed done succeeded success failed error canceled cancelled expired strange COMPLETED Running"
		.split(" ")
		.concat(odd);
const progresses = [
	0,
	0.4,
	0.5,
	1.5,
	49.5,
	99.5,
	100,
	101,
	-3,
	1e300,
	"12",
	"12.6",
	" 7 ",
	"",
	"x",
	"Infinity",
	"-Infinity",
	"0x10",
	null,
	true,
	[50],
];
const urls = [
	"https://a.example/v.mp4",
	"http",
	"ftp://x",
	"",
	{ url: "" },
	{ url: "x" },
	{ url: 1 },
	[{ url: "https://b.example/1" }],
	[null, 3, { url: 4 }, { url: "y" }],
	[],
	null,
	5,
];
const moments = [
	1766570400,
	1766570400123,
	1766570400.7,
	1e12,
	1e12 + 1,
	8.64e12,
	8.65e12,
	8.64e15,
	8.65e15,
	1e300,
	-5,
	0,
	"1766570400",
	" 1766570400123 ",
	"Infinity",
	"",
	" ",
	"x",
	"2025-12-24T10:00:00.999Z",
	null,
	true,
	[1],
	{ a: 1 },
];
for (const status of statuses) {
	answer({ status });
}
for (const progress of progresses) {
	answer({ progress });
	answer({ progress: null, progress_percent: progress, data: { progress: 5 } });
	answer({ progressPercentage: "x", data: { progress } });
}
for (const url of urls) {
	answer({ url });
	answer({ video_url: 3, output_url: url, output: "https://c.example" });
	answer({ video: url, content: [{ url: "https://d.example" }] });
}
for (const gcsUri of ["gs://a/b", "s3://a", 4, null]) {
	answer({ gcsUri, storage_uri: "x", output_gcs_uri: "gs://c/d" });
	answer({ response: { videos: [{ gcsUri }] } });
}
answer({ response: { videos: [] } });
answer({ response: { videos: [4, { gcsUri: "gs://a/b" }] } });
answer({ response: [] });
answer({ data: [3] });
for (const moment of moments) {
	answer({ completed_at: moment, expires_at: pick(moments) });
}

// Buckets -----------------------------------------------------------------------
const uris = [
	"gs://b/o",
	"gs://b",
	"gs://b/",
	"gs:///o",
	"gs:// b / x / / y ",
	"gs://b//a//c/",
	"GS://b/o",
	"https://b/o",
	"",
	"gs://b/\u00a0/ä\u00a0/c",
].map((uri) => [uri, parseGcsUri(uri)]);
const folders = [
	["bucket", null, "org", "project", "video"],
	["bucket", "a/b/", "org", "project", "video"],
	["bucket", " /x ", "org", " ", "video"],
].map(([bucket, prefix, organizationId, projectId, videoJobId]) => ({
	bucket,
	prefix,
	organizationId,
	projectId,
	videoJobId,
	uri: buildVertexVideoOutputStorageUri({
		bucket,
		prefix,
		organizationId,
		projectId,
		videoJobId,
	}),
	built: buildGcsUri(bucket, `${prefix}//x`),
}));

// Errors ------------------------------------------------------------------------
const codes = [
	"content_policy_violation",
	"InvalidParameter",
	"InternalError.Algo.InvalidParameter",
	"DataInspectionFailed",
	"rate_limit_exceeded",
	"Throttling.RateQuota",
	"insufficient_quota",
	"InvalidApiKey",
	"Unauthorised",
	"access_denied",
	"Arrearage",
	"internal",
	"Internal Server Error",
	"unknown",
	"unknown_error",
	"unknown thing",
	"timeout",
	"task_timeout",
	"gateway_timeout",
	"DEADLINE_EXCEEDED",
	"FAILED_PRECONDITION",
	"moderation_blocked",
	"out-of-range",
	"rejected",
	"",
	"400",
	"429",
	"404",
	"422",
	"500",
	"599",
	"600",
	"429.5",
	"3",
	"8",
	"13",
	"16",
	"17",
	"1026",
	"1002",
	"1004",
	"1008",
	"2013",
	"9999",
	"unau\u212Athorized",
	"ap\u0130\u212Aey",
	3,
	8,
	13,
	400,
	403,
	413,
	415,
	422,
	503,
	400.5,
	1026,
	1008,
	7,
	0,
	null,
	true,
	{},
];
const messages = [
	"The prompt was refused.",
	"Your request was rejected by the safety system.",
	"content_policy_violation",
	"Rate limit reached for organization",
	"The model does not exist",
	"duration must be 5 or 10",
	"Your credit balance is too low",
	"projects/12345/locations is wrong",
	"project number: 123456789",
	"api_key is wrong",
	"Billing is off",
	"org-abcdefgh12 was refused",
	"proj_ABCDEFGH",
	"account suspended",
	"quota_exceeded",
	"too_many_requests",
	"usage-limit",
	"no credits",
	"insufficient_funds",
	"balance is too low",
	"please recharge",
	"your plan",
	"api_secret",
	"gs://bucket/x",
	"x@y.iam.gserviceaccount.com",
	"service agent",
	"storage.objects.get",
	"connect ECONNREFUSED",
	"ETIMEDOUT",
	"10.0.0.1 is down",
	"v1.2.3 is old",
	"accounting",
	"Accountſ",
	"éaccount",
	"",
	"Not Found",
	'{"error":{"code":"insufficient_quota"}}',
	"half \ud83d done",
];
const errors = [];
const judge = (job, status, upstream, cause) =>
	errors.push({
		...job,
		status,
		cause,
		upstream: JSON.stringify(upstream),
		error: JSON.stringify(
			clientFacingVideoJobError(
				job,
				status,
				JSON.parse(JSON.stringify(upstream)),
				cause,
			),
		),
	});
const own = { usedProvider: "openai", usedMode: "api-keys" };
const ours = { usedProvider: "openai", usedMode: "credits" };
for (const error of [
	undefined,
	null,
	"text",
	5,
	[],
	[1],
	{},
	{ message: 4, code: 5 },
	{ code: "x", message: "y", more: [1.5, null] },
]) {
	judge(own, "failed", { error }, "provider");
	judge(ours, "failed", { error }, "provider");
}
for (const status of [
	"queued",
	"in_progress",
	"completed",
	"failed",
	"canceled",
	"expired",
]) {
	for (const cause of ["provider", "poll_error_limit", "timeout"]) {
		judge(
			ours,
			status,
			{ error: { code: "invalid_request", message: "Bad size" } },
			cause,
		);
	}
}
for (const usedProvider of ["openai", "minimax", "google-vertex"]) {
	for (const code of codes) {
		judge(
			{ usedProvider, usedMode: "credits" },
			"failed",
			{ error: { code, message: "No." } },
			"provider",
		);
	}
}
for (const message of messages) {
	judge(
		ours,
		"failed",
		{ error: { code: "invalid_request", message } },
		"provider",
	);
	judge(ours, "failed", { error: { message } }, "provider");
	judge(ours, "failed", { error: { code: 500, message } }, "provider");
	judge(
		ours,
		"failed",
		{
			error: {
				code: "invalid",
				message: "No",
				prompt: message,
				input: { x: message },
			},
		},
		"provider",
	);
	judge(
		ours,
		"failed",
		{
			error: {
				code: 400,
				message: "No",
				details: { why: [message, 1, null, { prompt: message }] },
			},
		},
		"provider",
	);
}
for (let i = 0; i < 350; i++) {
	const usedProvider = pick([
		"openai",
		"minimax",
		"google-ai-studio",
		"alibaba",
		"fal-ai",
	]);
	const inner = () =>
		Object.fromEntries(
			some(["code", "status", "type", "message", "prompt"], 50).map((key) => [
				key,
				key === "message" || key === "prompt" ? pick(messages) : pick(codes),
			]),
		);
	const entry = () =>
		pick([
			null,
			{
				type: pick(["missing", "value_error", "invalid_request"]),
				loc: pick([["body"], ["body", "x"], "body", undefined]),
			},
			{ loc: ["body", "duration"], msg: pick(messages) },
		]);
	judge(
		{ usedProvider, usedMode: "credits" },
		"failed",
		{
			error: {
				...inner(),
				...(next() % 3 ? { error: inner() } : {}),
				...(next() % 2
					? {
							details: {
								...(next() % 2 ? inner() : {}),
								data: { error: inner() },
								detail: pick([
									undefined,
									"text",
									[entry()],
									[entry(), entry()],
								]),
							},
						}
					: {}),
			},
			base_resp: pick([undefined, null, { status_code: pick(codes) }]),
		},
		"provider",
	);
}

// The job as the API shows it -----------------------------------------------------
const shown = [];
for (let i = 0; i < 60; i++) {
	const date = (value) => (value === null ? null : new Date(value));
	const row = {
		id: `v${i}`,
		model: "some-model",
		usedProvider: pick(["openai", "xai"]),
		status: pick([
			"queued",
			"in_progress",
			"completed",
			"failed",
			"canceled",
			"expired",
		]),
		progress: pick([0, 40, 100]),
		createdAt: pick([1766570400999, 0, -1, -1000, 1766570400000]),
		completedAt: pick([null, 1766570400123, -1500]),
		expiresAt: pick([null, 1766570400123]),
		error: pick([null, { code: "x", message: 'a"b\u2028' }, { message: "ä" }]),
		contentUrl: pick([null, 'https://a.example/v.mp4?a="b"', ""]),
		contentType: pick([null, "video/mp4"]),
		cost: pick([null, 0, 0.1, 1.25e-7]),
		videoOutputCost: pick([null, 0.1]),
		imageInputCost: pick([null, 0.003]),
		logId: null,
		storageUri: null,
		upstreamStatusResponse: null,
		upstreamCreateResponse: null,
	};
	shown.push({
		row,
		json: JSON.stringify(
			await privates.serializeVideoJob({
				...row,
				createdAt: date(row.createdAt),
				completedAt: date(row.completedAt),
				expiresAt: date(row.expiresAt),
			}),
		),
	});
}

writeFileSync(
	`${process.env.TESTDATA}/videos-jobs.json`,
	`${JSON.stringify({ dated, answers, uris, folders, errors, shown })}\n`,
);
process.stdout.write(
	`videos-jobs: ${dated.length} dates, ${dated.filter(([, ms]) => ms !== null).length} read, ${answers.length} answers, ${errors.length} errors, ${shown.length} jobs\n`,
);
process.exit(0);
