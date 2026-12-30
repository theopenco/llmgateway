import { setTimeout as delay } from "node:timers/promises";

/** Longer than a body may take before its sender is signed in again. */
export const HOLD_MS = 1_200;

/**
 * A body whose second half is held back for `holdMs` once somebody reads it.
 * `meanwhile` runs just before the rest arrives; `lastChunk` follows the text.
 */
export function heldBackBody(
	text: string,
	{
		meanwhile,
		holdMs = HOLD_MS,
		lastChunk,
	}: {
		meanwhile?: () => Promise<unknown>;
		holdMs?: number;
		lastChunk?: Uint8Array;
	} = {},
): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);
	const middle = Math.floor(bytes.length / 2);
	let started = false;
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				if (!started) {
					started = true;
					controller.enqueue(bytes.slice(0, middle));
					return;
				}
				await delay(holdMs);
				await meanwhile?.();
				controller.enqueue(bytes.slice(middle));
				if (lastChunk) {
					controller.enqueue(lastChunk);
				}
				controller.close();
			},
		},
		{ highWaterMark: 0 },
	);
}
