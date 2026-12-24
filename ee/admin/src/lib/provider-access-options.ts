export interface AccessOption {
	value: string;
	label: string;
	hint?: string;
	/** Belongs to a provider that is no longer active. */
	retired?: boolean;
}

interface AccessProvider {
	id: string;
	name: string;
	status: "active" | "inactive";
}

export function providerAccessOptions(
	providers: AccessProvider[],
): AccessOption[] {
	return providers.map((provider) => ({
		value: provider.id,
		label: provider.name,
		hint: provider.id,
		retired: provider.status === "inactive",
	}));
}

export function mappingAccessOptions(
	mappings: { providerId: string; modelId: string }[],
	providers: AccessProvider[],
): AccessOption[] {
	const retired = new Set(
		providers
			.filter((provider) => provider.status === "inactive")
			.map((provider) => provider.id),
	);
	return mappings.map((mapping) => {
		const ref = `${mapping.providerId}/${mapping.modelId}`;
		return { value: ref, label: ref, retired: retired.has(mapping.providerId) };
	});
}

/** Retired entries are offered only while the organization has them chosen. */
export function offeredOptions(
	options: AccessOption[],
	selected: string[],
): AccessOption[] {
	return options.filter(
		(option) => !option.retired || selected.includes(option.value),
	);
}
