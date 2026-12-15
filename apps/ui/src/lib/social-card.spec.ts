import { describe, expect, it, vi } from "vitest";

const readFile = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", () => ({ readFile }));

describe("social cards", () => {
	it("does not read files at import", async () => {
		await import("@llmgateway/shared/social-card");
		expect(readFile).not.toHaveBeenCalled();
	});
});
