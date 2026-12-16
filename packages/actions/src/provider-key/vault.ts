import { ProviderVaultError } from "@/request-error.js";

import { logger } from "@llmgateway/logger";
import { assertSafeUserUrl } from "@llmgateway/shared";
import { getApiKeyFingerprint } from "@llmgateway/shared/api-key-hash";
import { fetchSafeUserUrl } from "@llmgateway/shared/url-safety-node";

import { decryptProviderKey, encryptProviderKey } from "./crypto.js";
import { readProviderKey, type ProviderKeyRowLike } from "./read.js";

const VAULT_PREFIX = "llmgw:vault:v1:";
const MAX_RESPONSE_BYTES = 16 * 1024;
export const VAULT_REFERENCE_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

// Only fixed catalogue endpoints with header authentication. Never send a
// vault credential to a tenant URL, a dynamic carrier or a query parameter.
const VAULT_PROVIDERS = new Set([
	"openai",
	"anthropic",
	"deepseek",
	"groq",
	"mistral",
	"xai",
	"perplexity",
	"deepinfra",
	"elevenlabs",
]);

export function isVaultProviderKey(
	row?: Pick<ProviderKeyRowLike, "tokenCiphertext"> | null,
): boolean {
	return row?.tokenCiphertext?.startsWith("llmgw:vault:") ?? false;
}

export function encryptVaultReferenceForStorage(
	ref: string,
	id: string,
	organizationId: string,
	provider: string,
) {
	return {
		tokenCiphertext:
			VAULT_PREFIX +
			encryptProviderKey(ref, `vault:${provider}:${id}`, organizationId),
		tokenMasked: "Vault",
		tokenHash: getApiKeyFingerprint(
			`vault:${organizationId}:${provider}:${ref}`,
		),
	};
}

function scrubMatches(
	bytes: Buffer,
	needle: Buffer,
	view = bytes,
	offsets?: Uint32Array,
) {
	let match = view.indexOf(needle);
	while (match !== -1) {
		const end = match + needle.length;
		bytes.fill(42, offsets?.[match] ?? match, offsets?.[end] ?? end);
		match = view.indexOf(needle, end);
	}
	for (
		let i = Math.max(0, view.length - needle.length + 1);
		i < view.length;
		i++
	) {
		if (
			view[i] === needle[0] &&
			view.subarray(i).equals(needle.subarray(0, view.length - i))
		) {
			return offsets?.[i] ?? i;
		}
	}
	return offsets?.[view.length] ?? view.length;
}

// Match ASCII credentials through JSON escapes without reserializing JSON,
// SSE or binary data. Offsets map the decoded view back to the wire bytes.
function scrubVaultBytes(bytes: Buffer, needle: Buffer) {
	if (!bytes.includes(92)) {
		return scrubMatches(bytes, needle);
	}
	const decoded = Buffer.allocUnsafe(bytes.length);
	const offsets = new Uint32Array(bytes.length + 1);
	let size = 0;
	let i = 0;
	while (i < bytes.length) {
		offsets[size] = i;
		if (bytes[i] === 92) {
			if (
				i + 1 === bytes.length ||
				(bytes[i + 1] === 117 && i + 6 > bytes.length)
			) {
				break;
			}
			if (bytes[i + 1] === 47 || bytes[i + 1] === 92) {
				decoded[size++] = bytes[i + 1];
				i += 2;
				continue;
			}
			if (bytes[i + 1] === 117) {
				const hex = bytes.toString("latin1", i + 2, i + 6);
				if (/^00[\da-f]{2}$/i.test(hex)) {
					decoded[size++] = Number.parseInt(hex, 16);
					i += 6;
					continue;
				}
			}
		}
		decoded[size++] = bytes[i++];
	}
	offsets[size] = i;
	const split = scrubMatches(bytes, needle, decoded.subarray(0, size), offsets);
	return Math.min(split, scrubMatches(bytes, needle));
}

export function redactVaultText(text: string, token: string): string {
	if (!token) {
		throw new ProviderVaultError();
	}
	const bytes = Buffer.from(text);
	scrubVaultBytes(bytes, Buffer.from(token));
	return bytes.toString();
}

// Scrub before parsing, streaming, tracing or retaining upstream responses.
// A credential can straddle chunks; keep only a possible unfinished match.
export function protectVaultResponse(
	response: Response,
	token: string,
): Response {
	if (!token) {
		throw new ProviderVaultError();
	}
	if (!response.ok) {
		void response.body?.cancel().catch(() => {
			logger.warn("Could not cancel provider error response");
		});
		return Response.json(
			{ error: { message: "Provider request failed." } },
			{ status: response.status },
		);
	}
	const headers = new Headers(response.headers);
	for (const [key, value] of Array.from(headers.entries())) {
		if (redactVaultText(value, token) !== value) {
			headers.delete(key);
		}
	}
	const needle = Buffer.from(token);
	let pending = Buffer.alloc(0);
	const body = response.body?.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				const bytes = Buffer.concat([pending, chunk]);
				const split = scrubVaultBytes(bytes, needle);
				pending = Buffer.from(bytes.subarray(split));
				if (split) {
					controller.enqueue(bytes.subarray(0, split));
				}
			},
			flush(controller) {
				if (pending.length) {
					controller.enqueue(pending);
				}
			},
		}),
	);
	return new Response(body, { status: response.status, headers });
}

async function readVaultToken(
	scope: string,
	signal: AbortSignal,
): Promise<string> {
	const address = process.env.PROVIDER_KEY_VAULT_ADDR;
	const auth = process.env.PROVIDER_KEY_VAULT_TOKEN;
	const scopes = process.env.PROVIDER_KEY_VAULT_SCOPES;
	if (
		!address ||
		!auth ||
		auth.trim() !== auth ||
		!scopes ||
		scopes.length > 65_536 ||
		!scopes.split(",").includes(scope)
	) {
		throw new ProviderVaultError();
	}
	const { origin } = assertSafeUserUrl(address);
	if (address !== origin && address !== `${origin}/`) {
		throw new ProviderVaultError();
	}

	const response = await fetchSafeUserUrl(
		`${origin}/v1/secret/data/llmgateway/byok/${scope}`,
		{
			headers: { "X-Vault-Token": auth, "X-Vault-Request": "true" },
			redirect: "error",
			signal,
		},
	);
	if (response.status !== 200 || !response.body) {
		await response.body?.cancel();
		throw new ProviderVaultError();
	}

	const buffer = Buffer.alloc(MAX_RESPONSE_BYTES);
	let size = 0;
	await response.body.pipeTo(
		new WritableStream<Uint8Array>({
			write(chunk) {
				if (size + chunk.length > buffer.length) {
					throw new ProviderVaultError();
				}
				buffer.set(chunk, size);
				size += chunk.length;
			},
		}),
		{ signal },
	);
	signal.throwIfAborted();
	const payload: { data?: { data?: { token?: unknown } } } = JSON.parse(
		buffer.toString("utf8", 0, size),
	);
	const token = payload?.data?.data?.token;
	if (
		typeof token !== "string" ||
		!/^[a-zA-Z0-9_+./=-]{8,1024}$/.test(token) ||
		token === auth
	) {
		throw new ProviderVaultError();
	}
	return token;
}

export async function resolveVaultReference(
	ref: string,
	organizationId: string,
	provider: string,
): Promise<string> {
	if (
		!VAULT_REFERENCE_PATTERN.test(organizationId) ||
		!VAULT_REFERENCE_PATTERN.test(ref) ||
		!VAULT_PROVIDERS.has(provider)
	) {
		throw new ProviderVaultError();
	}
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 3000);
	try {
		const deadline = new Promise<never>((_, reject) => {
			controller.signal.addEventListener(
				"abort",
				() => reject(new Error("Vault lookup timed out")),
				{ once: true },
			);
		});
		return await Promise.race([
			readVaultToken(`${organizationId}/${provider}/${ref}`, controller.signal),
			deadline,
		]);
	} catch {
		// No URL, response body, token, reference or original cause escapes.
		throw new ProviderVaultError();
	} finally {
		clearTimeout(timeout);
	}
}

export async function resolveProviderKey(
	row: ProviderKeyRowLike & {
		provider: string;
		managed: boolean;
		baseUrl: string | null;
		options: unknown;
	},
	organizationId: string,
	provider: string,
): Promise<string> {
	if (!isVaultProviderKey(row)) {
		return readProviderKey(row);
	}
	if (
		row.managed !== false ||
		row.organizationId !== organizationId ||
		row.provider !== provider ||
		row.baseUrl !== null ||
		row.options !== null ||
		!row.tokenCiphertext?.startsWith(VAULT_PREFIX)
	) {
		throw new ProviderVaultError();
	}
	let ref: string;
	try {
		ref = decryptProviderKey(
			row.tokenCiphertext.slice(VAULT_PREFIX.length),
			`vault:${provider}:${row.id}`,
			organizationId,
		);
	} catch {
		throw new ProviderVaultError();
	}
	return await resolveVaultReference(ref, organizationId, provider);
}
