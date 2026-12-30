export type Send = (request: Request) => Promise<Response>;

const waits = [400, 1200, 2500];

/**
 * While our servers restart, the load balancer answers for them with a plain
 * 503. Nothing was handled, so the same request goes out again shortly after.
 */
export function steadyFetch(send: Send = (request) => fetch(request)): Send {
	return async (request) => {
		for (const wait of waits) {
			const response = await send(request.clone());
			if (
				response.status !== 503 ||
				response.headers.get("Content-Type")?.includes("json")
			) {
				return response;
			}
			await new Promise<void>((resolve) => setTimeout(resolve, wait));
			request.signal.throwIfAborted();
		}
		return await send(request);
	};
}
