import {
	PLAYGROUND_KEY_COOKIE_MAX_AGE,
	PLAYGROUND_KEY_COOKIE_NAME,
} from "@llmgateway/shared/playground-key-cookie";

export { PLAYGROUND_KEY_COOKIE_MAX_AGE, PLAYGROUND_KEY_COOKIE_NAME };

export const PLAYGROUND_KEY_COOKIE_NAMES = [
	PLAYGROUND_KEY_COOKIE_NAME,
	`__Host-${PLAYGROUND_KEY_COOKIE_NAME}`,
] as const;

// Billable requests name the project their tab bills, because the browser's
// cookies are shared by every tab and may hold another project's key.
export const PLAYGROUND_PROJECT_HEADER = "x-lounge-project-id";

const LOUNGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** An organization or project id, safe to use in a cookie name or URL. */
export function isLoungeId(value: unknown): value is string {
	return typeof value === "string" && LOUNGE_ID_PATTERN.test(value);
}

export function playgroundKeyCookieName(projectId: string): string {
	return `${PLAYGROUND_KEY_COOKIE_NAME}_${projectId}`;
}

export function playgroundProjectHeaders(
	projectId: string | null | undefined,
): Record<string, string> {
	return projectId ? { [PLAYGROUND_PROJECT_HEADER]: projectId } : {};
}

interface PlaygroundCookieStore {
	get: (name: string) => { value: string } | undefined;
}

// With a project, only that project's key qualifies: the shared cookie may
// belong to another project.
export function getPlaygroundKeyForRequest(
	cookieStore: PlaygroundCookieStore,
	projectId?: string,
): string | undefined {
	if (projectId) {
		return cookieStore.get(playgroundKeyCookieName(projectId))?.value;
	}
	return (
		cookieStore.get(PLAYGROUND_KEY_COOKIE_NAME)?.value ??
		cookieStore.get(`__Host-${PLAYGROUND_KEY_COOKIE_NAME}`)?.value
	);
}

/** The key a request already holds for its project; never issues one. */
export function readPlaygroundKey(
	cookieStore: PlaygroundCookieStore,
	headers: Headers,
): string | undefined {
	const header = headers.get(PLAYGROUND_PROJECT_HEADER);
	const projectId = isLoungeId(header) ? header : undefined;
	return (
		getPlaygroundKeyForRequest(cookieStore, projectId)?.trim() || undefined
	);
}

// Set when the user explicitly picks the "Chat plan" context in the org
// switcher; cleared when they pick a dashboard org. The playground shell's
// funded-org fallback must not override an explicit choice.
export const CHAT_CONTEXT_COOKIE = "llmgateway_chat_context";

// The dashboard organization last opened in Lounge. Pages opened without
// ?orgId return to it instead of falling back to the Chat plan.
export const ACTIVE_ORG_COOKIE = "llmgateway_active_org";
