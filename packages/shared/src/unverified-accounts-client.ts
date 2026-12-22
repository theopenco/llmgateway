import {
	EMAIL_NOT_VERIFIED_CODE,
	EMAIL_NOT_VERIFIED_MESSAGE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
} from "./unverified-accounts.js";

const EMAIL_NOT_VERIFIED_EVENT = "llmgateway:email-not-verified";

async function readErrorBody(
	response: Response,
): Promise<Record<string, unknown>> {
	if (!response.headers.get("content-type")?.includes("application/json")) {
		return {};
	}
	const body: unknown = await response.json();
	return body && typeof body === "object"
		? (body as Record<string, unknown>)
		: {};
}

/** The `code` of a JSON error body, if it has one. Consumes the body. */
export async function readErrorCode(
	response: Response,
): Promise<string | undefined> {
	const { code } = await readErrorBody(response);
	return typeof code === "string" ? code : undefined;
}

/**
 * Tells the page's {@link EmailVerificationDialog} that a response refused an
 * action because the account's email is not verified. Any other response is
 * left alone, and the caller can still read the body.
 */
export async function reportEmailNotVerified(
	response: Response,
): Promise<void> {
	if (typeof window === "undefined" || response.ok) {
		return;
	}
	const { code, error } = await readErrorBody(response.clone());
	// The Lounge's own routes pass on the message of a refusal, not its code.
	if (
		code === EMAIL_NOT_VERIFIED_CODE ||
		error === EMAIL_NOT_VERIFIED_MESSAGE ||
		error === KEY_EMAIL_NOT_VERIFIED_MESSAGE
	) {
		window.dispatchEvent(new Event(EMAIL_NOT_VERIFIED_EVENT));
	}
}

export function onEmailNotVerified(listener: () => void): () => void {
	window.addEventListener(EMAIL_NOT_VERIFIED_EVENT, listener);
	return () => window.removeEventListener(EMAIL_NOT_VERIFIED_EVENT, listener);
}

/** openapi-fetch middleware for the web apps' API clients. */
export const emailVerificationMiddleware = {
	async onResponse({ response }: { response: Response }): Promise<undefined> {
		await reportEmailNotVerified(response);
		return undefined;
	},
};
