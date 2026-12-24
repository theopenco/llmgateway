import { requestLogContext } from "@/lib/request-log-context.js";

import {
	ContentFilterErrorSummary,
	type ContentFilterFailure,
} from "./content-filter-error.js";

interface RateLimitedKey {
	/** When the key may be used again (epoch ms). */
	until: number;
	/** Calls sent on the key after this 429 that have not ended. */
	underway: number;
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
		this.keys.set(keyId, { until: now + (retryAfterMs ?? 0), underway: 0 });
		this.last = failure;
	}

	/**
	 * Call when a call is sent, and the returned function when it ends. Its
	 * verdict frees the key from the 429 it was sent after, not from a later one.
	 */
	public callSent(keyId: string): (gotVerdict: boolean) => void {
		const limited = this.keys.get(keyId);
		if (!limited) {
			return () => {};
		}
		limited.underway++;
		return (gotVerdict) => {
			limited.underway--;
			if (gotVerdict && this.keys.get(keyId) === limited) {
				this.keys.delete(keyId);
			}
		};
	}

	/**
	 * Keys that cannot be used again within `pauseMs`. A call underway since the
	 * 429 may still show its key is free, so that key does not count.
	 */
	public blockedFor(pauseMs: number, now = Date.now()): Set<string> {
		const ids = new Set<string>();
		for (const [id, { until, underway }] of this.keys) {
			if (underway === 0 && until > now && until - now >= pauseMs) {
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
