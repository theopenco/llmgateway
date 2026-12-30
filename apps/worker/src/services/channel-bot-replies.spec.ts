import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { redisClient, storageRedisClient } from "@llmgateway/cache";
import { db, eq, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import {
	botHookContext,
	botLinkContext,
	botQueue,
	type BotJob,
} from "@llmgateway/shared/channel-bots";
import { encryptProviderKey } from "@llmgateway/shared/provider-key-crypto";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import { consumeBotCommand, deliverBotVideo } from "./channel-bots.js";

vi.mock("@llmgateway/shared/url-safety-node", async (load) => ({
	...(await load<object>()),
	fetchSafeUserUrl: vi.fn(),
}));

const userId = "bot-media-owner";
const videos = "channel-bot:videos";
const key = ["bot", "media", "key"].join("-");
const slackToken = ["xoxb", "1", "demo"].join("-");
const png = Buffer.from("89504e470d0a1a0a00", "hex");
const clip = "https://media.example.com/clip.mp4";
const slackReply = {
	platform: "slack",
	url: "https://hooks.slack.com/commands/T1/demo",
} as const;
const discordReply = {
	platform: "discord",
	appId: "123",
	token: "interaction",
} as const;
const privateLink = "/bots/media/";

type Tool = (args: Record<string, unknown>) => unknown[] | Promise<unknown[]>;
interface Call {
	url: string;
	init: RequestInit;
}

function image() {
	return [
		{ type: "image", mimeType: "image/png", data: png.toString("base64") },
	];
}
function video(status: string, extra: object = {}) {
	return [
		{ type: "text", text: JSON.stringify({ id: "job1", status, ...extra }) },
	];
}
const readyVideo = () => video("completed", { content: [{ url: clip }] });
function mockClip(headers: Record<string, string> = {}) {
	vi.mocked(fetchSafeUserUrl).mockImplementation(
		async () =>
			new Response("clip", {
				headers: { "Content-Type": "video/mp4", ...headers },
			}),
	);
}

async function connect(reply: BotJob["reply"], token?: string) {
	const { platform } = reply;
	const bot = {
		id: crypto.randomUUID(),
		platform,
		teamId: "T1",
		channelId: "C1",
		label: "Channel",
		ownerId: userId,
	};
	const hook =
		platform === "slack"
			? { platform, url: "https://hooks.slack.com/services/T1/demo", token }
			: { platform, id: "1", token: "webhook" };
	await db.insert(tables.channelBot).values({
		...bot,
		encryptedWebhook: encryptProviderKey(
			JSON.stringify(hook),
			bot.id,
			botHookContext(bot),
		),
	});
	const link = {
		id: crypto.randomUUID(),
		botId: bot.id,
		actorId: "U1",
		userId,
		apiKeyId: "bot-media-key",
	};
	await db.insert(tables.channelBotLink).values({
		...link,
		encryptedToken: encryptProviderKey(
			key,
			link.id,
			botLinkContext(bot.id, link.actorId, userId, link.apiKeyId),
		),
	});
	return async (input: string, target = reply) => {
		const id = crypto.randomUUID();
		await redisClient.set(
			"channel-bot:job:" + id,
			encryptProviderKey(
				JSON.stringify({
					linkId: link.id,
					botId: bot.id,
					actorId: link.actorId,
					queuedAt: Date.now(),
					input,
					reply: target,
				}),
				id,
				"channel-bot:job",
			),
			"EX",
			900,
		);
		await redisClient.set("channel-bot:busy:" + link.id, id, "EX", 900);
		await redisClient.rpush(botQueue, id);
		return { id, busy: "channel-bot:busy:" + link.id };
	};
}

function network(
	tools: Record<string, Tool>,
	respond: (call: Call) => Response | undefined = () => undefined,
) {
	const mcp: string[] = [];
	const sent: Call[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init = {}) => {
		const url = String(input);
		if (url.endsWith("/mcp")) {
			const { name, arguments: args } = JSON.parse(String(init.body)).params;
			mcp.push(name);
			return Response.json({ result: { content: await tools[name](args) } });
		}
		const call = { url, init };
		sent.push(call);
		const custom = respond(call);
		if (custom) {
			return custom;
		}
		if (url.endsWith("conversations.open")) {
			return Response.json({ ok: true, channel: { id: "D1" } });
		}
		if (url.endsWith("files.getUploadURLExternal")) {
			return Response.json({
				ok: true,
				file_id: "F1",
				upload_url: "https://files.slack.com/upload/v1/ticket",
			});
		}
		if (url.endsWith("files.completeUploadExternal")) {
			return Response.json({
				ok: true,
				files: [{ permalink: "https://team.slack.com/files/U1/F1/a.png" }],
			});
		}
		return new Response("ok");
	});
	return { mcp, sent };
}

function form({ init }: Call) {
	expect(init.body).toBeInstanceOf(FormData);
	return init.body as FormData;
}
function message({ init }: Call) {
	return JSON.parse(String(init.body));
}
function uploads(sent: Call[]) {
	return sent.filter(({ url }) => url.includes("files.slack.com/upload"));
}
async function storedFiles() {
	return await storageRedisClient.keys(`channel-bot:media:${userId}:*`);
}
async function nextCheck() {
	vi.setSystemTime(Date.now() + 11_000);
	return await deliverBotVideo();
}

beforeEach(async () => {
	vi.stubEnv("GATEWAY_BACKEND_URL", "http://localhost:5401");
	await db.insert(tables.user).values({
		id: userId,
		email: "bot-media@example.com",
		name: "Example",
		emailVerified: true,
	});
	await db.insert(tables.organization).values({
		id: "bot-media-org",
		name: "Example",
		billingEmail: "bot-media@example.com",
	});
	await db.insert(tables.project).values({
		id: "bot-media-project",
		name: "Example",
		organizationId: "bot-media-org",
	});
	await db.insert(tables.apiKey).values({
		id: "bot-media-key",
		...hashApiKeyForStorage(key),
		projectId: "bot-media-project",
		description: "Example",
		createdBy: userId,
	});
});
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.mocked(fetchSafeUserUrl).mockReset();
	vi.unstubAllEnvs();
	await redisClient.del(botQueue, videos);
	const files = await storedFiles();
	if (files.length) {
		await storageRedisClient.del(...files);
	}
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, "bot-media-org"));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
});

test("shows a generated image inside the private Discord reply", async () => {
	const queue = await connect(discordReply);
	const { busy } = await queue("image A green   glass lighthouse!");
	const { mcp, sent } = network({ "generate-image": image });
	expect(await consumeBotCommand("media")).toBe(true);
	expect(mcp).toEqual(["generate-image"]);
	expect(sent).toHaveLength(1);
	expect(sent[0].init.method).toBe("PATCH");
	expect(sent[0].url).toContain("/webhooks/123/interaction/messages/@original");
	const body = form(sent[0]);
	const file = body.get("files[0]") as File;
	expect(file.name).toBe("a-green-glass-lighthouse.png");
	expect(file.type).toBe("image/png");
	expect(Buffer.from(await file.arrayBuffer()).equals(png)).toBe(true);
	expect(JSON.parse(String(body.get("payload_json")))).toEqual({
		content: "",
		attachments: [
			{
				id: 0,
				filename: "a-green-glass-lighthouse.png",
				description: "A green glass lighthouse!",
			},
		],
		allowed_mentions: { parse: [] },
	});
	expect(await storedFiles()).toEqual([]);
	expect(await redisClient.get(busy)).toBeNull();
});

test("links to the stored copy when Discord refuses a file", async () => {
	const queue = await connect(discordReply);
	await queue("image A lighthouse");
	const { sent } = network({ "generate-image": image }, ({ init }) =>
		init.body instanceof FormData
			? new Response(null, { status: 413 })
			: undefined,
	);
	expect(await consumeBotCommand("media")).toBe(true);
	expect(sent).toHaveLength(2);
	expect(message(sent[1]).content).toContain(privateLink);
	expect(await storedFiles()).toHaveLength(1);
});

test("sends only the link after a transfer that never finished", async () => {
	const queue = await connect(discordReply);
	const { id } = await queue("image A lighthouse");
	await redisClient.set("channel-bot:transfer:" + id, "1", "EX", 60);
	const { sent } = network({ "generate-image": image });
	expect(await consumeBotCommand("media")).toBe(true);
	expect(sent).toHaveLength(1);
	expect(message(sent[0]).content).toContain(privateLink);
});

test("uploads a saved file again after an outage without generating twice", async () => {
	const queue = await connect(discordReply);
	const { id, busy } = await queue("audio Welcome aboard");
	let down = true;
	const { mcp, sent } = network(
		{
			"generate-audio": () => [
				{ type: "audio", mimeType: "audio/mpeg", data: "SUQz" },
			],
		},
		() => (down ? new Response(null, { status: 503 }) : undefined),
	);
	await expect(consumeBotCommand("media")).rejects.toThrow("deliver");
	expect(await redisClient.get(busy)).toBe(id);
	down = false;
	expect(await consumeBotCommand("media")).toBe(true);
	expect(mcp).toEqual(["generate-audio"]);
	const file = form(sent.at(-1)!).get("files[0]") as File;
	expect([file.name, file.type]).toEqual(["welcome-aboard.mp3", "audio/mpeg"]);
	expect(await redisClient.get(busy)).toBeNull();
}, 20_000);

test("saves a Slack image to the member's messages and shows it in the private reply", async () => {
	const queue = await connect(slackReply, slackToken);
	await queue("image A lighthouse");
	const { sent } = network({ "generate-image": image });
	expect(await consumeBotCommand("media")).toBe(true);
	const [opened, ticket, bytes, shared, note] = sent;
	const fields = ({ init }: Call) =>
		Object.fromEntries(new URLSearchParams(String(init.body)));
	expect(fields(opened)).toEqual({ users: "U1" });
	expect(fields(ticket)).toMatchObject({
		filename: "a-lighthouse.png",
		length: String(png.length),
		alt_txt: "A lighthouse",
	});
	expect(bytes.url).toBe("https://files.slack.com/upload/v1/ticket");
	expect(Buffer.from(bytes.init.body as Uint8Array).equals(png)).toBe(true);
	expect(fields(shared)).toMatchObject({
		channel_id: "D1",
		files: JSON.stringify([{ id: "F1", title: "A lighthouse" }]),
	});
	for (const { init } of [opened, ticket, bytes, shared]) {
		expect(init.redirect).toBe("error");
		expect(
			new Headers(init.headers).get("authorization") === "Bearer " + slackToken,
		).toBe(true);
	}
	expect(note.url).toBe(slackReply.url);
	const reply = message(note);
	expect(reply.response_type).toBe("ephemeral");
	expect(reply.blocks[0]).toEqual({
		type: "image",
		slack_file: { id: "F1" },
		alt_text: "A lighthouse",
	});
	expect(reply.blocks[1].text.text).toContain(
		"<https://team.slack.com/archives/D1|",
	);
	expect(JSON.stringify(reply).includes(slackToken)).toBe(false);
	expect(await storedFiles()).toEqual([]);
});

test.each([
	{ name: "HTTP 400", refusal: () => new Response("no", { status: 400 }) },
	{
		name: "ok false",
		refusal: () => Response.json({ ok: false, error: "invalid_blocks" }),
	},
])(
	"points to the member's messages when Slack refuses the image block with $name",
	async ({ refusal }) => {
		const queue = await connect(slackReply, slackToken);
		await queue("image A lighthouse");
		const { sent } = network({ "generate-image": image }, (call) =>
			String(call.init.body).includes("slack_file") ? refusal() : undefined,
		);
		expect(await consumeBotCommand("media")).toBe(true);
		expect(message(sent.at(-1)!).blocks[0].text.text).toContain(
			"Your image is ready in <https://team",
		);
		expect(uploads(sent)).toHaveLength(1);
	},
);

test("repeats only the Slack note after an outage", async () => {
	const queue = await connect(slackReply, slackToken);
	await queue("audio Welcome aboard");
	let down = true;
	const { mcp, sent } = network(
		{
			"generate-audio": () => [
				{ type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
			],
		},
		({ url }) =>
			down && url === slackReply.url
				? new Response(null, { status: 503 })
				: undefined,
	);
	await expect(consumeBotCommand("media")).rejects.toThrow("deliver");
	down = false;
	expect(await consumeBotCommand("media")).toBe(true);
	expect(mcp).toEqual(["generate-audio"]);
	expect(uploads(sent)).toHaveLength(1);
	const { blocks } = message(sent.at(-1)!);
	expect(blocks).toHaveLength(1);
	expect(blocks[0].text.text).toContain("Your audio is ready in <https://team");
	expect(await storedFiles()).toEqual([]);
}, 20_000);

test.each([
	{ name: "was connected before file access", token: undefined, calls: 0 },
	{ name: "refuses the upload", token: slackToken, calls: 1 },
])("links to the stored copy when Slack $name", async ({ token, calls }) => {
	const queue = await connect(slackReply, token);
	await queue("image A lighthouse");
	const { sent } = network({ "generate-image": image }, ({ url }) =>
		url.startsWith("https://slack.com/api/")
			? Response.json({ ok: false, error: "missing_scope" })
			: undefined,
	);
	expect(await consumeBotCommand("media")).toBe(true);
	expect(
		sent.filter(({ url }) => url.startsWith("https://slack.com/api/")),
	).toHaveLength(calls);
	const { text } = message(sent.at(-1)!).blocks[0];
	expect(text.text).toContain(privateLink);
	expect(text.text.includes("Reconnect")).toBe(!token);
	expect(await storedFiles()).toHaveLength(1);
});

test("renders Markdown answers in Slack and falls back to plain text", async () => {
	const queue = await connect(slackReply, slackToken);
	const text = "**A cap** on requests.\n\n- Per key\n- Per project";
	let refuse = false;
	const { sent } = network(
		{ chat: () => [{ type: "text", text }] },
		({ init }) =>
			refuse && String(init.body).includes('"markdown"')
				? new Response("invalid_blocks", { status: 400 })
				: undefined,
	);
	await queue("Explain a rate limit");
	expect(await consumeBotCommand("media")).toBe(true);
	expect(sent).toHaveLength(1);
	expect(message(sent[0]).blocks).toEqual([{ type: "markdown", text }]);
	refuse = true;
	await queue("Explain a rate limit");
	expect(await consumeBotCommand("media")).toBe(true);
	expect(message(sent.at(-1)!).blocks).toEqual([
		{ type: "section", text: { type: "plain_text", text } },
	]);
});

test.each([
	{ reply: slackReply, shown: "[Renew](https://example.com): 2 requests" },
	{
		reply: discordReply,
		shown: "\\[Renew\\](https://example.com): 2 requests",
	},
])("shows key names as text in $reply.platform", async ({ reply, shown }) => {
	const queue = await connect(reply, slackToken);
	await queue("usage today by api_key");
	const { sent } = network({
		"get-usage-breakdown": () => [
			{
				type: "text",
				text: JSON.stringify({
					scope: { type: "project" },
					from: "2026-12-29",
					to: "2026-12-29",
					rows: [
						{
							name: "[Renew](https://example.com)",
							requestCount: 2,
							totalTokens: 1,
							creditsCostUsd: 0,
							byokCostUsd: 0,
						},
					],
				}),
			},
		],
	});
	expect(await consumeBotCommand("media")).toBe(true);
	const body = message(sent[0]);
	expect(body.content ?? body.blocks[0].text.text).toContain(shown);
	expect(JSON.stringify(body)).not.toContain('"markdown"');
});

test("delivers a finished video to the original reply without submitting again", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	mockClip();
	const queue = await connect(discordReply);
	const { id, busy } = await queue("video Waves over a breakwater");
	const states: (() => unknown[])[] = [
		() => video("in_progress"),
		() => {
			throw new Error("offline");
		},
		() => video("completed"),
		readyVideo,
	];
	const { mcp, sent } = network({
		"generate-video": () => video("queued"),
		"get-video": () => states.shift()!(),
	});
	expect(await consumeBotCommand("media")).toBe(true);
	expect(message(sent[0]).content).toContain("This reply updates");
	expect(await redisClient.get(busy)).toBeNull();
	expect(await redisClient.ttl("channel-bot:job:" + id)).toBeGreaterThan(1700);
	expect(await deliverBotVideo()).toBe(false);
	for (let check = 0; check < 4; check++) {
		expect(await nextCheck()).toBe(true);
	}
	expect(mcp).toEqual(["generate-video", ...Array(4).fill("get-video")]);
	expect(sent).toHaveLength(2);
	const file = form(sent[1]).get("files[0]") as File;
	expect([file.name, file.type, await file.text()]).toEqual([
		"waves-over-a-breakwater.mp4",
		"video/mp4",
		"clip",
	]);
	expect(vi.mocked(fetchSafeUserUrl).mock.calls[0][0]).toBe(clip);
	expect(await redisClient.zcard(videos)).toBe(0);
	expect(await redisClient.get("channel-bot:job:" + id)).toBeNull();
});

test("checks a video from one loop at a time", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const queue = await connect(discordReply);
	await queue("video Waves");
	let finish = () => {};
	const { mcp } = network({
		"generate-video": () => video("queued"),
		"get-video": async () => {
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
			return video("in_progress");
		},
	});
	await consumeBotCommand("media");
	const first = nextCheck();
	await vi.waitFor(() => expect(mcp).toContain("get-video"));
	expect(await deliverBotVideo()).toBe(false);
	finish();
	expect(await first).toBe(true);
});

test("retries a finished video soon after a delivery outage", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	mockClip();
	const queue = await connect(slackReply, slackToken);
	await queue("video Waves");
	let down = false;
	const { sent } = network(
		{
			"generate-video": () => video("queued"),
			"get-video": readyVideo,
		},
		({ url }) =>
			down && url === slackReply.url
				? new Response(null, { status: 503 })
				: undefined,
	);
	await consumeBotCommand("media");
	down = true;
	await expect(nextCheck()).rejects.toThrow("deliver");
	down = false;
	expect(await nextCheck()).toBe(true);
	expect(uploads(sent)).toHaveLength(1);
	expect(message(sent.at(-1)!).blocks[0].text.text).toContain(
		"Your video is ready in <https://team",
	);
	expect(await redisClient.zcard(videos)).toBe(0);
}, 20_000);

test("sends a video once when its status was requested again", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	mockClip();
	const queue = await connect(discordReply);
	let ready = false;
	const { sent } = network({
		"generate-video": () => video("queued"),
		"get-video": () => (ready ? readyVideo() : video("in_progress")),
	});
	await queue("video Waves");
	await consumeBotCommand("media");
	await queue("status job1", { ...discordReply, token: "newer" });
	await consumeBotCommand("media");
	ready = true;
	expect(await nextCheck()).toBe(true);
	expect(await deliverBotVideo()).toBe(true);
	expect(await deliverBotVideo()).toBe(false);
	const files = sent.filter(({ init }) => init.body instanceof FormData);
	expect(files).toHaveLength(1);
	expect(files[0].url).toContain("/newer/");
	const notice = sent.find(({ init }) =>
		String(init.body).includes("newer reply"),
	);
	expect(notice?.url).toContain("/interaction/");
	expect(await redisClient.zcard(videos)).toBe(0);
});

test("sends a video once when its status already has the file", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	mockClip();
	const queue = await connect(slackReply, slackToken);
	const { sent } = network({
		"generate-video": () => video("queued"),
		"get-video": readyVideo,
	});
	await queue("video Waves");
	await consumeBotCommand("media");
	await queue("status job1");
	await consumeBotCommand("media");
	expect(uploads(sent)).toHaveLength(1);
	expect(await nextCheck()).toBe(true);
	expect(uploads(sent)).toHaveLength(1);
	expect(String(sent.at(-1)!.init.body)).toContain("newer reply");
	expect(await redisClient.zcard(videos)).toBe(0);
});

test("ends the wait when a finished video never gets a file", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const queue = await connect(discordReply);
	await queue("video Waves");
	const { sent } = network({
		"generate-video": () => video("queued"),
		"get-video": () => video("completed"),
	});
	await consumeBotCommand("media");
	expect(await nextCheck()).toBe(true);
	vi.setSystemTime(Date.now() + 100_000);
	expect(await deliverBotVideo()).toBe(true);
	expect(sent).toHaveLength(1);
	vi.setSystemTime(Date.now() + 30_000);
	expect(await deliverBotVideo()).toBe(true);
	expect(message(sent[1]).content).toContain("finished without a file");
	expect(await redisClient.zcard(videos)).toBe(0);
});

test("explains a generated file that cannot be delivered", async () => {
	const queue = await connect(discordReply);
	await queue("image A lighthouse");
	const { sent } = network({
		"generate-image": () => [
			{ type: "image", mimeType: "image/tiff", data: "AAAA" },
		],
	});
	expect(await consumeBotCommand("media")).toBe(true);
	expect(message(sent[0]).content).toContain("can’t be delivered here");
});

test("links to a video that is too large to attach", async () => {
	mockClip({ "Content-Length": String(21 * 1024 * 1024) });
	const queue = await connect(discordReply);
	await queue("video Waves");
	const { sent } = network({ "generate-video": readyVideo });
	expect(await consumeBotCommand("media")).toBe(true);
	expect(sent).toHaveLength(1);
	expect(message(sent[0])).toMatchObject({
		content: "Video ready: " + clip,
		flags: 0,
	});
	expect(await redisClient.zcard(videos)).toBe(0);
});

test("uses the reported type when a video host sends a generic one", async () => {
	mockClip({ "Content-Type": "application/octet-stream" });
	const queue = await connect(discordReply);
	await queue("video Waves");
	const { sent } = network({
		"generate-video": () =>
			video("completed", { content: [{ url: clip, mime_type: "video/webm" }] }),
	});
	expect(await consumeBotCommand("media")).toBe(true);
	const file = form(sent[0]).get("files[0]") as File;
	expect([file.name, file.type]).toEqual(["waves.webm", "video/webm"]);
});

test.each([
	{ reply: discordReply, minutes: 12, hint: "enter status job1" },
	{ reply: slackReply, minutes: 25, hint: "/llmgateway status job1" },
])(
	"stops waiting for a video before the $reply.platform reply expires",
	async ({ reply, minutes, hint }) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const queue = await connect(reply, slackToken);
		await queue("video Waves");
		const { mcp, sent } = network({
			"generate-video": () => video("queued"),
			"get-video": () => video("in_progress"),
		});
		await consumeBotCommand("media");
		const wait = (minutes - 1) * 60_000;
		vi.setSystemTime(Date.now() + wait);
		expect(await deliverBotVideo()).toBe(true);
		expect(sent).toHaveLength(1);
		vi.setSystemTime(Date.now() + 60_000);
		expect(await deliverBotVideo()).toBe(true);
		expect(String(sent[1].init.body)).toContain(hint);
		expect(mcp.filter((name) => name === "generate-video")).toHaveLength(1);
		expect(await redisClient.zcard(videos)).toBe(0);
	},
);
