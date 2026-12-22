import { delimiter, dirname } from "node:path";

/** The only variables a CLI inherits from the developer's shell. */
const INHERITED = ["PATH", "TMPDIR", "LANG", "LC_ALL", "TERM", "USER", "SHELL"];

/**
 * Environment for a CLI that runs with approvals off: every command the model
 * runs can read it, and its output goes to the provider and the transcripts.
 * So nothing is inherited beyond `INHERITED`, and `HOME` is the CLI's isolated
 * home, because a login shell would load secrets from the real one.
 */
export function buildCliEnv(
	source: NodeJS.ProcessEnv,
	cli: { home: string; cwd: string; vars: Record<string, string> },
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name of INHERITED) {
		const value = source[name];
		if (value !== undefined) {
			env[name] = value;
		}
	}
	return {
		...env,
		// A version manager's node shim needs the real HOME, so put node itself first.
		PATH: [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter),
		HOME: cli.home,
		// Some CLIs resolve the project from $PWD rather than the process cwd.
		PWD: cli.cwd,
		...cli.vars,
	};
}

const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|CREDENTIAL|DATABASE_URL|DSN/i;

/**
 * Secret-looking variables the harness holds without needing them. A clean child
 * environment does not hide these: a CLI runs as the same user, so it can read
 * its parent's environment with `ps`.
 */
export function unneededSecrets(
	source: NodeJS.ProcessEnv,
	needed: string[],
): string[] {
	return Object.keys(source)
		.filter((name) => SECRET_NAME.test(name) && !needed.includes(name))
		.sort();
}

/** True when the gateway runs on this machine. */
export function isLocalGateway(baseUrl: string): boolean {
	const { hostname } = new URL(baseUrl);
	return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}
