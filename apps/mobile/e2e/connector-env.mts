import { isMainThread } from "node:worker_threads";

// Log workers inherit --import; loading the fixtures there would start more logs.
if (isMainThread) {
	await import("./connector-fixtures.mjs");
}
