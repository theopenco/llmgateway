import { readFileSync } from "node:fs";

import type { ConnectionOptions } from "node:tls";

/**
 * TLS options for a Redis connection, read from `<prefix>_TLS` and
 * `<prefix>_TLS_CA_FILE`. TLS 1.3 is required so the connection uses Node's
 * default key-exchange groups, which lead with the post-quantum hybrid
 * X25519MLKEM768 when the server supports it.
 */
export function redisTlsOptions(prefix: "REDIS" | "STORAGE_REDIS"): {
	tls?: ConnectionOptions;
} {
	if (process.env[`${prefix}_TLS`] !== "true") {
		return {};
	}
	const caFile = process.env[`${prefix}_TLS_CA_FILE`];
	return {
		tls: {
			minVersion: "TLSv1.3",
			...(caFile ? { ca: readFileSync(caFile) } : {}),
		},
	};
}
