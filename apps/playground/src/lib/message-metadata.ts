export interface PlaygroundMessageMetadata extends Record<string, unknown> {
	usedModel?: string;
	firstTextMs?: number;
	durationMs?: number;
	stopped?: boolean;
	connectorsUnavailable?: boolean;
	requestId?: string;
	discount?: number;
	logId?: string;
	organizationId?: string;
	projectId?: string;
	usage?: {
		inputTokens?: number;
		cachedInputTokens?: number;
		outputTokens?: number;
		totalCost?: number;
		steps?: number;
		pricedSteps?: number;
	};
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function readNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

export function readString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function parsePlaygroundMessageMetadata(
	value: unknown,
): PlaygroundMessageMetadata | undefined {
	if (!isRecord(value)) {
		return undefined;
	}

	const usageValue = value.usage;
	const usage = isRecord(usageValue)
		? {
				inputTokens: readNumber(usageValue.inputTokens),
				cachedInputTokens: readNumber(usageValue.cachedInputTokens),
				outputTokens: readNumber(usageValue.outputTokens),
				totalCost: readNumber(usageValue.totalCost),
				steps: readNumber(usageValue.steps),
				pricedSteps: readNumber(usageValue.pricedSteps),
			}
		: undefined;

	const metadata: PlaygroundMessageMetadata = {
		usedModel: readString(value.usedModel),
		firstTextMs: readNumber(value.firstTextMs),
		durationMs: readNumber(value.durationMs),
		...(value.stopped === true ? { stopped: true } : {}),
		...(value.connectorsUnavailable === true
			? { connectorsUnavailable: true }
			: {}),
		requestId: readString(value.requestId),
		discount: readNumber(value.discount),
		logId: readString(value.logId) ?? readString(value.log_id),
		organizationId:
			readString(value.organizationId) ?? readString(value.organization_id),
		projectId: readString(value.projectId) ?? readString(value.project_id),
		...(usage &&
		Object.values(usage).some((usageItem) => usageItem !== undefined)
			? { usage }
			: {}),
	};

	if (
		!metadata.usedModel &&
		!metadata.usage &&
		!metadata.stopped &&
		!metadata.connectorsUnavailable &&
		metadata.firstTextMs === undefined &&
		metadata.durationMs === undefined
	) {
		return undefined;
	}

	return metadata;
}
