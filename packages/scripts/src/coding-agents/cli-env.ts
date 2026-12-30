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

/** What a shell, pnpm and tsx set by themselves; none of it holds a secret. */
const HARMLESS = [
	...INHERITED,
	"HOME",
	"PWD",
	"OLDPWD",
	"SHLVL",
	"_",
	"LOGNAME",
	"NODE",
	"NODE_PATH",
	"INIT_CWD",
	"__CF_USER_TEXT_ENCODING",
	"ASDF_INSTALL_PATH",
	"ASDF_INSTALL_TYPE",
	"ASDF_INSTALL_VERSION",
];
// Registry credentials can sit in npm_config_*.
const PACKAGE_MANAGER = /^p?npm_(?!.*(auth|token|pass))/i;

/**
 * Variables the harness holds without needing them. A clean child environment
 * does not hide these: a CLI runs as the same user, so it can read its parent's
 * environment with `ps`. An allow-list, because a secret can have any name.
 */
export function unneededVariables(
	source: NodeJS.ProcessEnv,
	needed: string[],
): string[] {
	const allowed = new Set([...HARMLESS, ...needed]);
	return Object.keys(source)
		.filter((name) => !allowed.has(name) && !PACKAGE_MANAGER.test(name))
		.sort();
}

/** True when the gateway runs on this machine. */
export function isLocalGateway(baseUrl: string): boolean {
	const { hostname } = new URL(baseUrl);
	return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}
