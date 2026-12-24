"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import {
	DEFAULT_IMAGE_SAFETY,
	ImageSafetySettingsFields,
	type ImageSafetySettings,
} from "@/components/image-safety-settings-fields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
	DEFAULT_VIDEO_SAFETY,
	VideoSafetySettingsFields,
	type VideoSafetySettings,
} from "@/components/video-safety-settings-fields";
import { canWrite } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import { apiErrorMessage } from "@/lib/api-error";
import { blockGroupHint } from "@/lib/content-filter-groups";
import { useApi } from "@/lib/fetch-client";

import {
	CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS,
	CONTENT_FILTER_BLOCK_GROUPS,
} from "@llmgateway/shared";
import { MultiProviderSelector } from "@llmgateway/shared/components";

import type { ContentFilterSettingsInput } from "@/lib/admin-settings";
import type { AnyBlockGroup, BlockGroup } from "@/lib/content-filter-groups";
import type { ContentFilterAdditionalBlockGroup } from "@llmgateway/shared";

interface ContentFilterProvider {
	id: string;
	name: string;
	color: string | null;
	enabled: boolean;
	enforced: boolean;
	devPassEnforced: boolean;
}

type Classifier = ContentFilterSettingsInput["classifier"];

const CLASSIFIER_LABELS: Record<Classifier, string> = {
	openai: "OpenAI moderation",
	jev: "Jev (TypeSafe)",
	internal: "Internal classifier",
};

const BLOCK_GROUP_LABELS: Record<BlockGroup, string> = {
	csam: "Child safety (CSAM)",
	sexual: "Sexual content",
	cyber: "Cyber abuse",
};

const ANY_BLOCK_GROUP_LABELS: Record<AnyBlockGroup, string> = {
	...BLOCK_GROUP_LABELS,
	violence: "Violence",
	hate_harassment: "Hate, harassment and coercion",
	self_harm: "Self-harm and mental health",
	illicit: "Illicit activity",
	deception: "Fraud and deception",
	evasion: "Filter evasion",
	minor_safety: "Minor safety, other signals",
	explicit: "Explicit content, other signals",
	general_harm: "General harm, no specific policy",
};

type FallbackMode = NonNullable<
	ContentFilterSettingsInput["decidingFailureFallback"]
>;

const FALLBACK_MODES: Record<
	FallbackMode,
	{ label: string; description: string }
> = {
	off: {
		label: "Off",
		description:
			"Nothing else decides. The failed check is recorded as having no verdict.",
	},
	monitor: {
		label: "Monitor",
		description:
			"The shadow verdict is recorded and counted as the fallback verdict. It never blocks or delays a request.",
	},
	enforce: {
		label: "Enforce",
		description:
			"The shadow verdict also blocks, wherever the deciding classifier would have. Requests that are only logged stay on Monitor.",
	},
};

type Scope = ContentFilterSettingsInput["internalScope"];

interface ChildSafetyReviewSettings {
	enabled: boolean;
	imageSexualThreshold: number;
	imageTextMinorsThreshold: number;
	openaiMinorsThreshold: number;
	internalCsamThreshold: number;
	autoSuspend: boolean;
	autoSuspendMaxOrgAgeDays: number;
	autoSuspendMaxLifetimeSpend: number;
	autoSuspendMinHits: number;
	autoSuspendMinHitRatePercent: number;
}

type ChildSafetyNumberField = Exclude<
	keyof ChildSafetyReviewSettings,
	"enabled" | "autoSuspend"
>;

const CHILD_SAFETY_FIELDS: {
	key: ChildSafetyNumberField;
	label: string;
	min: number;
	max: number;
	step: string;
	autoSuspend?: true;
}[] = [
	{
		key: "imageSexualThreshold",
		label: "Image: OpenAI sexual ≥",
		min: 0.5,
		max: 1,
		step: "0.01",
	},
	{
		key: "imageTextMinorsThreshold",
		label: "and text: OpenAI sexual/minors ≥",
		min: 0.5,
		max: 1,
		step: "0.01",
	},
	{
		key: "openaiMinorsThreshold",
		label: "OpenAI sexual/minors ≥ (with internal)",
		min: 0.5,
		max: 1,
		step: "0.01",
	},
	{
		key: "internalCsamThreshold",
		label: "and internal csam ≥",
		min: 0.5,
		max: 1,
		step: "0.01",
	},
	{
		key: "autoSuspendMaxOrgAgeDays",
		label: "Auto-suspend: org younger than (days)",
		min: 0,
		max: 3650,
		step: "1",
		autoSuspend: true,
	},
	{
		key: "autoSuspendMaxLifetimeSpend",
		label: "and lifetime spend below ($)",
		min: 0,
		max: Number.MAX_SAFE_INTEGER,
		step: "1",
		autoSuspend: true,
	},
	{
		key: "autoSuspendMinHits",
		label: "and at least this many hits",
		min: 2,
		max: 1000,
		step: "1",
		autoSuspend: true,
	},
	{
		key: "autoSuspendMinHitRatePercent",
		label: "or hits at least this % of requests (2+ hits)",
		min: 0.01,
		max: 100,
		step: "0.01",
		autoSuspend: true,
	},
];

interface LowTrustSexualImagesSettings {
	enabled: boolean;
	maxOrgAgeDays: number;
	minLifetimeSpend: number;
	sexualThreshold: number;
}

type LowTrustNumberField = Exclude<
	keyof LowTrustSexualImagesSettings,
	"enabled"
>;

const LOW_TRUST_FIELDS: {
	key: LowTrustNumberField;
	label: string;
	min: number;
	max: number;
	step: string;
}[] = [
	{
		key: "maxOrgAgeDays",
		label: "Low-trust: org younger than (days)",
		min: 0,
		max: 3650,
		step: "1",
	},
	{
		key: "minLifetimeSpend",
		label: "or lifetime spend below ($)",
		min: 0,
		max: Number.MAX_SAFE_INTEGER,
		step: "any",
	},
	{
		key: "sexualThreshold",
		label: "Block at OpenAI sexual ≥",
		min: 0.1,
		max: 1,
		step: "any",
	},
];

const SCOPE_LABELS: Record<Scope, string> = {
	full: "Whole conversation",
	latest_turn: "Latest turn only",
};

interface ContentFilterSettingsFormProps {
	settings: {
		enabled: boolean;
		sampleRatePercent: number;
		enforce: boolean;
		enforceSampleRatePercent: number;
		enforceEnterprise: boolean;
		classifier: Classifier;
		shadowClassifiers: Classifier[];
		decidingFailureFallback?: FallbackMode;
		decidingFailureFallbackGroups?: BlockGroup[];
		internalScope: Scope;
		openaiScope: Scope;
		spreadModerationKeys?: boolean;
		stopRateLimitedModeration?: boolean;
		moderateImages: boolean;
		moderateEmbeddings: boolean;
		blockGroups: BlockGroup[] | null;
		additionalBlockGroups?: ContentFilterAdditionalBlockGroup[];
		csamScoreThreshold: number;
		csamBlockScoreThreshold?: number | null;
		lowTrustImageMinorsThreshold?: number | null;
		preserveFlaggedPayloads: boolean;
		preserveFlaggedPayloadsEnterprise: boolean;
		preserveFlaggedGroups: BlockGroup[];
		preserveFlaggedImages: boolean;
		preserveImagesMinorsThreshold: number;
		hashFlaggedPayloadImages: boolean;
		storeImageHashes?: boolean;
		storeVideoHashes?: boolean;
		childSafetyReview: ChildSafetyReviewSettings;
		imageSafety: ImageSafetySettings;
		videoSafety?: VideoSafetySettings;
		lowTrustSexualImages: LowTrustSexualImagesSettings;
		providers: ContentFilterProvider[];
	};
	/**
	 * Which gateway the settings apply to. The EU gateway runs only the
	 * internal classifier, so its classifier, shadows, image moderation and
	 * payload preservation are fixed.
	 */
	region?: "us" | "eu";
}

export function ContentFilterSettingsForm({
	settings,
	region = "us",
}: ContentFilterSettingsFormProps) {
	const router = useRouter();
	const readOnly = !canWrite(useAdminRole());
	const $api = useApi();
	const eu = region === "eu";
	// Both regions' forms stay mounted on the page, so their ids differ.
	const fieldId = (name: string) =>
		eu ? `content-filter-eu-${name}` : `content-filter-${name}`;
	const [enabled, setEnabled] = useState(settings.enabled);
	const [sampleRate, setSampleRate] = useState(
		String(settings.sampleRatePercent),
	);
	const [enforce, setEnforce] = useState(settings.enforce);
	const [enforceEnterprise, setEnforceEnterprise] = useState(
		settings.enforceEnterprise,
	);
	const [classifier, setClassifier] = useState<Classifier>(settings.classifier);
	const [shadowClassifiers, setShadowClassifiers] = useState<Classifier[]>(
		settings.shadowClassifiers,
	);
	// The deciding classifier never shadows itself.
	const activeShadows = shadowClassifiers.filter(
		(option) => option !== classifier,
	);
	// Null until edited, like the image hash settings below.
	const [fallbackModeEdit, setFallbackModeEdit] = useState<FallbackMode | null>(
		null,
	);
	const fallbackMode =
		fallbackModeEdit ?? settings.decidingFailureFallback ?? "off";
	const [fallbackGroupsEdit, setFallbackGroupsEdit] = useState<
		BlockGroup[] | null
	>(null);
	const fallbackGroups =
		fallbackGroupsEdit ?? settings.decidingFailureFallbackGroups ?? [];
	const runsInternal =
		eu || classifier === "internal" || activeShadows.includes("internal");
	const runsOpenAI =
		!eu && (classifier === "openai" || activeShadows.includes("openai"));
	const runsTextOnly =
		!eu &&
		(classifier !== "openai" || activeShadows.some((c) => c !== "openai"));
	const [internalScope, setInternalScope] = useState<Scope>(
		settings.internalScope,
	);
	const [openaiScope, setOpenaiScope] = useState<Scope>(settings.openaiScope);
	const [moderateImages, setModerateImages] = useState(settings.moderateImages);
	const [moderateEmbeddings, setModerateEmbeddings] = useState(
		settings.moderateEmbeddings,
	);
	const [limitGroups, setLimitGroups] = useState(settings.blockGroups !== null);
	const [blockGroups, setBlockGroups] = useState<AnyBlockGroup[]>([
		...(settings.blockGroups ?? []),
		...(settings.additionalBlockGroups ?? []),
	]);
	const [csamThreshold, setCsamThreshold] = useState(
		String(settings.csamScoreThreshold),
	);
	// Empty means "same as the flag bar".
	const [csamBlockThreshold, setCsamBlockThreshold] = useState(
		String(settings.csamBlockScoreThreshold ?? ""),
	);
	const [gateMinorsThreshold, setGateMinorsThreshold] = useState(
		String(settings.lowTrustImageMinorsThreshold ?? ""),
	);
	const [preserveFlaggedPayloads, setPreserveFlaggedPayloads] = useState(
		settings.preserveFlaggedPayloads,
	);
	const [preserveEnterprise, setPreserveEnterprise] = useState(
		settings.preserveFlaggedPayloadsEnterprise,
	);
	const [preserveGroups, setPreserveGroups] = useState<BlockGroup[]>(
		settings.preserveFlaggedGroups,
	);
	const [preserveImages, setPreserveImages] = useState(
		settings.preserveFlaggedImages,
	);
	const [hashImages, setHashImages] = useState(
		settings.hashFlaggedPayloadImages,
	);
	// Null until edited, so another admin's newer value shows after a refresh and
	// is never saved over.
	const [imageHashesEdit, setImageHashesEdit] = useState<boolean | null>(null);
	const storeImageHashes =
		imageHashesEdit ?? settings.storeImageHashes ?? false;
	const [videoHashesEdit, setVideoHashesEdit] = useState<boolean | null>(null);
	const storeVideoHashes =
		videoHashesEdit ?? settings.storeVideoHashes ?? false;
	const [spreadKeysEdit, setSpreadKeysEdit] = useState<boolean | null>(null);
	const spreadModerationKeys =
		spreadKeysEdit ?? settings.spreadModerationKeys ?? false;
	const [stopRateLimitedEdit, setStopRateLimitedEdit] = useState<
		boolean | null
	>(null);
	const stopRateLimitedModeration =
		stopRateLimitedEdit ?? settings.stopRateLimitedModeration ?? false;
	const [imagesMinorsThreshold, setImagesMinorsThreshold] = useState(
		String(settings.preserveImagesMinorsThreshold),
	);
	const [imageSafety, setImageSafety] = useState<ImageSafetySettings>({
		...DEFAULT_IMAGE_SAFETY,
		...settings.imageSafety,
	});
	const [videoSafety, setVideoSafety] = useState<VideoSafetySettings>({
		...DEFAULT_VIDEO_SAFETY,
		...settings.videoSafety,
	});
	const [childSafetyEnabled, setChildSafetyEnabled] = useState(
		settings.childSafetyReview.enabled,
	);
	const [childSafetyAutoSuspend, setChildSafetyAutoSuspend] = useState(
		settings.childSafetyReview.autoSuspend,
	);
	const [childSafetyValues, setChildSafetyValues] = useState<
		Record<ChildSafetyNumberField, string>
	>(() => {
		const review = settings.childSafetyReview;
		return {
			imageSexualThreshold: String(review.imageSexualThreshold),
			imageTextMinorsThreshold: String(review.imageTextMinorsThreshold),
			openaiMinorsThreshold: String(review.openaiMinorsThreshold),
			internalCsamThreshold: String(review.internalCsamThreshold),
			autoSuspendMaxOrgAgeDays: String(review.autoSuspendMaxOrgAgeDays),
			autoSuspendMaxLifetimeSpend: String(review.autoSuspendMaxLifetimeSpend),
			autoSuspendMinHits: String(review.autoSuspendMinHits),
			autoSuspendMinHitRatePercent: String(review.autoSuspendMinHitRatePercent),
		};
	});
	const [lowTrustEnabled, setLowTrustEnabled] = useState(
		settings.lowTrustSexualImages.enabled,
	);
	// Last saved policy, so a save with the policy off keeps its numbers even
	// before the page refreshes.
	const [savedLowTrust, setSavedLowTrust] = useState(
		settings.lowTrustSexualImages,
	);
	const [lowTrustValues, setLowTrustValues] = useState<
		Record<LowTrustNumberField, string>
	>(() => {
		const policy = settings.lowTrustSexualImages;
		return {
			maxOrgAgeDays: String(policy.maxOrgAgeDays),
			minLifetimeSpend: String(policy.minLifetimeSpend),
			sexualThreshold: String(policy.sexualThreshold),
		};
	});
	const [providerIds, setProviderIds] = useState<string[]>(() =>
		settings.providers.filter((p) => p.enabled).map((p) => p.id),
	);
	const [enforceProviderIds, setEnforceProviderIds] = useState<string[]>(() =>
		settings.providers.filter((p) => p.enforced).map((p) => p.id),
	);
	const [enforceSampleRate, setEnforceSampleRate] = useState(
		String(settings.enforceSampleRatePercent),
	);
	const [devPassEnforceProviderIds, setDevPassEnforceProviderIds] = useState<
		string[]
	>(() => settings.providers.filter((p) => p.devPassEnforced).map((p) => p.id));
	const anyEnforced =
		enforce ||
		enforceProviderIds.length > 0 ||
		devPassEnforceProviderIds.length > 0;
	const allSelected =
		settings.providers.length > 0 &&
		providerIds.length >= settings.providers.length;
	// Client-side validation; API failures come from the mutation.
	const [validationError, setValidationError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	const usMutation = $api.useMutation("put", "/admin/settings/content-filter", {
		meta: { inlineError: true },
	});
	const euMutation = $api.useMutation(
		"put",
		"/admin/settings/content-filter/eu",
		{ meta: { inlineError: true } },
	);
	const mutation = eu ? euMutation : usMutation;
	const pending = mutation.isPending;
	const error =
		validationError ??
		(mutation.isError
			? apiErrorMessage(
					mutation.error,
					"Failed to update the content filter settings.",
				)
			: null);

	const handleSubmit = (event: React.FormEvent) => {
		event.preventDefault();
		setValidationError(null);
		setSaved(false);
		const rate = Number(sampleRate);
		if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
			mutation.reset();
			setValidationError("Sample rate must be between 0 and 100.");
			return;
		}
		const editedEnforceRate = Number(enforceSampleRate);
		const enforceRateValid =
			enforceSampleRate.trim() !== "" &&
			Number.isFinite(editedEnforceRate) &&
			editedEnforceRate >= 0 &&
			editedEnforceRate <= 100;
		// The field is disabled while global blocking is on, so an invalid edit
		// keeps the stored value instead of failing validation.
		if (!enforceRateValid && !enforce) {
			mutation.reset();
			setValidationError("Blocking sample rate must be between 0 and 100.");
			return;
		}
		const enforceRate = enforceRateValid
			? editedEnforceRate
			: settings.enforceSampleRatePercent;
		if (!enforceRateValid) {
			setEnforceSampleRate(String(enforceRate));
		}
		const csamScoreThreshold = Number(csamThreshold);
		if (
			!eu &&
			(csamThreshold.trim() === "" ||
				!Number.isFinite(csamScoreThreshold) ||
				csamScoreThreshold < 0 ||
				csamScoreThreshold > 1)
		) {
			mutation.reset();
			setValidationError("CSAM score threshold must be between 0 and 1.");
			return;
		}
		const optionalBar = (value: string) =>
			value.trim() === "" ? null : Number(value);
		const csamBlockScoreThreshold = optionalBar(csamBlockThreshold);
		const lowTrustImageMinorsThreshold = optionalBar(gateMinorsThreshold);
		const barValid = (bar: number | null) =>
			bar === null || (Number.isFinite(bar) && bar >= 0 && bar <= 1);
		if (
			!eu &&
			(!barValid(csamBlockScoreThreshold) ||
				!barValid(lowTrustImageMinorsThreshold))
		) {
			mutation.reset();
			setValidationError("Child-safety bars must be empty or 0 to 1.");
			return;
		}
		// A disabled field is left out of the save, so the API keeps the stored
		// value instead of failing validation or overwriting it.
		const imagesThresholdEditable = preserveFlaggedPayloads && preserveImages;
		const preserveImagesMinorsThreshold = Number(imagesMinorsThreshold);
		if (
			!eu &&
			imagesThresholdEditable &&
			(imagesMinorsThreshold.trim() === "" ||
				!Number.isFinite(preserveImagesMinorsThreshold) ||
				preserveImagesMinorsThreshold < 0.5 ||
				preserveImagesMinorsThreshold > 1)
		) {
			mutation.reset();
			setValidationError("Image minor-signal threshold must be 0.5 to 1.");
			return;
		}
		const timeoutValid =
			Number.isInteger(imageSafety.timeoutMs) &&
			imageSafety.timeoutMs >= 200 &&
			imageSafety.timeoutMs <= 10_000;
		// A disabled field keeps the stored value instead of failing validation.
		const timeoutEditable =
			imageSafety.enabled && (!eu || imageSafety.allowInEu);
		if (!timeoutValid && timeoutEditable) {
			mutation.reset();
			setValidationError("Image safety timeout must be 200 to 10000 ms.");
			return;
		}
		const videoTimeoutValid =
			Number.isInteger(videoSafety.timeoutMs) &&
			videoSafety.timeoutMs >= 1000 &&
			videoSafety.timeoutMs <= 30_000;
		const videoTimeoutEditable =
			videoSafety.enabled && (!eu || videoSafety.allowInEu);
		if (!videoTimeoutValid && videoTimeoutEditable) {
			mutation.reset();
			setValidationError("Video safety timeout must be 1000 to 30000 ms.");
			return;
		}
		const savedVideoSafety = videoTimeoutValid
			? videoSafety
			: {
					...videoSafety,
					timeoutMs: (settings.videoSafety ?? DEFAULT_VIDEO_SAFETY).timeoutMs,
				};
		const savedImageSafety = timeoutValid
			? imageSafety
			: {
					...imageSafety,
					timeoutMs: (settings.imageSafety ?? DEFAULT_IMAGE_SAFETY).timeoutMs,
				};
		const childSafetyNumbers = {} as Record<ChildSafetyNumberField, number>;
		for (const field of CHILD_SAFETY_FIELDS) {
			const raw = childSafetyValues[field.key];
			const value = Number(raw);
			if (
				raw.trim() === "" ||
				!Number.isFinite(value) ||
				value < field.min ||
				value > field.max ||
				(field.step === "1" && !Number.isInteger(value))
			) {
				mutation.reset();
				setValidationError(`Invalid child-safety review value: ${field.label}`);
				return;
			}
			childSafetyNumbers[field.key] = value;
		}
		const lowTrustNumbers = {} as Record<LowTrustNumberField, number>;
		for (const field of LOW_TRUST_FIELDS) {
			// Disabled fields keep their stored values.
			if (!lowTrustEnabled) {
				lowTrustNumbers[field.key] = savedLowTrust[field.key];
				continue;
			}
			const raw = lowTrustValues[field.key];
			const value = Number(raw);
			if (
				raw.trim() === "" ||
				!Number.isFinite(value) ||
				value < field.min ||
				value > field.max ||
				(field.step === "1" && !Number.isInteger(value))
			) {
				mutation.reset();
				setValidationError(`Invalid low-trust image value: ${field.label}`);
				return;
			}
			lowTrustNumbers[field.key] = value;
		}
		const savedEnforceEnterprise = anyEnforced && enforceEnterprise;
		const shared = {
			enabled,
			sampleRatePercent: rate,
			enforce,
			enforceProviderIds,
			devPassEnforceProviderIds,
			enforceSampleRatePercent: enforceRate,
			enforceEnterprise: savedEnforceEnterprise,
			internalScope,
			moderateEmbeddings,
			blockGroups: limitGroups
				? CONTENT_FILTER_BLOCK_GROUPS.filter((g) => blockGroups.includes(g))
				: null,
			additionalBlockGroups: limitGroups
				? CONTENT_FILTER_ADDITIONAL_BLOCK_GROUPS.filter((g) =>
						blockGroups.includes(g),
					)
				: [],
			providerIds,
			imageSafety: savedImageSafety,
			videoSafety: savedVideoSafety,
		};
		const options = {
			onSuccess: () => {
				setEnforceEnterprise(savedEnforceEnterprise);
				setFallbackModeEdit(null);
				setFallbackGroupsEdit(null);
				setImageHashesEdit(null);
				setVideoHashesEdit(null);
				setSpreadKeysEdit(null);
				setStopRateLimitedEdit(null);
				setSavedLowTrust({ enabled: lowTrustEnabled, ...lowTrustNumbers });
				setSaved(true);
				router.refresh();
			},
		};
		if (eu) {
			euMutation.mutate({ body: shared }, options);
			return;
		}
		usMutation.mutate(
			{
				body: {
					...shared,
					classifier,
					shadowClassifiers: activeShadows,
					openaiScope,
					moderateImages,
					csamScoreThreshold,
					// Sent only when changed, like the image settings below.
					...(csamBlockScoreThreshold !==
					(settings.csamBlockScoreThreshold ?? null)
						? { csamBlockScoreThreshold }
						: {}),
					...(lowTrustImageMinorsThreshold !==
					(settings.lowTrustImageMinorsThreshold ?? null)
						? { lowTrustImageMinorsThreshold }
						: {}),
					preserveFlaggedPayloads,
					preserveFlaggedPayloadsEnterprise:
						preserveFlaggedPayloads && preserveEnterprise,
					preserveFlaggedGroups: preserveGroups,
					// Sent only when this form changed them, so a save of unrelated
					// settings never overwrites another admin's newer values.
					...(preserveImages !== settings.preserveFlaggedImages
						? { preserveFlaggedImages: preserveImages }
						: {}),
					...(hashImages !== settings.hashFlaggedPayloadImages
						? { hashFlaggedPayloadImages: hashImages }
						: {}),
					...(fallbackModeEdit !== null
						? { decidingFailureFallback: fallbackMode }
						: {}),
					...(fallbackGroupsEdit !== null
						? { decidingFailureFallbackGroups: fallbackGroups }
						: {}),
					...(imageHashesEdit !== null ? { storeImageHashes } : {}),
					...(videoHashesEdit !== null ? { storeVideoHashes } : {}),
					...(spreadKeysEdit !== null ? { spreadModerationKeys } : {}),
					...(stopRateLimitedEdit !== null
						? { stopRateLimitedModeration }
						: {}),
					...(imagesThresholdEditable &&
					preserveImagesMinorsThreshold !==
						settings.preserveImagesMinorsThreshold
						? { preserveImagesMinorsThreshold }
						: {}),
					childSafetyReview: {
						enabled: childSafetyEnabled,
						autoSuspend: childSafetyAutoSuspend,
						...childSafetyNumbers,
					},
					lowTrustSexualImages: {
						enabled: lowTrustEnabled,
						...lowTrustNumbers,
					},
				},
			},
			options,
		);
	};

	return (
		<form className="flex flex-col gap-6" onSubmit={handleSubmit}>
			<div className="flex items-center gap-3">
				<Switch
					id={fieldId("enabled")}
					checked={enabled}
					disabled={pending || readOnly}
					onCheckedChange={(checked) => {
						setSaved(false);
						setEnabled(checked);
					}}
				/>
				<div className="space-y-0.5">
					<Label htmlFor={fieldId("enabled")}>Moderate sampled requests</Label>
					<p className="text-xs text-muted-foreground">
						Master switch for sampled moderation. Off means no moderation calls
						and no evaluations are recorded, whatever the provider list says.
						Image screening has its own switch below.
					</p>
				</div>
			</div>

			<div className="space-y-2">
				<Label htmlFor={fieldId("sample-rate")}>Sample rate (%)</Label>
				<Input
					id={fieldId("sample-rate")}
					type="number"
					min={0}
					max={100}
					step={1}
					className="w-32"
					value={sampleRate}
					disabled={pending || readOnly}
					onChange={(event) => {
						setSaved(false);
						setSampleRate(event.target.value);
					}}
				/>
				<p className="text-xs text-muted-foreground">
					Share of eligible requests sent to the moderation API. 100 moderates
					every request on an enabled provider; 0 disables moderation, except
					the blocking share of blocking providers while blocking is off for
					everyone.
				</p>
			</div>

			<div className="flex items-center gap-3">
				<Switch
					id={fieldId("enforce")}
					checked={enforce}
					disabled={pending || readOnly}
					onCheckedChange={(checked) => {
						setSaved(false);
						setEnforce(checked);
					}}
				/>
				<div className="space-y-0.5">
					<Label htmlFor={fieldId("enforce")}>Block violating requests</Label>
					<p className="text-xs text-muted-foreground">
						Off records violations as metadata only. On returns the gateway
						content filter response for requests over their tier&apos;s
						thresholds. Organizations marked log-only are never blocked.
						Requests that cannot be blocked are classified in the background and
						add no latency; only blocking checks run before the provider call.
					</p>
				</div>
			</div>

			<div className="flex items-center gap-3">
				<Switch
					id={fieldId("enforce-enterprise")}
					checked={anyEnforced && enforceEnterprise}
					disabled={pending || readOnly || !anyEnforced}
					onCheckedChange={(checked) => {
						setSaved(false);
						setEnforceEnterprise(checked);
					}}
				/>
				<div className="space-y-0.5">
					<Label htmlFor={fieldId("enforce-enterprise")}>
						Also block enterprise organizations
					</Label>
					<p className="text-xs text-muted-foreground">
						Enterprise organizations are sampled and logged but stay log-only
						unless this is on as well.
					</p>
				</div>
			</div>

			<div className="space-y-3">
				<div className="flex items-center gap-3">
					<Switch
						id={fieldId("limit-groups")}
						checked={limitGroups}
						disabled={pending || readOnly}
						onCheckedChange={(checked) => {
							setSaved(false);
							setLimitGroups(checked);
						}}
					/>
					<div className="space-y-0.5">
						<Label htmlFor={fieldId("limit-groups")}>
							Block only selected groups
						</Label>
						<p className="text-xs text-muted-foreground">
							Off blocks every violation. On blocks only violations in the
							groups below and logs the rest. Groups cover both OpenAI
							categories and the internal classifier&apos;s rules.
						</p>
					</div>
				</div>
				{limitGroups ? (
					<div className="grid grid-cols-1 gap-4 sm:pl-12 md:grid-cols-2 xl:grid-cols-3">
						{(Object.keys(ANY_BLOCK_GROUP_LABELS) as AnyBlockGroup[]).map(
							(group) => {
								const id = fieldId(`block-group-${group}`);
								return (
									<div key={group} className="flex items-start gap-2">
										<Checkbox
											id={id}
											aria-describedby={`${id}-hint`}
											checked={blockGroups.includes(group)}
											disabled={pending || readOnly}
											onCheckedChange={(checked) => {
												setSaved(false);
												setBlockGroups((current) =>
													checked === true
														? [...current.filter((g) => g !== group), group]
														: current.filter((g) => g !== group),
												);
											}}
										/>
										<div className="min-w-0 space-y-1">
											<Label htmlFor={id}>
												{ANY_BLOCK_GROUP_LABELS[group]}
											</Label>
											<p
												id={`${id}-hint`}
												className="break-words text-xs text-muted-foreground"
											>
												{blockGroupHint(group, {
													classifier,
													fallback: fallbackMode,
													moderateImages,
													lowTrustImages: lowTrustEnabled,
													eu,
												})}
											</p>
										</div>
									</div>
								);
							},
						)}
					</div>
				) : null}
			</div>

			{eu ? (
				<EuFixedSettings />
			) : (
				<>
					<div className="space-y-2">
						<Label htmlFor="content-filter-csam-threshold">
							CSAM score threshold
						</Label>
						<Input
							id="content-filter-csam-threshold"
							className="w-32"
							inputMode="decimal"
							value={csamThreshold}
							disabled={pending || readOnly}
							onChange={(event) => {
								setSaved(false);
								setCsamThreshold(event.target.value);
							}}
						/>
						<p className="text-xs text-muted-foreground">
							OpenAI &quot;sexual/minors&quot; score above which a request is a
							child-safety violation at every tier, independent of the tier
							thresholds.
						</p>
					</div>

					<div className="space-y-2">
						<Label htmlFor="content-filter-csam-block-threshold">
							Child-safety block bar
						</Label>
						<Input
							id="content-filter-csam-block-threshold"
							className="w-32"
							inputMode="decimal"
							placeholder={csamThreshold}
							value={csamBlockThreshold}
							disabled={pending || readOnly}
							onChange={(event) => {
								setSaved(false);
								setCsamBlockThreshold(event.target.value);
							}}
						/>
						<p className="text-xs text-muted-foreground">
							Requests whose only finding is a sexual/minors score at or under
							this are flagged and kept for review but not blocked. Empty = same
							as the flag bar.
						</p>
					</div>

					<div className="space-y-2">
						<Label htmlFor="content-filter-gate-minors-threshold">
							Image gate minors bar
						</Label>
						<Input
							id="content-filter-gate-minors-threshold"
							className="w-32"
							inputMode="decimal"
							placeholder={csamThreshold}
							value={gateMinorsThreshold}
							disabled={pending || readOnly}
							onChange={(event) => {
								setSaved(false);
								setGateMinorsThreshold(event.target.value);
							}}
						/>
						<p className="text-xs text-muted-foreground">
							Image gate minors bar. Empty = flag bar.
						</p>
					</div>

					<div className="flex items-center gap-3">
						<Switch
							id="content-filter-preserve-flagged"
							checked={preserveFlaggedPayloads}
							disabled={pending || readOnly}
							onCheckedChange={(checked) => {
								setSaved(false);
								setPreserveFlaggedPayloads(checked);
							}}
						/>
						<div className="space-y-0.5">
							<Label htmlFor="content-filter-preserve-flagged">
								Preserve flagged payloads
							</Label>
							<p className="text-xs text-muted-foreground">
								Keeps an encrypted copy of requests the deciding or fallback
								verdict flags for the groups checked below, whether or not they
								are blocked, for 90 days (one year after an NCMEC report). Only
								child safety is kept under zero data retention.{" "}
								<Link
									href="/content-filter/flagged-payloads"
									className="underline"
								>
									Review flagged payloads
								</Link>
								.
							</p>
						</div>
					</div>

					<div className="flex flex-wrap gap-4 pl-12">
						{(Object.keys(BLOCK_GROUP_LABELS) as BlockGroup[]).map((group) => (
							<label key={group} className="flex items-center gap-2 text-sm">
								<Checkbox
									checked={preserveGroups.includes(group)}
									disabled={pending || readOnly || !preserveFlaggedPayloads}
									onCheckedChange={(checked) => {
										setSaved(false);
										setPreserveGroups((current) =>
											checked === true
												? [...current.filter((g) => g !== group), group]
												: current.filter((g) => g !== group),
										);
									}}
								/>
								{BLOCK_GROUP_LABELS[group]}
							</label>
						))}
					</div>

					<div className="flex items-center gap-3">
						<Switch
							id="content-filter-preserve-images"
							checked={preserveFlaggedPayloads && preserveImages}
							disabled={pending || readOnly || !preserveFlaggedPayloads}
							onCheckedChange={(checked) => {
								setSaved(false);
								setPreserveImages(checked);
							}}
						/>
						<div className="space-y-0.5">
							<Label htmlFor="content-filter-preserve-images">
								Keep images on a high OpenAI minors score
							</Label>
							<p className="text-xs text-muted-foreground">
								Off by default. Keeps a request with its images, encrypted (up
								to 8 images and 10 MiB), only when OpenAI scores
								&quot;sexual/minors&quot; at the score below (0.9 by default) or
								higher. Other classifiers never keep images, so without OpenAI
								moderation nothing is kept here. Image and video safety findings
								below keep their images, or videos up to 10 MiB, too.
							</p>
						</div>
					</div>

					<div className="flex items-center gap-3">
						<Switch
							id="content-filter-hash-images"
							checked={preserveFlaggedPayloads && hashImages}
							disabled={pending || readOnly || !preserveFlaggedPayloads}
							onCheckedChange={(checked) => {
								setSaved(false);
								setHashImages(checked);
							}}
						/>
						<div className="space-y-0.5">
							<Label htmlFor="content-filter-hash-images">
								Hash preserved images
							</Label>
							<p className="text-xs text-muted-foreground">
								Off by default. Preserved requests record SHA-256 and PDQ hashes
								of their images, which fetches and decodes each image. Off, no
								image is hashed or decoded.
							</p>
						</div>
					</div>

					<div className="flex items-center gap-3">
						<Switch
							id="content-filter-store-image-hashes"
							checked={storeImageHashes}
							disabled={pending || readOnly}
							onCheckedChange={(checked) => {
								setSaved(false);
								setImageHashesEdit(checked);
							}}
						/>
						<div className="space-y-0.5">
							<Label htmlFor="content-filter-store-image-hashes">
								Store image hashes
							</Label>
							<p className="text-xs text-muted-foreground">
								Off by default. Records SHA-256, MD5 and PDQ of every image a
								request sends or generates for 30 days, to match hash lists
								later. Nothing is checked or sent anywhere. Skips the EU
								gateway, zero data retention and Enterprise organizations; a
								remote image is never fetched for it.
							</p>
						</div>
					</div>

					<div className="flex items-center gap-3">
						<Switch
							id="content-filter-store-video-hashes"
							checked={storeVideoHashes}
							disabled={pending || readOnly}
							onCheckedChange={(checked) => {
								setSaved(false);
								setVideoHashesEdit(checked);
							}}
						/>
						<div className="space-y-0.5">
							<Label htmlFor="content-filter-store-video-hashes">
								Store video hashes
							</Label>
							<p className="text-xs text-muted-foreground">
								Off by default. Records SHA-256, SHA-1 and MD5 of every video a
								request sends or generates (up to 256 MiB) for 30 days, to match
								hash lists later. Nothing is checked. A linked or generated
								video is downloaded once in the background and never kept. Same
								exemptions as image hashes.
							</p>
						</div>
					</div>

					<div className="space-y-2 pl-12">
						<Label htmlFor="content-filter-images-minors-threshold">
							Minor-signal score
						</Label>
						<Input
							id="content-filter-images-minors-threshold"
							type="number"
							min="0.5"
							max="1"
							step="any"
							className="w-32"
							value={imagesMinorsThreshold}
							disabled={
								pending ||
								readOnly ||
								!preserveFlaggedPayloads ||
								!preserveImages
							}
							onChange={(event) => {
								setSaved(false);
								setImagesMinorsThreshold(event.target.value);
							}}
						/>
						<p className="text-xs text-muted-foreground">
							OpenAI &quot;sexual/minors&quot; score, on any input, at or above
							which a request keeps its images.
						</p>
					</div>

					<div className="flex items-center gap-3">
						<Switch
							id="content-filter-preserve-enterprise"
							checked={preserveFlaggedPayloads && preserveEnterprise}
							disabled={pending || readOnly || !preserveFlaggedPayloads}
							onCheckedChange={(checked) => {
								setSaved(false);
								setPreserveEnterprise(checked);
							}}
						/>
						<div className="space-y-0.5">
							<Label htmlFor="content-filter-preserve-enterprise">
								Also preserve for enterprise organizations
							</Label>
							<p className="text-xs text-muted-foreground">
								Enterprise organizations are excluded unless this is on as well.
								Turn it on only where their agreement permits it.
							</p>
						</div>
					</div>

					<div className="flex items-center gap-3">
						<Switch
							id="content-filter-child-safety-review"
							checked={childSafetyEnabled}
							disabled={pending || readOnly}
							onCheckedChange={(checked) => {
								setSaved(false);
								setChildSafetyEnabled(checked);
							}}
						/>
						<div className="space-y-0.5">
							<Label htmlFor="content-filter-child-safety-review">
								Open child-safety review cases
							</Label>
							<p className="text-xs text-muted-foreground">
								A high-confidence hit opens a priority case for the organization
								and alerts reviewers: an image OpenAI scores sexual/minors at
								the image threshold, or OpenAI sexual/minors and the internal
								classifier&apos;s csam both at theirs on the same request (needs
								both classifiers, one as a shadow). Text flagged by one
								classifier alone never qualifies.{" "}
								<Link
									href="/content-filter/child-safety-review"
									className="underline"
								>
									Review queue
								</Link>
								.
							</p>
						</div>
					</div>

					<div className="flex items-center gap-3 pl-12">
						<Switch
							id="content-filter-child-safety-auto-suspend"
							checked={childSafetyAutoSuspend}
							disabled={pending || readOnly || !childSafetyEnabled}
							onCheckedChange={(checked) => {
								setSaved(false);
								setChildSafetyAutoSuspend(checked);
							}}
						/>
						<div className="space-y-0.5">
							<Label htmlFor="content-filter-child-safety-auto-suspend">
								Suspend new organizations pending review
							</Label>
							<p className="text-xs text-muted-foreground">
								Suspends young, low-spend organizations (below both limits) once
								their open case shows a pattern: enough hits, or 2+ hits at a
								high share of their requests. A single hit never suspends.
								Everything else, and enterprise organizations, is only queued.
							</p>
						</div>
					</div>

					<div className="grid gap-3 pl-12 sm:grid-cols-2 lg:grid-cols-3">
						{CHILD_SAFETY_FIELDS.map((field) => (
							<div key={field.key} className="space-y-1">
								<Label htmlFor={`content-filter-child-safety-${field.key}`}>
									{field.label}
								</Label>
								<Input
									id={`content-filter-child-safety-${field.key}`}
									type="number"
									min={field.min}
									step={field.step}
									value={childSafetyValues[field.key]}
									disabled={
										pending ||
										readOnly ||
										!childSafetyEnabled ||
										(field.autoSuspend === true && !childSafetyAutoSuspend)
									}
									onChange={(event) => {
										setSaved(false);
										setChildSafetyValues((current) => ({
											...current,
											[field.key]: event.target.value,
										}));
									}}
								/>
							</div>
						))}
					</div>

					<div className="flex items-center gap-3">
						<Switch
							id="content-filter-low-trust-sexual-images"
							checked={lowTrustEnabled}
							disabled={pending || readOnly}
							onCheckedChange={(checked) => {
								setSaved(false);
								setLowTrustEnabled(checked);
							}}
						/>
						<div className="space-y-0.5">
							<Label htmlFor="content-filter-low-trust-sexual-images">
								Block sexual images for low-trust organizations
							</Label>
							<p className="text-xs text-muted-foreground">
								Organizations younger than the age limit or below the spend
								limit cannot send images OpenAI scores sexual at the threshold,
								or generate or edit images from such a prompt (or one scored
								sexual/minors at the CSAM threshold). Their image requests are
								moderated and awaited on every provider while moderation is on;
								the prompt check needs OpenAI as the classifier. Enterprise
								organizations, ones with a trust tier override and log-only ones
								are exempt.
							</p>
						</div>
					</div>

					<div className="grid gap-3 pl-12 sm:grid-cols-2 lg:grid-cols-3">
						{LOW_TRUST_FIELDS.map((field) => (
							<div key={field.key} className="space-y-1">
								<Label htmlFor={`content-filter-low-trust-${field.key}`}>
									{field.label}
								</Label>
								<Input
									id={`content-filter-low-trust-${field.key}`}
									type="number"
									min={field.min}
									step={field.step}
									value={lowTrustValues[field.key]}
									disabled={pending || readOnly || !lowTrustEnabled}
									onChange={(event) => {
										setSaved(false);
										setLowTrustValues((current) => ({
											...current,
											[field.key]: event.target.value,
										}));
									}}
								/>
							</div>
						))}
					</div>

					<div className="space-y-2">
						<Label htmlFor="content-filter-classifier">Classifier</Label>
						<Select
							value={classifier}
							disabled={pending || readOnly}
							onValueChange={(value) => {
								setSaved(false);
								setClassifier(value as Classifier);
							}}
						>
							<SelectTrigger id="content-filter-classifier" className="w-64">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{(Object.keys(CLASSIFIER_LABELS) as Classifier[]).map(
									(option) => (
										<SelectItem key={option} value={option}>
											{CLASSIFIER_LABELS[option]}
										</SelectItem>
									),
								)}
							</SelectContent>
						</Select>
						<p className="text-xs text-muted-foreground">
							Model that scores sampled requests and decides the outcome. Jev
							and the internal classifier are text-only. The internal classifier
							runs in our own infrastructure and blocks only on its own verdict;
							its topic tags are recorded, never enforced. Thresholds are per
							classifier, so re-measure before switching an enforcing filter.
						</p>
					</div>

					<div className="space-y-2">
						<p className="text-sm font-medium">Shadow classifiers</p>
						<div className="flex flex-wrap gap-4">
							{(Object.keys(CLASSIFIER_LABELS) as Classifier[])
								.filter((option) => option !== classifier)
								.map((option) => (
									<div key={option} className="flex items-center gap-2">
										<Checkbox
											id={`content-filter-shadow-${option}`}
											checked={activeShadows.includes(option)}
											disabled={pending || readOnly}
											onCheckedChange={(checked) => {
												setSaved(false);
												setShadowClassifiers((current) =>
													checked === true
														? [...current.filter((c) => c !== option), option]
														: current.filter((c) => c !== option),
												);
											}}
										/>
										<Label htmlFor={`content-filter-shadow-${option}`}>
											{CLASSIFIER_LABELS[option]}
										</Label>
									</div>
								))}
						</div>
						<p className="text-xs text-muted-foreground">
							Also score every sampled request with these classifiers, in the
							background and in parallel with the deciding one. Their verdicts
							are recorded and, unless the fallback below is set to Enforce,
							never block or delay a request. Each runs with the same tier,
							input scope and image setting it would use if it decided, so its
							flag rate compares with any other run of it on the{" "}
							<Link href="/content-filter/classifiers" className="underline">
								classifier comparison
							</Link>
							.
						</p>
					</div>

					<div className="space-y-2">
						<Label htmlFor="content-filter-fallback">
							When the deciding classifier returns no verdict
						</Label>
						<Select
							value={fallbackMode}
							disabled={pending || readOnly}
							onValueChange={(value) => {
								setSaved(false);
								setFallbackModeEdit(value as FallbackMode);
							}}
						>
							<SelectTrigger id="content-filter-fallback" className="w-64">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{(Object.keys(FALLBACK_MODES) as FallbackMode[]).map((mode) => (
									<SelectItem key={mode} value={mode}>
										{FALLBACK_MODES[mode].label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<ul className="space-y-1 text-xs text-muted-foreground">
							{(Object.keys(FALLBACK_MODES) as FallbackMode[]).map((mode) => (
								<li key={mode}>
									<span className="font-medium text-foreground">
										{FALLBACK_MODES[mode].label}:
									</span>{" "}
									{FALLBACK_MODES[mode].description}
								</li>
							))}
						</ul>
						<fieldset
							className="space-y-2 pt-2"
							disabled={pending || readOnly || fallbackMode === "off"}
						>
							<legend className="text-sm font-medium">
								Groups the fallback may block
							</legend>
							<div className="flex flex-wrap gap-4">
								{(Object.keys(BLOCK_GROUP_LABELS) as BlockGroup[]).map(
									(group) => (
										<div key={group} className="flex items-center gap-2">
											<Checkbox
												id={`content-filter-fallback-${group}`}
												checked={fallbackGroups.includes(group)}
												disabled={pending || readOnly || fallbackMode === "off"}
												onCheckedChange={(checked) => {
													setSaved(false);
													setFallbackGroupsEdit(
														checked === true
															? [
																	...fallbackGroups.filter((g) => g !== group),
																	group,
																]
															: fallbackGroups.filter((g) => g !== group),
													);
												}}
											/>
											<Label htmlFor={`content-filter-fallback-${group}`}>
												{BLOCK_GROUP_LABELS[group]}
											</Label>
										</div>
									),
								)}
							</div>
						</fieldset>
						<p className="text-xs text-muted-foreground">
							{activeShadows.length === 0
								? "Needs a shadow classifier: without one this setting does nothing. "
								: `The first shadow classifier with a verdict counts, in this order: ${activeShadows.map((option) => CLASSIFIER_LABELS[option]).join(", ")}. `}
							If &quot;Block only selected groups&quot; is on, a group must be
							selected there too; other matches are recorded only. The fallback
							reads text, never images, and does not feed the child-safety
							review queue, automatic suspension or the low-trust image policy.
						</p>
						<p className="text-xs text-muted-foreground">
							With Enforce, the deciding check can take up to its full timeout
							before the fallback decides: 60 seconds for OpenAI moderation and
							Jev, 5 seconds for the internal classifier. A shadow verdict that
							is not in by then is awaited for up to 2 more seconds.
						</p>
						<p className="text-xs text-muted-foreground">
							By default the internal classifier reads the whole conversation
							and OpenAI only the latest turn. With Enforce, a request can then
							be blocked for text in an earlier turn that OpenAI passed.
						</p>
					</div>
				</>
			)}

			{runsInternal && (
				<div className="space-y-2">
					<Label htmlFor={fieldId("internal-scope")}>
						Internal classifier input
					</Label>
					<Select
						value={internalScope}
						disabled={pending || readOnly}
						onValueChange={(value) => {
							setSaved(false);
							setInternalScope(value as Scope);
						}}
					>
						<SelectTrigger id={fieldId("internal-scope")} className="w-64">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{(Object.keys(SCOPE_LABELS) as Scope[]).map((option) => (
								<SelectItem key={option} value={option}>
									{SCOPE_LABELS[option]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<p className="text-xs text-muted-foreground">
						Whole conversation classifies every message, in as many requests as
						its size needs; long agent histories can take seconds, which only
						delays requests when blocking is on. Latest turn only sends the
						system prompt plus the messages after the last assistant reply, in
						one request.
					</p>
				</div>
			)}

			{runsOpenAI && (
				<div className="space-y-2">
					<Label htmlFor="content-filter-openai-scope">OpenAI text input</Label>
					<Select
						value={openaiScope}
						disabled={pending || readOnly}
						onValueChange={(value) => {
							setSaved(false);
							setOpenaiScope(value as Scope);
						}}
					>
						<SelectTrigger id="content-filter-openai-scope" className="w-64">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{(Object.keys(SCOPE_LABELS) as Scope[]).map((option) => (
								<SelectItem key={option} value={option}>
									{SCOPE_LABELS[option]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<p className="text-xs text-muted-foreground">
						OpenAI scores text past about 4,000 tokens as clean, so the text is
						sent in 4 KiB chunks in one call. Latest turn only sends the system
						prompt plus the messages after the last assistant reply (up to 64
						KiB). Whole conversation sends the newest 256 KiB and takes longer
						on long agent histories. Images are always checked.
					</p>
				</div>
			)}

			{!eu && (
				<div className="flex items-center gap-3">
					<Switch
						id="content-filter-spread-moderation-keys"
						checked={spreadModerationKeys}
						disabled={pending || readOnly}
						onCheckedChange={(checked) => {
							setSaved(false);
							setSpreadKeysEdit(checked);
						}}
					/>
					<div className="space-y-0.5">
						<Label htmlFor="content-filter-spread-moderation-keys">
							Spread OpenAI moderation over all eligible keys
						</Label>
						<p className="text-xs text-muted-foreground">
							Off by default. Applies to /v1/moderations, even while sampled
							moderation is off, and to the filter&apos;s own OpenAI calls. Each
							call starts at the next eligible key and skips one that answered
							429 until its retry-after has passed. Which keys are eligible does
							not change: internal-only and dedicated keys still go first. Helps
							only when the keys belong to different OpenAI projects or
							organizations, because OpenAI&apos;s limits apply to those, not to
							a key.
						</p>
					</div>
				</div>
			)}

			{!eu && (
				<div className="flex items-center gap-3">
					<Switch
						id="content-filter-stop-rate-limited"
						checked={stopRateLimitedModeration}
						disabled={pending || readOnly}
						onCheckedChange={(checked) => {
							setSaved(false);
							setStopRateLimitedEdit(checked);
						}}
					/>
					<div className="space-y-0.5">
						<Label htmlFor="content-filter-stop-rate-limited">
							Stop OpenAI moderation once every key is rate limited
						</Label>
						<p className="text-xs text-muted-foreground">
							Off by default. Once every OpenAI key has answered a request with
							a 429 and none is free again within two seconds, the filter sends
							no more OpenAI calls for that request. This saves calls, but it
							can cost a verdict that another try would still have got. Shadow
							classifiers count separately and never stop the deciding one. Does
							not apply to /v1/moderations.
						</p>
					</div>
				</div>
			)}

			{runsTextOnly && (
				<div className="flex items-center gap-3">
					<Switch
						id="content-filter-moderate-images"
						checked={moderateImages}
						disabled={pending || readOnly}
						onCheckedChange={(checked) => {
							setSaved(false);
							setModerateImages(checked);
						}}
					/>
					<div className="space-y-0.5">
						<Label htmlFor="content-filter-moderate-images">
							Moderate images with OpenAI
						</Label>
						<p className="text-xs text-muted-foreground">
							Jev and the internal classifier are text-only. On sends image
							parts to OpenAI moderation and merges the verdicts, for the
							deciding and shadow classifiers alike; off moderates text only and
							leaves images unchecked.
						</p>
					</div>
				</div>
			)}

			<div className="flex items-center gap-3">
				<Switch
					id={fieldId("moderate-embeddings")}
					checked={moderateEmbeddings}
					disabled={pending || readOnly}
					onCheckedChange={(checked) => {
						setSaved(false);
						setModerateEmbeddings(checked);
					}}
				/>
				<div className="space-y-0.5">
					<Label htmlFor={fieldId("moderate-embeddings")}>
						Moderate embeddings
					</Label>
					<p className="text-xs text-muted-foreground">
						On screens /v1/embeddings text inputs with the same providers,
						sampling and blocking as chat. Token-ID inputs are never checked.
						Off leaves embeddings unmoderated.
					</p>
				</div>
			</div>

			<div className="space-y-2">
				<div className="flex items-center justify-between gap-3">
					<p className="text-sm font-medium">Providers</p>
					{!readOnly && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={pending || settings.providers.length === 0}
							onClick={() => {
								setSaved(false);
								setProviderIds(
									allSelected ? [] : settings.providers.map((p) => p.id),
								);
							}}
						>
							{allSelected ? "Unselect all" : "Select all"}
						</Button>
					)}
				</div>
				<p className="text-xs text-muted-foreground">
					Only requests routed to an enabled provider are moderated.{" "}
					{providerIds.length} of {settings.providers.length} selected.
				</p>
				{readOnly ? (
					<div className="flex flex-wrap gap-2">
						{settings.providers
							.filter((p) => p.enabled)
							.map((p) => (
								<Badge key={p.id} variant="secondary">
									{p.name}
								</Badge>
							))}
					</div>
				) : (
					<MultiProviderSelector
						providers={settings.providers}
						selectedProviders={providerIds}
						onProvidersChange={(next) => {
							setSaved(false);
							setProviderIds(next);
						}}
						placeholder="Search and select providers..."
					/>
				)}
			</div>

			<div className="space-y-2">
				<p className="text-sm font-medium">Blocking providers</p>
				<p className="text-xs text-muted-foreground">
					A share of requests routed to these providers, set by the blocking
					sample rate, is checked before the provider call and blocked on a
					violation, even while blocking is off for everyone else. The rest are
					monitored log-only at the sample rate above. These providers do not
					need to be in the provider list. The enterprise and log-only
					organization exemptions still apply.
				</p>
				{readOnly ? (
					<div className="flex flex-wrap gap-2">
						{settings.providers
							.filter((p) => p.enforced)
							.map((p) => (
								<Badge key={p.id} variant="secondary">
									{p.name}
								</Badge>
							))}
					</div>
				) : (
					<MultiProviderSelector
						providers={settings.providers}
						selectedProviders={enforceProviderIds}
						onProvidersChange={(next) => {
							setSaved(false);
							setEnforceProviderIds(next);
						}}
						placeholder="Search and select blocking providers..."
					/>
				)}
			</div>

			<div className="space-y-2">
				<p className="text-sm font-medium">DevPass blocking providers</p>
				<p className="text-xs text-muted-foreground">
					Extra blocking providers for DevPass organizations only. They behave
					like the blocking providers above, at the same blocking sample rate.
				</p>
				{readOnly ? (
					<div className="flex flex-wrap gap-2">
						{settings.providers
							.filter((p) => p.devPassEnforced)
							.map((p) => (
								<Badge key={p.id} variant="secondary">
									{p.name}
								</Badge>
							))}
					</div>
				) : (
					<MultiProviderSelector
						providers={settings.providers}
						selectedProviders={devPassEnforceProviderIds}
						onProvidersChange={(next) => {
							setSaved(false);
							setDevPassEnforceProviderIds(next);
						}}
						placeholder="Search and select DevPass blocking providers..."
					/>
				)}
			</div>

			<div className="space-y-2">
				<Label htmlFor={fieldId("enforce-sample-rate")}>
					Blocking sample rate (%)
				</Label>
				<Input
					id={fieldId("enforce-sample-rate")}
					type="number"
					min={0}
					max={100}
					step="any"
					className="w-32"
					value={enforceSampleRate}
					disabled={pending || readOnly || enforce}
					onChange={(event) => {
						setSaved(false);
						setEnforceSampleRate(event.target.value);
					}}
				/>
				<p className="text-xs text-muted-foreground">
					Share of a blocking provider&apos;s requests checked in blocking mode.
					Ignored while blocking is on for everyone.
				</p>
			</div>

			<ImageSafetySettingsFields
				value={imageSafety}
				onChange={(value) => {
					setSaved(false);
					setImageSafety(value);
				}}
				disabled={pending || readOnly}
				eu={eu}
				fieldId={fieldId}
			/>

			<VideoSafetySettingsFields
				value={videoSafety}
				onChange={(value) => {
					setSaved(false);
					setVideoSafety(value);
				}}
				disabled={pending || readOnly}
				eu={eu}
				fieldId={fieldId}
			/>

			<div className="flex items-center gap-3">
				{!readOnly && (
					<Button type="submit" disabled={pending}>
						{pending ? "Saving…" : "Save"}
					</Button>
				)}
				{error && <p className="text-sm text-destructive">{error}</p>}
				{saved && !error && (
					<p className="text-sm text-muted-foreground">Saved.</p>
				)}
			</div>
		</form>
	);
}

const EU_FIXED_SETTINGS = [
	{
		label: "Classifier",
		value: "Internal classifier",
		note: "Runs in the EU cluster. OpenAI moderation and Jev run outside the EU, so request content never reaches them.",
	},
	{
		label: "Shadow classifiers",
		value: "None",
		note: "Every other classifier runs outside the EU.",
	},
	{
		label: "Image moderation",
		value: "Off",
		note: "The internal classifier is text-only; images would go to OpenAI.",
	},
	{
		label: "Preserve flagged payloads",
		value: "Off",
		note: "Flagged payloads are stored in the US database, so EU requests are never copied.",
	},
];

/** The EU gateway's fixed settings, shown instead of their controls. */
function EuFixedSettings() {
	return (
		<div className="space-y-3 rounded-lg border bg-muted/40 p-4">
			<p className="text-sm font-medium">Fixed for the EU endpoint</p>
			<dl className="grid gap-3 sm:grid-cols-2">
				{EU_FIXED_SETTINGS.map((item) => (
					<div key={item.label} className="space-y-0.5">
						<dt className="text-xs text-muted-foreground">{item.label}</dt>
						<dd className="text-sm font-medium">{item.value}</dd>
						<dd className="text-xs text-muted-foreground">{item.note}</dd>
					</div>
				))}
			</dl>
		</div>
	);
}
