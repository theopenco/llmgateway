import { isEuGatewayMode } from "@llmgateway/actions";

import { InferenceSocketServer } from "./inference/server.js";
import { attachGatewayWebSockets } from "./realtime/server.js";

import type { RealtimeServer } from "./realtime/server.js";
import type { Server } from "node:http";

export function attachInlineWebSockets(server: Server): {
	realtime: RealtimeServer | null;
	inference?: InferenceSocketServer;
} {
	const realtime = process.env.REALTIME_INLINE === "true";
	const inference = process.env.INFERENCE_WEBSOCKET === "true";
	if (isEuGatewayMode() || !(realtime || inference)) {
		return { realtime: null };
	}
	const sockets = inference ? new InferenceSocketServer() : undefined;
	const proxy = attachGatewayWebSockets(server, {
		realtime,
		inference: sockets,
	});
	return { realtime: realtime ? proxy : null, inference: sockets };
}
