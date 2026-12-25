import { client } from "@/api/client";
import { ensureGatewayKey } from "@/api/gateway-key";
import {
	generateLoungeReply,
	LoungeReplyStream,
	loungeMessage,
} from "@/api/lounge-completion";
import { saveReply } from "@/api/reply";
import { messageReply, withReply } from "@/api/reply-messages";

import type { ChatMessage } from "@/api/chat-messages";

jest.mock("@/api/client", () => ({
	client: { GET: jest.fn(), POST: jest.fn() },
}));
jest.mock("@/api/gateway-key", () => ({
	ensureGatewayKey: jest.fn(async () => "test-token"),
}));
const event = (value: Record<string, unknown>) => JSON.stringify(value);
const input = {
	type: "tool-input-available",
	toolCallId: "call",
	toolName: "gmail__search_messages",
	input: { query: "demo" },
	providerMetadata: { fixture: { thought: "preserved" } },
};
const approval = {
	type: "tool-approval-request",
	toolCallId: "call",
	approvalId: "approval",
	signature: "fixture-signature",
};
beforeEach(() => jest.clearAllMocks());

test("collects signed proposals, reasoning and sources without executing tools", () => {
	const stream = new LoungeReplyStream("auto");
	stream.consume(event({ type: "reasoning-delta", delta: "Checking" }));
	stream.consume(event(input));
	stream.consume(event(approval));
	stream.consume(
		event({
			type: "source-url",
			sourceId: "source",
			url: "https://example.com",
			title: "Source",
		}),
	);
	expect(stream.reply).toMatchObject({
		reasoning: "Checking",
		tools: [
			{
				state: "approval-requested",
				input: { query: "demo" },
				approval: { id: "approval", signature: "fixture-signature" },
				callProviderMetadata: input.providerMetadata,
			},
		],
	});
	expect(stream.reply.sources).toHaveLength(1);
	expect(client.POST).not.toHaveBeenCalled();
});

test("continuation retains previous tool results and separates new text", () => {
	const initial = {
		model: "auto",
		content: "I will check.",
		reasoning: "",
		sources: [],
		tools: [
			{
				type: "dynamic-tool" as const,
				toolCallId: "call",
				toolName: "gmail__search_messages",
				input: {},
				state: "output-available" as const,
				output: { found: 1 },
			},
		],
	};
	const stream = new LoungeReplyStream("auto", initial);
	stream.consume(event({ type: "text-delta", delta: "Found" }));
	stream.consume(event({ type: "text-delta", delta: " one message." }));
	expect(stream.reply.content).toBe("I will check.\n\nFound one message.");
	expect(stream.reply.tools).toEqual(initial.tools);
});

test("interrupted proposals cannot be approved after a restart", () => {
	const stream = new LoungeReplyStream("auto");
	stream.consume(event(input));
	stream.consume(event(approval));
	const reply = stream.interrupt(new Error("Connection lost"));
	expect(reply.tools?.[0]).toMatchObject({
		state: "output-error",
		approval: undefined,
	});
	expect(reply.tools?.[0].errorText).toContain("before approval");
});

test("rejects approvals with missing inputs or signatures", () => {
	const stream = new LoungeReplyStream("auto");
	expect(() => stream.consume(event(approval))).toThrow(
		"complete tool request",
	);
	stream.consume(event(input));
	expect(() =>
		stream.consume(event({ ...approval, signature: undefined })),
	).toThrow("invalid stream event");
});

test("restores attachment, reasoning and tool history as API UI messages", () => {
	const tools = [
		{
			type: "dynamic-tool",
			toolCallId: "call",
			toolName: "gmail__search_messages",
			state: "output-available",
			input: {},
			output: { found: 1 },
		},
	];
	const message = loungeMessage({
		id: "message",
		role: "assistant",
		content: "Found it.",
		reasoning: "Checked",
		attachments: [
			{
				id: "file",
				name: "file.pdf",
				mediaType: "application/pdf",
				url: "data:application/pdf;base64,cGRm",
			},
		],
		tools: JSON.stringify(tools),
	});
	expect(message.parts).toEqual([
		{ type: "reasoning", text: "Checked" },
		{ type: "text", text: "Found it." },
		{
			type: "file",
			filename: "file.pdf",
			mediaType: "application/pdf",
			url: "data:application/pdf;base64,cGRm",
		},
		...tools,
	]);
});

test("uses active connectors and the selected project's key", async () => {
	jest.mocked(client.GET).mockResolvedValue({
		data: {
			connectors: [
				{ id: "gmail", available: true, connected: true, enabled: true },
				{ id: "slack", available: true, connected: true, enabled: false },
				{ id: "notion", available: false, connected: true, enabled: true },
			],
		},
		response: new Response(),
	});
	jest
		.mocked(client.POST)
		.mockResolvedValue({ data: "", response: new Response() });
	await generateLoungeReply({
		projectId: "project",
		model: "auto",
		messages: [
			{ id: "user", role: "user", parts: [{ type: "text", text: "Hi" }] },
		],
		plainMessages: [{ role: "user", content: "Hi" }],
		settings: { systemPrompt: "", reasoningEffort: "high", webSearch: true },
		signal: new AbortController().signal,
		onReply: jest.fn(),
	});
	expect(ensureGatewayKey).toHaveBeenCalledWith("project");
	expect(client.POST).toHaveBeenCalledWith(
		"/lounge/chat",
		expect.objectContaining({
			headers: {
				"x-llmgateway-key": "test-token",
				"x-lounge-connector-fallback": "true",
			},
			body: expect.objectContaining({
				connectors: ["gmail"],

				reasoningEffort: "high",
				webSearch: true,
			}),
			parseAs: "text",
			fetch: expect.any(Function),
		}),
	);
});

test("instructions travel inside the first question", async () => {
	jest.mocked(client.GET).mockResolvedValue({
		data: {
			connectors: [
				{ id: "gmail", available: true, connected: true, enabled: true },
			],
		},
		response: new Response(),
	});
	jest
		.mocked(client.POST)
		.mockResolvedValue({ data: "", response: new Response() });
	const text = (value: string) => ({ type: "text", text: value });
	await generateLoungeReply({
		projectId: "project",
		model: "auto",
		messages: [
			{ id: "system", role: "system", parts: [text("Skill: Short answers")] },
			{ id: "one", role: "user", parts: [text("Hi")] },
			{ id: "two", role: "assistant", parts: [text("Hello")] },
			{ id: "three", role: "user", parts: [text("Any mail?")] },
		],
		settings: { systemPrompt: "", reasoningEffort: "auto", webSearch: false },
		signal: new AbortController().signal,
		onReply: jest.fn(),
	});
	expect(client.POST).toHaveBeenCalledWith(
		"/lounge/chat",
		expect.objectContaining({
			body: expect.objectContaining({
				messages: [
					{
						id: "one",
						role: "user",
						parts: [
							text("Follow these instructions in every reply:"),
							text("Skill: Short answers"),
							text("Hi"),
						],
					},
					{ id: "two", role: "assistant", parts: [text("Hello")] },
					{ id: "three", role: "user", parts: [text("Any mail?")] },
				],
			}),
		}),
	);
});

describe("a key renewed by another device", () => {
	const refused = new Error(
		"The model could not complete this response. Please try again.",
	);
	const turn = () =>
		generateLoungeReply({
			projectId: "project",
			model: "auto",
			messages: [
				{ id: "user", role: "user", parts: [{ type: "text", text: "Hi" }] },
			],
			plainMessages: [{ role: "user", content: "Hi" }],
			settings: { systemPrompt: "", reasoningEffort: "auto", webSearch: false },
			signal: new AbortController().signal,
			onReply: jest.fn(),
		});
	const keysSent = () =>
		(jest.mocked(client.POST).mock.calls as unknown[][]).map(
			(call) =>
				(call[1] as { headers: Record<string, string> }).headers[
					"x-llmgateway-key"
				],
		);
	beforeEach(() => {
		jest.mocked(client.GET).mockResolvedValue({
			data: {
				connectors: [
					{ id: "gmail", available: true, connected: true, enabled: true },
				],
			},
			response: new Response(),
		});
		jest.mocked(client.POST).mockReset();
	});

	test("sends the turn once more with the new one", async () => {
		jest
			.mocked(ensureGatewayKey)
			.mockResolvedValueOnce("fixture-original")
			.mockResolvedValueOnce("fixture-renewed");
		jest
			.mocked(client.POST)
			.mockRejectedValueOnce(refused)
			.mockResolvedValueOnce({ data: "", response: new Response() });
		await turn();
		expect(keysSent()).toEqual(["fixture-original", "fixture-renewed"]);
	});

	test("does not repeat a failure that has another cause", async () => {
		jest.mocked(client.POST).mockRejectedValueOnce(refused);
		const reply = await turn();
		expect(keysSent()).toEqual(["test-token"]);
		expect(reply.error).toBe(refused);
	});
});

test("an interruption after reasoning is not replayed as assistant text", () => {
	const stream = new LoungeReplyStream("auto");
	stream.consume(
		event({ type: "reasoning-delta", delta: "Checked the source" }),
	);
	const error = new Error("Connection lost");
	expect(stream.interrupt(error)).toMatchObject({
		reasoning: "Checked the source",
		content: "",
		empty: false,
		error,
	});
});

test("a discovery error cannot turn a tool continuation into a new plain turn", async () => {
	jest
		.mocked(client.GET)
		.mockRejectedValueOnce(new Error("Discovery unavailable"));
	const reply = await generateLoungeReply({
		projectId: "project",
		model: "auto",
		messages: [
			{
				id: "assistant",
				role: "assistant",
				parts: [{ type: "dynamic-tool", toolCallId: "tool" }],
			},
		],
		plainMessages: [{ role: "user", content: "Original" }],
		settings: { systemPrompt: "", reasoningEffort: "auto", webSearch: false },
		signal: new AbortController().signal,
		onReply: jest.fn(),
	});
	expect(reply.error?.message).toContain("Discovery unavailable");
	expect(client.POST).not.toHaveBeenCalled();
	expect(ensureGatewayKey).not.toHaveBeenCalled();
});

test("a native continuation retains web usage and adds its own price once", async () => {
	const usage = {
		inputTokens: 9,
		cachedInputTokens: 4,
		outputTokens: 5,
		totalCost: 0.1,
	};
	const previous: ChatMessage = {
		id: "answer",
		role: "assistant",
		content: "First",
		metadata: { usage, toolContinuation: true },
		tools: null,
		images: null,
		audios: null,
		reasoning: null,
		sources: null,
		sequence: 1,
		createdAt: "2026-12-01T10:00:00Z",
		attachments: [],
		sourceLinks: [],
	};
	const initial = messageReply(previous, "auto");
	await saveReply("chat", initial, "answer");
	expect(client.POST).toHaveBeenLastCalledWith(
		"/chats/{id}/messages",
		expect.objectContaining({
			body: expect.objectContaining({
				metadata: expect.objectContaining({ usage }),
			}),
		}),
	);
	const stream = new LoungeReplyStream("auto", initial);
	stream.consume(event({ type: "text-delta", delta: "More" }));
	stream.consume(
		event({
			type: "finish",
			messageMetadata: {
				usage: {
					inputTokens: 12,
					cachedInputTokens: 2,
					outputTokens: 3,
					totalCost: 0.2,
				},
			},
		}),
	);
	const total = {
		inputTokens: 21,
		cachedInputTokens: 6,
		outputTokens: 8,
		totalCost: 0.3,
		steps: 2,
		pricedSteps: 2,
	};
	expect(withReply(previous, stream.reply).metadata?.usage).toEqual(total);
	await saveReply("chat", stream.reply, "answer");
	expect(client.POST).toHaveBeenLastCalledWith(
		"/chats/{id}/messages",
		expect.objectContaining({
			body: expect.objectContaining({
				metadata: expect.objectContaining({ usage: total }),
			}),
		}),
	);
	const unpriced = new LoungeReplyStream(
		"auto",
		messageReply(withReply(previous, stream.reply), "auto"),
	);
	unpriced.consume(
		event({ type: "finish", messageMetadata: { usage: { inputTokens: 1 } } }),
	);
	expect(withReply(previous, unpriced.reply).metadata?.usage).toMatchObject({
		...total,
		inputTokens: 22,
		steps: 3,
	});
});
