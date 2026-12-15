import { createHmac } from "node:crypto";

import { redactSecrets } from "@llmgateway/guardrails";
import { getApiKeyHashSecret } from "@llmgateway/shared/api-key-hash";

import type { BaseMessage } from "@llmgateway/models";

export const MAX_PROMPT_CHARS = 2000;
export const MAX_ANSWER_CHARS = 3000;
export const MAX_TITLE_CHARS = 200;
export const MAX_FILES_PER_TURN = 20;
const MAX_PATH_CHARS = 300;
// Text beyond this is not scanned, so one huge message cannot stall a request.
const MAX_SCAN_CHARS = 200_000;
const MAX_REDACT_CHARS = 20_000;
const MAX_TOOL_ARGUMENT_CHARS = 256_000;

// Blocks a coding agent's harness wraps around what the developer typed.
const HARNESS_TAGS = [
	"system-reminder",
	"system_reminder",
	"environment_context",
	"environment_details",
	"user_instructions",
	"turn_aborted",
	"local-command-stdout",
	"local-command-stderr",
	"local-command-caveat",
	"command-name",
	"command-message",
	"command-args",
	"task-notification",
	"ide_selection",
	"ide_opened_file",
	"user_info",
	"project_layout",
	"git_status",
	"attached_files",
	"additional_data",
	"open_and_recently_viewed_files",
	"web_search_results",
	"shared_sessions",
];

const HARNESS_OPEN = new RegExp(
	`<(${HARNESS_TAGS.join("|")})(?:\\s[^<>]{0,200})?>`,
	"gi",
);

// Wrappers that hold the developer's own words.
const DEVELOPER_WRAPPERS = /<\/?(?:task|feedback|user_message|user_query)>/gi;

// Interruption and status markers an agent writes on the developer's behalf.
const AGENT_MARKER = /^\[[^\]\n]{1,120}\]$/;

const WORKSPACE_PATTERNS = [
	/<cwd>\s*([^<\n]+?)\s*<\/cwd>/i,
	/(?:^|\n)[ \t>*-]*(?:Primary |Current )?[Ww]orking [Dd]irectory(?: is)?:[ \t]*([^\n]+)/,
	/# Current Working Directory \(([^)\n]+)\)/,
	/(?:^|\n)[ \t>*-]*Workspace Path:[ \t]*([^\n]+)/i,
	/absolute path of the user's workspace is[: \t]*([^\n]+)/i,
	/working in the directory:[ \t]*([^\n]+)/i,
];

const MUTATING_TOOL =
	/write|edit|patch|replace|create|delete|apply_diff|insert|rename|move/i;

const PATH_KEYS = new Set([
	"file_path",
	"path",
	"filepath",
	"filePath",
	"target_file",
	"notebook_path",
	"file",
	"filename",
	"absolute_path",
	"relative_path",
	"new_path",
	"old_path",
	"target_path",
]);

// Patch headers, also when a shell command carries the patch inline.
const PATCH_FILE = /\*\*\* (?:(?:Add|Update|Delete) File|Move to): ([^\n'"]+)/g;
// System messages scanned for the working directory.
const MAX_ENVIRONMENT_MESSAGES = 8;

export interface ConversationSnapshot {
	/** Identifies the thread by the first thing the developer typed in it. */
	threadKey: string;
	/** The thread holds more than one developer message. */
	multiTurn: boolean;
	firstPrompt: string;
	latestPrompt: string;
	/** Changes with every developer message, a repeated one included. */
	promptKey: string;
	workspace: string | null;
}

// A PEM private key is redacted whole, to its END line or the end of the
// text: the secret detector matches only its BEGIN line.
const PEM_PRIVATE_KEY =
	/-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY(?:\s+BLOCK)?-----[\s\S]*?(?:-----END\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY(?:\s+BLOCK)?-----|$)/g;

/**
 * Keyed with the deployment secret and domain-separated from the other
 * digests made with it, so a stored id reveals nothing about what it names.
 * After the secret rotates, a running session continues under a new id; the
 * sessions already stored stay readable under theirs.
 */
export function digest(...parts: string[]): string {
	// Keyed HMAC over user ids, session ids and message text, not password
	// storage.
	// lgtm[js/insufficient-password-hash]
	return createHmac("sha256", getApiKeyHashSecret())
		.update(`shared-sessions:${parts.join("\n")}`)
		.digest("hex")
		.slice(0, 32);
}

/** Stable id of a session within a project. The owner keeps ids apart. */
export function sharedSessionId(ownerId: string, sessionId: string): string {
	return digest("shared-session", ownerId, sessionId);
}

export function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Keeps the opening and the conclusion of a long answer. */
export function truncateMiddle(text: string, max: number): string {
	if (text.length <= max) {
		return text;
	}
	const head = Math.floor(max * 0.4);
	const tail = max - head - 3;
	return `${text.slice(0, head).trimEnd()}\n…\n${text.slice(-tail).trimStart()}`;
}

/** Stored text never carries a credential the developer pasted. */
export function redactForStorage(text: string): string {
	return redactSecrets(
		text
			.slice(0, MAX_REDACT_CHARS)
			.replace(PEM_PRIVATE_KEY, "[SECRET_REDACTED]"),
	).redacted;
}

function rawText(content: BaseMessage["content"]): string {
	if (typeof content === "string") {
		return content;
	}
	let text = "";
	for (const part of content) {
		if (part.type === "text" && part.text) {
			text += text ? `\n${part.text}` : part.text;
		}
	}
	return text;
}

/**
 * Drops every closed harness block in one pass. A tag without a closer is
 * left alone and never searched for again, so the scan stays linear.
 */
function stripHarnessBlocks(text: string): string {
	let result = "";
	let cursor = 0;
	const unclosed = new Set<string>();
	HARNESS_OPEN.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = HARNESS_OPEN.exec(text)) !== null) {
		const tag = match[1];
		if (unclosed.has(tag)) {
			continue;
		}
		const closer = `</${tag}>`;
		const end = text.indexOf(closer, HARNESS_OPEN.lastIndex);
		if (end === -1) {
			unclosed.add(tag);
			continue;
		}
		result += text.slice(cursor, match.index);
		cursor = end + closer.length;
		HARNESS_OPEN.lastIndex = cursor;
	}
	return result + text.slice(cursor);
}

/** What the developer typed in a message, or "" when the harness wrote it all. */
export function developerText(content: BaseMessage["content"]): string {
	const raw = rawText(content).slice(0, MAX_SCAN_CHARS);
	if (!raw) {
		return "";
	}
	const text = stripHarnessBlocks(raw)
		.replace(DEVELOPER_WRAPPERS, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return AGENT_MARKER.test(text) ? "" : text;
}

function normalizeWorkspace(candidate: string): string | null {
	const path = candidate
		.trim()
		.replace(/^[`'"]+|[`'".,;]+$/g, "")
		.replace(/(?<=.)[\\/]+$/, "");
	if (
		path.length === 0 ||
		path.length > MAX_PATH_CHARS ||
		!/^(?:\/|~|[A-Za-z]:[\\/])/.test(path)
	) {
		return null;
	}
	return path;
}

/** The directory the agent runs in, as its own prompt states it. */
export function extractWorkspace(texts: readonly string[]): string | null {
	for (const text of texts) {
		const scanned = text.slice(0, MAX_SCAN_CHARS);
		for (const pattern of WORKSPACE_PATTERNS) {
			const workspace = normalizeWorkspace(pattern.exec(scanned)?.[1] ?? "");
			if (workspace) {
				return workspace;
			}
		}
	}
	return null;
}

/**
 * Reads the developer's side of a conversation: the first and the latest
 * message they typed. Null when the request carries none (a harness-only or
 * tool-only exchange).
 */
export function analyzeConversation(
	messages: readonly BaseMessage[],
): ConversationSnapshot | null {
	let firstIndex = -1;
	let first = "";
	const context: string[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role !== "user") {
			continue;
		}
		context.push(rawText(message.content));
		first = developerText(message.content);
		if (first) {
			firstIndex = index;
			break;
		}
	}
	if (firstIndex === -1) {
		return null;
	}
	// Agents state their environment in the system prompt, or in a system
	// message placed after the first user message.
	const environment = messages
		.filter((message) => message.role === "system")
		.slice(0, MAX_ENVIRONMENT_MESSAGES)
		.map((message) => rawText(message.content));
	let latestIndex = firstIndex;
	let latest = first;
	for (let index = messages.length - 1; index > firstIndex; index--) {
		const message = messages[index];
		if (message.role !== "user") {
			continue;
		}
		const text = developerText(message.content);
		if (text) {
			latestIndex = index;
			latest = text;
			break;
		}
	}
	return {
		threadKey: digest("thread", first),
		multiTurn: latestIndex !== firstIndex,
		firstPrompt: first,
		latestPrompt: latest,
		promptKey: digest("prompt", String(latestIndex), latest),
		workspace: extractWorkspace([...environment, ...context]),
	};
}

function addPath(files: Set<string>, candidate: string | undefined): void {
	const path = candidate?.trim();
	if (path && path.length <= MAX_PATH_CHARS && !path.includes("\n")) {
		files.add(path);
	}
}

/**
 * Files an assistant turn changed: the path argument of an edit or write
 * tool, and the files named by a patch, whichever tool carries it.
 */
export function extractTouchedFiles(
	toolCalls:
		| readonly { function?: { name?: string; arguments?: string } }[]
		| null
		| undefined,
): string[] {
	const files = new Set<string>();
	for (const call of toolCalls ?? []) {
		const serialized = call.function?.arguments ?? "";
		const mutating = MUTATING_TOOL.test(call.function?.name ?? "");
		if (
			serialized.length === 0 ||
			serialized.length > MAX_TOOL_ARGUMENT_CHARS ||
			(!mutating && !serialized.includes("*** "))
		) {
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(serialized);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			continue;
		}
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value !== "string") {
				continue;
			}
			if (mutating && PATH_KEYS.has(key)) {
				addPath(files, value);
			} else if (value.includes("*** ")) {
				for (const match of value.matchAll(PATCH_FILE)) {
					addPath(files, match[1]);
				}
			}
		}
		if (files.size >= MAX_FILES_PER_TURN) {
			break;
		}
	}
	return [...files].slice(0, MAX_FILES_PER_TURN);
}
