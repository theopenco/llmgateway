import { stopGateway } from "./gateway.js";

export { streamSSE } from "@/lib/pending-work.js";

/**
 * What a gateway in another process still has to write is written when it has ended in peace. The next request starts a new
 * one. Returns how many are left, as far as that can be told from outside.
 */
export async function waitForPendingWork(timeoutMs: number): Promise<number> {
	return (await stopGateway(timeoutMs)) ? 0 : 1;
}
