import {
	EMAIL_NOT_VERIFIED_CODE,
	EMAIL_NOT_VERIFIED_MESSAGE,
	KEY_EMAIL_NOT_VERIFIED_MESSAGE,
} from "./unverified-accounts.js";

const EMAIL_NOT_VERIFIED_EVENT = "llmgateway:email-not-verified";

/** What the page's dialog needs to know about a refusal. */
export interface EmailRefusal {
	/** An API key was refused. Another account may have created it. */
	byKey?: boolean;
	/** The page sent the request on its own. */
	background?: boolean;
}

function announce(refusal: EmailRefusal): void {
	window.dispatchEvent(
		new CustomEvent(EMAIL_NOT_VERIFIED_EVENT, { detail: refusal }),
	);
}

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
 * the Lounge's own routes pass that on from the gateway, not the code.
 */
export function reportRefusalMessage(message: unknown): boolean {
	const refused =
		message === EMAIL_NOT_VERIFIED_MESSAGE ||
		message === KEY_EMAIL_NOT_VERIFIED_MESSAGE;
	if (refused) {
		announce({ byKey: true });
	}
	return refused;
}

/**
 * Tells the page's {@link EmailVerificationDialog} that a response refused an
 * action because the account's email is not verified, and returns whether it
 * did. Any other response is left alone, and the caller can still read the body.
 */
export async function reportEmailNotVerified(
	response: Response,
	refusal: EmailRefusal = {},
): Promise<boolean> {
	if (typeof window === "undefined" || response.ok) {
		return false;
	}
	const { code, error } = await readErrorBody(response.clone());
	if (code === EMAIL_NOT_VERIFIED_CODE) {
		announce(refusal);
		return true;
	}
	return reportRefusalMessage(
		error && typeof error === "object" && "message" in error
			? error.message
			: error,
	);
}

export function onEmailNotVerified(
	listener: (refusal: EmailRefusal) => void,
): () => void {
	const handle = (event: Event) =>
		listener(event instanceof CustomEvent ? event.detail : {});
	window.addEventListener(EMAIL_NOT_VERIFIED_EVENT, handle);
	return () => window.removeEventListener(EMAIL_NOT_VERIFIED_EVENT, handle);
}

/** openapi-fetch middleware for the web apps' API clients. */
export const emailVerificationMiddleware = {
	async onResponse({ response }: { response: Response }): Promise<undefined> {
		await reportEmailNotVerified(response);
		return undefined;
	},
};
