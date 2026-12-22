import { EMAIL_NOT_VERIFIED_CODE } from "./unverified-accounts.js";

const EMAIL_NOT_VERIFIED_EVENT = "llmgateway:email-not-verified";

/** The `code` of a JSON error body, if it has one. Consumes the body. */
export async function readErrorCode(
	response: Response,
): Promise<string | undefined> {
	if (!response.headers.get("content-type")?.includes("application/json")) {
		return undefined;
	}
	const body: unknown = await response.json();
	return body &&
		typeof body === "object" &&
		"code" in body &&
		typeof body.code === "string"
		? body.code
		: undefined;
}

/**
 * Tells the page's {@link EmailVerificationDialog} that a response refused an
 * action because the account's email is not verified. Any other response is
 * left alone, and the caller can still read the body.
 */
export async function reportEmailNotVerified(
	response: Response,
): Promise<void> {
	if (
		typeof window !== "undefined" &&
		response.status === 403 &&
		(await readErrorCode(response.clone())) === EMAIL_NOT_VERIFIED_CODE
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
