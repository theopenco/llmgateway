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

// Providers accept about 10 levels of objects in a JSON schema, 30 levels of
// JSON. Serializers fail on their call stack from a few thousand levels.
export const MAX_JSON_DEPTH = 256;

export const JSON_DEPTH_MESSAGE = `The request body is nested too deeply. At most ${MAX_JSON_DEPTH} levels of objects and arrays are supported.`;

/** Whether a JSON document nests objects and arrays beyond the limit. */
export function jsonExceedsDepth(json: string): boolean {
	let depth = 0;
	for (let index = 0; index < json.length; index++) {
		const character = json[index];
		if (character === '"') {
			// Jump to the closing quote: one after an even run of backslashes.
			let backslashes: number;
			do {
				index = json.indexOf('"', index + 1);
				if (index === -1) {
					return false;
				}
				backslashes = 0;
				while (json[index - 1 - backslashes] === "\\") {
					backslashes++;
				}
			} while (backslashes % 2 === 1);
		} else if (character === "{" || character === "[") {
			if (++depth > MAX_JSON_DEPTH) {
				return true;
			}
		} else if (character === "}" || character === "]") {
			depth--;
		}
	}
	return false;
}

/** The media type of a request body whose text can be checked, if any. */
export function checkedBodyType(request: {
	method: string;
	contentType: string | undefined;
}): "form" | "json" | undefined {
	const mediaType = request.contentType?.split(";")[0].trim().toLowerCase();
	// Multipart is left to its routes, since files may hold any byte.
	if (
		request.method === "GET" ||
		request.method === "HEAD" ||
		mediaType === "multipart/form-data"
	) {
		return undefined;
	}
	return mediaType === "application/x-www-form-urlencoded" ? "form" : "json";
}

/** Whether the text of a request body carries a NUL character. */
export function bodyContainsNul(text: string, type: "form" | "json"): boolean {
	return type === "form"
		? text.includes("%00") || text.includes("\0")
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
