import { describe, expect, it } from "vitest";

import { messagesEndWithAssistant } from "./messages-end-with-assistant.js";

import type { BaseMessage } from "@llmgateway/models";

function messages(...roles: BaseMessage["role"][]): BaseMessage[] {
	return roles.map((role) => ({ role, content: "hi" }) as BaseMessage);
}

describe("messagesEndWithAssistant", () => {
	it("detects a trailing assistant turn", () => {
		expect(messagesEndWithAssistant(messages("user", "assistant"))).toBe(true);
	});

	it("ignores assistant turns that are not last", () => {
		expect(
			messagesEndWithAssistant(messages("user", "assistant", "user")),
		).toBe(false);
		expect(
			messagesEndWithAssistant(messages("user", "assistant", "tool")),
		).toBe(false);
	});

	it("ignores a trailing assistant turn that is dropped before sending", () => {
		const [user, assistant] = messages("user", "assistant");
		expect(
			messagesEndWithAssistant([user, { ...assistant, content: " " }]),
		).toBe(false);
		expect(
			messagesEndWithAssistant([
				user,
				{
					...assistant,
					content: "",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "", arguments: "{}" },
						},
					],
				},
			]),
		).toBe(false);
	});

	it("sees the assistant turn before a dropped one", () => {
		const [user, assistant] = messages("user", "assistant");
		expect(
			messagesEndWithAssistant([
				user,
				assistant,
				{ ...assistant, content: "" },
			]),
		).toBe(true);
	});

	it("handles an empty conversation", () => {
		expect(messagesEndWithAssistant([])).toBe(false);
	});
});
