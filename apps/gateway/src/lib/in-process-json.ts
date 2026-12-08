import { randomUUID } from "node:crypto";

import { isInternalApiOrigin } from "./api-origin.js";

import type { Context } from "hono";

/**
 * Hands a handler's JSON result to an in-process `app.request()` caller as an
 * object, so a multi-MB body (e.g. base64 images) is not serialized by the
 * handler only to be parsed again by the caller. The slot header is honored
 * only on a trusted internal hop (`isInternalApiOrigin`), so an external
 * caller cannot redirect a result; when a handler does not capture, the
 * caller reads the body as before.
 */
const SLOT_HEADER = "x-internal-json-slot";
const slots = new Map<string, { value: unknown }>();

export interface InProcessJsonSlot {
	/** Spread into the internal request's headers. */
	headers: Record<string, string>;
	/** The captured result (or undefined); releases the slot. */
	take: () => unknown;
}

export function openInProcessJsonSlot(): InProcessJsonSlot {
	const id = randomUUID();
	slots.set(id, { value: undefined });
	return {
		headers: { [SLOT_HEADER]: id },
		take: () => {
			const slot = slots.get(id);
			slots.delete(id);
			return slot?.value;
		},
	};
}

/**
 * Stores `body` in the caller's slot and returns an empty 200 response, or
 * returns undefined when the request has no open slot, in which case the
 * handler responds normally.
 */
export function captureInProcessJson(
	c: Context,
	body: unknown,
): Response | undefined {
	const id = c.req.header(SLOT_HEADER);
	const slot = id === undefined ? undefined : slots.get(id);
	if (!slot || !isInternalApiOrigin(c)) {
		return undefined;
	}
	slot.value = body;
	return c.body(null, 200);
}
