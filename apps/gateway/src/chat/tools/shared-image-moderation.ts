import { isTimeoutError } from "@/lib/timeout-config.js";

/** One upstream call and the checks waiting for its result. */
interface SharedCall<T> {
	result: Promise<T>;
	/** The result once it is in. */
	settled?: T;
	controller: AbortController;
	/** One entry per waiting check: when its own budget ends (epoch ms). */
	waiting: Set<{ deadline: number }>;
}

/**
 * The image moderation calls of one request, shared by every content filter
 * check that reads its images, so each image goes upstream once. A failed call
 * is shared like a result: no check repeats it. Create one per request and
 * never keep it: the results live as long as the object.
 */
export class SharedImageModeration<T> {
	private readonly calls = new Map<string, SharedCall<T>>();

	/**
	 * A new object that knows only the images whose result is in and passes
	 * `keep`. Checks that use it send any other image again, once for all.
	 */
	public keeping(keep: (result: T) => boolean): SharedImageModeration<T> {
		const next = new SharedImageModeration<T>();
		for (const [imageUrl, call] of this.calls) {
			if (call.settled !== undefined && keep(call.settled)) {
				next.calls.set(imageUrl, call);
			}
		}
		return next;
	}

	/**
	 * The caller's own copy of the image's result. The first caller starts the
	 * call, later ones join it, whether it still runs, has answered or failed.
	 * A caller leaves with its signal's reason when `signal` aborts; the call
	 * goes on for the others and is cancelled when the last one leaves.
	 *
	 * `start` gets the call's own signal and the time left of the tightest
	 * waiting budget.
	 */
	public async moderate(
		imageUrl: string,
		start: (signal: AbortSignal, remainingMs: () => number) => Promise<T>,
		{ signal, deadline }: { signal: AbortSignal; deadline: number },
	): Promise<T> {
		signal.throwIfAborted();
		const waiter = { deadline };
		let call = this.calls.get(imageUrl);
		if (call) {
			call.waiting.add(waiter);
		} else {
			const controller = new AbortController();
			const waiting = new Set([waiter]);
			const remainingMs = () =>
				Math.min(...[...waiting].map((entry) => entry.deadline)) - Date.now();
			const started: SharedCall<T> = {
				controller,
				waiting,
				result: start(controller.signal, remainingMs),
			};
			call = started;
			this.calls.set(imageUrl, started);
			started.result.then(
				(result) => {
					started.settled = result;
				},
				() => {
					// Rejected by itself: no credential was found and nothing was sent.
					if (!controller.signal.aborted) {
						this.calls.delete(imageUrl);
					}
				},
			);
		}
		const { result, controller, waiting } = call;

		let leave: () => void = () => {};
		const left = new Promise<never>((_, reject) => {
			leave = () => {
				waiting.delete(waiter);
				if (waiting.size === 0) {
					// A hang-up is not a failure: a check that asks later starts over.
					if (!isTimeoutError(signal.reason)) {
						this.calls.delete(imageUrl);
					}
					controller.abort(signal.reason);
				}
				reject(signal.reason as Error);
			};
			signal.addEventListener("abort", leave, { once: true });
		});
		try {
			return structuredClone(await Promise.race([result, left]));
		} finally {
			signal.removeEventListener("abort", leave);
			waiting.delete(waiter);
		}
	}
}
