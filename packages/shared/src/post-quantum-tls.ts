import { Agent, setGlobalDispatcher } from "undici";

export const POST_QUANTUM_TLS_GROUPS =
	"X25519MLKEM768:SecP256r1MLKEM768:SecP384r1MLKEM1024";

export function isPostQuantumOnlyTlsEnabled(): boolean {
	return process.env.UPSTREAM_TLS_POST_QUANTUM_ONLY === "true";
}

/**
 * Node offers the X25519MLKEM768 hybrid key exchange by default and falls back
 * to a classical group when the other side lacks it, which leaves that traffic
 * open to being recorded now and decrypted by a future quantum computer. With
 * UPSTREAM_TLS_POST_QUANTUM_ONLY=true only hybrid ML-KEM groups are offered, so
 * the handshake with such a host fails instead.
 */
export function postQuantumOnlyTls(): {
	ecdhCurve?: string;
	minVersion?: "TLSv1.3";
} {
	return isPostQuantumOnlyTlsEnabled()
		? { ecdhCurve: POST_QUANTUM_TLS_GROUPS, minVersion: "TLSv1.3" }
		: {};
}

/**
 * For processes without a dispatcher of their own: makes every `fetch` in the
 * process post-quantum only when the flag is set. Clients that open their own
 * sockets (Stripe's SDK, Google Cloud clients, Redis, Postgres) are not affected. Returns the
 * installed Agent.
 */
export function installPostQuantumOnlyDispatcher(): Agent | null {
	if (!isPostQuantumOnlyTlsEnabled()) {
		return null;
	}
	const agent = new Agent({ connect: postQuantumOnlyTls() });
	setGlobalDispatcher(agent);
	return agent;
}
