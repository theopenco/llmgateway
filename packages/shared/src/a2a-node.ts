import { assertSafeResolvedUserUrl } from "./url-safety-node.js";
import { assertSafeUserUrl } from "./url-safety.js";

export function agentTransport(url: string) {
	return {
		url,
		protocolVersion: "0.3.0" as const,
		preferredTransport: "JSONRPC" as const,
		capabilities: { streaming: false, pushNotifications: false },
		defaultInputModes: ["text/plain" as const],
		defaultOutputModes: ["text/plain" as const],
	};
}

export async function resolveAgentEndpoint(
	rawUrl: string,
	signal: AbortSignal,
): Promise<URL> {
	signal.throwIfAborted();
	const url = assertSafeUserUrl(rawUrl);
	if (url.username || url.password || url.port || url.search || url.hash) {
		throw new Error(
			"Expected a public HTTPS agent endpoint without credentials, query or fragment",
		);
	}
	const { promise, reject } = Promise.withResolvers<never>();
	const abort = () => reject(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	try {
		return await Promise.race([assertSafeResolvedUserUrl(url.href), promise]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}
