import { beforeEach, describe, expect, it, vi } from "vitest";

import { app } from "@/app.js";

import { anthropic } from "./anthropic.js";

vi.mock("@/app.js", () => ({ app: { request: vi.fn() } }));

const schema = {
	type: "object",
	properties: { title: { type: "string" } },
	required: ["title"],
	additionalProperties: false,
};

async function forwardedBody(outputConfig: unknown) {
	await anthropic.request("/", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: "claude-sonnet-4-6",
			max_tokens: 64,
			messages: [{ role: "user", content: "Name this chat." }],
			output_config: outputConfig,
		}),
	});
	const init = vi.mocked(app.request).mock.calls[0]?.[1];
	return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe("/v1/messages output_config.format", () => {
	beforeEach(() => {
		vi.mocked(app.request).mockReset();
		// The inner response is irrelevant here: only the forwarded body is checked.
		vi.mocked(app.request).mockResolvedValue(
			new Response("{}", { status: 400 }),
		);
	});

	it("forwards a json_schema format as response_format", async () => {
		const body = await forwardedBody({
			format: { type: "json_schema", schema },
		});

		expect(body.response_format).toEqual({
			type: "json_schema",
			json_schema: { name: "response", schema },
		});
	});

	it("ignores format types other than json_schema", async () => {
		const body = await forwardedBody({ format: { type: "text" } });

		expect(body).not.toHaveProperty("response_format");
	});

	it("omits response_format when no format is requested", async () => {
		const body = await forwardedBody({ effort: "low", format: null });

		expect(body).not.toHaveProperty("response_format");
	});
});
