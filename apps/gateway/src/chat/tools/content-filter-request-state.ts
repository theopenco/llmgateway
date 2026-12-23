import { requestLogContext } from "@/lib/request-log-context.js";

import {
	ContentFilterErrorSummary,
	type ContentFilterFailure,
} from "./content-filter-error.js";

interface RateLimitedKey {
	/** When the 429 came in (epoch ms). */
	at: number;
	/** When the key may be used again (epoch ms). */
	until: number;
}

/**
 * Keys that answered 429 to a moderation call: one set for a request's deciding
 * checks and one for each run of a shadow.
 */
export class ModerationRateLimits {
	/** The latest 429. */
	public last: ContentFilterFailure | undefined;
	private readonly keys = new Map<string, RateLimitedKey>();

	public record(
		keyId: string,
		retryAfterMs: number | undefined,
		failure: ContentFilterFailure,
		now = Date.now(),
	): void {
		this.keys.set(keyId, { at: now, until: now + (retryAfterMs ?? 0) });
		this.last = failure;
	}

	/** A verdict from a call sent after the 429 shows the key is free again. */
	public recordVerdict(keyId: string, sentAt: number): void {
		const key = this.keys.get(keyId);
		if (key && sentAt >= key.at) {
			this.keys.delete(keyId);
		}
	}

	/** Keys that cannot be used again within `pauseMs`. */
	public blockedFor(pauseMs: number, now = Date.now()): Set<string> {
		const ids = new Set<string>();
		for (const [id, { until }] of this.keys) {
			if (until > now && until - now >= pauseMs) {
				ids.add(id);
			}
		}
		return ids;
	}
}

/**
 * What the content filter calls of one request share, across classifiers,
 * images, text chunks and model fallback hops. The error summary is written
 * once nothing holds the state any more.
 */
export class ContentFilterRequestState {
	public errors = new ContentFilterErrorSummary();
	/** Of the deciding checks; a shadow brings its own. */
	public readonly rateLimits = new ModerationRateLimits();
	private holds = 0;

	/** Keep the summary open until the returned function is called. */
	public hold(): () => void {
		this.holds++;
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			this.holds--;
			if (this.holds === 0) {
				const { errors } = this;
				this.errors = new ContentFilterErrorSummary();
				errors.flush();
			}
		};
	}

	/** Keep the summary open until `work` settles. */
	public holdWhile<T>(work: Promise<T>): Promise<T> {
		const release = this.hold();
		work.then(release, release);
		return work;
	}
}

/**
 * The state of the request a check runs for: the one its caller passed on,
 * else the HTTP request's, else a new one for this check alone.
 */
export function getContentFilterRequestState(context: {
	requestState?: ContentFilterRequestState;
}): ContentFilterRequestState {
	return (
		context.requestState ??
		requestLogContext.getStore()?.contentFilter ??
		new ContentFilterRequestState()
	);
}
