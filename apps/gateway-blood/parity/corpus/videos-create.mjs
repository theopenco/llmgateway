// videos-create/*: POST /v1/videos with every provider, everything that can refuse it, who pays, and every way a provider can
// fail. Besides the answer each case compares the row of the job.
import { picture } from "../../golden/pictures/make.mjs";
import {
	dropBeforeHeaders,
	ordinary,
	reply,
	silence,
} from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { judge } from "../lib/judges.mjs";
import { measured } from "../lib/metrics.mjs";
import { makePictures } from "../lib/pictures.mjs";
import { ciphertextOf, orgId, upsert } from "../lib/seed.mjs";
import { sleep } from "../lib/stack.mjs";
import { afterwards, setting } from "./safety.mjs";

const { call } = casesWith({ env: "all" });
const PATH = "/v1/videos";
/** The model of a provider that is asked like OpenAI, whose own video models are gone. */
const MODEL = "muse-video-2.0";
const PICTURES = await makePictures();
const url = (kind) =>
	`data:${PICTURES[kind].mime};base64,${PICTURES[kind].base64}`;
const PNG = url("png");
const JPEG = url("jpeg");
/** One the preview model takes. */
const LARGE = `data:image/png;base64,${(await picture("png-rgba", 3, 480, 360)).toString("base64")}`;
/** An address that needs no name server and belongs to nobody the guard knows. */
const FILM = "https://9.9.9.9/clip.mp4";
const SOUND = "https://9.9.9.9/voice.mp3";

/** The jobs of an organization, without what differs from run to run. */
export const jobsOf = (organization) => async (database) => {
	const { rows } = await database.query(
		`select to_jsonb(v) - 'id' - 'created_at' - 'updated_at' - 'next_poll_at' - 'request_id' - 'completed_at' as row, length(id) as id,
			case when abs(extract(epoch from completed_at - created_at)) < 30 then 'at once' else completed_at::text end as completed_at,
			abs(extract(epoch from next_poll_at - created_at)) < 30 as is_due
		from video_job v where organization_id = $1 and not id like 'parity-%' order by created_at`,
		[organization],
	);
	return JSON.parse(
		JSON.stringify(rows)
			.replaceAll(/(gs:\/\/[^"]*\/)[A-Za-z0-9]{20}(?=["/])/g, "$1<job>")
			.replaceAll(
				/("(?:durationMs|\w+DurationMs|latencyMs)":)\d{1,4}(?=[,}])/g,
				'$1"<ms>"',
			),
	);
};
export const forget = async (database, organization) =>
	await database.query(
		"delete from video_job where organization_id = $1 and not id like 'parity-%'",
		[organization],
	);

let count = 0;
function video(name, body, { tenant, before, after, expect, ...options } = {}) {
	const owner = tenant ?? `t${String((count++ % 24) + 1).padStart(2, "0")}`;
	call(`videos-create/${name}`, {
		path: PATH,
		tenant: owner,
		logsNothing: true,
		coldOnly: true,
		body:
			typeof body === "string"
				? body
				: { model: MODEL, prompt: "A cat \u{1f600}", seconds: 4, ...body },
		before,
		...(expect && { expect }),
		inspect: jobsOf(orgId(owner)),
		after: async (redis, database) => {
			await forget(database, orgId(owner));
			await after?.(redis, database);
		},
		...options,
	});
}

/** What each provider says when it takes a job. */
const TAKEN = {
	openai: { id: "video_1", object: "video", status: "queued", progress: 0 },
	"google-vertex": { name: "projects/p/operations/op-1" },
	"google-ai-studio": { id: "int-1", status: "in_progress" },
	xai: { request_id: "xai-1" },
	meta: { id: "meta-1", status: "queued", created_at: 1_760_000_000 },
	minimax: { task_id: "mm-1", base_resp: { status_code: 0, status_msg: "ok" } },
	alibaba: {
		output: { task_id: "ali-1", task_status: "PENDING" },
		request_id: "r",
	},
	atlascloud: { code: 200, data: { id: "atlas-1", status: "processing" } },
	"fal-ai": { request_id: "fal-1", status: "IN_QUEUE" },
	bytedance: { id: "cgt-1" },
};
const takes = (provider, extra = {}) => ({ ...TAKEN[provider], ...extra });
const good = (provider, extra) =>
	reply(takes(provider, extra), { headers: { "x-request-id": "req_parity1" } });
/** AtlasCloud takes uploads first. Pictures the client has elsewhere are fetched from there. */
const atlas =
	(more = {}) =>
	(context) => {
		if (context.req.method === "GET") {
			return reply(Buffer.from(PICTURES.png.base64, "base64"), {
				headers: { "content-type": "image/png" },
			})(context);
		}
		return context.req.url.includes("uploadMedia")
			? reply({
					code: 200,
					data: { download_url: "https://files.example/a.png" },
				})(context)
			: good("atlascloud", more)(context);
	};

/** Gives a tenant that much for the case. */
const before = new Map();
const credits = (tenant, amount) => ({
	tenant,
	before: async (_redis, database) => {
		const { rows } = await database.query(
			"select credits from organization where id = $1",
			[orgId(tenant)],
		);
		if (!before.has(tenant)) {
			before.set(tenant, rows[0].credits);
		}
		await database.query("update organization set credits = $2 where id = $1", [
			orgId(tenant),
			amount,
		]);
	},
	after: async (_redis, database) =>
		await database.query("update organization set credits = $2 where id = $1", [
			orgId(tenant),
			before.get(tenant),
		]),
});

// Every provider and shape -----------------------------------------------------------------------

const fine = (name, provider, body, options = {}) =>
	video(`good/${name}`, body, {
		upstream: provider === "atlascloud" ? atlas() : good(provider),
		...{ expect: 200, coldOnly: false, cross: true },
		...options,
	});
fine("openai", "openai", {});
fine("openai-picture", "openai", { input_reference: PNG, size: "720x1280" });
fine("openai-everything", "openai", {
	...{ callback_url: "https://hooks.example/v", callback_secret: "s3cret" },
	...{ user: "customer-7", n: 1, audio: true },
});
fine("openai-named", "openai", {
	model: "meta/muse-video-2.0",
	size: "960x720",
});
fine("vertex", "google-vertex", { model: "veo-3.1-generate-preview" });
fine("vertex-frames", "google-vertex", {
	...{
		model: "veo-3.1-generate-preview",
		image: { image_url: PNG },
		last_frame: JPEG,
	},
	...{ seconds: 8, audio: false, size: "3840x2160" },
});
fine("vertex-references", "google-vertex", {
	...{ model: "veo-3.1-generate-preview", seconds: 8 },
	reference_images: [PNG, { image_url: JPEG }],
});
fine("studio", "google-ai-studio", { model: "gemini-omni-1.1-flash" });
fine("studio-pictures", "google-ai-studio", {
	...{ model: "gemini-omni-1.1-flash", reference_images: [PNG] },
	reference_videos: [FILM],
});
fine("studio-edit", "google-ai-studio", {
	model: "gemini-omni-1.1-flash",
	video: FILM,
});
fine("studio-extend", "google-ai-studio", {
	...{
		model: "gemini-omni-1.1-flash",
		video: { video_url: FILM },
		video_task: "extend",
	},
});
fine("xai", "xai", { model: "grok-imagine-video-1-5", seconds: 6, image: PNG });
fine("xai-lite", "xai", { model: "grok-imagine-video-1-5-lite", seconds: 6 });
fine("meta", "meta", {
	model: "muse-video-2.0",
	safety_identifier: "end-user",
});
fine("meta-pictures", "meta", {
	model: "muse-video-2.0",
	reference_images: [PNG, PNG],
});
fine("minimax", "minimax", {
	model: "minimax-hailuo-2-3",
	seconds: 6,
	size: "1920x1080",
});
fine("minimax-v2", "minimax", { model: "minimax-h3", image: PNG });
fine("alibaba", "alibaba", { model: "wan-2-6-t2v" });
fine("alibaba-wan3", "alibaba", {
	model: "wan-3-0-video",
	image: PNG,
	last_frame: PNG,
});
fine("alibaba-horse", "alibaba", {
	model: "happyhorse-1-1",
	reference_images: [PNG],
});
fine("atlas", "atlascloud", { model: "kling-v3-0", seconds: 5 });
fine("atlas-frame", "atlascloud", {
	model: "kling-v3-0",
	seconds: 5,
	image: PNG,
});
fine("atlas-link", "atlascloud", {
	...{ model: "luma-ray-3-2", seconds: 5 },
	image: "https://9.9.9.9/frame.png",
});
fine("atlas-omni", "atlascloud", {
	...{ model: "kling-v3-0-omni", seconds: 5, audio: false },
	...{ reference_images: [PNG], reference_videos: [FILM] },
});
fine("atlas-frames", "atlascloud", {
	...{ model: "luma-ray-3-2", seconds: 5, image: PNG, last_frame: JPEG },
});
fine("atlas-many", "atlascloud", {
	...{ model: "kling-v3-0-omni", seconds: 5 },
	reference_images: [PNG, JPEG, "https://9.9.9.9/frame.png"],
});
fine(
	"atlas-fabric",
	"atlascloud",
	{
		...{
			model: "veed-fabric-1-0",
			input_reference: PNG,
			reference_audios: [SOUND],
		},
	},
	credits("t10", "500"),
);
fine("fal", "fal-ai", {
	model: "flux-3-max",
	seconds: 5,
	reasoning_effort: "low",
});
fine("fal-picture", "fal-ai", {
	model: "flux-3-max",
	seconds: 5,
	input_reference: PNG,
});
fine("seedance", "bytedance", { model: "seedance-2-0", seed: 7, image: PNG });
fine(
	"seedance-auto",
	"bytedance",
	{
		...{ model: "bytedance/seedance-2-5", seconds: -1 },
		...{ reference_videos: [FILM, FILM], reference_audios: [SOUND] },
	},
	credits("t11", "500"),
);
fine("seedance-first-frame", "bytedance", {
	model: "seedance-2-5",
	image: JPEG,
});
fine("seedance-draft", "bytedance", { model: "seedance-2-5", draft: true });
fine("seedance-new", "bytedance", { model: "seedance-2-6", seconds: 5 });
fine("no-fallback", "openai", {}, { headers: { "x-no-fallback": "true" } });
fine("no-fallback-no", "openai", {}, { headers: { "x-no-fallback": "0" } });
fine(
	"debug",
	"openai",
	{ input_reference: PNG },
	{ headers: { "x-debug": "true" } },
);
fine(
	"debug-unretained",
	"openai",
	{},
	{ headers: { "x-debug": "true" }, tenant: "noretention" },
);
fine(
	"debug-studio",
	"google-ai-studio",
	{ model: "gemini-omni-1.1-flash", image: PNG },
	{ headers: { "x-debug": "true" } },
);
fine(
	"nul-in-prompt",
	"openai",
	{ prompt: "a\u0001b \ud83d c" },
	{ headers: { "x-debug": "true" } },
);
fine("request-id", "openai", {}, { headers: { "x-request-id": " mine " } });

/** What a provider may say of the job already. */
const says = (name, provider, model, extra, more = {}) =>
	video(
		`says/${name}`,
		{ model, ...more },
		{
			upstream:
				provider === "atlascloud" ? atlas(extra) : good(provider, extra),
			expect: null,
		},
	);
says("times", "openai", MODEL, {
	completed_at: 1_760_000_100,
	expires_at: "2026-02-03T04:05:06Z",
});
says("time-beyond", "openai", MODEL, { completed_at: 1e18 });
says("size", "openai", MODEL, {
	size: "1x1",
	width: 7,
	seconds: "12",
	progress: 33.4,
});
says("done-at-once", "openai", MODEL, {
	status: "completed",
	url: "https://9.9.9.9/v.mp4",
});
says("failed-at-once", "openai", MODEL, {
	status: "failed",
	error: {
		code: "x",
		message: "Your request was blocked by our moderation system.",
	},
});
says("done-vertex", "google-vertex", "veo-3.1-generate-preview", {
	done: true,
	response: {
		videos: [{ gcsUri: "gs://parity/videos/a.mp4", mimeType: "video/mp4" }],
	},
});
says("done-vertex-inline", "google-vertex", "veo-3.1-generate-preview", {
	done: true,
	response: { videos: [{ bytesBase64Encoded: "AAAA", mimeType: "video/mp4" }] },
});
says("done-vertex-error", "google-vertex", "veo-3.1-generate-preview", {
	...{
		done: true,
		error: { code: 3, message: "The prompt could not be submitted." },
	},
});
says("done-vertex-empty-error", "google-vertex", "veo-3.1-generate-preview", {
	...{
		done: true,
		error: {},
		response: { videos: [{ gcsUri: "gs://parity/videos/a.mp4" }] },
	},
});
says("done-with-error", "openai", MODEL, {
	status: "completed",
	completed_at: 1_760_000_100,
	error: { message: "No room" },
});
says("done-with-errors", "openai", MODEL, {
	status: "completed",
	errors: [{ code: "busy", message: "Busy" }],
	error: { message: "Other" },
});
says("failed-in-words", "openai", MODEL, {
	status: "failed",
	error: "Your credit balance is too low",
});
says("failed-without-error", "openai", MODEL, { status: "failed", error: {} });
says("queued-with-error", "openai", MODEL, {
	status: "queued",
	error: { message: "Later" },
});
says(
	"failed-xai",
	"xai",
	"grok-imagine-video-1-5-lite",
	{ status: "failed", error: { code: "internal", message: "Down" } },
	{ seconds: 6 },
);
says(
	"done-xai",
	"xai",
	"grok-imagine-video-1-5-lite",
	{ status: "done", video: { url: "https://9.9.9.9/v.mp4" } },
	{ seconds: 6 },
);
says("failed-studio", "google-ai-studio", "gemini-omni-1.1-flash", {
	status: "failed",
	error: { code: 13, message: "Internal" },
});
says("failed-bytedance", "bytedance", "seedance-2-0", {
	status: "failed",
	error: { code: "InputTextSensitiveContentDetected", message: "No" },
});
says(
	"failed-atlas",
	"atlascloud",
	"kling-v3-0",
	{ status: "failed", error: "Down" },
	{ seconds: 5 },
);
says("nul", "openai", MODEL, { note: "a\u0000b", "k\u0000": 1 });

// Refused by the gateway -------------------------------------------------------------------------

const refused = (name, body, expect = 400, more = {}) =>
	video(`refused/${name}`, body, { expect, upstream: ordinary, ...more });
refused("no-json", "{");
refused("empty", "");
refused("a-list", "[]");
refused("no-key", {}, 401, { headers: { Authorization: null } });
refused("strange-key", {}, 401, {
	headers: { Authorization: "Bearer nobody" },
});
refused("json-before-key", "{", 400, {
	headers: { Authorization: "Bearer nobody" },
});
refused("content-type", {}, 415, { headers: { "Content-Type": "text/plain" } });
const BEHIND = { headers: { "Content-Type": "text/plain; application/json" } };
refused("content-type-behind", {}, 415, BEHIND);
refused("schema", { seconds: "x", n: 2 });
refused("no-prompt", { prompt: undefined });
refused("no-seconds", { seconds: undefined });
refused("size", { size: "1x1" });
refused("model", { model: "gpt-4o-mini" });
refused("other-provider", { model: `groq/${MODEL}` });
refused("retired", { model: "sora-2" }, 410);
refused("retired-named", { model: "openai/sora-2" }, 410);
refused("size-of-another", { size: "3840x2160" });
refused("length", { seconds: 31 });
refused("length-too-short", { seconds: 3 });
refused("auto-length", { seconds: -1 });
refused("needs-picture", { model: "grok-imagine-video-1-5", seconds: 6 });
refused("seed", { seed: 1 });
refused("effort", { reasoning_effort: "low" });
refused("no-drafts", { draft: true });
refused("draft-size", {
	model: "seedance-2-5",
	draft: true,
	size: "1920x1080",
});
refused(
	"draft-unknown",
	{
		model: "seedance-2-5",
		prompt: undefined,
		seconds: undefined,
		draft_id: "nope",
		size: "1920x1080",
	},
	404,
);
refused("frames", { image: PNG });
refused("picture-type", { input_reference: "data:text/plain;base64,QUJD" });
refused("picture-text", { input_reference: "no url" });
refused("picture-http", { input_reference: "http://9.9.9.9/a.png" });
refused("picture-login", { input_reference: "https://ann:pw@9.9.9.9/a.png" });
const GUARDED = { env: "filmed" };
refused(
	"picture-inside",
	{ input_reference: "https://127.0.0.1/a.png" },
	400,
	GUARDED,
);
refused("picture-damaged", {
	input_reference: "data:application/octet-stream;base64,QUJD",
});
refused(
	"picture-atlas-inside",
	{ model: "kling-v3-0", seconds: 5, image: "https://127.0.0.1/a.png" },
	400,
	GUARDED,
);
refused(
	"video-inside",
	{ model: "gemini-omni-1.1-flash", video: "https://127.0.0.1/a.mp4" },
	400,
	GUARDED,
);
fine(
	"guarded/links",
	"google-ai-studio",
	{ model: "gemini-omni-1.1-flash", video: FILM },
	GUARDED,
);
fine(
	"guarded/bucket",
	"google-vertex",
	{ model: "veo-3.1-generate-preview" },
	GUARDED,
);
fine(
	"guarded/bucket-unretained",
	"google-vertex",
	{ model: "veo-3.1-generate-preview" },
	{ ...GUARDED, tenant: "noretention" },
);
refused("vertex-unretained", { model: "veo-3.1-generate-preview" }, 400, {
	tenant: "noretention",
});
refused(
	"audio-inside",
	{
		model: "veed-fabric-1-0",
		input_reference: PNG,
		reference_audios: ["https://10.0.0.1/a.mp3"],
	},
	400,
	{ ...GUARDED, ...credits("t12", "500") },
);
refused("luma-frames", { model: "luma-ray-3-2", seconds: 10, image: PNG });
for (const [tenant, status] of Object.entries({
	...{ orgdeleted: null, orgoff: null, projectdeleted: 410, projectoff: null },
	...{ keyoff: 401, keydeleted: 401, keyexpired: 401, keylimit: 401 },
	...{
		projectlimit: null,
		projectspent: null,
		memberspent: null,
		outsider: null,
	},
	...{
		guest_paying: null,
		guest_test: null,
		guest_empty: null,
		guest_poor: null,
	},
	...{ guest_enterprise: null, guest_hybrid: null, guest_chat: null },
	...{ guest_frozen: null, guest_scoped: null, guest_retained: null },
	...{ guest_devpass: null, guest_no_key: null, guest_blocked: null },
	...{ dev_day: 403, dev_hybrid: 403, dev_ended: null, chat_starter: null },
	...{
		iamallow: null,
		iamdeny: null,
		iamprovider: null,
		iam_nothing_left: 403,
	},
	...{ nocredits: 402, negative: 402, lowcredits: null, apikeysmode: 400 },
	...{ hybrid: 200, enterprise: null, noretention: 200, pinnedpro: 200 },
	...{ hybridbyok: 200, byok: 400, policy_key_nothing: 400, policy_soc2: null },
	...{ policy_training: null, policy_key_blocked: null, limit_all: null },
	...{ licensed_routing: null },
})) {
	video(
		`tenant/${tenant}`,
		{},
		{
			...{ tenant, expect: status, upstream: good("openai") },
			leavesHeld: tenant.startsWith("guest"),
		},
	);
}

// Money ------------------------------------------------------------------------------------------

video(
	"money/too-little",
	{},
	{ ...credits("t01", "0.5"), expect: 402, upstream: silence() },
);
video(
	"money/too-little-for-this",
	{ seconds: 30 },
	{ ...credits("t02", "2"), expect: 402, upstream: silence() },
);
video(
	"money/just-enough",
	{},
	{ ...credits("t03", "50"), expect: 200, upstream: good("openai") },
);

// The provider fails -----------------------------------------------------------------------------

/**
 * The review cases of an organization whose identifier a provider has blocked. They are opened after the answer, by each gateway
 * once an hour: a case that runs again, because commands came in another order, finds none.
 */
const reviewed =
	(organization, sides = 2) =>
	async (database) => {
		if (sides-- <= 0) {
			return [];
		}
		const read = async () =>
			(
				await database.query(
					`select c.status, h.source, h.provider, h.model, h.project_id, h.api_key_id
				from child_safety_review_case c join child_safety_review_hit h on h.case_id = c.id where c.organization_id = $1`,
					[organization],
				)
			).rows;
		for (
			let waited = 0;
			waited < 100 && (await read()).length === 0;
			waited++
		) {
			await sleep(100);
		}
		const rows = await read();
		if (rows.length !== 1) {
			throw new Error(`${rows.length} hits of a blocked identifier, not 1`);
		}
		return rows;
	};

/** What a provider answers, while the classifiers answer as ever. */
const beside = (answer) => (context) =>
	(judge(context) ? ordinary : answer)(context);

const OPENAI = (message, code = "invalid_request_error") => ({
	error: { message, type: "invalid_request_error", param: null, code },
});
const fails = (name, status, body, { model, ...more } = {}) =>
	video(`fails/${name}`, model ? { model, ...more.body } : {}, {
		upstream: beside(
			reply(body, {
				status,
				headers: { "x-request-id": "req_1", ...more.headers },
			}),
		),
		expect: null,
		...more.options,
	});
for (const env of ["all", "keys"]) {
	const at = (name) => `${env}/${name}`;
	const options = { env };
	fails(at("bad-request"), 400, OPENAI("Unknown parameter"), { options });
	fails(
		at("moderated"),
		400,
		OPENAI(
			"Your request was blocked by our moderation system.",
			"moderation_blocked",
		),
		{ options },
	);
	fails(
		at("moderated-500"),
		500,
		OPENAI(
			"Your request was blocked by our moderation system.",
			"moderation_blocked",
		),
		{ options },
	);
	fails(
		at("unauthorized"),
		401,
		OPENAI("Incorrect API key provided", "invalid_api_key"),
		{ options },
	);
	fails(at("forbidden"), 403, OPENAI("Your organization must be verified"), {
		options,
	});
	fails(at("no-credit"), 402, OPENAI("Insufficient balance"), { options });
	fails(
		at("quota"),
		429,
		OPENAI("You exceeded your current quota", "insufficient_quota"),
		{ options, headers: { "retry-after": "7" } },
	);
	fails(
		at("not-found"),
		404,
		OPENAI("The model does not exist", "model_not_found"),
		{ options },
	);
	fails(at("server"), 500, OPENAI("The server had an error"), { options });
	fails(at("bad-gateway-text"), 502, "<html>bad gateway</html>", { options });
	fails(at("redirect"), 302, "", {
		options,
		headers: { location: "https://9.9.9.9/" },
	});
	fails(at("identifier"), 400, OPENAI("Blocked", "safety_identifier_blocked"), {
		options,
	});
	video(
		`fails/${at("identifier-reported")}`,
		{},
		{
			...{ ...options, tenant: "pinnedpro", expect: 403 },
			upstream: reply(OPENAI("Blocked", "safety_identifier_blocked"), {
				status: 403,
			}),
			inspect: reviewed(orgId("pinnedpro")),
			after: async (_redis, database) =>
				await database.query(
					"delete from child_safety_review_case where organization_id = $1",
					[orgId("pinnedpro")],
				),
		},
	);
	fails(at("no-id"), 200, { status: "queued" }, { options });
	fails(at("no-json"), 200, "fine", { options });
	fails(at("empty"), 200, "", { options });
	fails(
		at("application-error"),
		200,
		{ code: 403, msg: "Key not allowed" },
		{ options },
	);
	video(
		`fails/${at("dropped")}`,
		{},
		{ ...options, upstream: dropBeforeHeaders(), expect: null },
	);
	video(
		`fails/${at("nobody-there")}`,
		{},
		{ ...options, refuseUpstream: true, expect: null },
	);
	video(
		`fails/${at("client-leaves")}`,
		{},
		{
			...{ ...options, upstream: reply(takes("openai"), { delayMs: 400 }) },
			...{ hangUpAfter: { ms: 150 }, settleMs: 1200 },
		},
	);
	video(
		`fails/${at("cut-off")}`,
		{},
		{
			...options,
			upstream: reply(takes("openai"), { cutAt: 9 }),
			expect: null,
		},
	);
	video(
		`fails/${at("then-good")}`,
		{},
		{
			...options,
			expect: null,
			upstream: [
				reply(OPENAI("Incorrect API key provided", "invalid_api_key"), {
					status: 401,
				}),
				good("openai"),
			],
		},
	);
	fails(
		at("fal-server"),
		500,
		{ detail: "Internal error" },
		{ model: "flux-3-max", body: { seconds: 5 }, options },
	);
	fails(
		at("fal-unauthorized"),
		401,
		{ detail: "Invalid key" },
		{ model: "flux-3-max", body: { seconds: 5 }, options },
	);
	fails(
		at("minimax-code"),
		200,
		{ base_resp: { status_code: 1008, status_msg: "insufficient balance" } },
		{ model: "minimax-hailuo-2-3", body: { seconds: 6 }, options },
	);
	fails(
		at("minimax-content"),
		200,
		{ base_resp: { status_code: 1026, status_msg: "sensitive" } },
		{ model: "minimax-hailuo-2-3", body: { seconds: 6 }, options },
	);
	fails(
		at("alibaba-key"),
		200,
		{ code: "InvalidApiKey", message: "Invalid API-key provided." },
		{ model: "wan-2-6-t2v", options },
	);
	fails(
		at("alibaba-content"),
		200,
		{
			code: "DataInspectionFailed",
			message: "Input data may contain inappropriate content.",
		},
		{ model: "wan-2-6-t2v", options },
	);
	fails(
		at("vertex-filter"),
		400,
		{
			error: {
				code: 400,
				message:
					"The prompt could not be submitted. This prompt contains sensitive words that violate Google's Responsible AI practices.",
				status: "INVALID_ARGUMENT",
			},
		},
		{ model: "veo-3.1-generate-preview", options },
	);
	fails(
		at("atlas-upload"),
		500,
		{ code: 500, msg: "upload failed" },
		{ model: "kling-v3-0", body: { seconds: 5, image: PNG }, options },
	);
	fails(
		at("atlas-upload-no-link"),
		200,
		{ code: 200, data: {} },
		{ model: "kling-v3-0", body: { seconds: 5, image: PNG }, options },
	);
	fails(
		at("preview-server"),
		500,
		{ code: 500, msg: "busy" },
		{ model: "kling-v4-5-preview", body: { seconds: 5 }, options },
	);
	fails(
		at("preview-unauthorized"),
		401,
		{ code: 401, msg: "no" },
		{ model: "kling-v4-5-preview", body: { seconds: 5 }, options },
	);
}

// Drafts -----------------------------------------------------------------------------------------

fine("preview", "atlascloud", {
	model: "kling-v4-5-preview",
	seconds: undefined,
	prompt: "A dog",
});
fine("preview-frames", "atlascloud", {
	model: "kling-v4-5-preview",
	seconds: 5,
	image: LARGE,
	last_frame: LARGE,
});
fine("preview-draft", "atlascloud", {
	model: "kling-v4-5-preview",
	seconds: 5,
	draft: true,
});
fine("preview-480p", "atlascloud", {
	model: "kling-v4-5-preview",
	seconds: 5,
	size: "480x854",
});

/** A finished draft of the tenant, as TypeScript has stored it. */
const DRAFT_ID = "parity-draft-0001";
const YESTERDAY = new Date(Date.now() - 86_400_000)
	.toISOString()
	.slice(0, 23)
	.replace("T", " ");
function drafted(
	name,
	body,
	{ row = {}, notes = {}, tenant = "t05", ...options } = {},
) {
	const isPreview = body.model.includes("kling");
	const provider = isPreview ? "atlascloud" : "bytedance";
	video(
		`draft/${name}`,
		{
			prompt: undefined,
			seconds: undefined,
			draft_id: DRAFT_ID,
			size: "1920x1080",
			...body,
		},
		{
			tenant,
			upstream: isPreview ? atlas() : good(provider),
			expect: null,
			before: async (_redis, database) => {
				await database.query(
					upsert("video_job", {
						...{
							id: DRAFT_ID,
							request_id: "req-draft",
							organization_id: orgId(tenant),
						},
						...{
							project_id: `parity-project-${tenant}`,
							api_key_id: `parity-key-${tenant}`,
						},
						...{
							mode: "credits",
							used_mode: "credits",
							model: body.model,
							used_provider: provider,
						},
						...{
							used_model: "m",
							provider_config_index: 0,
							upstream_id: "draft-up-1",
							prompt: "A bird",
						},
						...{ status: "completed", created_at: YESTERDAY },
						...{ updated_at: YESTERDAY, next_poll_at: YESTERDAY },
						upstream_create_response: JSON.stringify({
							...{
								llmgateway_video_draft: true,
								llmgateway_draft_managed_key: false,
							},
							...{
								llmgateway_requested_duration_seconds: 5,
								llmgateway_requested_resolution: "480p",
							},
							...{
								llmgateway_requested_size: "480x854",
								llmgateway_reference_video_count: 1,
							},
							...{ llmgateway_input_image_count: 0 },
							llmgateway_video_token_pricing: {
								resolution: "480p",
								includeAudio: false,
								hasVideoInput: true,
							},
							...notes,
						}),
						...row,
					}),
				);
			},
			after: async (_redis, database) =>
				await database.query("delete from video_job where id = $1", [DRAFT_ID]),
			...options,
		},
	);
}
const SEED = { model: "seedance-2-5" };
drafted("again", SEED);
drafted("again-4k", { ...SEED, size: "3840x2160" });
drafted("no-size", { ...SEED, size: undefined });
drafted("small", { ...SEED, size: "1280x720" });
drafted("no-draft", SEED, { notes: { llmgateway_video_draft: false } });
drafted("not-finished", SEED, { row: { status: "queued" } });
drafted("own-key", SEED, { row: { used_mode: "api-keys" } });
drafted("managed-gone", SEED, {
	notes: { llmgateway_draft_managed_key: true },
});
drafted("no-index", SEED, { row: { provider_config_index: null } });
drafted("no-settings", SEED, {
	notes: { llmgateway_video_token_pricing: null },
});
drafted("wrong-pin", SEED, {
	notes: { llmgateway_video_credential_pin: "nobody" },
});
drafted("other-model", SEED, { row: { model: "seedance-2-0" } });
drafted("fails", SEED, {
	upstream: reply({ error: { message: "busy" } }, { status: 500 }),
	env: "keys",
});
drafted("preview-without-pin", { model: "kling-v4-5-preview" });
drafted(
	"preview-expired",
	{ model: "kling-v4-5-preview" },
	{ row: { created_at: "2026-01-01 00:00:00" } },
);
drafted("preview-small", { model: "kling-v4-5-preview", size: "3840x2160" });

// Keys -------------------------------------------------------------------------------------------

const KEY = "parity-video-key";
/** A stored key: of the platform with `managed`, else of the tenant. */
function keyed(
	name,
	provider,
	body,
	{
		mode = "credits",
		managed = false,
		columns = {},
		keys = [{}],
		tenant = "t07",
		...options
	},
) {
	video(`keys/${name}`, body, {
		tenant,
		upstream: provider === "atlascloud" ? atlas() : good(provider),
		expect: null,
		before: async (_redis, database) => {
			await database.query(
				"update project set mode = $2 where organization_id = $1",
				[orgId(tenant), mode],
			);
			for (const [index, own] of keys.entries()) {
				const id = `${KEY}-${index}`;
				await database.query(
					upsert("provider_key", {
						...{
							id,
							provider,
							managed,
							token_masked: "sk-•••",
							token_hash: `hash-${id}`,
						},
						...{
							token_ciphertext: await ciphertextOf(id),
							organization_id: managed ? null : orgId(tenant),
						},
						...{
							sort_order: index,
							created_at: "2026-01-02 03:00:00",
							updated_at: "2026-01-02 03:00:00",
						},
						...columns,
						...own,
					}),
				);
			}
		},
		after: async (_redis, database) => {
			await forget(database, orgId(tenant));
			await database.query(`delete from provider_key where id like '${KEY}-%'`);
			await database.query(
				"update project set mode = 'credits' where organization_id = $1",
				[orgId(tenant)],
			);
		},
		...options,
	});
}
const VEO = { model: "veo-3.1-generate-preview" };
const project = (id) => JSON.stringify({ google_vertex_project_id: id });
for (const mode of ["api-keys", "hybrid"]) {
	const own = { mode };
	keyed(`${mode}/own`, "meta", {}, own);
	keyed(`${mode}/own-named`, "meta", {}, { ...own, columns: { name: "Mine" } });
	keyed(
		`${mode}/own-elsewhere`,
		"meta",
		{},
		{ ...own, columns: { base_url: "https://proxy.example/x" } },
	);
	keyed(`${mode}/none`, "meta", {}, { ...own, keys: [] });
	keyed(
		`${mode}/other-model`,
		"meta",
		{},
		{ ...own, columns: { allowed_models: ["gpt-4o"] } },
	);
	keyed(`${mode}/vertex`, "google-vertex", VEO, {
		...own,
		columns: { options: project("mine") },
	});
	keyed(`${mode}/vertex-no-project`, "google-vertex", VEO, own);
	keyed(
		`${mode}/fails`,
		"meta",
		{},
		{
			...{ ...own, keys: [{}, {}] },
			upstream: reply(OPENAI("Incorrect API key provided", "invalid_api_key"), {
				status: 401,
			}),
		},
	);
	keyed(
		`${mode}/fails-once`,
		"meta",
		{},
		{
			...{ ...own, keys: [{}, {}] },
			upstream: [reply(OPENAI("Slow down"), { status: 429 }), good("openai")],
		},
	);
	keyed(
		`${mode}/limited`,
		"meta",
		{},
		{ ...own, columns: { max_rpm: 1 }, warmUp: 1, coldOnly: undefined },
	);
	keyed(
		`${mode}/preview`,
		"atlascloud",
		{ model: "kling-v4-5-preview", seconds: 5 },
		{ ...own, columns: { max_rpm: 5 } },
	);
}
const managed = { managed: true };
keyed("managed/one", "meta", {}, managed);
keyed(
	"managed/config",
	"meta",
	{},
	{
		...managed,
		columns: { config: JSON.stringify({ baseUrl: "https://proxy.example/y" }) },
	},
);
keyed(
	"managed/other-model",
	"meta",
	{},
	{ ...managed, columns: { allowed_models: ["gpt-4o"] } },
);
keyed("managed/vertex", "google-vertex", VEO, {
	...managed,
	columns: { config: JSON.stringify({ project: "p", region: "europe-west1" }) },
});
keyed("managed/vertex-no-project", "google-vertex", VEO, managed);
keyed(
	"managed/two",
	"meta",
	{},
	{
		...{ ...managed, keys: [{}, {}] },
		upstream: [
			reply(OPENAI("no", "invalid_api_key"), { status: 401 }),
			good("openai"),
		],
	},
);
keyed(
	"managed/limited",
	"meta",
	{},
	{ ...managed, columns: { max_rpm: 1 }, warmUp: 1, coldOnly: undefined },
);
keyed(
	"managed/preview-limited",
	"atlascloud",
	{ model: "kling-v4-5-preview", seconds: 5 },
	{ ...managed, columns: { max_rpm: 1 }, warmUp: 1, coldOnly: undefined },
);

// Several providers for one model ----------------------------------------------------------------

/** In the environment `free` this model has three providers, see revive.mjs. xAI is cheaper than Meta, MiniMax takes no sound. */
const MANY = { model: "muse-video-2.0", seconds: 6 };
/** Google, fal and Alibaba, the cheapest first. */
const DEAR = { model: "wan-2-6-t2v", seconds: 6 };
const down = reply(OPENAI("Down", "server_error"), { status: 500 });
const several = (name, body, options = {}) =>
	video(`several/${name}`, body, {
		...{ env: "free", expect: null, upstream: good("xai") },
		...options,
	});
several("best", MANY, { coldOnly: false });
several("debug", MANY, { headers: { "x-debug": "true" } });
several(
	"named",
	{ ...MANY, model: "meta/muse-video-2.0" },
	{ upstream: good("meta") },
);
several("named-cheapest", { ...MANY, model: "xai/muse-video-2.0" });
several("one-fits", { ...MANY, size: "720x960" }, { upstream: good("meta") });
several("silent", { ...MANY, audio: false }, { upstream: good("minimax") });
several("picture", { ...MANY, image: PNG });
several(
	"pictures",
	{ ...MANY, reference_images: [PNG] },
	{ upstream: good("meta") },
);
several("none-fits", { ...MANY, size: "3840x2160" });
several("none-fits-named", {
	...MANY,
	model: "xai/muse-video-2.0",
	size: "720x960",
});
several("length", { ...MANY, seconds: 31 });
several("seed", { ...MANY, seed: 1 });
several("draft", { ...MANY, draft: true });
several(
	"effort",
	{ ...DEAR, reasoning_effort: "low" },
	{ upstream: good("fal-ai") },
);
several("fails-over", MANY, { upstream: [down, good("meta")] });
several("all-fail", MANY, { upstream: down });
several("revoked", MANY, {
	upstream: [
		reply(OPENAI("Incorrect API key provided", "invalid_api_key"), {
			status: 401,
		}),
		good("meta"),
	],
});
several("refused", MANY, {
	upstream: reply(OPENAI("Bad prompt"), { status: 400 }),
});
several("blocked", MANY, {
	upstream: reply(OPENAI("No", "content_policy_violation"), { status: 400 }),
});
several("dropped", MANY, { upstream: dropBeforeHeaders() });
several("no-fallback", MANY, {
	upstream: [down, good("meta")],
	headers: { "x-no-fallback": "true" },
});
several(
	"named-fails",
	{ ...MANY, model: "xai/muse-video-2.0" },
	{ upstream: [down, good("meta")] },
);
several(
	"next-too-dear",
	{ ...MANY, seconds: 15 },
	{ ...credits("t03", "1.1"), upstream: [down, good("meta")] },
);
several("too-dear", MANY, credits("t03", "0.01"));
several("three", DEAR, { upstream: good("google-vertex") });
several("three/one-down", DEAR, { upstream: [down, good("fal-ai")] });
several("three/fal-down", DEAR, { upstream: [down, down, good("alibaba")] });
several("three/fal-refused", DEAR, {
	upstream: [
		down,
		reply({ detail: "Invalid key" }, { status: 401 }),
		good("alibaba"),
	],
});
several("unretained", DEAR, {
	tenant: "noretention",
	upstream: good("fal-ai"),
});
several("unretained-no-fallback", DEAR, {
	tenant: "noretention",
	headers: { "x-no-fallback": "1" },
});
several(
	"unretained-named",
	{ ...DEAR, model: "google-vertex/wan-2-6-t2v" },
	{ tenant: "noretention" },
);

/** Staff keeps the organization from a provider. */
const restricted = (rule) => {
	const set = async (database, value) =>
		await database.query(
			"update organization set provider_access_restriction = $2 where id = $1",
			[orgId("t04"), value],
		);
	return {
		tenant: "t04",
		before: async (_redis, database) =>
			await set(
				database,
				JSON.stringify({
					mode: "deny",
					providers: [],
					models: [],
					mappings: [],
					...rule,
				}),
			),
		after: async (_redis, database) => await set(database, null),
	};
};
several("restricted", MANY, {
	...restricted({ providers: ["xai"] }),
	upstream: good("meta"),
});
several(
	"restricted-named",
	{ ...MANY, model: "xai/muse-video-2.0" },
	restricted({ providers: ["xai"] }),
);
several("restricted-all", MANY, restricted({ models: ["muse-video-2.0"] }));
several(
	"restricted-size",
	{ ...MANY, size: "848x480" },
	restricted({ mappings: ["xai/muse-video-2.0"] }),
);

const free = { env: "free" };
keyed("several/own", "meta", MANY, { ...free, mode: "api-keys" });
keyed(
	"several/own-does-not-fit",
	"meta",
	{ ...MANY, size: "848x480" },
	{ ...free, mode: "api-keys" },
);
keyed("several/none", "meta", MANY, { ...free, mode: "api-keys", keys: [] });
keyed("several/limited", "meta", MANY, {
	...free,
	mode: "api-keys",
	columns: { max_rpm: 1 },
	warmUp: 1,
	coldOnly: undefined,
});
keyed("several/own-then-ours", "xai", MANY, {
	...free,
	mode: "hybrid",
	upstream: [down, down, good("meta")],
});

/** How the providers have been doing lately. */
const doing = (...figures) =>
	measured(
		MANY.model,
		figures.map(([provider, uptime, latencyMs]) => ({
			provider,
			uptime,
			latencyMs,
			tokensPerSecond: 40,
		})),
	);

several("measured", MANY, doing(["xai", 99, 900], ["meta", 99, 400]));
several("measured-down", MANY, {
	...doing(["xai", 20, 900], ["meta", 99, 400]),
	upstream: good("meta"),
});
several("measured-one", MANY, {
	...doing(["xai", 20, 900]),
	upstream: good("meta"),
});
several("measured-and-fails", MANY, {
	...doing(["xai", 20, 900], ["meta", 99, 400]),
	upstream: [down, good("xai")],
});

// The content filter -----------------------------------------------------------------------------

const INTERNAL = { classifier: "internal", internalScope: "latest_turn" };
const LOGS = { ...INTERNAL, providerIds: ["meta"] };
const BLOCKS = { ...INTERNAL, enforceProviderIds: ["meta"] };
/** The classifiers answer as ever, and the provider takes the job. */
const judged = (context) =>
	context.req.url.includes("/videos")
		? good("openai")(context)
		: ordinary(context);
for (const [name, wanted, body] of [
	["fine", BLOCKS, { prompt: "Say hello." }],
	["blocked", BLOCKS, { prompt: "classify:harmful" }],
	["broken", BLOCKS, { prompt: "classify:500" }],
	[
		"blocked-beside-a-shadow",
		{ ...BLOCKS, shadowClassifiers: ["openai"] },
		{ prompt: "classify:harmful" },
	],
	[
		"fine-beside-a-shadow",
		{ ...BLOCKS, shadowClassifiers: ["openai"] },
		{ prompt: "Say hello." },
	],
	["watched", LOGS, { prompt: "classify:harmful" }],
	[
		"pictures",
		{ ...BLOCKS, classifier: "openai", moderateImages: true },
		{ input_reference: PNG },
	],
	[
		"hashes",
		{ storeImageHashes: true, storeVideoHashes: true },
		{ input_reference: PNG },
	],
]) {
	video(`filter/${name}`, body, {
		tenant: "pinnedtier",
		...setting(wanted),
		upstream: judged,
		expect: null,
	});
}

// The moderation service that screens pictures and videos ------------------------------------------

/** Its answers, those of the classifiers, the film where the client has it, and a provider that takes the job. */
const screening = (provider) => (context) => {
	if (context.req.method === "GET") {
		return reply(Buffer.from("no real film".repeat(90)), {
			headers: { "content-type": "video/mp4" },
		})(context);
	}
	return (judge(context) ? ordinary : good(provider))(context);
};
const KEPT = {
	preserveFlaggedImages: true,
	hashFlaggedPayloadImages: true,
	childSafetyReview: { enabled: true, autoSuspend: false },
};
const imageSafety = (more = {}) => ({
	imageSafety: { enabled: true, enforce: true, timeoutMs: 1500, ...more },
});
const videoSafety = (more = {}) => ({
	videoSafety: { enabled: true, enforce: true, sendVideos: false, ...more },
});
const SCANNED = orgId("pinnedtier");
/** `word` is what the service says, see `screen` in lib/judges.mjs. */
const screened = (name, word, body, settings, options = {}) =>
	afterwards(
		name,
		{ model: MODEL, prompt: "A cat", seconds: 4, ...body },
		{ ...KEPT, ...settings },
		{},
		{
			group: "videos-create/screened",
			id: `scan-${word}-${name}`,
			...{
				env: "scanned",
				tenant: "pinnedtier",
				path: PATH,
				logsNothing: true,
				coldOnly: true,
			},
			upstream: screening(body.model ? "bytedance" : "openai"),
			send: (id, wish, more) => call(id, { ...more, body: wish }),
			also: {
				inspect: jobsOf(SCANNED),
				after: async (_redis, database) => await forget(database, SCANNED),
			},
			...options,
		},
	);
const SHOWN = { reference_images: [PNG, JPEG] };
const FILMED = { model: "seedance-2-0", reference_videos: [FILM] };
/** One that is looked at while the provider is asked. */
const WATCHED = {
	model: "seedance-2-0",
	reference_videos: ["https://9.9.9.9/watched.mp4"],
};
/** Long enough for a scan nobody waits for to be over. */
const SETTLED = { settleMs: 2500 };
const MIXED = { ...FILMED, ...SHOWN };
for (const word of ["clear", "match", "weak", "incomplete", "500", "late"]) {
	screened(`pictures/${word}`, word, SHOWN, imageSafety());
	screened(
		`pictures-watched/${word}`,
		word,
		SHOWN,
		imageSafety({ enforce: false }),
		SETTLED,
	);
	screened(`films/${word}`, word, WATCHED, videoSafety(), SETTLED);
	screened(
		`films-watched/${word}`,
		word,
		WATCHED,
		videoSafety({ enforce: false }),
		SETTLED,
	);
}
for (const word of ["500", "match"]) {
	const closed = { failMode: "closed" };
	screened(`closed/${word}`, word, SHOWN, imageSafety(closed));
	screened(`closed-films/${word}`, word, FILMED, videoSafety(closed));
	screened(`both/${word}`, word, MIXED, {
		...imageSafety(closed),
		...videoSafety(closed),
	});
	screened(`one-watched/${word}`, word, MIXED, {
		...imageSafety({ ...closed, enforce: false }),
		...videoSafety(closed),
	});
}
screened(
	"closed-low-trust",
	"500",
	SHOWN,
	imageSafety({ failMode: "closed_low_trust" }),
);
screened("films-sent", "match", FILMED, videoSafety({ sendVideos: true }));
screened("pictures-sent", "match", SHOWN, imageSafety({ sendImages: true }));
screened("nothing-to-see", "match", {}, { ...imageSafety(), ...videoSafety() });
screened(
	"no-address",
	"match",
	{ ...MIXED, reference_videos: ["https://nobody.invalid/a.mp4"] },
	{ ...imageSafety(), ...videoSafety() },
);
screened(
	"private-address",
	"match",
	{ ...FILMED, reference_videos: ["https://10.0.0.1/a.mp4"] },
	videoSafety(),
);
/** What OpenAI gets to see depends on the scan. */
const LOOKS = {
	classifier: "openai",
	moderateImages: true,
	enforceProviderIds: ["meta"],
};
for (const word of ["clear", "weak", "500"]) {
	screened(`before-openai/${word}`, word, SHOWN, {
		...LOOKS,
		...imageSafety(),
	});
	screened(`beside-openai/${word}`, word, SHOWN, {
		...LOOKS,
		...imageSafety({ enforce: false }),
	});
}

// The client leaves -------------------------------------------------------------------------------

/** Everybody takes that long to answer. */
const slowly = (answer) => async (context) => {
	await sleep(500);
	return await answer(context);
};
const LEAVES = { hangUpAfter: { ms: 200 }, settleMs: 2500 };
for (const failMode of ["open", "closed"]) {
	screened(`leaves/${failMode}`, "clear", SHOWN, imageSafety({ failMode }), {
		...LEAVES,
		upstream: slowly(screening("openai")),
	});
}
video(
	"leaves/picture",
	{ reference_images: ["https://9.9.9.9/frame.png"] },
	{
		...LEAVES,
		upstream: slowly((context) =>
			(context.req.method === "GET" ? atlas() : good("openai"))(context),
		),
	},
);
video(
	"leaves/filter",
	{ prompt: "classify:harmful" },
	{
		...{ ...LEAVES, tenant: "pinnedtier", ...setting(BLOCKS) },
		upstream: slowly(judged),
	},
);
