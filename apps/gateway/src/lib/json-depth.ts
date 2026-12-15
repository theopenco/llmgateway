/**
 * The deepest array/object nesting a request body may have. `JSON.parse`
 * accepts any depth, but `JSON.stringify` and other recursive walks overflow
 * the stack a few thousand levels down.
 */
export const MAX_JSON_DEPTH = 128;

/**
 * Whether arrays and objects in a parsed JSON value nest deeper than
 * `maxDepth` (a top-level object or array is depth 1). Iterative, so it never
 * overflows itself.
 */
export function exceedsJsonDepth(
	value: unknown,
	maxDepth = MAX_JSON_DEPTH,
): boolean {
	const pending: [object, number][] = [];
	if (value !== null && typeof value === "object") {
		pending.push([value, 1]);
	}
	while (pending.length > 0) {
		const [current, depth] = pending.pop()!;
		if (depth > maxDepth) {
			return true;
		}
		for (const child of Object.values(current)) {
			if (child !== null && typeof child === "object") {
				pending.push([child, depth + 1]);
			}
		}
	}
	return false;
}

export const JSON_TOO_DEEP_MESSAGE = `Request body nests arrays or objects deeper than ${MAX_JSON_DEPTH} levels`;
