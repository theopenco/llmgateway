import { HTTPException } from "hono/http-exception";

import { db, sql, tables } from "@llmgateway/db";
import { getProviderDefinition, providers } from "@llmgateway/models";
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

export async function getContentFilterSettings(): Promise<ContentFilterSettings> {
	const setting = await db.query.systemSetting.findFirst({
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

/** Validate provider ids and dedupe the lists. */
function cleanContentFilterSettings(
	input: ContentFilterSettings,
): ContentFilterSettings {
	const unknown = [
		...input.providerIds,
		...input.enforceProviderIds,
		...input.devPassEnforceProviderIds,
	].filter((providerId) => !getProviderDefinition(providerId));
	if (unknown.length > 0) {
		throw new HTTPException(400, {
			message: `Unknown provider id(s): ${unknown.join(", ")}`,
		});
	}
	return contentFilterSettingsSchema.parse({
		...input,
		providerIds: [...new Set(input.providerIds)],
		enforceProviderIds: [...new Set(input.enforceProviderIds)],
		devPassEnforceProviderIds: [...new Set(input.devPassEnforceProviderIds)],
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

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** One save at a time: a merge onto a stale read would revert another save. */
async function withStoredSetting<T>(
	id: string,
	save: (stored: string | null | undefined, tx: Transaction) => Promise<T>,
): Promise<T> {
	return await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${`system-setting:${id}`}))`,
		);
		const stored = await tx.query.systemSetting.findFirst({ where: { id } });
		return await save(stored?.value, tx);
	});
}

// Through the uncached client: the gateways re-read the row within the
// minute their cached copy lives.
async function storeContentFilterSettings(
	id: string,
	settings: ContentFilterSettings,
	executor: Pick<typeof db, "insert"> = db,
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

export async function updateContentFilterSettings(
	merge: (stored: ContentFilterSettings) => ContentFilterSettings,
): Promise<ContentFilterSettings> {
	return await withStoredSetting(
		CONTENT_FILTER_SETTING_ID,
		async (stored, tx) => {
			const settings = cleanContentFilterSettings(
				merge(parseContentFilterSettings(stored)),
			);
			await storeContentFilterSettings(CONTENT_FILTER_SETTING_ID, settings, tx);
			return settings;
		},
	);
}

/**
 * Merge the editable EU fields onto the stored EU settings; omitted fields
 * keep their value. The stored value is normalized to the internal classifier.
 */
export async function setEuContentFilterSettings(
	input: EuContentFilterSettingsInput,
): Promise<ContentFilterSettings> {
	const defined = Object.fromEntries(
		Object.entries(input).filter(([, value]) => value !== undefined),
	) as EuContentFilterSettingsInput;
	return await withStoredSetting(
		EU_CONTENT_FILTER_SETTING_ID,
		async (stored, tx) => {
			const settings = toEuContentFilterSettings(
				cleanContentFilterSettings({
					...parseEuContentFilterSettings(stored),
					...defined,
				}),
			);
			await storeContentFilterSettings(
				EU_CONTENT_FILTER_SETTING_ID,
				settings,
				tx,
			);
			return settings;
		},
	);
}

/** Every catalogue provider with its enabled and enforced flags, for the admin page. */
export function listContentFilterProviders(settings: ContentFilterSettings) {
	const enabled = new Set(settings.providerIds);
	const enforced = new Set(settings.enforceProviderIds);
	const devPassEnforced = new Set(settings.devPassEnforceProviderIds);
	return providers
		.map((provider) => ({
			id: provider.id,
			name: provider.name,
			color: provider.color ?? null,
			enabled: enabled.has(provider.id),
			enforced: enforced.has(provider.id),
			devPassEnforced: devPassEnforced.has(provider.id),
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
}
