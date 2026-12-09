export interface GuardrailTestViolation {
	action: "block" | "redact" | "warn" | "allow";
}

export interface GuardrailTestSummaryInput {
	blocked: boolean;
	rulesChecked: number;
	violations: GuardrailTestViolation[];
	classifier?: {
		questions: number;
		skipped?: boolean;
		error?: string;
	};
}

export type GuardrailTestOutcome =
	"unchecked" | "blocked" | "flagged" | "passed";

export interface GuardrailTestSummary {
	outcome: GuardrailTestOutcome;
	title: string;
	description: string;
	classifierNote: string | null;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

// The rules list shows "allow" as "warn": both let the request through.
export function guardrailActionLabel(
	action: GuardrailTestViolation["action"],
): "block" | "redact" | "warn" {
	return action === "allow" ? "warn" : action;
}

export function summarizeGuardrailTest(
	result: GuardrailTestSummaryInput,
): GuardrailTestSummary {
	const { classifier } = result;
	const classifierNote = classifier?.error
		? `The ML classifier check failed: ${classifier.error}`
		: classifier?.skipped && classifier.questions > 0
			? `${plural(classifier.questions, "ML classifier check")} skipped. Classifier rules run only on gateway requests.`
			: null;

	if (result.rulesChecked === 0) {
		return {
			outcome: "unchecked",
			title: "No rules checked",
			description:
				"The saved guardrails are turned off or have no enabled rules, so this text would pass unchecked.",
			classifierNote,
		};
	}

	const checked = plural(result.rulesChecked, "rule");
	if (result.blocked) {
		return {
			outcome: "blocked",
			title: "Blocked",
			description: `A request with this text would be rejected. ${checked} checked.`,
			classifierNote,
		};
	}

	if (result.violations.length > 0) {
		const redactions = result.violations.filter(
			(violation) => violation.action === "redact",
		).length;
		const warnings = result.violations.length - redactions;
		const findings = [
			redactions > 0 ? plural(redactions, "redaction") : null,
			warnings > 0 ? plural(warnings, "warning") : null,
		]
			.filter(Boolean)
			.join(" and ");
		return {
			outcome: "flagged",
			title: "Allowed with findings",
			description: `A request with this text would go through with ${findings}. ${checked} checked.`,
			classifierNote,
		};
	}

	return {
		outcome: "passed",
		title: "Passed",
		description: `No violations. ${checked} checked.`,
		classifierNote,
	};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Structural equality for form drafts: key order and keys holding undefined
// are ignored, so a draft equals the saved config it was built from.
export function isDeepEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) {
		return true;
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		return (
			a.length === b.length &&
			a.every((item, index) => isDeepEqual(item, b[index]))
		);
	}
	if (isPlainObject(a) && isPlainObject(b)) {
		return Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).every(
			(key) => isDeepEqual(a[key], b[key]),
		);
	}
	return false;
}
