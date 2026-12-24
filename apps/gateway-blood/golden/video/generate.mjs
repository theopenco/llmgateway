// What the compiled TypeScript makes of the addresses, URLs and job rows a video is downloaded with, and the
// statements it runs. Needs no server: the statements are written down, not sent.
import { writeFileSync } from "node:fs";

const load = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const { assertSafeUserUrl, isPrivateOrReservedIp } = await load(
	"shared/dist/index.js",
);
const { getGoogleAiStudioVideoFileName } = await load(
	"shared/dist/video-generation-config.js",
);
const { storedVideoEnvSources, videoCredentialBinding } = await load(
	"actions/dist/video-credential.js",
);
const { and, db, eq, sql, tables } = await load("db/dist/index.js");

/** The same numbers in every run. */
let state = 1;
const random = (below) => {
	state = (state * 48271) % 2147483647;
	return state % below;
};

// The first and the last address of every network with a rule, and their neighbours.
const V4 = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
];
const v4 = (n) =>
	[24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join(".");
const bits = (text) =>
	text.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
const around = V4.flatMap(([first, length]) => {
	const from = bits(first);
	const to = from + 2 ** (32 - length) - 1;
	return [from - 1, from, from + 1, to - 1, to, to + 1]
		.filter((n) => n >= 0 && n < 2 ** 32)
		.map(v4);
});
const anywhere = Array.from({ length: 300 }, () =>
	v4(random(65536) * 65536 + random(65536)),
);
const embedded = [...around, ...anywhere.slice(0, 40)].flatMap((ip) => {
	const n = bits(ip);
	const tail = `${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
	return [`::ffff:${tail}`, `::${tail}`, `64:ff9b::${tail}`];
});
const V6 = [
	"::",
	"::1",
	"::2",
	"0:0:0:0:0:1:0:1",
	"64:ff9b:0:1::1",
	"64:ff9b:1::1",
	"64:ff9b:2::1",
	"64:ff9a:1::1",
	"100::1",
	"100:0:0:1::1",
	"101::1",
	"2001::1",
	"2001:1ff:ffff::1",
	"2001:200::1",
	"2001:db7::1",
	"2001:db8::1",
	"2001:db9::1",
	"2001:4860:4860::8888",
	"2002::1",
	"2003::1",
	"2606:4700::6810:85e5",
	"3ffe::1",
	"3fff::1",
	"3fff:fff::1",
	"3fff:1000::1",
	"4000::1",
	"fbff::1",
	"fc00::1",
	"fdff:ffff::1",
	"fe00::1",
	"fe7f::1",
	"fe80::1",
	"febf::1",
	"fec0::1",
	"feff::1",
	"ff00::1",
	"ffff::1",
];
const addresses = [...around, ...anywhere, ...embedded, ...V6].map((ip) => [
	ip,
	isPrivateOrReservedIp(ip),
]);

const URLS = [
	"https://cdn.example.com/1.mp4",
	"https://cdn.example.com/",
	"https://cdn.example.com",
	"https://CDN.Example.com/A/b.mp4",
	"https://cdn.example.com:443/1.mp4",
	"https://cdn.example.com:8443/1.mp4",
	"https://cdn.example.com:0443/1.mp4",
	"https://cdn.example.com:99999/1.mp4",
	"https://cdn.example.com/1.mp4?sig=a%2Bb/c=&e=1",
	"https://cdn.example.com/1.mp4#part",
	"https://cdn.example.com?x=/a",
	"https://cdn.example.com/a/../1.mp4",
	"https://cdn.example.com/a/%2e%2e/1.mp4",
	"https://cdn.example.com/a b.mp4",
	"https://cdn.example.com/{a}.mp4",
	"https://cdn.example.com/é.mp4",
	"https://cdn.example.com\\@127.0.0.1/1.mp4",
	"https://user:secret@cdn.example.com/1.mp4",
	"https://cdn.example.com@127.0.0.1/1.mp4",
	"https:cdn.example.com/1.mp4",
	"https:///cdn.example.com/1.mp4",
	" https://cdn.example.com/1.mp4",
	"https://cdn.example.com/1.mp4\n",
	"http://cdn.example.com/1.mp4",
	"HTTPS://cdn.example.com/1.mp4",
	"ftp://cdn.example.com/1.mp4",
	"file:///etc/passwd",
	"cdn.example.com/1.mp4",
	"",
	"https://münchen.example/1.mp4",
	"https://localhost/1.mp4",
	"https://LOCALHOST/1.mp4",
	"https://localhost./1.mp4",
	"https://a.localhost/1.mp4",
	"https://metadata/1.mp4",
	"https://metadata.google.internal/1.mp4",
	"https://db.internal/1.mp4",
	"https://printer.local/1.mp4",
	"https://notlocal/1.mp4",
	"https://internal.example.com/1.mp4",
	"https://93.184.215.14/1.mp4",
	"https://93.184.215.014/1.mp4",
	"https://93.184.215/1.mp4",
	"https://10.0.0.1/1.mp4",
	"https://127.0.0.1/1.mp4",
	"https://127.1/1.mp4",
	"https://2130706433/1.mp4",
	"https://0x7f000001/1.mp4",
	"https://0x7f.1/1.mp4",
	"https://0177.0.0.1/1.mp4",
	"https://169.254.169.254/latest/meta-data",
	"https://[::1]/1.mp4",
	"https://[2606:4700::6810:85e5]/1.mp4",
	"https://[::ffff:10.0.0.1]/1.mp4",
];
const urls = URLS.map((url) => {
	try {
		const parsed = new URL(url);
		let safe = true;
		try {
			assertSafeUserUrl(url);
		} catch {
			safe = false;
		}
		return {
			url,
			safe,
			secure: parsed.protocol === "https:",
			host: parsed.host,
			path: `${parsed.pathname}${parsed.search}`,
		};
	} catch {
		return { url, safe: false };
	}
});

const CREATED = [
	null,
	{},
	[],
	"text",
	{ id: "video_1" },
	{ llmgateway_video_credential_pin: "p" },
	{ llmgateway_video_credential_pin: null },
	{ llmgateway_video_env_pin: "p" },
	{ llmgateway_draft_managed_key: false },
	{ llmgateway_video_env_sources: {} },
	{ llmgateway_video_env_sources: [] },
	{ llmgateway_video_env_sources: null },
	{ llmgateway_video_env_sources: "enterprise" },
	{ llmgateway_video_env_sources: { apiKey: "enterprise" } },
	{ llmgateway_video_env_sources: { baseUrl: "plans", apiKey: "x" } },
	{
		llmgateway_video_env_sources: { apiKey: 1 },
		llmgateway_video_env_variant: "plans",
	},
	{ llmgateway_video_env_sources: [], llmgateway_video_env_variant: "plans" },
	{ llmgateway_video_env_variant: "default" },
	{ llmgateway_video_env_variant: "enterprise" },
	{ llmgateway_video_env_variant: "plans" },
	{ llmgateway_video_env_variant: "other" },
	{ llmgateway_video_env_variant: null },
];
const created = CREATED.map((upstreamCreateResponse) => {
	const job = {
		model: "sora-2",
		usedProvider: "openai",
		upstreamCreateResponse,
	};
	const sources = storedVideoEnvSources(job);
	return {
		response: upstreamCreateResponse,
		draft: videoCredentialBinding(job) !== undefined,
		sources: sources
			? [sources.apiKey ?? "default", sources.baseUrl ?? "default"]
			: null,
	};
});

const files = [
	null,
	{},
	[],
	{ google_ai_studio_file_name: "files/abc-DEF_1" },
	{ google_ai_studio_file_name: "files/" },
	{ google_ai_studio_file_name: "files/a/b" },
	{ google_ai_studio_file_name: "files/a:download" },
	{ google_ai_studio_file_name: "file/abc" },
	{ google_ai_studio_file_name: "x/files/abc" },
	{ google_ai_studio_file_name: 7 },
].map((response) => ({
	response,
	file: getGoogleAiStudioVideoFileName([response]),
}));

const { log, providerKey, videoJob } = tables;
const now = new Date(1_766_500_000_123);
const statements = {
	job: db
		.select()
		.from(videoJob)
		.where(and(eq(videoJob.id, "v"), eq(videoJob.projectId, "p")))
		.limit(1),
	key: db
		.select()
		.from(providerKey)
		.where(and(eq(providerKey.id, "k"), eq(providerKey.managed, true)))
		.limit(1),
	count: db
		.update(log)
		.set({
			videoDownloadCount: sql`${log.videoDownloadCount} + 1`,
			lastVideoDownloadedAt: now,
		})
		.where(eq(log.id, "l")),
};

writeFileSync(
	`${process.env.TESTDATA}/video.json`,
	`${JSON.stringify(
		{
			now: now.getTime(),
			statements: Object.fromEntries(
				Object.entries(statements).map(([name, query]) => {
					const { sql: text, params } = query.toSQL();
					// `updated_at` is the moment the statement was made.
					return [
						name,
						{
							sql: text,
							params:
								name === "count" ? [params[1], ...params.slice(1)] : params,
						},
					];
				}),
			),
			addresses,
			urls,
			created,
			files,
		},
		null,
		"\t",
	)}\n`,
);
console.log(
	`video: ${addresses.length} addresses, ${urls.length} URLs, ${created.length + files.length} answers`,
);
process.exit();
