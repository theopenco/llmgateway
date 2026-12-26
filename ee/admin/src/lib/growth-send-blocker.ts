import type { paths } from "@/lib/api/v1";

type MailConfig =
	paths["/admin/growth/mail"]["get"]["responses"][200]["content"]["application/json"];

/** Why the Growth mail setup refuses a send now, or null. */
export function mailConfigBlocker(
	config: Pick<
		MailConfig,
		"mode" | "problem" | "mailboxProblem" | "sentToday" | "dailyLimit"
	>,
	target: { viaCrm: boolean; holdsSlot: boolean },
): string | null {
	if (config.mailboxProblem) {
		return config.mailboxProblem;
	}
	// `problem` is about the Resend sender, which CRM mail does not use.
	if (config.problem && !target.viaCrm) {
		return config.problem;
	}
	// A retry of an unresolved attempt reuses the slot it already holds.
	return config.mode === "live" &&
		config.sentToday >= config.dailyLimit &&
		!target.holdsSlot
		? `Today's limit of ${config.dailyLimit} emails is reached.`
		: null;
}
