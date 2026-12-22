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
	if (message.startsWith("No API key set in environment")) {
		return unavailableMessage;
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
