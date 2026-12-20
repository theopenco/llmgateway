// `usage.server_tool_use` for a turn: its successful web search and web fetch
// results, which is what Anthropic and the gateway's billing count. Only the
// provider's own result blocks count: a web_search_tool_result rebuilt from
// another provider's url_citation annotations (`synthesized`) stands for a
// citation, not a search, so counting it would report one search per citation
// chunk when streamed and one per turn when not, neither of which is what was
// billed. A turn with only rebuilt blocks reports no search count.
export function serverToolUsage(
	blocks: Array<{ type: string; content?: unknown; synthesized?: boolean }>,
	synthesized: ReadonlySet<object> = new Set(),
): Record<string, number> | undefined {
	let webSearchRequests = 0;
	let webFetchRequests = 0;
	for (const block of blocks) {
		if (block.synthesized === true || synthesized.has(block)) {
			continue;
		}
		if (
			block.type === "web_search_tool_result" &&
			Array.isArray(block.content)
		) {
			webSearchRequests++;
		} else if (
			block.type === "web_fetch_tool_result" &&
			(block.content as { type?: unknown } | undefined)?.type ===
				"web_fetch_result"
		) {
			webFetchRequests++;
		}
	}
	if (webSearchRequests === 0 && webFetchRequests === 0) {
		return undefined;
	}
	return {
		web_search_requests: webSearchRequests,
		...(webFetchRequests > 0 && { web_fetch_requests: webFetchRequests }),
	};
}
