import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import { internalApiOriginHeaders } from "./api-origin.js";
import {
	captureInProcessJson,
	openInProcessJsonSlot,
} from "./in-process-json.js";

const result = {
	choices: [{ message: { images: ["data:image/png;base64,AA"] } }],
};

const app = new Hono();
app.post("/json", (c) => captureInProcessJson(c, result) ?? c.json(result));

function post(headers: Record<string, string>) {
	return app.request("/json", { method: "POST", headers });
}

describe("in-process JSON hand-off", () => {
	it("hands the result object to the internal caller", async () => {
		const slot = openInProcessJsonSlot();
		const response = await post({
			...internalApiOriginHeaders("images"),
			...slot.headers,
		});

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("");
		expect(slot.take()).toBe(result);
		// Taking releases the slot.
		expect(slot.take()).toBeUndefined();
	});

	it("ignores a slot header without the internal origin token", async () => {
		const slot = openInProcessJsonSlot();
		const response = await post({
			...slot.headers,
			"x-internal-api-origin": "forged:images",
		});

		expect(await response.json()).toEqual(result);
		expect(slot.take()).toBeUndefined();
	});

	it("ignores a slot that is not open", async () => {
		const slot = openInProcessJsonSlot();
		slot.take();
		const response = await post({
			...internalApiOriginHeaders("images"),
			...slot.headers,
		});

		expect(await response.json()).toEqual(result);
	});

	it("responds with JSON to requests without a slot", async () => {
		const response = await post(internalApiOriginHeaders("images"));

		expect(await response.json()).toEqual(result);
	});
});
