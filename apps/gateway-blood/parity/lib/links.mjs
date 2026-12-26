// Links that carry a signature over the time they were made at. Both gateways sign at another moment, so a link is
// replaced by what it says and by whether the signature holds.
import { createHash, createHmac, verify } from "node:crypto";

import { SERVICE_ACCOUNT_KEYS } from "./providers.mjs";

export const LINK_SECRET = "parity-link-secret";
/** The first of the secrets that hash keys, see dev/gateway-env.sh. */
export const HASH_SECRET = "llmgateway-dev-api-key-hash-secret";
const WEEK = 7 * 24 * 3600;

const hmac = (secret, ...parts) => {
	const mac = createHmac("sha256", secret);
	for (const part of parts) {
		mac.update(part);
	}
	return mac;
};

export function videoToken(claims, { secret = LINK_SECRET, head } = {}) {
	const encode = (value) => Buffer.from(value).toString("base64url");
	const input = `${encode(head ?? '{"alg":"HS256"}')}.${encode(JSON.stringify(claims))}`;
	return `${input}.${hmac(secret, input).digest("base64url")}`;
}

/** What signs links over jobs. */
export const jobSecret = (secret = HASH_SECRET) =>
	hmac(secret, "video-job-content:v1:", LINK_SECRET).digest("hex");

export const inAWeek = () => Math.floor(Date.now() / 1000) + WEEK;

function openToken(all, head, claims, signature) {
	const holds =
		hmac(LINK_SECRET, `${head}.${claims}`).digest("base64url") === signature;
	const said = Buffer.from(claims, "base64url")
		.toString("utf8")
		.replace(/"exp":(\d+)/, (text, exp) =>
			Math.abs(Number(exp) - inAWeek()) < 300 ? '"exp":"in a week"' : text,
		);
	return `token=<${said} ${holds ? "valid" : "invalid"}>`;
}

function openBucket(all, origin, path, query, date, rest, signature) {
	const [, y, mo, d, h, mi, s] =
		/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(date) ?? [];
	const at = Date.UTC(y, mo - 1, d, h, mi, s);
	const scope = `${y}${mo}${d}/auto/storage/goog4_request`;
	const request = `GET\n${path}\n${query}X-Goog-Date=${date}${rest}\nhost:127.0.0.1\n\nhost\nUNSIGNED-PAYLOAD`;
	const holds = verify(
		"RSA-SHA256",
		Buffer.from(
			`GOOG4-RSA-SHA256\n${date}\n${scope}\n${createHash("sha256").update(request).digest("hex")}`,
		),
		SERVICE_ACCOUNT_KEYS.publicKey,
		Buffer.from(signature, "hex"),
	);
	const isNow = Math.abs(at - Date.now()) < 300_000;
	// Google's library looks at the clock twice, and a second can begin in between.
	const said = rest.replace("X-Goog-Expires=899&", "X-Goog-Expires=900&");
	return `${origin}${path}?${query.replace(`${y}${mo}${d}`, "<today>")}X-Goog-Date=${isNow ? "<now>" : date}${said}&X-Goog-Signature=<${holds ? "valid" : "invalid"}>`;
}

/** The text with every link opened. */
export const openLinks = (text) =>
	text
		.replace(/token=([\w-]+)\.([\w-]+)\.([\w-]+)/g, openToken)
		.replace(
			/(https?:\/\/[^\s"?/]+)(\/[^\s"?]*)\?(X-Goog-Algorithm=[^\s"]*?)X-Goog-Date=(\w+)([^\s"]*?)&X-Goog-Signature=(\w+)/g,
			openBucket,
		);
