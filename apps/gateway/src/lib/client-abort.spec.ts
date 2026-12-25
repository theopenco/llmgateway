import { describe, expect, test } from "vitest";

import { raceClientAbort, raceStreamRead } from "./client-abort.js";

describe("raceClientAbort", () => {
	test("resolves with the body value when the client stays connected", async () => {
		const client = new AbortController();
		const upstream = new AbortController();

		await expect(
			raceClientAbort(Promise.resolve("body"), client.signal, upstream),
		).resolves.toBe("body");
		expect(upstream.signal.aborted).toBe(false);
	});

	test("passes body read failures through unchanged", async () => {
		const client = new AbortController();
		const upstream = new AbortController();
		const failure = new TypeError("terminated");

		await expect(
			raceClientAbort(Promise.reject(failure), client.signal, upstream),
		).rejects.toBe(failure);
	});

	test("rejects with AbortError when the client aborts mid-read and aborts the upstream controller", async () => {
		const client = new AbortController();
		const upstream = new AbortController();
		const hangingBody = new Promise<string>(() => {});

		const race = raceClientAbort(hangingBody, client.signal, upstream);
		client.abort();

		await expect(race).rejects.toMatchObject({ name: "AbortError" });
		expect(upstream.signal.aborted).toBe(true);
	});

	test("rejects immediately when the client signal is already aborted", async () => {
		const client = new AbortController();
		client.abort();
		const upstream = new AbortController();
		const hangingBody = new Promise<string>(() => {});

		await expect(
			raceClientAbort(hangingBody, client.signal, upstream),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(upstream.signal.aborted).toBe(true);
	});

	test("returns the body read unchanged when cancellation is not supported", async () => {
		const client = new AbortController();
		client.abort();

		// No upstream controller: a disconnect must not interrupt the read, the
		// gateway finishes consuming the upstream response for logging/billing.
		await expect(
			raceClientAbort(Promise.resolve("body"), client.signal, undefined),
		).resolves.toBe("body");
	});

	test("consumes the body promise's late rejection after the abort already won", async () => {
		let rejectBody!: (error: Error) => void;
		const body = new Promise<string>((_, reject) => {
			rejectBody = reject;
		});
		const client = new AbortController();
		const upstream = new AbortController();

		const race = raceClientAbort(body, client.signal, upstream);
		client.abort();
		await expect(race).rejects.toMatchObject({ name: "AbortError" });

		// The upstream teardown rejects the losing body read afterwards; vitest
		// fails the run if this surfaces as an unhandled rejection.
		rejectBody(new Error("late upstream teardown"));
		await new Promise((resolve) => setTimeout(resolve, 10));
	});

	test("resolves when the body settles before a later client abort", async () => {
		const client = new AbortController();
		const upstream = new AbortController();

		const value = await raceClientAbort(
			Promise.resolve("body"),
			client.signal,
			upstream,
		);
		client.abort();

		// The abort listener was removed when the body settled, so a later
		// disconnect no longer tears down the upstream controller.
		expect(value).toBe("body");
		expect(upstream.signal.aborted).toBe(false);
	});
});

describe("raceStreamRead", () => {
	// Hands over one part per read, through `steps` streams without a queue.
	function streamOf(
		parts: string[],
		steps: number,
		end: (controller: ReadableStreamDefaultController<string>) => void,
	) {
		const remaining = parts.values();
		let stream = new ReadableStream<string>(
			{
				pull(controller) {
					const next = remaining.next();
					if (next.done) {
						end(controller);
						return;
					}
					controller.enqueue(next.value);
				},
			},
			{ highWaterMark: 0 },
		);
		for (let step = 1; step < steps; step++) {
			stream = stream.pipeThrough(
				new TransformStream(undefined, undefined, { highWaterMark: 0 }),
			);
		}
		return stream.getReader();
	}

	async function readAfterAbort(
		reader: ReadableStreamDefaultReader<string>,
		upstream?: AbortController,
	) {
		const client = new AbortController();
		client.abort();
		const parts: string[] = [];
		try {
			while (true) {
				const { done, value } = await raceStreamRead(
					reader.read(),
					client.signal,
					upstream,
				);
				if (done) {
					return { parts, error: null };
				}
				parts.push(value);
			}
		} catch (error) {
			return { parts, error };
		}
	}

	test.each([1, 2, 5])(
		"reads what is held after an abort and ends when the stream hangs (%i steps)",
		async (steps) => {
			const upstream = new AbortController();
			const result = await readAfterAbort(
				streamOf(["a", "b", "c"], steps, () => {}),
				upstream,
			);
			expect(result.parts).toEqual(["a", "b", "c"]);
			expect(result.error).toMatchObject({ name: "AbortError" });
			expect(upstream.signal.aborted).toBe(true);
		},
	);

	test("passes on the error or end of the stream after an abort", async () => {
		const failure = new TypeError("terminated");
		const failed = streamOf(["a"], 1, (stream) => stream.error(failure));
		await expect(
			readAfterAbort(failed, new AbortController()),
		).resolves.toEqual({ parts: ["a"], error: failure });
		const ended = streamOf(["a"], 1, (stream) => stream.close());
		await expect(readAfterAbort(ended, new AbortController())).resolves.toEqual(
			{
				parts: ["a"],
				error: null,
			},
		);
	});

	test("ends a read that waits when the client leaves", async () => {
		const client = new AbortController();
		const read = raceStreamRead(
			new Promise<string>(() => {}),
			client.signal,
			new AbortController(),
		);
		client.abort();
		await expect(read).rejects.toMatchObject({ name: "AbortError" });
	});

	test("reads to the end when cancellation is not supported", async () => {
		const reader = streamOf(["a", "b"], 2, (stream) => {
			setTimeout(() => stream.close(), 20);
		});
		await expect(readAfterAbort(reader)).resolves.toEqual({
			parts: ["a", "b"],
			error: null,
		});
	});
});
