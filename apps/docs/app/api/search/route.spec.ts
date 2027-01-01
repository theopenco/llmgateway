import { describe, expect, test, vi } from "vitest";

import { GET } from "./route";

vi.mock("@/lib/source", () => {
	const page = {
		url: "/keys",
		path: "keys.mdx",
		slugs: ["keys"],
		data: {
			title: "API keys",
			structuredData: {
				headings: [],
				contents: [{ heading: undefined, content: "Create API keys." }],
			},
		},
	};
	return {
		source: {
			getPages: () => [page],
			getPageTree: () => ({ name: "Docs", children: [] }),
		},
	};
});

function get(params: string) {
	return GET(new Request(`https://docs.example.com/api/search?${params}`));
}

describe("docs search", () => {
	test.each(["query=keys", "query=keys&mode=full", "query=keys&limit=100"])(
		"returns results for %s",
		async (params: string) => {
			const response = await get(params);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ type: "page", url: "/keys" }),
				]),
			);
		},
	);

	test("rejects vector mode", async () => {
		const response = await get("query=keys&mode=vector");
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			error: "The `mode` parameter does not support `vector`.",
		});
	});

	test.each(["0", "-1", "101", "5000000000", "1.5", "abc", ""])(
		"rejects limit %j",
		async (limit: string) => {
			const response = await get(`query=keys&limit=${limit}`);
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: "The `limit` parameter must be an integer from 1 to 100.",
			});
		},
	);
});
