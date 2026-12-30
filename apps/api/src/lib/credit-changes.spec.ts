import { expect, test, vi } from "vitest";

import { publishCreditChanges, redisClient } from "@llmgateway/cache";

import { watchCreditChanges } from "./credit-changes.js";

test("credit watches recover from a failed subscription and a later disconnect", async () => {
	const refused = redisClient.duplicate({ lazyConnect: true });
	vi.spyOn(refused, "subscribe").mockRejectedValueOnce(new Error("refused"));
	vi.spyOn(refused, "disconnect").mockImplementationOnce(() => undefined);
	const duplicate = vi
		.spyOn(redisClient, "duplicate")
		.mockReturnValueOnce(refused);
	const request = new AbortController();
	const watch = () => watchCreditChanges("test-org-id", request.signal);
	try {
		await expect(watch()).rejects.toThrow("refused");
		const first = await watch();
		refused.emit("end");
		const second = await watch();
		expect(duplicate).toHaveBeenCalledTimes(2);
		const subscriber = duplicate.mock.results[1]!.value;
		expect(subscriber.options.autoResubscribe).toBe(false);
		subscriber.disconnect();
		expect(await first.changed).toBe(false);
		expect(await second.changed).toBe(false);
		const restored = await watch();
		await publishCreditChanges(["test-org-id"]);
		expect(await restored.changed).toBe(true);
	} finally {
		request.abort();
		for (const client of duplicate.mock.results) {
			if (client.type === "return") {
				client.value.disconnect();
			}
		}
		duplicate.mockRestore();
	}
});
