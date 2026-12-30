export class ApiError extends Error {
	public constructor(
		message: string,
		public status: number,
	) {
		super(message);
	}
}

/**
 * Shown for every 402. The server's own text asks people to upgrade or add
 * credits on the website, which App Store rules do not allow in the app.
 */
export const allowanceMessage =
	"This workspace has no allowance left for this model.";

const unavailableMessage =
	"This model could not answer right now. Try again, or choose another model.";

/** What the gateway refuses, in words for people instead of developers. */
const refusals: [RegExp, string][] = [
	[
		/does not support image input/i,
		"This model cannot see pictures. Remove them, or choose another model.",
	],
	[
		/does not support (document|audio) input/i,
		"This model cannot read that file. Remove it, or choose another model.",
	],
	[
		/concurrent image/i,
		"Another picture is still being made. Try again once it is done.",
	],
	[
		/concurrent video/i,
		"Another video is still being made. Try again once it is done.",
	],
	[
		/request\(s\) that may cost/i,
		"Your other requests are using the rest of this allowance. Try again once they are done.",
	],
	[
		/ spend limit of /i,
		"This workspace has used its allowance for now. Try again later.",
	],
	[
		/limit exceeded for free models/i,
		"Free models have had a lot to do. Try again later, or choose another model.",
	],
	[
		/^(Too many concurrent requests|Rate limit exceeded(:| for \/))/i,
		"That was a lot at once. Wait a moment, then try again.",
	],
	[
		/ on the \w+ chat plan/i,
		"This model is not part of this workspace. Choose another model.",
	],
	[
		/^Realtime sessions are not available/i,
		"Calls and live transcription are not part of this workspace. Switch to another one to use them.",
	],
	// Must stay last: any other text that asks people to pay.
	[
		/\b(upgrade|top up|insufficient credits|add credits|allowance is used up)\b/i,
		allowanceMessage,
	],
];

export function errorMessage(payload: unknown, fallback: string): string {
	if (!payload || typeof payload !== "object") {
		return fallback;
	}
	if ("message" in payload && typeof payload.message === "string") {
		return payload.message;
	}
	if ("error" in payload) {
		if (typeof payload.error === "string") {
			return payload.error;
		}
		if (
			payload.error &&
			typeof payload.error === "object" &&
			"message" in payload.error &&
			typeof payload.error.message === "string"
		) {
			return payload.error.message;
		}
	}
	return fallback;
}

/**
 * The gateway passes on what an AI company answered, often as raw JSON. Keeps
 * its reason when the request itself was at fault, and stays plain otherwise.
 */
export function readableMessage(message: string) {
	// Keys and providers are ours to fix; nobody using the app can.
	if (
		/\bAPI (key|token)\b|\bupstream\b|^All provider attempts/i.test(message)
	) {
		return unavailableMessage;
	}
	const refusal = refusals.find(([pattern]) => pattern.test(message));
	if (refusal) {
		return refusal[1];
	}
	const [provider, status, detail] =
		message.match(/^Error from provider [^:]+: (\d{3})[^{]*(\{[\s\S]*\})?/) ??
		[];
	if (!provider) {
		return message;
	}
	if (detail && ["400", "413", "422"].includes(status)) {
		try {
			return errorMessage(JSON.parse(detail), unavailableMessage);
		} catch {
			/* The answer was cut short, so there is no reason to show. */
		}
	}
	return unavailableMessage;
}

/** The error kept with a result. The web app keeps the server's own text. */
export function savedError(message: string | null | undefined) {
	return message ? new Error(readableMessage(message)) : undefined;
}

export function responseError(status: number, body: string) {
	if (status === 402) {
		return new ApiError(allowanceMessage, status);
	}
	let message = `Request failed (${status}). Please try again.`;
	try {
		message = readableMessage(errorMessage(JSON.parse(body), message));
	} catch {
		/* Non-JSON errors retain their HTTP status. */
	}
	return new ApiError(message, status);
}

export async function assertResponseOk(response: Response) {
	if (response.ok) {
		return response;
	}
	throw responseError(response.status, await response.text());
}
