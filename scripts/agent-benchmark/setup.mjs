import { execFileSync, spawnSync } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import {
	accessSync,
	constants,
	statSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { empryoBin, empryoRuntime, fingerprint } from "./harness.mjs";
import { workRoot } from "./redact.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const { repo, tasks } = JSON.parse(
	readFileSync(join(here, "tasks.json"), "utf8"),
);
const sh = (cmd, args, cwd, stderr = "inherit") =>
	execFileSync(cmd, args, {
		cwd,
		stdio: ["ignore", "pipe", stderr],
	}).toString();
const openssl = (args) => sh("openssl", args, undefined, "ignore");

const marker = (root, task) => join(root, "hidden", task.id, "complete.json");
function taskDigest(root, task) {
	const base = join(root, "bases", task.id);
	accessSync(join(base, "node_modules/.bin/vitest"), constants.X_OK);
	accessSync(join(base, task.testTarget), constants.R_OK);
	const hidden = task.hiddenTests.map((file) =>
		readFileSync(join(root, "hidden", task.id, file), "utf8"),
	);
	return fingerprint({ repo, task, hidden });
}
export function markTask(root, task) {
	writeFileSync(marker(root, task), JSON.stringify(taskDigest(root, task)));
}
export function taskReady(root, task) {
	try {
		return (
			readFileSync(marker(root, task), "utf8") ===
			JSON.stringify(taskDigest(root, task))
		);
	} catch (err) {
		if (["ENOENT", "EACCES", "ENOTDIR"].includes(err.code)) return false;
		throw err;
	}
}
function prepareTasks() {
	mkdirSync(workRoot, { recursive: true });
	const source = join(workRoot, "source");
	if (!existsSync(source)) {
		sh("git", ["clone", "--filter=blob:none", "--quiet", repo, source]);
	}
	for (const task of tasks) {
		const base = join(workRoot, "bases", task.id);
		if (taskReady(workRoot, task)) continue;
		rmSync(marker(workRoot, task), { force: true });
		rmSync(base, { recursive: true, force: true });
		mkdirSync(base, { recursive: true });
		const archive = execFileSync("git", ["archive", `${task.fixCommit}^`], {
			cwd: source,
			maxBuffer: 64 * 1024 * 1024,
		});
		execFileSync("tar", ["-x", "-C", base], { input: archive });
		sh("bun", ["install", "--frozen-lockfile"], base);
		for (const file of task.hiddenTests) {
			const hidden = join(workRoot, "hidden", task.id, file);
			mkdirSync(dirname(hidden), { recursive: true });
			writeFileSync(
				hidden,
				sh("git", ["show", `${task.fixCommit}:${file}`], source),
			);
		}
		markTask(workRoot, task);
		console.log(`prepared ${task.id} at ${task.fixCommit}^`);
	}
}

export function certificatesValid(certs, now = Date.now()) {
	try {
		const readPair = (name) => {
			const cert = new X509Certificate(
				readFileSync(join(certs, `${name}.crt`)),
			);
			const key = createPrivateKey({
				key: readFileSync(join(certs, `${name}-private.key`)),
				passphrase: "",
			});
			if (
				!cert.checkPrivateKey(key) ||
				cert.validFromDate.getTime() > now ||
				cert.validToDate.getTime() <= now + 86400000
			)
				return null;
			return cert;
		};
		const ca = readPair("ca");
		const leaf = readPair("leaf");
		return Boolean(
			ca?.ca &&
			leaf &&
			!leaf.ca &&
			ca.verify(ca.publicKey) &&
			leaf.checkHost("api.llmgateway.io") &&
			leaf.checkIssued(ca) &&
			leaf.verify(ca.publicKey),
		);
	} catch (err) {
		if (err.code === "ENOENT") return false;
		console.warn("Cannot verify local certificates:", err.code);
		return false;
	}
}
export function ensureCertificates(certs) {
	if (certificatesValid(certs)) return;
	mkdirSync(certs, { recursive: true });
	const caKey = join(certs, "ca-private.key");
	const leafKey = join(certs, "leaf-private.key");
	openssl([
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		caKey,
		"-out",
		join(certs, "ca.crt"),
		"-days",
		"30",
		"-subj",
		"/CN=Agent Benchmark Local CA",
		"-addext",
		"basicConstraints=critical,CA:TRUE",
		"-addext",
		"keyUsage=critical,keyCertSign,cRLSign",
	]);
	openssl([
		"req",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		leafKey,
		"-out",
		join(certs, "leaf.csr"),
		"-subj",
		"/CN=api.llmgateway.io",
	]);
	writeFileSync(
		join(certs, "leaf.ext"),
		"subjectAltName=DNS:api.llmgateway.io\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n",
	);
	openssl([
		"x509",
		"-req",
		"-in",
		join(certs, "leaf.csr"),
		"-CA",
		join(certs, "ca.crt"),
		"-CAkey",
		caKey,
		"-CAcreateserial",
		"-out",
		join(certs, "leaf.crt"),
		"-days",
		"30",
		"-extfile",
		join(certs, "leaf.ext"),
	]);
	if (!certificatesValid(certs))
		throw new Error("Invalid local proxy certificates");
	console.log(`generated a local CA in ${certs}`);
}
export function linkRuntime(home) {
	const empryoHome = join(home, ".empryo");
	mkdirSync(empryoHome, { recursive: true });
	for (const dir of [
		"bin",
		"native",
		"wasm",
		"engines",
		"installs",
		"deps",
		"opentui-assets",
		"locales",
	]) {
		if (existsSync(join(empryoRuntime, dir))) {
			symlinkSync(join(empryoRuntime, dir), join(empryoHome, dir));
		}
	}
	return empryoHome;
}
export function indexed(task) {
	return (
		(statSync(join(workRoot, "bases", task.id, ".empryo/genome.db"), {
			throwIfNoEntry: false,
		})?.size ?? 0) > 0
	);
}
if (import.meta.main) {
	prepareTasks();
	ensureCertificates(join(workRoot, "certs"));
	for (const task of tasks) {
		const base = join(workRoot, "bases", task.id);
		const index = join(base, ".empryo");
		if (!existsSync(empryoBin) || indexed(task)) continue;
		const home = mkdtempSync(join(workRoot, "empryo-index-"));
		try {
			const empryoHome = linkRuntime(home);
			const proc = spawnSync(
				empryoBin,
				[
					"--headless",
					"--json",
					"--mode",
					"auto",
					"--model",
					"llmgateway/claude-opus-5-5",
					"--cwd",
					base,
					"index",
				],
				{
					cwd: base,
					env: {
						PATH: process.env.PATH,
						HOME: home,
						EMPRYO_HOME: empryoHome,
						EMPRYO_TELEMETRY: "0",
						LLM_GATEWAY_API_KEY: "index-only",
					},
					stdio: "ignore",
					timeout: 120000,
					killSignal: "SIGKILL",
				},
			);
			if (proc.error) throw proc.error;
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
		if (!indexed(task)) {
			throw new Error(`Empryo did not index ${task.id}`);
		}
		for (const entry of readdirSync(index)) {
			if (!entry.startsWith("genome.db")) {
				rmSync(join(index, entry), { recursive: true, force: true });
			}
		}
		console.log(`indexed ${task.id} for Empryo`);
	}
	console.log(`ready: ${workRoot}`);
}
