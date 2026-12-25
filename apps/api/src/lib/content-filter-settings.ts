import { isDeepStrictEqual } from "node:util";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { listAdminProviders } from "@/lib/admin-providers.js";
import { assertSettingsCoverEveryKind } from "@/lib/internal-check-coverage.js";

import { logPlatformAuditEvent } from "@llmgateway/audit";
import {
	db,
	sql,
	tables,
	type ContentFilterSettingsAuditMetadata,
} from "@llmgateway/db";
import {
	CONTENT_FILTER_SETTING_ID,
	contentFilterSettingsSchema,
	EU_CONTENT_FILTER_SETTING_ID,
	parseContentFilterSettings,
	parseEuContentFilterSettings,
	toEuContentFilterSettings,
	type ContentFilterSettings,
	type EuContentFilterSettingsInput,
} from "@llmgateway/shared";

export async function getContentFilterSettings(
	executor: Pick<typeof db, "query"> = db,
): Promise<ContentFilterSettings> {
	const setting = await executor.query.systemSetting.findFirst({
		where: { id: CONTENT_FILTER_SETTING_ID },
	});
	return parseContentFilterSettings(setting?.value);
}

/** Settings of the EU gateway (`content_filter_eu`), always normalized. */
export async function getEuContentFilterSettings(): Promise<ContentFilterSettings> {
	const setting = await db.query.systemSetting.findFirst({
		where: { id: EU_CONTENT_FILTER_SETTING_ID },
	});
	return parseEuContentFilterSettings(setting?.value);
}

const PROVIDER_LISTS = [
	"providerIds",
	"enforceProviderIds",
	"devPassEnforceProviderIds",
] as const;

const providerEditSchema = z.strictObject({
	add: z.array(z.string()).optional(),
	remove: z.array(z.string()).optional(),
});

/** Ids an admin added to or removed from each stored list. */
export const contentFilterProviderEditsSchema = z
	.strictObject({
		providerIds: providerEditSchema,
		enforceProviderIds: providerEditSchema,
		devPassEnforceProviderIds: providerEditSchema,
	} satisfies Record<(typeof PROVIDER_LISTS)[number], z.ZodType>)
	.partial();

export type ContentFilterProviderEdits = z.infer<
	typeof contentFilterProviderEditsSchema
>;

/**
 * The lists to store. A stored id leaves a list only when an edit removes it:
 * with edits the stored lists are the base and lists sent along are ignored;
 * without, a whole list that lacks a stored id is refused, because the page
 * behind it may never have shown that id.
 */
function editProviderLists(
	stored: ContentFilterSettings,
	input: ContentFilterSettings,
	edits: ContentFilterProviderEdits | undefined,
	knownIds: ReadonlySet<string>,
): ContentFilterSettings {
	const accepted = new Set([
		...knownIds,
		...PROVIDER_LISTS.flatMap((list) => stored[list]),
	]);
	const edited = { ...input };
	const missing = new Set<string>();
	const unknown = new Set<string>();
	for (const list of PROVIDER_LISTS) {
		const removed = new Set(edits?.[list]?.remove);
		const next = new Set([
			...(edits ? stored : input)[list],
			...(edits?.[list]?.add ?? []),
		]);
		for (const id of stored[list]) {
			if (!next.has(id) && !removed.has(id)) {
				missing.add(id);
			}
		}
		edited[list] = [...next].filter((id) => !removed.has(id));
		for (const id of edited[list]) {
			if (!accepted.has(id)) {
				unknown.add(id);
			}
		}
	}
	if (unknown.size > 0) {
		throw new HTTPException(400, {
			message: `Unknown provider id(s): ${[...unknown].join(", ")}`,
		});
	}
	if (missing.size > 0) {
		throw new HTTPException(409, {
			message: `This save would remove stored provider id(s): ${[...missing].join(", ")}. Reload the page and remove them there if you mean to.`,
		});
	}
	return edited;
}

/** Drop duplicates and choices that have no effect. */
function cleanContentFilterSettings(
	input: ContentFilterSettings,
): ContentFilterSettings {
	return contentFilterSettingsSchema.parse({
		...input,
		// Nothing is selected while every violation blocks.
		additionalBlockGroups:
			input.blockGroups === null
				? []
				: [...new Set(input.additionalBlockGroups)],
		// The deciding classifier never shadows itself.
		shadowClassifiers: [...new Set(input.shadowClassifiers)].filter(
			(classifier) => classifier !== input.classifier,
		),
	});
}

// Through the uncached client: the gateways re-read the row within the
// minute their cached copy lives.
async function storeContentFilterSettings(
	id: string,
	settings: ContentFilterSettings,
	executor: Pick<typeof db, "insert">,
): Promise<void> {
	const value = JSON.stringify(settings);
	await executor
		.insert(tables.systemSetting)
		.values({ id, enabled: settings.enabled, value })
		.onConflictDoUpdate({
			target: tables.systemSetting.id,
			set: { enabled: settings.enabled, value, updatedAt: new Date() },
		});
}

function auditMetadata(
	actorEmail: string,
	stored: ContentFilterSettings,
	saved: ContentFilterSettings,
): ContentFilterSettingsAuditMetadata {
	const metadata: ContentFilterSettingsAuditMetadata = {
		actorEmail,
		changes: {},
		providers: {},
	};
	const lists: readonly string[] = PROVIDER_LISTS;
	for (const key of contentFilterSettingsSchema.keyof().options) {
		if (!lists.includes(key) && !isDeepStrictEqual(stored[key], saved[key])) {
			metadata.changes[key] = {
				old: stored[key] ?? null,
				new: saved[key] ?? null,
			};
		}
	}
	for (const list of PROVIDER_LISTS) {
		const added = saved[list].filter((id) => !stored[list].includes(id));
		const removed = stored[list].filter((id) => !saved[list].includes(id));
		if (added.length > 0 || removed.length > 0) {
			metadata.providers[list] = {
				old: stored[list],
				new: saved[list],
				added,
				removed,
			};
		}
	}
	return metadata;
}

export interface ContentFilterSettingsSave {
	/** The admin who saves. */
	actor: { id: string; email: string };
	providerEdits?: ContentFilterProviderEdits;
}

/**
 * Merge a save onto the stored settings and audit it. One save at a time: a
 * merge onto a stale read would revert another save.
 */
async function saveContentFilterSettings(
	id: string,
	{ actor, providerEdits }: ContentFilterSettingsSave,
	parse: (value: string | null | undefined) => ContentFilterSettings,
	merge: (stored: ContentFilterSettings) => ContentFilterSettings,
): Promise<ContentFilterSettings> {
	const knownIds = new Set((await listAdminProviders()).map((p) => p.id));
	return await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${`system-setting:${id}`}))`,
		);
		const row = await tx.query.systemSetting.findFirst({ where: { id } });
		const stored = parse(row?.value);
		const settings = cleanContentFilterSettings(
			editProviderLists(stored, merge(stored), providerEdits, knownIds),
		);
		// The EU gateway calls neither OpenAI nor TypeSafe, whatever is stored.
		if (id !== EU_CONTENT_FILTER_SETTING_ID) {
			await assertSettingsCoverEveryKind(tx, stored, settings);
		}
		await storeContentFilterSettings(id, settings, tx);
		await logPlatformAuditEvent(
			{
				userId: actor.id,
				action: "content_filter_settings.update",
				resourceType: "system_setting",
				resourceId: id,
				metadata: auditMetadata(actor.email, stored, settings),
			},
			tx,
		);
		return settings;
	});
}

export async function setContentFilterSettings(
	save: ContentFilterSettingsSave,
	merge: (stored: ContentFilterSettings) => ContentFilterSettings,
): Promise<ContentFilterSettings> {
	return await saveContentFilterSettings(
		CONTENT_FILTER_SETTING_ID,
		save,
		parseContentFilterSettings,
		merge,
	);
}

/**
 * Merge the editable EU fields onto the stored EU settings; omitted fields
 * keep their value. The stored value is normalized to the internal classifier.
 */
export async function setEuContentFilterSettings(
	save: ContentFilterSettingsSave,
	input: EuContentFilterSettingsInput,
): Promise<ContentFilterSettings> {
	const defined = Object.fromEntries(
		Object.entries(input).filter(([, value]) => value !== undefined),
	) as EuContentFilterSettingsInput;
	return await saveContentFilterSettings(
		EU_CONTENT_FILTER_SETTING_ID,
		save,
		parseEuContentFilterSettings,
		(stored) => toEuContentFilterSettings({ ...stored, ...defined }),
	);
}

/**
 * Every provider an admin can choose, and every stored id, with its flags for
 * the admin page. A stored id no source knows is listed as `unknown`.
 */
export async function listContentFilterProviders(
	settings: ContentFilterSettings,
) {
	const known = await listAdminProviders();
	const knownIds = new Set(known.map(({ id }) => id));
	const unknownIds = new Set(
		PROVIDER_LISTS.flatMap((list) => settings[list]).filter(
			(id) => !knownIds.has(id),
		),
	);
	// An inactive provider's count is left over from when it was active.
	const recentRequests = known
		.filter(({ status }) => status === "active")
		.reduce((sum, provider) => sum + provider.recentRequests, 0);
	const enabled = new Set(settings.providerIds);
	const enforced = new Set(settings.enforceProviderIds);
	const devPassEnforced = new Set(settings.devPassEnforceProviderIds);
	return [
		...known.map(({ recentRequests: requests, ...provider }) => ({
			...provider,
			recentRequestShare:
				provider.status === "active" && recentRequests > 0
					? requests / recentRequests
					: null,
		})),
		...[...unknownIds].map((id) => ({
			id,
			name: id,
			color: null,
			status: "inactive" as const,
			source: "unknown" as const,
			recentRequestShare: null,
		})),
	]
		.map((provider) => ({
			...provider,
			enabled: enabled.has(provider.id),
			enforced: enforced.has(provider.id),
			devPassEnforced: devPassEnforced.has(provider.id),
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
}
