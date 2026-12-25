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

const BACKSLASH_BYTE = 0x5c;
const DOUBLE_QUOTE_BYTE = 0x22;
const JSON_NUL_BYTES = [BACKSLASH_BYTE, 0x75, 0x30, 0x30, 0x30, 0x30];
const FORM_NUL_BYTES = [0x25, 0x30, 0x30];

export type StorableBodyIssue = "json-depth" | "nul";

/** Checks streamed body bytes without retaining or decoding their chunks. */
export function createStorableBodyScanner(
	type: "form" | "json",
	options: { maxJsonDepth?: number } = {},
): (chunk: Uint8Array) => StorableBodyIssue | undefined {
	const { maxJsonDepth } = options;
	let nulMatchLength = 0;
	let nulCandidateEscaped = false;
	let backslashRun = 0;
	let depth = 0;
	let inString = false;
	let escapedInString = false;

	return (chunk) => {
		for (let index = 0; index < chunk.length; index++) {
			const byte = chunk[index];
			if (type === "form") {
				if (byte === 0) {
					return "nul";
				}
				if (byte === FORM_NUL_BYTES[nulMatchLength]) {
					nulMatchLength++;
					if (nulMatchLength === FORM_NUL_BYTES.length) {
						return "nul";
					}
				} else {
					nulMatchLength = byte === FORM_NUL_BYTES[0] ? 1 : 0;
				}
				continue;
			}

			let foundNul = false;
			if (nulMatchLength > 0) {
				if (byte === JSON_NUL_BYTES[nulMatchLength]) {
					nulMatchLength++;
					if (nulMatchLength === JSON_NUL_BYTES.length) {
						foundNul = !nulCandidateEscaped;
						nulMatchLength = 0;
					}
				} else {
					nulMatchLength = 0;
				}
			}
			if (!foundNul && nulMatchLength === 0 && byte === BACKSLASH_BYTE) {
				nulCandidateEscaped = backslashRun % 2 === 1;
				nulMatchLength = 1;
			}
			backslashRun = byte === BACKSLASH_BYTE ? backslashRun + 1 : 0;
			if (foundNul) {
				return "nul";
			}

			if (maxJsonDepth === undefined) {
				continue;
			}
			if (inString) {
				if (escapedInString) {
					escapedInString = false;
				} else if (byte === BACKSLASH_BYTE) {
					escapedInString = true;
				} else if (byte === DOUBLE_QUOTE_BYTE) {
					inString = false;
				}
			} else if (byte === DOUBLE_QUOTE_BYTE) {
				inString = true;
			} else if (byte === 0x7b || byte === 0x5b) {
				depth++;
				if (depth > maxJsonDepth) {
					return "json-depth";
				}
			} else if (byte === 0x7d || byte === 0x5d) {
				depth--;
			}
		}
		return undefined;
	};
}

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
