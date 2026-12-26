import { HTTPException } from "hono/http-exception";

import { logRefusedUrl } from "@llmgateway/actions";
import { isRefusedUrlError } from "@llmgateway/shared";

/** The answer for a refused URL; every other error stays as it is. */
export function toRefusedUrlResponse(error: unknown): unknown {
	if (!isRefusedUrlError(error)) {
		return error;
	}
	logRefusedUrl(error);
	return new HTTPException(400, { message: error.message });
}
