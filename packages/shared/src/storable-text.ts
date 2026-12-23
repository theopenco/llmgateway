const NUL_ESCAPE = "\\u0000";

/**
 * Whether a JSON document contains a string with a NUL character, which
 * Postgres cannot store. An escaped backslash before `u0000` is plain text.
 */
export function jsonContainsNul(json: string): boolean {
	let index = json.indexOf(NUL_ESCAPE);
	while (index !== -1) {
		let runStart = index;
		while (json[runStart - 1] === "\\") {
			runStart--;
		}
		if ((index - runStart) % 2 === 0) {
			return true;
		}
		index = json.indexOf(NUL_ESCAPE, index + 1);
	}
	return false;
}

export const NUL_CHARACTER_MESSAGE =
	"The request contains a NUL character (\\u0000), which is not supported. Remove it and try again.";

/**
 * Whether a request carries a NUL character in its URL, JSON or URL-encoded
 * body. Multipart is left to its routes, since files may hold any byte.
 */
export async function requestContainsNul(
	request: { url: string; method: string; contentType: string | undefined },
	readText: () => Promise<string>,
): Promise<boolean> {
	if (request.url.includes("%00")) {
		return true;
	}
	const mediaType = request.contentType?.split(";")[0].trim().toLowerCase();
	if (
		request.method === "GET" ||
		request.method === "HEAD" ||
		mediaType === "multipart/form-data"
	) {
		return false;
	}
	const text = await readText();
	return mediaType === "application/x-www-form-urlencoded"
		? text.includes("%00")
		: jsonContainsNul(text);
}

/**
 * Makes `JSON.stringify` output storable as text and jsonb: drops NUL
 * characters and replaces lone surrogates, which it always escapes.
 */
export function toStorableJson(json: string): string {
	if (!/\\u(?:0000|d[89a-f])/.test(json)) {
		return json;
	}
	return json.replace(/\\(?:u[0-9a-f]{4}|[^])/g, (escape) => {
		if (escape === NUL_ESCAPE) {
			return "";
		}
		return /^\\ud[89a-f]/.test(escape) ? "\\ufffd" : escape;
	});
}

/** {@link toStorableJson} for the text and JSON values of a table row. */
export function toStorableRow<T extends object>(row: T): T {
	return Object.fromEntries(
		Object.entries(row).map(([key, value]: [string, unknown]) => {
			if (typeof value === "string") {
				// The driver encodes lone surrogates in plain text itself.
				return [key, value.replaceAll("\0", "")];
			}
			const isJson =
				typeof value === "object" && value !== null && !(value instanceof Date);
			return [
				key,
				isJson ? JSON.parse(toStorableJson(JSON.stringify(value))) : value,
			];
		}),
	) as T;
}
