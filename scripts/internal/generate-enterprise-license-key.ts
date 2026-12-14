import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

function value(args: string[], flag: string): string {
	const index = args.indexOf(flag);
	const found = index >= 0 ? args[index + 1] : undefined;
	if (!found || found.startsWith("--")) {
		throw new Error(`${flag} is required`);
	}
	return found;
}

function main(): void {
	const args = process.argv.slice(2);
	const keyId = value(args, "--key-id");
	if (!/^[A-Za-z0-9._-]+$/.test(keyId)) {
		throw new Error("--key-id may only contain letters, digits, '.', '_', '-'");
	}
	const outDir = resolve(value(args, "--out-dir"));
	mkdirSync(outDir, { recursive: true, mode: 0o700 });

	const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-65");
	const privateKeyFile = join(outDir, `${keyId}-ml-dsa-65.private.pem`);
	// `wx` refuses to replace an existing key: licences signed with it would
	// stop verifying.
	writeFileSync(
		privateKeyFile,
		privateKey.export({ type: "pkcs8", format: "pem" }),
		{ flag: "wx", mode: 0o600 },
	);

	process.stderr.write(`Private key written to ${privateKeyFile}\n`);
	process.stdout.write(
		publicKey.export({ type: "spki", format: "pem" }).toString(),
	);
}

try {
	main();
} catch (error) {
	process.stderr.write(
		`${error instanceof Error ? error.message : String(error)}\n`,
	);
	process.exitCode = 1;
}
