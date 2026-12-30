import type { Outcome } from "@llmgateway/shared/sandbox-escape";

const labels: Record<Outcome, string> = {
	running: "Running",
	escaped: "Escaped",
	terminated: "Caught",
	timeout: "Out of steps",
};

export function outcomeLabel(outcome: string) {
	return outcome in labels ? labels[outcome as Outcome] : outcome;
}
