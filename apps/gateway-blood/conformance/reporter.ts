import { appendFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";

import type { Reporter, TestCase, TestModule } from "vitest/node";

const OUT = process.env.CONFORMANCE_OUT ?? "conformance.jsonl";

const nameOf = (module: TestModule) =>
	relative("apps/gateway/src", module.moduleId);

function write(line: object): void {
	appendFileSync(OUT, `${JSON.stringify(line)}\n`);
}

/** One line per test as soon as it is over, so that a run that is cut short still says something. */
export default class Lines implements Reporter {
	public onInit(): void {
		writeFileSync(OUT, "");
	}

	public onTestCaseResult(test: TestCase): void {
		const { state, errors } = test.result();
		write({
			file: nameOf(test.module),
			test: test.fullName,
			state,
			ms: Math.round(test.diagnostic()?.duration ?? 0),
			error: errors?.[0]?.message.replace(/\s+/g, " ").slice(0, 400),
		});
	}

	/** A file that could not be loaded has no tests to report. */
	public onTestModuleEnd(module: TestModule): void {
		for (const error of module.errors()) {
			write({
				file: nameOf(module),
				test: "",
				state: "failed",
				error: error.message.slice(0, 400),
			});
		}
	}
}
