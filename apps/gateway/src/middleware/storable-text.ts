import { HTTPException } from "hono/http-exception";

import {
	checkedBodyType,
	createStorableBodyScanner,
	JSON_DEPTH_MESSAGE,
	MAX_JSON_DEPTH,
	NUL_CHARACTER_MESSAGE,
} from "@llmgateway/shared";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

/**
 * Rejects a request whose rows could not be stored while its route reads it.
 */
export const storableTextMiddleware: MiddlewareHandler<ServerTypes> = async (
	c,
	next,
) => {
	if (c.req.url.includes("%00")) {
		throw new HTTPException(400, { message: NUL_CHARACTER_MESSAGE });
	}
	const type = checkedBodyType({
		method: c.req.method,
		contentType: c.req.header("content-type"),
	});
	const raw = c.req.raw;
	if (!type || !raw.body) {
		return await next();
	}

	const scan = createStorableBodyScanner(type, {
		maxJsonDepth: MAX_JSON_DEPTH,
	});
	let refused: HTTPException | undefined;
	const checked = raw.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				const issue = scan(chunk);
				if (issue) {
					refused = new HTTPException(400, {
						message:
							issue === "nul" ? NUL_CHARACTER_MESSAGE : JSON_DEPTH_MESSAGE,
					});
					controller.error(refused);
					return;
				}
				controller.enqueue(chunk);
			},
		}),
	);
	c.req.raw = new Request(raw, {
		body: checked,
		duplex: "half",
	} as RequestInit);
	await next();
	if (refused) {
		throw refused;
	}
};
