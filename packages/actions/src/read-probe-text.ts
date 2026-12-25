import { limitResponseBody } from "@llmgateway/shared/limit-response";

const MAX_PROBE_RESPONSE_BYTES = 50 * 1024 * 1024;

/** The answer to a probe of ours, which the probed server sends as it likes. */
export async function readProbeText(response: Response): Promise<string> {
	return await limitResponseBody(response, MAX_PROBE_RESPONSE_BYTES).text();
}
