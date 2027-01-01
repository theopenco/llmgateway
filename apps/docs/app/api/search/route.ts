import { createFromSource } from "fumadocs-core/search/server";

import { source } from "@/lib/source";

const MAX_LIMIT = 100;

const search = createFromSource(source);

export async function GET(request: Request) {
	const { searchParams } = new URL(request.url);
	// The index has no embeddings, so Orama throws on vector searches.
	if (searchParams.get("mode") === "vector") {
		return Response.json(
			{ error: "The `mode` parameter does not support `vector`." },
			{ status: 400 },
		);
	}
	// Fumadocs forwards `limit` to Orama without a range check.
	const limit = Number(searchParams.get("limit") ?? MAX_LIMIT);
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
		return Response.json(
			{
				error: `The \`limit\` parameter must be an integer from 1 to ${MAX_LIMIT}.`,
			},
			{ status: 400 },
		);
	}
	return await search.GET(request);
}
