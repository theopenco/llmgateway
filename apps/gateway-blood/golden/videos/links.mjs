// What the compiled TypeScript makes of finished videos: links with tokens, signed URLs of buckets, ranges of bytes,
// where a job's row says the video is, and the fingerprints of credentials. Needs no server and calls nobody.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load, privates } from "../../scripts/export/videos.mjs";

const NOW = Date.UTC(2026, 11, 25, 3, 4, 5, 678);
const RealDate = Date;
globalThis.Date = class extends RealDate {
	constructor(...given) {
		super(...(given.length ? given : [NOW]));
	}
	static now() {
		return NOW;
	}
};

process.env.LLM_VIDEO_CONTENT_JWT_SECRET = " golden-link-secret ";
process.env.GATEWAY_API_KEY_HASH_SECRET = "golden-new,golden-old";

const access = await load("packages/shared/dist/video-access.js");
const gcs = await load("packages/shared/dist/gcs.js");
const pins = await load("packages/actions/dist/video-credential.js");
const { inlineVideoResponse } = await load(
	"apps/gateway/dist/videos/video-content.js",
);

const hour = 3_600_000;
const later = new Date(NOW + hour);

const links = [];
for (const base of [
	"",
	"https://api.example.com",
	"https://api.example.com/",
	"http://localhost:14501/below/it",
	" https://API.example.com:443 ",
	"no url",
]) {
	process.env.GATEWAY_URL = base;
	for (const id of ["log_1", "AZaz09-_.~", "a b&c=d/é", 'q"uote\\']) {
		const made = (build) => {
			try {
				return build(id);
			} catch {
				return null;
			}
		};
		links.push({
			base,
			id,
			log: made(access.buildSignedGatewayVideoLogContentUrl),
			job: made(access.buildSignedGatewayVideoJobContentUrl),
		});
	}
}

const encode = (value) => Buffer.from(value).toString("base64url");
const opens = [];
const check = (token, id) =>
	opens.push({
		token,
		id,
		log: access.verifyVideoContentAccessToken(token, id),
		job: access.verifyVideoJobContentAccessToken(token, id),
	});
const { createHmac } = await import("node:crypto");
const signed = (header, payload, secret) => {
	const input = `${header}.${encode(payload)}`;
	return `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
};
const jobSecret = (secret) =>
	createHmac("sha256", secret)
		.update("video-job-content:v1:")
		.update("golden-link-secret")
		.digest("hex");
for (const id of ["log_1", "é"]) {
	for (const make of [
		access.createVideoContentAccessToken,
		access.createVideoJobContentAccessToken,
	]) {
		const token = make(id, later);
		check(token, id);
		check(token, "log_2");
		check(make(id, new Date(NOW)), id);
		check(make(id, new Date(NOW + 1000)), id);
		check(`${token}.`, id);
		check(token.slice(0, -1), id);
		check(`${token.slice(0, -1)}=`, id);
		check(token.replace(".", ".."), id);
	}
}
const header = encode('{"alg":"HS256"}');
const until = NOW / 1000 + 60;
for (const secret of [
	"golden-link-secret",
	jobSecret("golden-new"),
	jobSecret("golden-old"),
	jobSecret("golden-other"),
]) {
	for (const payload of [
		`{"l":"log_1","j":"log_1","exp":${until}}`,
		`{"l":"log_1","j":"log_1","exp":${Math.floor(until)}}`,
		`{"l":"log_1","j":"log_1","exp":"${Math.floor(until)}"}`,
		`{"l":"log_1","j":"log_1","exp":1e30}`,
		`{"l":"log_1","j":"log_1"}`,
		`{"l":["log_1"],"j":["log_1"],"exp":9999999999}`,
		"null",
		"[]",
		"7",
		"",
		"{",
	]) {
		check(signed(header, payload, secret), "log_1");
	}
	check(
		signed(encode("{}"), '{"l":"log_1","j":"log_1","exp":9999999999}', secret),
		"log_1",
	);
}
for (const token of ["", ".", "..", "a.b.c", "a.b.c.d"]) {
	check(token, "log_1");
}

// Buckets.
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const email = "videos@golden-project.iam.gserviceaccount.com";
const folder = mkdtempSync(join(tmpdir(), "golden-videos-"));
const keyFile = join(folder, "account.json");
writeFileSync(
	keyFile,
	JSON.stringify({
		type: "service_account",
		project_id: "golden-project",
		client_email: email,
		private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
	}),
);
process.env.GOOGLE_APPLICATION_CREDENTIALS = keyFile;
process.env.GOOGLE_CLOUD_PROJECT = "golden-project";
const buckets = [];
for (const [bucket, path] of [
	["videos", "org/project/job/sample_0.mp4"],
	["videos.example.com", "a b/c+d/é&f=g/(1)!'*~_-.mp4"],
	["videos", "100%/%41.mp4"],
	["videos", "a/../b/./c.mp4"],
	["videos", "日本/🎬.mp4"],
]) {
	for (const seconds of ["", "60", "604800", "604801"]) {
		process.env.LLM_GOOGLE_VERTEX_SIGNED_URL_TTL_SECONDS = seconds;
		const uri = `gs://${bucket}/${path}`;
		process.env.NODE_ENV = "production";
		const url = await gcs.createSignedGcsReadUrl(uri).catch(() => null);
		process.env.NODE_ENV = "test";
		const madeUp = await gcs.createSignedGcsReadUrl(uri);
		buckets.push({ bucket, path, seconds, url, madeUp });
	}
}
rmSync(folder, { recursive: true });
const lifetimes = ["", "0", "-1", "0.5", "1.9", " 30 ", "1e3", "abc", "0x10"];
const lasting = lifetimes.map((given) => {
	process.env.LLM_GOOGLE_VERTEX_SIGNED_URL_TTL_SECONDS = given;
	return { given, seconds: gcs.getGoogleVertexSignedUrlTtlSeconds() };
});

// Ranges.
const ranges = [];
for (const size of [0, 1, 10]) {
	for (const range of [
		null,
		"",
		"bytes=0-",
		"bytes=0-0",
		"bytes=2-5",
		"bytes=5-2",
		"bytes=9-",
		"bytes=10-",
		"bytes=-3",
		"bytes=-0",
		"bytes=-",
		"bytes=-99",
		"bytes=0-99999999999999999999999",
		"bytes=99999999999999999999999-",
		"bytes=-99999999999999999999999",
		"bytes=0-1,3-4",
		"bytes=a-b",
		"bytes= 1-2",
		"Bytes=1-2",
		"items=1-2",
		"bytes=1",
		"bytes=1-2-3",
		"bytes=01-02",
	]) {
		for (const condition of [null, "", '"tag"']) {
			const headers = new Headers();
			if (range !== null) {
				headers.set("range", range);
			}
			if (condition !== null) {
				headers.set("if-range", condition);
			}
			const response = inlineVideoResponse(
				Uint8Array.from({ length: size }, (_, i) => 48 + i),
				"video/webm",
				headers,
			);
			ranges.push({
				size,
				range,
				condition,
				status: response.status,
				body: await response.text(),
				headers: Object.fromEntries(response.headers),
			});
		}
	}
}

// Rows.
const video = { bytesBase64Encoded: "AAEC", mimeType: "video/webm" };
const bodies = [
	null,
	{},
	[],
	"text",
	{ response: { videos: [video] } },
	{ response: { videos: [{ bytesBase64Encoded: "AAEC" }, video] } },
	{ response: { videos: [{ bytesBase64Encoded: "AAEC", mimeType: "" }] } },
	{ response: { videos: [{ bytesBase64Encoded: "AAEC", mimeType: 5 }] } },
	{ response: { videos: [{ bytesBase64Encoded: "" }, video] } },
	{ response: { videos: [{ gcsUri: "gs://a/b" }] } },
	{ response: { videos: [] } },
	{ response: { videos: { 0: video } } },
	{ response: [video] },
	{ response: null, url: "https://a.example/1" },
	{ google_ai_studio_file_name: "files/a-B_9" },
	{ google_ai_studio_file_name: "files/" },
	{ google_ai_studio_file_name: "files/a/b" },
	{ google_ai_studio_file_name: "files/a\n" },
	{ google_ai_studio_file_name: ["files/a"] },
	{ url: "ftp://a.example", video_url: "http://b.example" },
	{ url: "", output: { url: "" } },
	{ video: { url: "anything" } },
	{ content: [null, { url: 5 }, { url: "https://c.example" }] },
	{ output: [], content: [{ link: "x" }] },
	{ output_url: { url: "https://d.example" }, output: "https://e.example" },
];
const rows = [];
for (const [index, status] of bodies.entries()) {
	for (const created of [bodies[index], bodies[4], null]) {
		for (const provider of ["google-ai-studio", "google-vertex", "openai"]) {
			const job = {
				usedProvider: provider,
				upstreamStatusResponse: status,
				upstreamCreateResponse: created,
			};
			rows.push({
				status,
				created,
				provider,
				inline: privates.getGoogleVertexInlineVideo(job),
				file: privates.getGoogleAiStudioVideoFileNameFromJob(job),
				direct: privates.shouldProxyDirectUpstreamVideoContent(job),
				url: privates.getDirectVideoContentUrlFromJob(job),
			});
		}
	}
}

// Credentials.
const credentials = [];
for (const [provider, baseUrl, token, keyId] of [
	["atlascloud", "https://api.atlascloud.ai", "sk-golden", undefined],
	["bytedance", 'https://"quoted"/é', "a\\b\u0001", "key_1"],
	["openai", "", "", ""],
]) {
	const pin = pins.videoCredentialPin({
		providerId: provider,
		baseUrl,
		token,
		providerKeyId: keyId,
	});
	const older = createHmac("sha256", "golden-old")
		.update(
			JSON.stringify(
				keyId === undefined
					? ["video-env:v1", provider, baseUrl, token]
					: ["video-key:v1", provider, keyId, baseUrl, token],
			),
		)
		.digest("hex");
	credentials.push({ provider, baseUrl, token, keyId, pin, older });
}
const notes = [];
for (const created of [
	null,
	{},
	{ llmgateway_video_credential_pin: "p" },
	{ llmgateway_video_credential_pin: null },
	{ llmgateway_video_credential_pin: null, llmgateway_video_env_pin: "e" },
	{ llmgateway_video_env_pin: null },
	{ llmgateway_video_env_pin: 5 },
	{ llmgateway_draft_managed_key: false },
	{ llmgateway_video_env_sources: { apiKey: "plans", baseUrl: "other" } },
	{ llmgateway_video_env_sources: [], llmgateway_video_env_variant: "plans" },
	{ llmgateway_video_env_variant: "enterprise" },
	{ llmgateway_video_env_variant: "default" },
	{ llmgateway_video_env_variant: "other" },
]) {
	for (const [provider, model] of [
		["bytedance", "a"],
		["atlascloud", "kling-v4-5-preview"],
		["atlascloud", "atlascloud/kling-v4-5-preview"],
		["openai", "kling-v4-5-preview"],
	]) {
		const job = {
			model,
			usedProvider: provider,
			upstreamCreateResponse: created,
		};
		const binding = pins.videoCredentialBinding(job);
		const sources = pins.storedVideoEnvSources(job);
		notes.push({
			created,
			provider,
			model,
			binds: binding !== undefined,
			pin: typeof binding?.pin === "string" ? binding.pin : null,
			sources: sources
				? {
						apiKey: sources.apiKey ?? "default",
						baseUrl: sources.baseUrl ?? "default",
					}
				: null,
		});
	}
}

writeFileSync(
	`${process.env.TESTDATA}/videos-links.json`,
	`${JSON.stringify({
		now: NOW,
		links,
		opens,
		email,
		// Without its armour, which scanners look for.
		der: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
		buckets,
		lasting,
		ranges,
		rows,
		credentials,
		notes,
	})}\n`,
);
process.exit(0);
