/**
 * Response Healing Module
 *
 * Automatically validates and repairs malformed JSON responses from AI models.
 * This feature ensures that API responses conform to specified schemas even when
 * the model's formatting is imperfect.
 *
 * Common issues resolved:
 * - Structural errors: Missing brackets, closing braces, or quotation marks
 * - Markdown wrapping: Extracts JSON from code blocks (```json...```)
 * - Mixed content: Separates JSON from surrounding text or explanatory content
 * - Syntax violations: Removes trailing commas and fixes unquoted object keys
 * - Format inconsistencies: Converts JavaScript-style syntax to valid JSON
 */

import { logger } from "@llmgateway/logger";

export interface HealingResult {
	healed: boolean;
	content: string;
	originalContent: string;
	healingMethod?: string;
}

/**
 * Attempts to extract valid JSON from a string that may contain markdown code blocks
 */
function extractFromMarkdown(content: string): string | null {
	// Try to extract from ```json ... ``` blocks
	const jsonBlockMatch = content.match(/```json\s*([\s\S]*?)\s*```/);
	if (jsonBlockMatch && jsonBlockMatch[1]) {
		return jsonBlockMatch[1].trim();
	}

	// Try to extract from ``` ... ``` blocks (no language specified)
	const genericBlockMatch = content.match(/```\s*([\s\S]*?)\s*```/);
	if (genericBlockMatch && genericBlockMatch[1]) {
		const extracted = genericBlockMatch[1].trim();
		// Only return if it looks like JSON
		if (extracted.startsWith("{") || extracted.startsWith("[")) {
			return extracted;
		}
	}

	return null;
}

function isValidJson(value: string): boolean {
	try {
		JSON.parse(value);
		return true;
	} catch {
		return false;
	}
}

/**
 * Attempts to extract JSON from mixed content (text before/after JSON)
 * Uses proper bracket matching that respects string boundaries
 */
function extractJsonFromMixedContent(
	content: string,
	originalContent: string,
): HealingResult | null {
	const first = content.search(/\S/);
	// Bound repeated scans of malformed input, including a failed root attempt.
	const MAX_START_POSITIONS = 50;
	let attempts = 0;
	let triedRoot = false;
	// Scan each quote style at most once per character. An unmatched prose
	// apostrophe must not hide a later double-quoted label.
	const scannedUntil: Record<string, number> = { "'": 0, '"': 0 };
	for (let i = 0; i < content.length && attempts < MAX_START_POSITIONS; i++) {
		// Even a prose wrapper can have a quoted label that looks like JSON.
		const quote = content[i];
		if (startsJsonString(content, i) && i >= scannedUntil[quote]) {
			const end = findStringEnd(content, i, quote);
			if (end === -1) {
				scannedUntil[quote] = content.length;
			} else {
				// Quotes inside a closed string cannot start another label.
				scannedUntil["'"] = Math.max(scannedUntil["'"], end);
				scannedUntil['"'] = Math.max(scannedUntil['"'], end);
				let after = end;
				while (after < content.length && WHITESPACE.test(content[after])) {
					after++;
				}
				if (content[after] === ":") {
					i = end - 1;
					continue;
				}
			}
		}
		if (content[i] !== "{" && content[i] !== "[") {
			continue;
		}
		attempts++;
		const extracted = extractBalancedJson(content, i);
		if (extracted && isValidJson(extracted)) {
			return {
				healed: true,
				content: extracted,
				originalContent,
				healingMethod: "mixed_content_extraction",
			};
		}
		if (i === first) {
			triedRoot = true;
			const root = extracted ?? content;
			const fixed = fixJsonSyntax(root);
			const repaired = repairJsonValue(root, originalContent, fixed);
			if (repaired) {
				return repaired;
			}
			if (isJsonRootPrefix(fixed)) {
				// Suppress children, but keep looking outside the damaged root.
				if (!extracted) {
					return null;
				}
				i += extracted.length - 1;
			}
		}
	}
	return triedRoot ? null : repairJsonValue(content, originalContent);
}

/**
 * Extracts a balanced JSON structure starting from the given position
 * Respects string boundaries when counting brackets
 */
function extractBalancedJson(content: string, start: number): string | null {
	const startChar = content[start];
	if (startChar !== "{" && startChar !== "[") {
		return null;
	}

	// Use a stack to track nested structures properly
	const stack: string[] = [];
	for (let i = start; i < content.length; i++) {
		const char = content[i];
		if (char === "\\") {
			i++;
			continue;
		}
		if (startsJsonString(content, i)) {
			const end = findStringEnd(content, i, char);
			if (end === -1) {
				return null;
			}
			i = end - 1;
			continue;
		}

		if (char === "{") {
			stack.push("}");
		} else if (char === "[") {
			stack.push("]");
		} else if (char === "}" || char === "]") {
			if (stack.length === 0 || stack[stack.length - 1] !== char) {
				// Mismatched bracket - this is not valid JSON from this start position
				return null;
			}
			stack.pop();
			if (stack.length === 0) {
				return content.substring(start, i + 1);
			}
		}
	}

	return null;
}

const WORD_CHAR = /\w/;
const WHITESPACE = /\s/;

/**
 * Index just past the closing quote of the string starting at `start`,
 * or -1 when the string is unterminated.
 */
function findStringEnd(content: string, start: number, quote: string): number {
	for (let i = start + 1; i < content.length; i++) {
		if (content[i] === "\\") {
			i++;
		} else if (content[i] === quote) {
			return i + 1;
		}
	}
	return -1;
}

function startsJsonString(content: string, index: number): boolean {
	if (content[index] === '"') {
		return true;
	}
	// Apostrophes in words like "here's" do not delimit a string.
	return (
		content[index] === "'" &&
		(index === 0 || !WORD_CHAR.test(content[index - 1]))
	);
}

function scanBareKey(content: string, start: number) {
	let end = start;
	while (end < content.length && WORD_CHAR.test(content[end])) {
		end++;
	}
	let after = end;
	while (after < content.length && WHITESPACE.test(content[after])) {
		after++;
	}
	return { end, after };
}

// Only used once, after repair fails. Read through the entire leading container:
// a valid child followed by prose is not evidence of a truncated JSON response.
function isJsonRootPrefix(content: string): boolean {
	const closers: string[] = [];
	let nextToken: "key" | "colon" | "value" | "delimiter" = "value";
	for (let i = 0; i < content.length; i++) {
		const char = content[i];
		if (WHITESPACE.test(char)) {
			continue;
		}
		const closer = closers.at(-1);
		if (char === closer) {
			// Also protect damaged objects closed immediately after a missing value.
			closers.pop();
			nextToken = "delimiter";
			continue;
		}
		if (nextToken === "delimiter") {
			if (char === "," && closer) {
				nextToken = closer === "}" ? "key" : "value";
				continue;
			}
			// Recognize a missing comma without inserting one.
			if (closer === "}") {
				nextToken = "key";
			} else if (closer === "]" && (char === "{" || char === "[")) {
				nextToken = "value";
			} else {
				return false;
			}
		}
		if (nextToken === "colon") {
			if (char !== ":") {
				return false;
			}
			nextToken = "value";
		} else if (char === '"' || char === "'") {
			const end = findStringEnd(content, i, char);
			if (end === -1) {
				return true;
			}
			i = end - 1;
			nextToken = nextToken === "key" ? "colon" : "delimiter";
		} else if (nextToken === "key") {
			// fixJsonSyntax only quotes a bare key once its colon arrives.
			if (!WORD_CHAR.test(char)) {
				return false;
			}
			const { after } = scanBareKey(content, i);
			// A closed label like {Note} is prose, not a cut-off key.
			if (after === content.length) {
				return true;
			}
			if (content[after] !== ":") {
				return false;
			}
			i = after;
			nextToken = "value";
		} else if (char === "{" || char === "[") {
			closers.push(char === "{" ? "}" : "]");
			nextToken = char === "{" ? "key" : "value";
		} else {
			const start = i;
			while (i < content.length && /[a-zA-Z0-9+.-]/.test(content[i])) {
				i++;
			}
			if (start === i) {
				return false;
			}
			// Recognize mis-cased literals without rewriting them.
			const token = content.slice(start, i).toLowerCase();
			if (
				!/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(
					token,
				)
			) {
				// At EOF a literal or number may end midway through a token.
				return (
					i === content.length &&
					(["true", "false", "null"].some((word) => word.startsWith(token)) ||
						isValidJson(token + "0"))
				);
			}
			i--;
			nextToken = "delimiter";
		}
	}
	return true;
}

function toDoubleQuoted(singleQuotedBody: string): string {
	const body = singleQuotedBody.replace(/\\.|"/g, (match) => {
		if (match === '"') {
			return '\\"';
		}
		return match === "\\'" ? "'" : match;
	});
	return `"${body}"`;
}

/**
 * Fixes common JSON syntax issues outside string literals:
 * - Trailing commas
 * - Unquoted keys (JavaScript-style)
 * - Single quotes instead of double quotes
 */
function fixJsonSyntax(content: string): string {
	let fixed = "";
	let lastSignificant = "";
	let i = 0;

	while (i < content.length) {
		const char = content[i];

		if (char === '"' || char === "'") {
			const end = findStringEnd(content, i, char);
			if (end === -1) {
				fixed += content.slice(i);
				break;
			}
			const literal = content.slice(i, end);
			fixed += char === "'" ? toDoubleQuoted(literal.slice(1, -1)) : literal;
			lastSignificant = '"';
			i = end;
			continue;
		}

		if (char === ",") {
			let next = i + 1;
			while (next < content.length && WHITESPACE.test(content[next])) {
				next++;
			}
			if (content[next] === "}" || content[next] === "]") {
				i++;
				continue;
			}
		}

		if (
			WORD_CHAR.test(char) &&
			(lastSignificant === "{" || lastSignificant === ",")
		) {
			const { end, after } = scanBareKey(content, i);
			const word = content.slice(i, end);
			fixed += content[after] === ":" ? `"${word}"` : word;
			lastSignificant = content[end - 1];
			i = end;
			continue;
		}

		fixed += char;
		if (!WHITESPACE.test(char)) {
			lastSignificant = char;
		}
		i++;
	}

	return fixed;
}

/**
 * Attempts to complete truncated JSON by adding missing closing brackets
 */
function completeTruncatedJson(content: string): string {
	let completed = content.trim();

	// Track unclosed structures with a string-aware scan. A naive bracket count
	// would mistake braces inside string values (e.g. `{"note": "a}b"`) for
	// balance and skip completion, leaving the JSON truncated.
	const stack: string[] = [];
	let inString = false;
	let escapeNext = false;

	for (const char of completed) {
		if (escapeNext) {
			escapeNext = false;
			continue;
		}

		if (char === "\\") {
			escapeNext = true;
			continue;
		}

		if (char === '"') {
			inString = !inString;
			continue;
		}

		if (inString) {
			continue;
		}

		if (char === "{") {
			stack.push("}");
		} else if (char === "[") {
			stack.push("]");
		} else if (char === "}" || char === "]") {
			if (stack.length > 0 && stack[stack.length - 1] === char) {
				stack.pop();
			}
		}
	}

	// If we're in an unclosed string, close it
	if (inString) {
		completed += '"';
	} else if (stack.length && completed.endsWith(",")) {
		// The cut followed a complete element, before the next one started.
		completed = completed.slice(0, -1);
	}

	// Close any remaining brackets in reverse order
	while (stack.length > 0) {
		completed += stack.pop();
	}

	return completed;
}

function repairJsonValue(
	content: string,
	originalContent: string,
	fixed = fixJsonSyntax(content),
): HealingResult | null {
	if (fixed !== content && isValidJson(fixed)) {
		return {
			healed: true,
			content: fixed,
			originalContent,
			healingMethod: "syntax_fix",
		};
	}
	const completed = completeTruncatedJson(fixed);
	if (completed === fixed || !isValidJson(completed)) {
		return null;
	}
	return {
		healed: true,
		content: completed,
		originalContent,
		healingMethod: "truncation_completion",
	};
}

/**
 * Main healing function that attempts multiple strategies to repair JSON
 */
export function healJsonResponse(content: string): HealingResult {
	const originalContent = content;

	// First, try to parse as-is (no healing needed)
	try {
		JSON.parse(content);
		return {
			healed: false,
			content,
			originalContent,
		};
	} catch {
		// Continue with healing attempts
	}

	// Track current working content through healing pipeline
	let workingContent = content;

	// Strategy 1: Extract from markdown code blocks
	const markdownExtracted = extractFromMarkdown(workingContent);
	if (markdownExtracted) {
		try {
			JSON.parse(markdownExtracted);
			return {
				healed: true,
				content: markdownExtracted,
				originalContent,
				healingMethod: "markdown_extraction",
			};
		} catch {
			// Continue with other strategies on the extracted content
			workingContent = markdownExtracted;
		}
	}

	const result = extractJsonFromMixedContent(workingContent, originalContent);
	if (result) {
		return result;
	}
	logger.warn("Response healing failed - all strategies exhausted", {
		originalContent:
			originalContent.length > 500
				? originalContent.substring(0, 500) + "..."
				: originalContent,
	});
	return {
		healed: false,
		content: originalContent,
		originalContent,
	};
}

/**
 * Validates JSON against a JSON Schema
 * Returns true if valid, false otherwise
 */
export function validateJsonSchema(
	content: string,
	schema: Record<string, unknown>,
): boolean {
	try {
		const parsed = JSON.parse(content);

		// Basic schema validation (type and required properties)
		if (
			schema.type === "object" &&
			(typeof parsed !== "object" || Array.isArray(parsed) || parsed === null)
		) {
			return false;
		}
		if (schema.type === "array" && !Array.isArray(parsed)) {
			return false;
		}

		// Check required properties
		const required = schema.required as string[] | undefined;
		if (required && Array.isArray(required)) {
			for (const prop of required) {
				if (!(prop in parsed)) {
					return false;
				}
			}
		}

		// Check properties types
		const properties = schema.properties as Record<string, any> | undefined;
		if (properties && typeof parsed === "object" && !Array.isArray(parsed)) {
			for (const [key, propSchema] of Object.entries(properties)) {
				if (key in parsed) {
					const value = parsed[key];
					const propType = propSchema.type;

					if (propType === "string" && typeof value !== "string") {
						return false;
					}
					if (propType === "number" && typeof value !== "number") {
						return false;
					}
					if (propType === "boolean" && typeof value !== "boolean") {
						return false;
					}
					if (propType === "array" && !Array.isArray(value)) {
						return false;
					}
					if (
						propType === "object" &&
						(typeof value !== "object" || Array.isArray(value))
					) {
						return false;
					}
				}
			}
		}

		return true;
	} catch {
		return false;
	}
}

/**
 * Attempts to heal JSON and validate against schema
 * Used when response_format with json_schema is specified
 */
export function healAndValidateJson(
	content: string,
	schema?: Record<string, unknown>,
): HealingResult & { valid: boolean } {
	const healingResult = healJsonResponse(content);

	// If no schema provided, just check if it's valid JSON
	if (!schema) {
		try {
			JSON.parse(healingResult.content);
			return { ...healingResult, valid: true };
		} catch {
			return { ...healingResult, valid: false };
		}
	}

	const valid = validateJsonSchema(healingResult.content, schema);
	return { ...healingResult, valid };
}
