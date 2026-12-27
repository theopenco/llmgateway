const MESSAGES = [
	{ role: "user", content: "u" },
	{ role: "assistant", content: "a" },
	{ role: "developer", content: "d" },
	{ role: "user", content: "u" },
];

/**
 * Whether what a developer says goes out as a system message, which only counts where the provider's API tells the two apart.
 * `bodyOf` answers with what a mapping is sent for messages.
 */
export async function renamesDeveloper(mapping, bodyOf) {
	if (mapping.supportsDeveloperRole !== false) {
		return undefined;
	}
	const [own, usual] = await Promise.all(
		[mapping, { ...mapping, supportsDeveloperRole: undefined }].map((one) =>
			bodyOf(one, structuredClone(MESSAGES)),
		),
	);
	return JSON.stringify(own) !== JSON.stringify(usual) || undefined;
}
