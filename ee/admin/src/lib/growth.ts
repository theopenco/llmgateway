import type { paths } from "./api/v1";

type Json<
	P extends keyof paths,
	M extends keyof paths[P],
> = paths[P][M] extends {
	responses: { 200: { content: { "application/json": infer T } } };
}
	? T
	: never;

export type GrowthOverview = Json<"/admin/growth/overview", "get">;
export type GrowthTraffic = Json<"/admin/growth/traffic", "get">;
export type GrowthCampaigns = Json<"/admin/growth/campaigns", "get">;
export type GrowthCampaign = GrowthCampaigns["campaigns"][number];
export type GrowthPlaybook = GrowthCampaigns["playbooks"][number];
export type GrowthProspects = Json<"/admin/growth/prospects", "get">;
export type GrowthProspect = GrowthProspects["prospects"][number];
export type GrowthProspectDetail = Json<"/admin/growth/prospects/{id}", "get">;
export type GrowthChannel = GrowthProspect["channel"];
export type GrowthStatus = GrowthProspect["status"];
export type GrowthMetric = GrowthOverview["metrics"][number]["metric"];

export const CHANNELS: {
	value: GrowthChannel;
	label: string;
	short: string;
}[] = [
	{ value: "cold_email", label: "Cold email", short: "Cold email" },
	{ value: "newsletter", label: "Newsletters", short: "Newsletter" },
	{ value: "directory", label: "Directories", short: "Directory" },
	{ value: "podcast", label: "Podcasts", short: "Podcast" },
	{ value: "community", label: "Communities", short: "Community" },
	{ value: "partnership", label: "Partners", short: "Partner" },
	{ value: "influencer", label: "Creators", short: "Creator" },
];

export function channelLabel(channel: GrowthChannel, short = false): string {
	const entry = CHANNELS.find((c) => c.value === channel);
	return entry ? (short ? entry.short : entry.label) : channel;
}

export const STATUSES: { value: GrowthStatus; label: string; tone: string }[] =
	[
		{ value: "new", label: "New", tone: "bg-muted text-muted-foreground" },
		{
			value: "contacted",
			label: "Contacted",
			tone: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
		},
		{
			value: "replied",
			label: "Replied",
			tone: "bg-violet-500/10 text-violet-700 dark:text-violet-300",
		},
		{
			value: "negotiating",
			label: "Negotiating",
			tone: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
		},
		{
			value: "won",
			label: "Won",
			tone: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
		},
		{
			value: "lost",
			label: "Lost",
			tone: "bg-rose-500/10 text-rose-700 dark:text-rose-300",
		},
		{
			value: "unresponsive",
			label: "No reply",
			tone: "bg-muted text-muted-foreground",
		},
		{
			value: "bounced",
			label: "Bounced",
			tone: "bg-rose-500/10 text-rose-700 dark:text-rose-300",
		},
		{
			value: "unsubscribed",
			label: "Unsubscribed",
			tone: "bg-rose-500/10 text-rose-700 dark:text-rose-300",
		},
	];

export function statusMeta(status: GrowthStatus) {
	return STATUSES.find((s) => s.value === status) ?? STATUSES[0]!;
}

export const METRICS: {
	value: GrowthMetric;
	label: string;
	hint: string;
	money?: boolean;
}[] = [
	{ value: "signups", label: "Signups", hint: "New user accounts" },
	{
		value: "activatedOrgs",
		label: "Activated orgs",
		hint: "Sent a request within 7 days of signup",
	},
	{
		value: "payingOrgs",
		label: "New paying",
		hint: "Organizations paying for the first time",
	},
	{
		value: "revenue",
		label: "Revenue",
		hint: "Gross money received",
		money: true,
	},
	{
		value: "enterpriseLeads",
		label: "Enterprise leads",
		hint: "Confirmed contact-sales requests",
	},
	{ value: "referrals", label: "Referrals", hint: "Referred organizations" },
	{
		value: "outreachSent",
		label: "Emails sent",
		hint: "Outreach sends logged",
	},
	{
		value: "outreachReplies",
		label: "Replies",
		hint: "Outreach replies logged",
	},
];

const usd = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 0,
});
const compact = new Intl.NumberFormat("en-US", {
	notation: "compact",
	maximumFractionDigits: 1,
});

export function formatMetric(metric: GrowthMetric, value: number): string {
	return metric === "revenue" ? usd.format(value) : compact.format(value);
}

/**
 * The API's error envelope carries the HTTP status; only a 403 means the role
 * may not see the resource, every other failure is a real error.
 */
export function isForbidden(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		(error as { status: unknown }).status === 403
	);
}

export function formatAudience(value: number | null): string {
	return value === null ? "—" : compact.format(value);
}

export function pctChange(current: number, previous: number): number | null {
	if (previous === 0) {
		return current === 0 ? 0 : null;
	}
	return Math.round(((current - previous) / previous) * 100);
}

export interface TemplateContext {
	firstName?: string | null;
	company?: string | null;
	name?: string | null;
	personalization?: string | null;
	link?: string | null;
	sender?: string | null;
}

/** Fills {{variable}} placeholders; unknown or empty ones stay visible. */
export function renderTemplate(
	template: string,
	context: TemplateContext,
): string {
	return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) => {
		if (!Object.hasOwn(context, key)) {
			return match;
		}
		const value: unknown = context[key as keyof TemplateContext];
		return typeof value === "string" && value.trim() ? value.trim() : match;
	});
}

export function unfilledVariables(text: string): string[] {
	return Array.from(
		new Set(Array.from(text.matchAll(/\{\{\s*(\w+)\s*\}\}/g), (m) => m[1]!)),
	);
}

export function firstNameOf(contactName: string | null): string | null {
	const first = contactName?.trim().split(/\s+/)[0];
	return first ? first : null;
}

export function trackedLink(
	channel: GrowthChannel,
	utmCampaign: string | null,
	path = "/",
): string {
	const url = new URL(path, "https://llmgateway.io");
	url.searchParams.set("utm_source", channel);
	url.searchParams.set("utm_medium", "outreach");
	if (utmCampaign) {
		url.searchParams.set("utm_campaign", utmCampaign);
	}
	return url.toString();
}

export function gmailComposeUrl(
	to: string,
	subject: string,
	body: string,
): string {
	const params = new URLSearchParams({
		view: "cm",
		fs: "1",
		to,
		su: subject,
		body,
	});
	return `https://mail.google.com/mail/?${params}`;
}

export interface ImportRow {
	name: string;
	contactName?: string;
	contactEmail?: string;
	url?: string;
	category?: string;
	audienceSize?: number;
	notes?: string;
}

const HEADER_ALIASES: Record<string, keyof ImportRow> = {
	name: "name",
	company: "name",
	newsletter: "name",
	organization: "name",
	contact: "contactName",
	contact_name: "contactName",
	full_name: "contactName",
	first_name: "contactName",
	email: "contactEmail",
	contact_email: "contactEmail",
	url: "url",
	website: "url",
	domain: "url",
	category: "category",
	industry: "category",
	audience: "audienceSize",
	subscribers: "audienceSize",
	audience_size: "audienceSize",
	notes: "notes",
	personalization: "notes",
};

// CSV records: quoted cells may hold commas, newlines and "" escapes.
function parseCsvRecords(text: string): string[][] {
	const records: string[][] = [];
	let cells: string[] = [];
	let cell = "";
	let quoted = false;
	const endRecord = () => {
		cells.push(cell);
		// A blank line is no record; a row of empty cells is one.
		if (cells.length > 1 || cells[0]!.trim()) {
			records.push(cells.map((value) => value.trim()));
		}
		cells = [];
		cell = "";
	};
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (quoted) {
			if (char === '"' && text[index + 1] === '"') {
				cell += '"';
				index++;
			} else if (char === '"') {
				quoted = false;
			} else {
				cell += char;
			}
		} else if (char === '"') {
			quoted = true;
		} else if (char === ",") {
			cells.push(cell);
			cell = "";
		} else if (char === "\n" || char === "\r") {
			if (char === "\r" && text[index + 1] === "\n") {
				index++;
			}
			endRecord();
		} else {
			cell += char;
		}
	}
	endRecord();
	return records;
}

function normalizeUrl(value: string): string | undefined {
	if (!value) {
		return undefined;
	}
	const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
	try {
		return new URL(withScheme).toString();
	} catch {
		return undefined;
	}
}

/**
 * Parses a CSV export (Apollo, Clay, a spreadsheet) with a header row. Rows
 * without a name fall back to the email's domain; rows with neither are
 * dropped.
 */
export function parseProspectCsv(text: string): {
	rows: ImportRow[];
	dropped: number;
} {
	const records = parseCsvRecords(text);
	if (records.length < 2) {
		return { rows: [], dropped: 0 };
	}
	const headers = records[0]!.map(
		(header) => HEADER_ALIASES[header.toLowerCase().replace(/[\s-]+/g, "_")],
	);
	const rows: ImportRow[] = [];
	let dropped = 0;
	for (const cells of records.slice(1)) {
		const row: Partial<ImportRow> = {};
		headers.forEach((key, index) => {
			const value = cells[index] ?? "";
			if (!key || !value || row[key] !== undefined) {
				return;
			}
			if (key === "audienceSize") {
				const parsed = Number(value.replace(/[,_\s]/g, ""));
				if (Number.isFinite(parsed) && parsed >= 0) {
					row.audienceSize = Math.round(parsed);
				}
			} else if (key === "url") {
				row.url = normalizeUrl(value);
			} else if (key === "contactEmail") {
				row.contactEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)
					? value.toLowerCase()
					: undefined;
			} else {
				row[key] = value;
			}
		});
		const name = row.name ?? row.contactEmail?.split("@")[1];
		if (!name) {
			dropped++;
			continue;
		}
		rows.push({ ...row, name });
	}
	return { rows, dropped };
}
