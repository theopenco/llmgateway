/**
 * ML-KEM as OpenSSL does it: for given seeds the public key, a ciphertext and its secret, and the secret of the
 * same ciphertext with one bit changed. Needs OpenSSL 3.5 or newer.
 *
 * Usage: TESTDATA=<folder> node golden/tls/mlkem.mjs
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "mlkem-"));
const openssl = (...args) =>
	execFileSync("openssl", args, {
		cwd: folder,
		stdio: ["ignore", "pipe", "pipe"],
	});

const cases = [];
for (const size of [768, 1024]) {
	for (let i = 0; i < 4; i++) {
		const seed = createHash("sha512").update(`${size} ${i}`).digest("hex");
		openssl(
			"genpkey",
			"-algorithm",
			`ML-KEM-${size}`,
			"-pkeyopt",
			`hexseed:${seed}`,
			"-out",
			"key.pem",
		);
		const spki = openssl(
			"pkey",
			"-in",
			"key.pem",
			"-pubout",
			"-outform",
			"DER",
		);
		const publicKey = spki.subarray(spki.length - (size === 768 ? 1184 : 1568));
		openssl(
			"pkeyutl",
			"-encap",
			"-inkey",
			"key.pem",
			"-out",
			"cipher",
			"-secret",
			"secret",
		);
		const cipher = readFileSync(join(folder, "cipher"));
		const secret = readFileSync(join(folder, "secret")).toString("hex");
		const changed = (i * 397) % cipher.length;
		const wrong = Buffer.from(cipher);
		wrong[changed] ^= 1 << i;
		writeFileSync(join(folder, "wrong"), wrong);
		openssl(
			"pkeyutl",
			"-decap",
			"-inkey",
			"key.pem",
			"-in",
			"wrong",
			"-secret",
			"other",
		);
		cases.push({
			size,
			seed,
			public: createHash("sha256").update(publicKey).digest("hex"),
			cipher: cipher.toString("hex"),
			secret,
			changed,
			bit: i,
			other: readFileSync(join(folder, "other")).toString("hex"),
		});
	}
}
rmSync(folder, { recursive: true });
writeFileSync(
	join(process.env.TESTDATA, "tls-mlkem.json"),
	`${JSON.stringify(cases)}\n`,
);
