import { isIP } from "node:net";
import { connect } from "node:tls";

import { isRefusedUrlError } from "@llmgateway/shared";
import { POST_QUANTUM_TLS_GROUPS } from "@llmgateway/shared/post-quantum-tls";

import type { ConnectionOptions } from "node:tls";

export type PostQuantumTlsProbe =
	| { status: "post-quantum"; host: string; group: string }
	| { status: "classical"; host: string; group: string; protocol: string }
	| { status: "unreachable"; host: string; error: string }
	| { status: "insecure"; host: string };

export interface PostQuantumTlsProbeOptions {
	/** Pins tenant-supplied hosts to public addresses. */
	lookup?: ConnectionOptions["lookup"];
	/** Extra TLS options, e.g. a test CA. */
	tls?: ConnectionOptions;
	timeoutMs?: number;
	attempts?: number;
	retryDelayMs?: number;
}

type Handshake =
	{ ok: true; group: string; protocol: string } | { ok: false; error: string };

function handshake(
	host: string,
	port: number,
	options: ConnectionOptions,
	timeoutMs: number,
): Promise<Handshake> {
	return new Promise((resolve, reject) => {
		const socket = connect(
			{
				host,
				port,
				...(isIP(host) ? {} : { servername: host }),
				...options,
			},
			() => {
				const info = socket.getEphemeralKeyInfo();
				const group =
					info && "name" in info && typeof info.name === "string"
						? info.name
						: "unknown";
				const protocol = socket.getProtocol() ?? "unknown";
				socket.destroy();
				resolve({ ok: true, group, protocol });
			},
		);
		socket.setTimeout(timeoutMs, () => {
			socket.destroy(new Error("timed out"));
		});
		socket.on("error", (error: NodeJS.ErrnoException) => {
			if (isRefusedUrlError(error)) {
				reject(error);
				return;
			}
			resolve({ ok: false, error: error.code ?? error.message });
		});
	});
}

/**
 * Whether an HTTPS endpoint negotiates a post-quantum hybrid ML-KEM key
 * exchange. A refused hybrid-only handshake looks like a network error, so a
 * host counts as classical only when a default handshake on the same attempt
 * succeeds with a classical group, on every attempt. Rejects with the
 * `RefusedUrlError` of `lookup`.
 */
export async function probePostQuantumTls(
	endpoint: string,
	options: PostQuantumTlsProbeOptions = {},
): Promise<PostQuantumTlsProbe> {
	const url = new URL(endpoint);
	const host = url.hostname.replace(/^\[|\]$/g, "");
	if (url.protocol !== "https:") {
		return { status: "insecure", host };
	}
	const port = Number(url.port) || 443;
	const timeoutMs = options.timeoutMs ?? 10_000;
	const attempts = options.attempts ?? 3;
	const base: ConnectionOptions = {
		...options.tls,
		...(options.lookup ? { lookup: options.lookup } : {}),
	};
	const groups = POST_QUANTUM_TLS_GROUPS.split(":");
	let last: PostQuantumTlsProbe = { status: "unreachable", host, error: "" };
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (attempt > 0) {
			await new Promise((resolve) =>
				setTimeout(resolve, options.retryDelayMs ?? 2_000),
			);
		}
		const hybrid = await handshake(
			host,
			port,
			{ ...base, ecdhCurve: POST_QUANTUM_TLS_GROUPS, minVersion: "TLSv1.3" },
			timeoutMs,
		);
		if (hybrid.ok) {
			return { status: "post-quantum", host, group: hybrid.group };
		}
		const fallback = await handshake(host, port, base, timeoutMs);
		if (!fallback.ok) {
			// An earlier classical handshake is better evidence than a blip.
			if (last.status !== "classical") {
				last = { status: "unreachable", host, error: fallback.error };
			}
			continue;
		}
		if (groups.includes(fallback.group)) {
			return { status: "post-quantum", host, group: fallback.group };
		}
		last = {
			status: "classical",
			host,
			group: fallback.group,
			protocol: fallback.protocol,
		};
	}
	return last;
}
