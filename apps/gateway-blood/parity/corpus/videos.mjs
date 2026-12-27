// video/*: downloads of finished videos, GET /v1/videos/<id>/content.
import { pathToFileURL } from "node:url";

import { cut, dropBeforeHeaders, reply } from "../lib/answers.mjs";
import { casesWith, fill, headersFor, nextTenant } from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { takeViolations } from "../lib/policies-seed.mjs";
import { orgId, upsert } from "../lib/seed.mjs";
import { sleep, WORKTREE } from "../lib/stack.mjs";

const { add } = casesWith({ model: "sora-2" });

/** Bytes that are no text, so that a gateway that decodes them shows. */
const VIDEO = Buffer.from(
	Array.from({ length: 200_000 }, (_, i) => (i * 7 + (i >> 8)) & 255),
);
/** More than the sockets on the way hold together. */
const LARGE = Buffer.alloc(
	12_000_000,
	"0123456789abcdefghijklmnopqrstuvwxyz\n",
);

const VALIDATORS = {
	etag: '"parity-1"',
	"last-modified": "Tue, 06 Jan 2026 10:20:30 GMT",
};

/** Answers like a file server: the whole file, a range of it, or 416. */
export function file(bytes = VIDEO, { type = "video/mp4" } = {}) {
	return ({ req, res }) => {
		const all = {
			...(type && { "content-type": type }),
			"accept-ranges": "bytes",
			...VALIDATORS,
			"x-provider-secret": "not for the client",
			"set-cookie": "a=b",
		};
		const [, first, last] =
			/^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "") ?? [];
		const stale =
			req.headers["if-range"] && req.headers["if-range"] !== VALIDATORS.etag;
		if ((!first && !last) || stale) {
			res.writeHead(200, { ...all, "content-length": bytes.length });
			res.end(bytes);
			return;
		}
		const from = first
			? Number(first)
			: Math.max(0, bytes.length - Number(last));
		const to =
			first && last
				? Math.min(Number(last), bytes.length - 1)
				: bytes.length - 1;
		if (from > to) {
			res.writeHead(416, {
				...all,
				"content-range": `bytes */${bytes.length}`,
				"content-length": 0,
			});
			res.end();
			return;
		}
		res.writeHead(206, {
			...all,
			"content-range": `bytes ${from}-${to}/${bytes.length}`,
			"content-length": to - from + 1,
		});
		res.end(bytes.subarray(from, to + 1));
	};
}

/** The first bytes of the file in pieces, with only the headers that are given. */
function pieces(sizes, { gapMs = 0, cutAtEnd = false, headers = {} } = {}) {
	return async ({ res, record }) => {
		res.writeHead(200, { "content-type": "video/mp4", ...headers });
		let from = 0;
		for (const size of sizes) {
			await sleep(from === 0 ? 0 : gapMs);
			res.write(VIDEO.subarray(from, from + size));
			from += size;
		}
		if (cutAtEnd) {
			await sleep(gapMs);
			cut(record, res);
		} else if (!res.destroyed) {
			res.end();
		}
	};
}

const MANAGED = "parity-managed-video";
let ciphertext;

/** A key of the platform's. One that was switched off still has to deliver what it created. */
async function managedKey({ provider, config = {} }) {
	const { encryptProviderKey } = await import(
		pathToFileURL(`${WORKTREE}/packages/shared/dist/provider-key-crypto.js`)
			.href
	);
	// Every encryption is another text, and both gateways have to find the same row.
	ciphertext ??= encryptProviderKey(
		"sk-managed-video",
		MANAGED,
		"llmgateway:managed",
	);
	return {
		id: MANAGED,
		provider,
		status: "inactive",
		managed: true,
		token_masked: "sk-managed-•••••",
		token_hash: `hash-${MANAGED}`,
		token_ciphertext: ciphertext,
		config: JSON.stringify(config),
		created_at: "2026-01-02 03:00:00",
		updated_at: "2026-01-02 03:00:00",
	};
}

/**
 * One download. `job` are columns of its row in `video_job`, or null for a video that does not exist.
 * `managed` describes the platform's stored key that created it, given the port of the provider.
 * `prepare` changes Redis before every run. `filter` are the settings of the content filter while it lasts.
 */
export function video(
	name,
	{
		tenant = nextTenant(),
		job = {},
		managed,
		logged = true,
		headers,
		query = "",
		method = "GET",
		/** Of the job and its log row. */
		path = (id) => `/v1/videos/${id}/content`,
		steps = [{ expect: 1 }],
		upstream = file(),
		env = "openai",
		prepare,
		filter,
		/** What else the request has changed in the database. */
		found = () => [],
		/** Makes the database ready before that. */
		ready = () => {},
		...rest
	} = {},
) {
	const slug = name.replaceAll(/[^a-z0-9]+/g, "-");
	const id = `parity-video-${slug}`;
	const logId = `parity-log-${slug}`;
	const owner = {
		organization_id: orgId(tenant),
		project_id: `parity-project-${tenant}`,
		api_key_id: `parity-key-${tenant}`,
	};
	const write = encodeRequest({
		method,
		path: `${path(id, logId)}${query}`,
		headers: headersFor(tenant, undefined, headers),
	});
	const remove = async (database) => {
		await database.query("delete from video_job where id = $1", [id]);
		await database.query("delete from log where id = $1", [logId]);
		await database.query("delete from provider_key where id = $1", [MANAGED]);
		if (filter) {
			await database.query(
				"delete from system_setting where id = 'content_filter'",
			);
		}
	};
	add(`video/${name}`, {
		tenant,
		env,
		upstream,
		methods: [method, method],
		steps: [
			{ write },
			...steps.map((step) =>
				step.again ? { write } : step.beside ? { beside: write, method } : step,
			),
		],
		logsNothing: true,
		before: async (redis, database, port) => {
			await prepare?.(redis, { id, logId });
			await ready(database);
			await remove(database);
			if (filter) {
				await database.query(
					"insert into system_setting (id, enabled, value) values ('content_filter', true, $1)",
					[JSON.stringify(filter)],
				);
			}
			if (managed) {
				await database.query(
					upsert("provider_key", await managedKey(managed(port))),
				);
			}
			if (job === null) {
				return;
			}
			if (logged) {
				await database.query(
					upsert("log", {
						id: logId,
						request_id: `request-${slug}`,
						...owner,
						duration: 1000,
						requested_model: "sora-2",
						used_model: "sora-2",
						used_provider: "openai",
						response_size: 0,
						video_download_count: 3,
						mode: "credits",
						used_mode: "credits",
						updated_at: "2026-01-02 03:04:05",
					}),
				);
			}
			await database.query(
				upsert("video_job", {
					id,
					request_id: `request-${slug}`,
					log_id: logged ? logId : null,
					...owner,
					created_at: "2026-01-02 03:01:00.5",
					updated_at: "2026-01-02 03:04:05",
					next_poll_at: "2026-01-02 03:04:00",
					mode: "credits",
					used_mode: "credits",
					model: "sora-2",
					used_provider: "openai",
					used_model: "sora-2",
					provider_config_index: 0,
					managed_provider_key_id: managed ? MANAGED : null,
					upstream_id: "video_parity-0001",
					prompt: "A cat on a 🛹",
					status: "completed",
					progress: 100,
					completed_at: "2026-01-02 03:04:05.123",
					cost: 0.1,
					upstream_create_response: JSON.stringify({ id: "video_1" }),
					...job,
				}),
			);
		},
		inspect: async (database) => {
			const { rows } = await database.query(
				`select video_download_count as count,
					last_video_downloaded_at > now() at time zone 'utc' - interval '1 minute' as downloaded_now,
					updated_at > now() at time zone 'utc' - interval '1 minute' as updated_now
				from log where id = $1`,
				[logId],
			);
			const more = await found(database);
			await remove(database);
			return [
				...rows,
				...(await takeViolations(database, orgId(tenant))),
				...more,
			];
		},
		...rest,
	});
}

// What the client asks for ----------------------------------------------------------------------

video("whole", { expect: 200, cross: true, strict: true });
for (const [name, range, status] of [
	["first-bytes", "bytes=0-99", 206],
	["middle", "bytes=70000-150000", 206],
	["open-end", "bytes=199000-", 206],
	["suffix", "bytes=-50", 206],
	["beyond", "bytes=200000-", 416],
	["nonsense", "bytes=abc", 200],
	["another-unit", "seconds=1-2", 200],
	["several", "bytes=0-1,4-5", 200],
	["empty", "", 200],
]) {
	video(`range/${name}`, { headers: { Range: range }, expect: status });
}
video("range/fresh", {
	headers: { Range: "bytes=1-5", "If-Range": VALIDATORS.etag },
	expect: 206,
});
video("range/stale", {
	headers: { Range: "bytes=1-5", "If-Range": '"another"' },
	expect: 200,
});
video("range/only-if-range", {
	headers: { "If-Range": VALIDATORS.etag },
	expect: 200,
});
video("range/lower-case", { headers: { range: "bytes=1-5" }, expect: 206 });
video("headers/api-key", {
	tenant: "t03",
	headers: { Authorization: null, "x-api-key": "parity-token-t03" },
	expect: 200,
});
video("headers/request-id", {
	headers: { "x-request-id": "caller-1" },
	expect: 200,
});
video("headers/trace", {
	headers: {
		traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
	},
	callerIds: ["0af7651916cd43dd8448eb211c80319c"],
	expect: 200,
});
video("headers/close", { headers: { Connection: "close" }, expect: 200 });
video("headers/origin", {
	headers: { Origin: "https://example.com" },
	expect: 200,
});
video("query", { query: "?a=b", expect: 200 });
video("twice", {
	steps: [{ expect: 1 }, { again: true }, { expect: 2 }],
	expect: "200,200",
	upstream: file(VIDEO.subarray(0, 1000)),
	coldOnly: true,
});

// What the provider answers ----------------------------------------------------------------------

for (const status of [201, 204, 302, 400, 404, 429, 500, 503]) {
	video(`provider/${status}`, {
		upstream: reply(status === 204 ? "" : { error: { message: "no" } }, {
			status,
			headers: status === 302 ? { location: "https://example.com/" } : {},
		}),
		expect: status === 201 ? 201 : 502,
	});
}
video("provider/no-type", {
	upstream: file(VIDEO, { type: null }),
	expect: 200,
});
video("provider/no-type-but-the-job-knows", {
	job: { content_type: "video/webm" },
	upstream: file(VIDEO, { type: null }),
	expect: 200,
});
video("provider/another-type", {
	job: { content_type: "video/webm" },
	upstream: file(VIDEO, { type: "video/quicktime" }),
	expect: 200,
});
video("provider/empty", { upstream: file(Buffer.alloc(0)), expect: 200 });
video("provider/no-length", {
	upstream: pieces([70_000, 1, 90_000], { gapMs: 60 }),
	expect: 200,
});
video("provider/no-length-but-short", { upstream: pieces([500]), expect: 200 });
video("provider/slow", {
	upstream: pieces([1000, 1000, 1000, 1000], {
		gapMs: 80,
		headers: { "content-length": 4000 },
	}),
	expect: 200,
});
video("provider/until-close", {
	upstream: pieces([1000, 5000], {
		gapMs: 60,
		headers: { connection: "close" },
	}),
	expect: 200,
});
video("provider/breaks-off", {
	upstream: pieces([70_000, 1000], {
		gapMs: 60,
		cutAtEnd: true,
		headers: { "content-length": 100_000 },
	}),
	expect: 200,
});
video("provider/breaks-off-without-length", {
	upstream: pieces([70_000, 1000], { gapMs: 60, cutAtEnd: true }),
	expect: 200,
});
video("provider/says-nothing", { upstream: dropBeforeHeaders(), expect: 502 });
video("provider/not-there", { refuseUpstream: true, expect: 502 });
video("provider/gzip", {
	upstream: reply(
		Buffer.from("H4sIAAAAAAAAA8tIzcnJVyjPL8pJAQCFEUoNCwAAAA==", "base64"),
		{ headers: { "content-type": "video/mp4", "content-encoding": "gzip" } },
	),
});
video("provider/large", {
	upstream: file(LARGE),
	expect: 200,
	timeoutMs: 60_000,
});

// Clients that do not take it all ----------------------------------------------------------------

video("client/leaves", {
	upstream: pieces([50_000, 50_000, 50_000], {
		gapMs: 400,
		headers: { "content-length": VIDEO.length },
	}),
	steps: [{ hangUpAfter: { ms: 300 } }],
});
video("client/leaves-a-full-pipe", {
	upstream: file(LARGE),
	steps: [{ stall: 700 }, { hangUpAfter: { ms: 0 } }],
});
video("client/leaves-while-waiting", {
	upstream: async (exchange) => {
		await sleep(600);
		file()(exchange);
	},
	steps: [{ hangUpAfter: { ms: 300 } }],
	settleMs: 700,
});
video("client/reads-slowly", {
	upstream: file(LARGE),
	steps: [{ stall: 900 }, { expect: 1 }],
	expect: 200,
	timeoutMs: 60_000,
});

// Who created it ---------------------------------------------------------------------------------

video("source/second-key", {
	env: "keys",
	job: { provider_config_index: 1 },
	expect: 200,
});
video("source/key-that-is-gone", {
	job: { provider_config_index: 7 },
	expect: 500,
});
video("source/any-key", { job: { provider_config_index: null }, expect: 200 });
for (const provider of ["openai", "xai", "meta", "minimax", "google-vertex"]) {
	video(`source/${provider}`, {
		env: "all",
		job: { used_provider: provider, used_model: "any" },
	});
}
video("source/google-ai-studio", {
	env: "all",
	job: {
		used_provider: "google-ai-studio",
		used_model: "veo-3",
		upstream_status_response: JSON.stringify({
			done: true,
			google_ai_studio_file_name: "files/abc-DEF_123",
		}),
	},
	headers: { Range: "bytes=5-10" },
	expect: 206,
});
video("source/google-ai-studio-without-file", {
	env: "all",
	job: { used_provider: "google-ai-studio", used_model: "veo-3" },
	expect: 404,
});
for (const [name, url] of [
	["plain", "https://cdn.example.com/videos/a%20b/1.mp4"],
	["signed", "https://cdn.example.com/1.mp4?X-Sig=a%2Bb/c=&Expires=1"],
	["port", "https://cdn.example.com:8443/1.mp4"],
	["http", "http://cdn.example.com/1.mp4"],
	["odd", "https://cdn.example.com/a b/{1}.mp4"],
	["upper-case", "HTTPS://CDN.Example.com"],
]) {
	video(`url/${name}`, {
		env: "all",
		job: { used_provider: "fal-ai", used_model: "kling", content_url: url },
		headers: { Range: "bytes=0-9" },
		expect: 206,
	});
}
video("url/redirect", {
	env: "all",
	job: { used_provider: "fal-ai", content_url: "https://cdn.example.com/1" },
	upstream: reply("", {
		status: 302,
		headers: { location: "https://example.com/" },
	}),
	expect: 502,
});
video("source/storage", {
	job: { used_provider: "google-vertex", storage_uri: "gs://bucket/1.mp4" },
});
for (const [name, path] of [
	["base-url", "/x"],
	["slash", "/x/"],
]) {
	video(`managed/${name}`, {
		managed: (port) => ({
			provider: "openai",
			config: { baseUrl: `http://127.0.0.1:${port}${path}` },
		}),
		expect: 200,
	});
}
video("managed/real-host", {
	env: "all",
	managed: () => ({ provider: "xai" }),
	job: { used_provider: "xai" },
	expect: 200,
});
video("own-key/base-url", {
	tenant: "byok",
	job: { used_mode: "api-keys", mode: "api-keys" },
	expect: 200,
});
video("own-key/named", {
	tenant: "hybridbyok",
	job: {
		used_mode: "api-keys",
		mode: "hybrid",
		provider_key_id: "parity-provider-key-hybridbyok",
	},
	expect: 200,
});
video("own-key/none", {
	job: { used_mode: "api-keys", mode: "api-keys" },
	expect: 400,
});
video("draft", {
	job: {
		upstream_create_response: JSON.stringify({
			llmgateway_video_credential_pin: "x",
		}),
	},
	expect: 400,
});
for (const [name, metadata] of [
	["none", { llmgateway_video_env_sources: {} }],
	[
		"enterprise",
		{
			llmgateway_video_env_sources: {
				apiKey: "enterprise",
				baseUrl: "enterprise",
			},
		},
	],
	["old-form", { llmgateway_video_env_variant: "default" }],
]) {
	video(`variant/${name}`, {
		job: { upstream_create_response: JSON.stringify(metadata) },
		expect: 200,
	});
}

// Whether it may be had at all -------------------------------------------------------------------

video("not-logged", { logged: false, expect: 200 });
for (const status of ["queued", "in_progress", "failed"]) {
	video(`status/${status}`, { job: { status }, expect: 409 });
}
video("unknown", { job: null, expect: 404 });
video("of-another-project", {
	job: { project_id: "parity-project-t02", organization_id: orgId("t02") },
	tenant: "t05",
	expect: 404,
});
video("no-key", { headers: { Authorization: null }, expect: 401 });
for (const [tenant, status] of [
	["keyoff", 401],
	["keydeleted", 401],
	["keyexpired", 401],
	["keylimit", 401],
	["keylimitok", 200],
	["keyperiod", 401],
	["projectoff", 200],
	["projectdeleted", 410],
	["projectspent", 200],
	["orgdeleted", 410],
	["memberspent", 403],
	["memberperiodok", 200],
	["nocredits", 200],
	["negative", 200],
	["enterprise", 200],
	["pro", 200],
	["caching", 200],
	["noretention", 200],
	["iamdeny", 200],
]) {
	video(`tenant/${tenant}`, { tenant, expect: status });
}
// The window of `/v1/videos`, whose limit is 120 requests for a new organization and more for the others.
const videoWindow = `rate_limit:org_path:${orgId("t09")}:videos`;
video("limit/nearly", {
	tenant: "t09",
	prepare: fill(videoWindow, 110, 1000),
	expect: 200,
});
video("limit/reached", {
	tenant: "t09",
	prepare: fill(videoWindow, 120, 1000),
	expect: 429,
});
