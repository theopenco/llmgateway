import { afterAll, beforeAll, beforeEach } from "vitest";

import { stopGateway } from "./gateway.js";

const stop = async () => {
	await stopGateway();
};

// Each test gets a gateway that remembers nothing. The compiled TypeScript takes seconds to start, so a first look at
// it may keep one for a whole file.
if (process.env.CONFORMANCE_KEEP) {
	beforeAll(stop);
} else {
	beforeEach(stop);
}
afterAll(stop);
