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

type Tool = (args: Record<string, unknown>) => unknown[];
interface Call {
	url: string;
	init: RequestInit;
}

function image(data = png) {
	return [
		{ type: "image", mimeType: "image/png", data: data.toString("base64") },
	];
}
function job(value: object) {
	return [{ type: "text", text: JSON.stringify(value) }];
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
	return async (input: string) => {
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
					reply,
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
			return Response.json({ result: { content: tools[name](args) } });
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
async function storedFiles() {
	return await storageRedisClient.keys(`channel-bot:media:${userId}:*`);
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
	const { mcp, sent } = network({ "generate-image": () => image() });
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

test.each([
	{ name: "is above the server limit", fileLimit: 4, status: 200, uploads: 0 },
	{ name: "is refused by Discord", fileLimit: 1024, status: 413, uploads: 1 },
])(
	"links to the stored copy when a file $name",
	async ({ fileLimit, status, uploads }) => {
		const queue = await connect({ ...discordReply, fileLimit });
		await queue("image A lighthouse");
		const { sent } = network({ "generate-image": () => image() }, ({ init }) =>
			init.body instanceof FormData
				? new Response(null, { status })
				: undefined,
		);
		expect(await consumeBotCommand("media")).toBe(true);
		expect(
			sent.filter(({ init }) => init.body instanceof FormData),
		).toHaveLength(uploads);
		const last = JSON.parse(String(sent.at(-1)!.init.body));
		expect(last.content).toContain(privateLink);
		expect(await storedFiles()).toHaveLength(1);
	},
);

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
	const { sent } = network({ "generate-image": () => image() });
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
	const message = JSON.parse(String(note.init.body));
	expect(message.response_type).toBe("ephemeral");
	expect(message.blocks[0]).toEqual({
		type: "image",
		slack_file: { id: "F1" },
		alt_text: "A lighthouse",
	});
	expect(message.blocks[1].text.text).toContain(
		"<https://team.slack.com/archives/D1|",
	);
	expect(JSON.stringify(message).includes(slackToken)).toBe(false);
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
		const { sent } = network({ "generate-image": () => image() }, (call) =>
			String(call.init.body).includes("slack_file") ? refusal() : undefined,
		);
		expect(await consumeBotCommand("media")).toBe(true);
		const [{ text }] = JSON.parse(String(sent.at(-1)!.init.body)).blocks;
		expect(text.text).toContain("Your image is ready in <https://team");
		expect(sent.filter(({ url }) => url.includes("/upload/"))).toHaveLength(1);
	},
);

test("points to the member's messages for Slack audio", async () => {
	const queue = await connect(slackReply, slackToken);
	await queue("audio Welcome aboard");
	const { sent } = network({
		"generate-audio": () => [
			{ type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
		],
	});
	expect(await consumeBotCommand("media")).toBe(true);
	const { blocks } = JSON.parse(String(sent.at(-1)!.init.body));
	expect(blocks).toHaveLength(1);
	expect(blocks[0].text.text).toContain("Your audio is ready in <https://team");
});

test.each([
	{ name: "was connected before file access", token: undefined, calls: 0 },
	{ name: "refuses the upload", token: slackToken, calls: 1 },
])("links to the stored copy when Slack $name", async ({ token, calls }) => {
	const queue = await connect(slackReply, token);
	await queue("image A lighthouse");
	const { sent } = network({ "generate-image": () => image() }, ({ url }) =>
		url.startsWith("https://slack.com/api/")
			? Response.json({ ok: false, error: "missing_scope" })
			: undefined,
	);
	expect(await consumeBotCommand("media")).toBe(true);
	expect(
		sent.filter(({ url }) => url.startsWith("https://slack.com/api/")),
	).toHaveLength(calls);
	const { text } = JSON.parse(String(sent.at(-1)!.init.body)).blocks[0];
	expect(text.text).toContain(privateLink);
	expect(text.text.includes("Reconnect")).toBe(!token);
	expect(await storedFiles()).toHaveLength(1);
});

test("renders Markdown answers in Slack", async () => {
	const queue = await connect(slackReply, slackToken);
	await queue("Explain a rate limit");
	const text = "**A cap** on requests.\n\n- Per key\n- Per project";
	const { sent } = network({ chat: () => [{ type: "text", text }] });
	expect(await consumeBotCommand("media")).toBe(true);
	expect(sent).toHaveLength(1);
	expect(JSON.parse(String(sent[0].init.body)).blocks).toEqual([
		{ type: "markdown", text },
	]);
});

test("falls back to plain text when Slack refuses a Markdown answer", async () => {
	const queue = await connect(slackReply, slackToken);
	await queue("Explain a rate limit");
	const text = "A cap on requests.";
	const { sent } = network(
		{ chat: () => [{ type: "text", text }] },
		({ init }) =>
			String(init.body).includes('"markdown"')
				? new Response("invalid_blocks", { status: 400 })
				: undefined,
	);
	expect(await consumeBotCommand("media")).toBe(true);
	expect(JSON.parse(String(sent[1].init.body)).blocks).toEqual([
		{ type: "section", text: { type: "plain_text", text } },
	]);
});

test("delivers a finished video to the original reply without submitting again", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const queue = await connect(discordReply);
	const { id, busy } = await queue("video Waves over a breakwater");
	const url = "https://media.example.com/clip.mp4";
	const states = [
		() => job({ id: "job1", status: "in_progress" }),
		() => {
			throw new Error("offline");
		},
		() => job({ id: "job1", status: "completed", content: [{ url }] }),
	];
	const { mcp, sent } = network({
		"generate-video": () => job({ id: "job1", status: "queued" }),
		"get-video": () => states.shift()!(),
	});
	vi.mocked(fetchSafeUserUrl).mockResolvedValueOnce(
		new Response("clip", { headers: { "Content-Type": "video/mp4" } }),
	);
	expect(await consumeBotCommand("media")).toBe(true);
	expect(JSON.parse(String(sent[0].init.body)).content).toContain(
		"will appear here",
	);
	expect(await redisClient.get(busy)).toBeNull();
	expect(await deliverBotVideo()).toBe(false);
	for (let check = 0; check < 3; check++) {
		vi.setSystemTime(Date.now() + 6_000);
		expect(await deliverBotVideo()).toBe(true);
	}
	expect(mcp).toEqual([
		"generate-video",
		"get-video",
		"get-video",
		"get-video",
	]);
	expect(sent).toHaveLength(2);
	const file = form(sent[1]).get("files[0]") as File;
	expect([file.name, file.type, await file.text()]).toEqual([
		"waves-over-a-breakwater.mp4",
		"video/mp4",
		"clip",
	]);
	expect(vi.mocked(fetchSafeUserUrl).mock.calls[0][0]).toBe(url);
	expect(await redisClient.zcard(videos)).toBe(0);
	expect(await redisClient.get("channel-bot:job:" + id)).toBeNull();
});

test("links to a video that is too large to attach", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const queue = await connect({ ...discordReply, fileLimit: 2 });
	await queue("video Waves");
	const url = "https://media.example.com/clip.mp4";
	const { sent } = network({
		"generate-video": () =>
			job({ id: "job1", status: "completed", content: [{ url }] }),
	});
	vi.mocked(fetchSafeUserUrl).mockResolvedValueOnce(
		new Response("clip", { headers: { "Content-Type": "video/mp4" } }),
	);
	expect(await consumeBotCommand("media")).toBe(true);
	expect(sent).toHaveLength(1);
	expect(JSON.parse(String(sent[0].init.body))).toMatchObject({
		content: "Video ready: " + url,
		flags: 0,
	});
	expect(await redisClient.zcard(videos)).toBe(0);
});

test.each([
	{ reply: discordReply, minutes: 14, hint: "enter status job1" },
	{ reply: slackReply, minutes: 29, hint: "/llmgateway status job1" },
])(
	"stops waiting for a video before the $reply.platform reply expires",
	async ({ reply, minutes, hint }) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const queue = await connect(reply, slackToken);
		await queue("video Waves");
		const { mcp, sent } = network({
			"generate-video": () => job({ id: "job1", status: "queued" }),
			"get-video": () => job({ id: "job1", status: "in_progress" }),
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
