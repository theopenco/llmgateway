import { client } from "@/api/client";

import { ABUSE_REPORT_DESCRIPTION_MAX } from "@llmgateway/shared/abuse-report";

import type { AbuseReportCategory } from "@llmgateway/shared/abuse-report";

export const supportEmail = "contact@llmgateway.io";

export const reportReasons = [
	{ id: "hate", label: "Hate or harassment", category: "other" },
	{ id: "sexual", label: "Sexual content", category: "other" },
	{ id: "violence", label: "Violence or self-harm", category: "other" },
	{ id: "child", label: "Child safety", category: "child_safety" },
	{
		id: "illegal",
		label: "Illegal or dangerous",
		category: "illegal_content",
	},
	{ id: "fraud", label: "Scam or impersonation", category: "fraud" },
	{ id: "malware", label: "Malware or hacking", category: "cyber_abuse" },
	{ id: "wrong", label: "False or misleading", category: "other" },
	{ id: "other", label: "Something else", category: "other" },
] as const satisfies readonly {
	id: string;
	label: string;
	category: AbuseReportCategory;
}[];

export type ReportReason = (typeof reportReasons)[number]["id"];

export interface ReportSubject {
	kind:
		| "reply"
		| "image"
		| "video"
		| "audio"
		| "canvas"
		| "decision"
		| "escape"
		| "skill"
		| "conversation"
		| "person";
	/** What the person sees, for example a model name or a title. */
	name: string;
	/** Identifies this content, and nothing else, for the review team. */
	reference: string;
	/** The request that made it, as the gateway logged it. */
	requestId?: string;
	/** Text sent along only when the person agrees. */
	excerpt?: string;
	url?: string;
	username?: string;
}

const kindLabels: Record<ReportSubject["kind"], string> = {
	reply: "AI reply",
	image: "AI image",
	video: "AI video",
	audio: "AI audio",
	canvas: "AI canvas",
	decision: "AI decision",
	escape: "AI game run",
	skill: "AI skill draft",
	conversation: "Shared conversation",
	person: "Public profile",
};

export function reportDescription(
	subject: ReportSubject,
	reason: ReportReason,
	note: string,
	includeContent: boolean,
) {
	const label = reportReasons.find((entry) => entry.id === reason)?.label;
	return [
		`${kindLabels[subject.kind]} reported in The Lounge for iOS.`,
		`Reason: ${label}`,
		`Subject: ${subject.name}`,
		`Reference: ${subject.reference}`,
		...(note.trim() ? [`Note: ${note.trim()}`] : []),
		...(includeContent && subject.excerpt
			? [`Reported content:\n${subject.excerpt}`]
			: []),
	]
		.join("\n")
		.slice(0, ABUSE_REPORT_DESCRIPTION_MAX);
}

export async function sendReport({
	subject,
	reason,
	note,
	includeContent,
	email,
}: {
	subject: ReportSubject;
	reason: ReportReason;
	note: string;
	includeContent: boolean;
	email?: string;
}) {
	const entry = reportReasons.find((item) => item.id === reason);
	const { data } = await client.POST("/public/abuse-reports", {
		body: {
			category: entry?.category ?? "other",
			description: reportDescription(subject, reason, note, includeContent),
			requestId: subject.requestId ?? "",
			url: subject.url ?? "",
			reporterEmail: email ?? "",
		},
	});
	if (!data?.success) {
		throw new Error("Your report was not received. Please try again.");
	}
	return data.reference;
}
