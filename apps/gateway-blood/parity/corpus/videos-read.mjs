// video-read/*: the state of a video, and its content where the plain download of videos.mjs does not lead: signed links,
// buckets, videos inside the provider's answer, MiniMax' two steps, and keys that are bound to a video.
import { createHmac, sign } from "node:crypto";

import { dropBeforeHeaders, reply } from "../lib/answers.mjs";
import { HASH_SECRET, inAWeek, jobSecret, videoToken } from "../lib/links.mjs";
import { FOUR_PROVIDERS, SERVICE_ACCOUNT_KEYS } from "../lib/providers.mjs";
import { file, video } from "./videos.mjs";

const INLINE = {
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
};
const json = (value) => JSON.stringify(value);
const ofGoogle = (columns = {}) => ({
	used_provider: "google-vertex",
	used_model: "veo-3",
	provider_config_index: null,
	...columns,
});
const inline = ofGoogle({ upstream_status_response: json(INLINE) });
const bucket = ofGoogle({
	storage_uri: "gs://parity-videos/org/a b+c/é.mp4",
	content_type: "video/webm",
});

// The state of a job -----------------------------------------------------------------------------

const state = (name, options = {}) =>
	video(`state/${name}`, {
		path: (id) => `/v1/videos/${id}`,
		expect: 200,
		...options,
	});

state("completed", { cross: true });
state("completed-with-address", {
	job: {
		content_url: "https://cdn.example.com/1.mp4",
		content_type: "video/mp4",
		expires_at: "2026-03-02 03:04:05.999",
	},
});
state("completed-with-address-and-no-log", {
	logged: false,
	job: { content_url: "https://cdn.example.com/1.mp4?a=1&b=é" },
});
state("in-a-bucket", { job: bucket });
state("in-a-bucket-and-no-log", { logged: false, job: bucket });
state("in-a-bucket-that-is-none", {
	logged: false,
	job: ofGoogle({ storage_uri: "gs://parity", content_url: "https://a.b/c" }),
});
state("inline", { job: inline });
state("inline-at-creation", {
	job: ofGoogle({ upstream_create_response: json(INLINE) }),
});
state("inline-and-no-log", { logged: false, job: inline });
state("google-ai-studio", {
	job: {
		used_provider: "google-ai-studio",
		upstream_status_response: json({ google_ai_studio_file_name: "files/a-1" }),
	},
});
state("queued", {
	job: { status: "queued", progress: 0, completed_at: null, cost: null },
});
state("in-progress", {
	job: { status: "in_progress", progress: 40, completed_at: null },
});
state("failed", {
	job: {
		status: "failed",
		progress: 70,
		cost: 0,
		error: json({
			code: "upstream_error",
			message: 'The provider said "no" — 🛹',
			details: { a: [1, 2.5, null] },
		}),
	},
});
state("canceled", { job: { status: "canceled", progress: 10 } });
state("expired", { job: { status: "expired", progress: 10 } });
state("costs", {
	job: { cost: 1.234567, video_output_cost: 1.2, image_input_cost: 0.034567 },
});
state("unknown", { job: null, expect: 404 });
state("odd-id", {
	path: () => "/v1/videos/a%20b%2Fc%C3%A9",
	expect: 404,
});
state("head", { method: "HEAD" });
state("no-key", { headers: { Authorization: null }, expect: 401 });
state("wrong-key", { headers: { Authorization: "Bearer no" }, expect: 401 });
for (const [tenant, status] of [
	["keyoff", 401],
	["keyexpired", 401],
	["keylimit", 401],
	["projectdeleted", 410],
	["projectspent", 200],
	["orgdeleted", 410],
	["memberspent", 403],
	["memberperiodok", 200],
	["negative", 200],
	["enterprise", 200],
]) {
	state(`tenant/${tenant}`, { tenant, expect: status });
}

// Content of all kinds ---------------------------------------------------------------------------

const content = (name, options) => video(`read/${name}`, options);

for (const [name, headers, status] of [
	["whole", {}, 200],
	["first-bytes", { Range: "bytes=0-99" }, 206],
	["suffix", { Range: "bytes=-50" }, 206],
	["beyond", { Range: "bytes=3000-" }, 416],
	["nonsense", { Range: "bytes=x" }, 416],
	["with-a-condition", { Range: "bytes=0-9", "If-Range": '"a"' }, 200],
]) {
	content(`inline/${name}`, { job: inline, headers, expect: status });
	content(`bucket/${name}`, { job: bucket, headers });
}
// The type is a word of the provider's, which must not become headers of ours.
for (const [name, mimeType, expect] of [
	["type-with-headers", "video/mp4\r\nset-cookie: a=b", 500],
	["type-with-an-answer", "video/mp4\r\n\r\nHTTP/1.1 200 OK", 500],
	["type-with-a-line", "video/mp4\nx-a: b", 500],
	["type-with-letters", "video/日本", 500],
	["type-with-an-end", "video/mp4\r\n", 200],
]) {
	const [video] = INLINE.response.videos;
	content(`inline/${name}`, {
		job: ofGoogle({
			upstream_status_response: json({
				response: { videos: [{ ...video, mimeType }] },
			}),
		}),
		expect,
	});
}
content("inline/head", { job: inline, method: "HEAD", expect: 200 });
content("bucket/head", { job: bucket, method: "HEAD", expect: 200 });
content("bucket/without-type", {
	job: bucket,
	upstream: file(undefined, { type: null }),
	expect: 200,
});
content("bucket/turned-away", {
	job: bucket,
	upstream: reply("<Error/>", { status: 403 }),
	expect: 502,
});
content("bucket/that-is-none", {
	job: ofGoogle({ storage_uri: "gs://parity" }),
	expect: 404,
});
content("nothing", { job: ofGoogle(), expect: 404 });

const minimax = (columns = {}) => ({
	used_provider: "minimax",
	used_model: "hailuo",
	upstream_status_response: json({ file_id: "file 1&2" }),
	...columns,
});
const located = (body) => [reply(body), file()];
content("minimax/two-steps", {
	env: "all",
	job: minimax(),
	upstream: located({
		file: { download_url: "https://files.example.com/a b.mp4?sig=1" },
	}),
	headers: { Range: "bytes=0-9" },
	expect: 206,
});
content("minimax/number", {
	env: "all",
	job: minimax({ upstream_status_response: json({ file_id: 123456789012 }) }),
	upstream: located({ file: { download_url: "https://files.example.com/1" } }),
	expect: 200,
});
for (const [name, body, status] of [
	["no-file", {}, 502],
	["no-address", { file: {} }, 502],
	["empty-address", { file: { download_url: "" } }, 502],
	["odd-address", { file: { download_url: "nowhere" } }, 502],
	["null", null, 500],
	["no-json", "<html>", 500],
]) {
	content(`minimax/${name}`, {
		env: "all",
		job: minimax(),
		upstream: located(body),
		expect: status,
	});
}
content("minimax/refused", {
	env: "all",
	job: minimax(),
	upstream: reply({ error: "no" }, { status: 401 }),
	expect: 502,
});
content("minimax/silent", {
	env: "all",
	job: minimax(),
	upstream: dropBeforeHeaders(),
	expect: 502,
});
content("minimax/no-id", {
	env: "all",
	job: minimax({ upstream_status_response: json({}) }),
	expect: 502,
});

const pin = (...identity) =>
	createHmac("sha256", HASH_SECRET).update(json(identity)).digest("hex");
const bound = (value) => ({
	used_provider: "xai",
	used_model: "grok-video",
	upstream_create_response: json({ llmgateway_video_credential_pin: value }),
});
content("bound/its-key", {
	env: "all",
	job: bound(pin("video-env:v1", "xai", "https://api.x.ai", "sk-parity-xai")),
	expect: 200,
});
content("bound/moved-in-the-list", {
	env: "keys",
	job: bound(pin("video-env:v1", "xai", "https://api.x.ai", "sk-parity-xai-2")),
	expect: 200,
});
content("bound/another-key", {
	env: "all",
	job: bound(pin("video-env:v1", "xai", "https://api.x.ai", "sk-other")),
	expect: 400,
});
content("bound/own-key-that-is-gone", {
	tenant: "byok",
	job: {
		used_mode: "api-keys",
		upstream_create_response: json({ llmgateway_draft_managed_key: true }),
	},
	expect: 400,
});
content("bound/managed", {
	managed: (port) => ({
		provider: "openai",
		config: { baseUrl: `http://127.0.0.1:${port}/x` },
	}),
	job: {
		upstream_create_response: json({ llmgateway_video_credential_pin: "no" }),
	},
	expect: 400,
});

// Links for clients ------------------------------------------------------------------------------

const slugOf = (name) => `log/${name}`.replaceAll(/[^a-z0-9]+/g, "-");
const link = (name, { token, claims = {}, ...options } = {}) => {
	const logId = `parity-log-${slugOf(name)}`;
	const given = token ?? videoToken({ l: logId, exp: inAWeek(), ...claims });
	video(`log/${name}`, {
		path: () => `/v1/videos/logs/${logId}/content`,
		query: `?token=${given}`,
		headers: { Authorization: null },
		...options,
	});
};
const answered = {
	upstream_status_response: json({ url: "https://cdn.example.com/1.mp4" }),
};
link("address", { env: "all", job: answered, expect: 200 });
link("address-in-parts", {
	env: "all",
	job: answered,
	headers: { Authorization: null, Range: "bytes=1-5", "If-Range": '"x"' },
	expect: 200,
});
link("address-of-an-unfinished-job", {
	env: "all",
	job: { ...answered, status: "queued" },
	expect: 200,
});
link("address-in-redis", {
	env: "all",
	job: answered,
	prepare: (redis, { logId }) =>
		redis.set(
			`video:proxy:source:${logId}`,
			"https://other.example.com/2.mp4",
			"EX",
			600,
		),
	expect: 200,
});
link("address-that-refuses", {
	env: "all",
	job: answered,
	upstream: reply("no", { status: 404 }),
	expect: 502,
});
link("bucket", { job: bucket, expect: 200 });
link("provider", { expect: 200 });
link("inline", { job: inline, expect: 200 });
link("inline-part", {
	job: inline,
	headers: { Authorization: null, Range: "bytes=5-9" },
	expect: 206,
});
link("inline-beyond", {
	job: inline,
	headers: { Authorization: null, Range: "bytes=9999-" },
	expect: 416,
});
link("nothing", { job: ofGoogle(), expect: 404 });
link("unknown", { job: null, expect: 404 });
link("head", { job: inline, method: "HEAD", expect: 200 });
link("with-a-key", { headers: {}, expect: 200 });
link("no-token", { query: "", expect: 401 });
link("empty-token", { query: "?token=", expect: 400 });
link("two-tokens", { query: "?token=a&token=b", expect: 400 });
link("garbage", { query: "?token=a.b.c", expect: 401 });
link("another-log", { claims: { l: "other" }, expect: 401 });
link("too-late", { claims: { exp: 1_700_000_000 }, expect: 401 });
link("wrong-signature", {
	token: videoToken({ l: "x", exp: inAWeek() }, { secret: "guess" }),
	expect: 401,
});

// Links for other services -----------------------------------------------------------------------

const asset = (
	name,
	{ claims = {}, secret = jobSecret(), ...options } = {},
) => {
	const id = `parity-video-${`asset/${name}`.replaceAll(/[^a-z0-9]+/g, "-")}`;
	const token = videoToken({ j: id, exp: inAWeek(), ...claims }, { secret });
	video(`asset/${name}`, {
		path: () => `/v1/video-assets/jobs/${id}/content`,
		query: `?token=${token}`,
		headers: { Authorization: null },
		...options,
	});
};
asset("provider", { expect: 200 });
asset("bucket", { job: bucket, expect: 200 });
asset("inline-part", {
	job: inline,
	headers: { Authorization: null, Range: "bytes=5-9" },
	expect: 206,
});
asset("unfinished", { job: { status: "in_progress" }, expect: 409 });
asset("unknown", { job: null, expect: 404 });
asset("another-job", { claims: { j: "other" }, expect: 401 });
asset("too-late", { claims: { exp: 1_700_000_000 }, expect: 401 });
asset("wrong-secret", { secret: jobSecret("other"), expect: 401 });
asset("no-token", { query: "", expect: 401 });
asset("empty-token", { query: "?token=", expect: 401 });

// Who the video belongs to ------------------------------------------------------------------------

const wallet = (tenant) => ({
	end_customer_wallet_id: `parity-wallet-${tenant}`,
});
for (const [name, options] of Object.entries({
	session: { tenant: "guest_paying", job: wallet("guest_paying") },
	"session-of-another": {
		tenant: "guest_paying",
		job: wallet("guest_old"),
		expect: 404,
	},
	"session-and-no-wallet": { tenant: "guest_paying", expect: 404 },
	"session-that-expired": {
		tenant: "guest_expired",
		job: wallet("guest_expired"),
		expect: 401,
	},
	"session-that-ended": {
		tenant: "guest_ended",
		job: wallet("guest_ended"),
		expect: 401,
	},
	"session-without-money": {
		tenant: "guest_empty",
		job: wallet("guest_empty"),
	},
	"session-in-the-red": {
		tenant: "guest_indebted",
		job: wallet("guest_indebted"),
	},
	"session-of-a-frozen-wallet": {
		tenant: "guest_frozen",
		job: wallet("guest_frozen"),
		expect: undefined,
	},
	"session-of-a-blocked-customer": {
		tenant: "guest_blocked_customer",
		job: wallet("guest_blocked_customer"),
		expect: undefined,
	},
	"session-elsewhere": {
		tenant: "guest_origin",
		job: wallet("guest_origin"),
		headers: { Origin: "https://elsewhere.example" },
		expect: 403,
	},
	"key-with-a-wallet": { tenant: "wallet_key", job: wallet("wallet_key") },
	"key-with-another-wallet": { tenant: "wallet_key", expect: 404 },
})) {
	state(`whose/${name}`, options);
	content(`whose/${name}`, { expect: 200, ...options });
}

// Compliance policies ----------------------------------------------------------------------------

const [FIRST, , THIRD] = FOUR_PROVIDERS;
for (const [name, tenant, provider, expect] of [
	["of-the-key", "policy_key_blocked", FIRST, 403],
	["of-the-key-that-fits", "policy_key_blocked", THIRD, 200],
	["of-the-key-about-retention", "policy_key_nothing", "openai", 403],
	["of-both", "policy_both_nobody", FIRST, 403],
	["of-the-organization", "policy_two_blocked", FIRST, 200],
]) {
	const job = {
		used_provider: provider,
		content_url: "https://cdn.example.com/1.mp4",
	};
	state(`policy/${name}`, { tenant, job, expect });
	content(`policy/${name}`, { tenant, job, expect, env: "all" });
}

// Features of the enterprise plan -----------------------------------------------------------------

state("licensed", { env: "licensed", tenant: "licensed_routing" });
content("licensed", {
	env: "licensed",
	tenant: "licensed_routing",
	expect: 200,
});

// In the EU, and for browsers ---------------------------------------------------------------------

const Origin = "https://app.example.com";
for (const [name, options] of Object.entries({
	// There are no videos there.
	eu: { env: "eu", expect: 404 },
	"no-browser": { env: "browsers" },
	"browser-beyond": {
		env: "browsers",
		headers: { Origin, Range: "bytes=9999999-" },
		job: inline,
		expect: 416,
	},
	browser: { env: "browsers", headers: { Origin } },
	"browser-inline": { env: "browsers", headers: { Origin }, job: inline },
	"browser-elsewhere": {
		env: "browsers",
		headers: { Origin: "https://elsewhere.example" },
	},
	"browser-unknown": {
		env: "browsers",
		headers: { Origin },
		job: null,
		expect: 404,
	},
})) {
	state(`from/${name}`, {
		...options,
		expect: options.expect === 416 ? 200 : (options.expect ?? 200),
	});
	content(`from/${name}`, { expect: 200, ...options });
}

// Inside Google's cloud the machine's own account signs, which only Google can do ------------------

const inTheCloud =
	(next, status = 200) =>
	async (asked) => {
		const { req, res, json: sent, target } = asked;
		if (req.url.startsWith("/computeMetadata/")) {
			const what = new URL(req.url, "http://x").pathname.split("/v1/")[1];
			const email = "gateway@parity-project.iam.gserviceaccount.com";
			const known = {
				instance: "",
				"project/project-id": "parity-project",
				"instance/service-accounts/": json({ default: { email } }),
				"instance/service-accounts/default/email": email,
				"instance/service-accounts/default/token": json({
					access_token: "machine-token",
					expires_in: 3599,
					token_type: "Bearer",
				}),
			}[what];
			res.writeHead(known === undefined ? 404 : 200, {
				"metadata-flavor": "Google",
				"content-type": known?.startsWith("{")
					? "application/json"
					: "application/text",
			});
			res.end(known);
		} else if (target.host === "iamcredentials.googleapis.com") {
			const signature = sign(
				"RSA-SHA256",
				Buffer.from(sent.payload, "base64"),
				SERVICE_ACCOUNT_KEYS.privateKey,
			);
			await reply(
				status === 200
					? { keyId: "1", signedBlob: signature.toString("base64") }
					: { error: { code: status, message: "no" } },
				{ status },
			)(asked);
		} else {
			await next(asked);
		}
	};
const machine = {
	env: "machine",
	logged: false,
	job: bucket,
	upstream: inTheCloud(file()),
};
state("machine", machine);
state("machine-that-may-not", {
	...machine,
	upstream: inTheCloud(file(), 403),
});
content("machine", { ...machine, expect: 200 });
content("machine-that-may-not", {
	...machine,
	upstream: inTheCloud(file(), 403),
	expect: 404,
});

// Without a secret for links ---------------------------------------------------------------------

state("unsigned", { env: "unsigned" });
state("unsigned-and-no-log", { env: "unsigned", logged: false });
content("unsigned", { env: "unsigned", expect: 200 });
link("unsigned", { env: "unsigned", expect: 500 });
link("unsigned-garbage", { env: "unsigned", query: "?token=a", expect: 401 });
link("unsigned-no-token", { env: "unsigned", query: "", expect: 401 });
asset("unsigned", { env: "unsigned", expect: 500 });
asset("unsigned-garbage", { env: "unsigned", query: "?token=a", expect: 401 });

// Screening, once it is known what the service thinks ----------------------------------------------

const screened = (name, verdict, videoSafety, expect, more = {}) => {
	const options = {
		env: "screened",
		coldOnly: true,
		filter: { videoSafety: { enabled: true, ...videoSafety } },
		prepare: (redis, { id }) => redis.set(`video-safety:output:${id}`, verdict),
		...more,
	};
	state(`screened/${name}`, options);
	content(`screened/${name}`, { ...options, expect });
	// These links lead to videos in any state.
	link(`screened-${name}`, {
		...options,
		expect: expect === 409 ? 200 : expect,
	});
	asset(`screened-${name}`, { ...options, expect });
};
const ENFORCED = { enforce: true };
screened("blocked", "block", ENFORCED, 403);
screened("allowed", "allow", ENFORCED, 200);
screened("failed-open", "failed_open", ENFORCED, 200);
screened("blocked-and-only-watched", "block", {}, 200);
screened("switched-off", "block", { enabled: false, enforce: true }, 200);
screened("unfinished", "block", ENFORCED, 409, {
	job: { status: "in_progress", progress: 40, completed_at: null },
});
