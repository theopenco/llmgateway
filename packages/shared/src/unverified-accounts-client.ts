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
	try {
		const body: unknown = await response.json();
		return body && typeof body === "object"
			? (body as Record<string, unknown>)
			: {};
	} catch {
		// An empty or broken body has no code. The caller, which reads the
		// response itself, reports the error.
		return {};
	}
}

/** The `code` of a JSON error body, if it has one. Consumes the body. */
export async function readErrorCode(
	response: Response,
): Promise<string | undefined> {
	const { code } = await readErrorBody(response);
	return typeof code === "string" ? code : undefined;
}

/**
 * {@link reportEmailNotVerified} for an error of which only the message is left:
 * the Lounge's own routes pass that on, not the code.
 */
export function reportRefusalMessage(message: unknown): void {
	if (
		message === EMAIL_NOT_VERIFIED_MESSAGE ||
		message === KEY_EMAIL_NOT_VERIFIED_MESSAGE
	) {
		window.dispatchEvent(new Event(EMAIL_NOT_VERIFIED_EVENT));
	}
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
	if (code === EMAIL_NOT_VERIFIED_CODE) {
		window.dispatchEvent(new Event(EMAIL_NOT_VERIFIED_EVENT));
		return;
	}
	reportRefusalMessage(
		error && typeof error === "object" && "message" in error
			? error.message
			: error,
	);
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
