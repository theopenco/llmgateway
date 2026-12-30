"use client";

import { Loader2, Settings2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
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
import { apiErrorMessage } from "@/lib/api-error";
import { useApi } from "@/lib/fetch-client";

import {
	addCalendarDays,
	ENTERPRISE_TRIAL_DAY_PRESETS,
	ENTERPRISE_TRIAL_DAYS,
	extendTrialEnd,
	formatPlanTermLabel,
	getPlanTerm,
	TRIAL_EXTENSION_DAY_PRESETS,
	TRIAL_TERM_CRITICAL_DAYS,
	TRIAL_TERM_EXPIRING_DAYS,
} from "@llmgateway/shared";
import {
	ENTERPRISE_FEATURE_DETAILS,
	ENTERPRISE_FEATURES,
	normalizeEnterpriseFeatures,
	type EnterpriseFeature,
} from "@llmgateway/shared/enterprise-features";

type Plan = "free" | "pro" | "enterprise";

interface ManageOrgDialogProps {
	orgId: string;
	orgName: string;
	plan: string;
	seats: number | null;
	apiKeyLimit: number | null;
	projectLimit: number | null;
	trustTierOverride?: number | null;
	// Undefined when the settings response is unavailable: the controls are
	// hidden and the save leaves both values untouched.
	contentFilterTierOverride?: number | null;
	contentFilterLogOnly?: boolean;
	// Undefined leaves the exemption untouched on save.
	contentFilterExempt?: boolean;
	planExpiresAt: string | null;
	planStartedAt: string | null;
	isTrialActive: boolean;
	trialStartDate: string | null;
	trialEndDate: string | null;
	// Stored enterprise feature keys; null = none.
	enterpriseFeatures: string[] | null;
	primaryTrigger?: boolean;
}

const PLAN_DEFAULT_SEATS: Record<Plan, number> = {
	free: 5,
	pro: 5,
	enterprise: 100,
};

const PLAN_DEFAULT_API_KEYS: Record<Plan, number> = {
	free: 5,
	pro: 20,
	enterprise: 500,
};

const PLAN_DEFAULT_PROJECTS: Record<Plan, number> = {
	free: 10,
	pro: 10,
	enterprise: 250,
};

// Contract lengths we actually sell, offered as one-click presets so booking a
// renewal does not turn into date arithmetic in the admin's head.
const TERM_PRESETS: { label: string; months: number }[] = [
	{ label: "3 months", months: 3 },
	{ label: "6 months", months: 6 },
	{ label: "1 year", months: 12 },
	{ label: "2 years", months: 24 },
];

/** Timestamps arrive as ISO strings; `<input type="date">` wants YYYY-MM-DD. */
function toDateInputValue(value: string | null): string {
	return value ? value.slice(0, 10) : "";
}

function todayInputValue(): string {
	return new Date().toISOString().slice(0, 10);
}

/** Adds whole months in UTC, clamping to the last day of a shorter month. */
function addMonths(dateInput: string, months: number): string {
	const [year, month, day] = dateInput.split("-").map(Number);
	const target = new Date(Date.UTC(year, month - 1 + months, 1));
	const daysInTargetMonth = new Date(
		Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
	).getUTCDate();
	target.setUTCDate(Math.min(day, daysInTargetMonth));
	return target.toISOString().slice(0, 10);
}

export function ManageOrgDialog({
	orgId,
	orgName,
	plan,
	seats,
	apiKeyLimit,
	projectLimit,
	trustTierOverride,
	contentFilterTierOverride,
	contentFilterLogOnly,
	contentFilterExempt,
	planExpiresAt,
	planStartedAt,
	isTrialActive,
	trialStartDate,
	trialEndDate,
	enterpriseFeatures,
	primaryTrigger = false,
}: ManageOrgDialogProps) {
	const router = useRouter();
	const $api = useApi();
	const [open, setOpen] = useState(false);
	const [validationError, setValidationError] = useState<string | null>(null);
	const manageMutation = $api.useMutation(
		"patch",
		"/admin/organizations/{orgId}/manage",
		{
			meta: { inlineError: true },
			onSuccess: () => {
				setOpen(false);
				router.refresh();
			},
		},
	);
	const loading = manageMutation.isPending;
	const error =
		validationError ??
		(manageMutation.isError
			? apiErrorMessage(manageMutation.error, "Failed to update organization")
			: null);

	const handleOpenChange = (next: boolean) => {
		if (next) {
			manageMutation.reset();
			setValidationError(null);
			setNameValue(orgName);
			setPlanValue(plan === "pro" || plan === "enterprise" ? plan : "free");
			setSeatsValue(seats === null ? "" : String(seats));
			setApiKeyLimitValue(apiKeyLimit === null ? "" : String(apiKeyLimit));
			setProjectLimitValue(projectLimit === null ? "" : String(projectLimit));
			setTrustTierValue(null);
			setContentFilterTierValue(
				contentFilterTierOverride === null ||
					contentFilterTierOverride === undefined
					? "auto"
					: String(contentFilterTierOverride),
			);
			setContentFilterLogOnlyValue(contentFilterLogOnly ?? false);
			setContentFilterExemptValue(contentFilterExempt ?? false);
			setStartedAtValue(toDateInputValue(planStartedAt));
			setExpiresAtValue(toDateInputValue(planExpiresAt));
			setTrialActiveValue(isTrialActive);
			setTrialStartValue(toDateInputValue(trialStartDate));
			setTrialEndValue(toDateInputValue(trialEndDate));
			setTrialDaysValue(String(ENTERPRISE_TRIAL_DAYS));
			setFeaturesValue(initialFeatures());
		}
		setOpen(next);
	};
	// A non-enterprise org starts with every feature ticked, so promoting it
	// saves the full current list unless the admin unticks some.
	const initialFeatures = (): EnterpriseFeature[] =>
		plan === "enterprise"
			? normalizeEnterpriseFeatures(enterpriseFeatures)
			: [...ENTERPRISE_FEATURES];
	const [featuresValue, setFeaturesValue] =
		useState<EnterpriseFeature[]>(initialFeatures);
	const toggleFeature = (feature: EnterpriseFeature, checked: boolean) => {
		setFeaturesValue((current) =>
			normalizeEnterpriseFeatures(
				checked
					? [...current, feature]
					: current.filter((value) => value !== feature),
			),
		);
	};
	const [nameValue, setNameValue] = useState(orgName);
	const [planValue, setPlanValue] = useState<Plan>(
		plan === "pro" || plan === "enterprise" ? plan : "free",
	);
	const [seatsValue, setSeatsValue] = useState(
		seats === null ? "" : String(seats),
	);
	const [apiKeyLimitValue, setApiKeyLimitValue] = useState(
		apiKeyLimit === null ? "" : String(apiKeyLimit),
	);
	const [projectLimitValue, setProjectLimitValue] = useState(
		projectLimit === null ? "" : String(projectLimit),
	);
	const [trustTierSelection, setTrustTierValue] = useState<string | null>(null);
	const trustTierValue =
		trustTierSelection ??
		(trustTierOverride === undefined
			? "unavailable"
			: trustTierOverride === null
				? "auto"
				: String(trustTierOverride));
	const hasContentFilterControls =
		contentFilterTierOverride !== undefined &&
		contentFilterLogOnly !== undefined;
	const [contentFilterTierValue, setContentFilterTierValue] = useState(
		contentFilterTierOverride === null ||
			contentFilterTierOverride === undefined
			? "auto"
			: String(contentFilterTierOverride),
	);
	const [contentFilterLogOnlyValue, setContentFilterLogOnlyValue] = useState(
		contentFilterLogOnly ?? false,
	);
	const [contentFilterExemptValue, setContentFilterExemptValue] = useState(
		contentFilterExempt ?? false,
	);
	const [startedAtValue, setStartedAtValue] = useState(
		toDateInputValue(planStartedAt),
	);
	const [expiresAtValue, setExpiresAtValue] = useState(
		toDateInputValue(planExpiresAt),
	);

	const [trialActiveValue, setTrialActiveValue] = useState(isTrialActive);
	const [trialStartValue, setTrialStartValue] = useState(
		toDateInputValue(trialStartDate),
	);
	const [trialEndValue, setTrialEndValue] = useState(
		toDateInputValue(trialEndDate),
	);
	const [trialDaysValue, setTrialDaysValue] = useState(
		String(ENTERPRISE_TRIAL_DAYS),
	);

	// Both dates or no term: an expiry on its own can be a legacy Pro renewal
	// date left behind by Stripe, and the customer is shown nothing for it, so
	// the preview must not promise a countdown that will never appear.
	const previewTerm =
		startedAtValue !== "" && expiresAtValue !== ""
			? getPlanTerm({ expiresAt: expiresAtValue, startedAt: startedAtValue })
			: null;

	const expiryNeedsStart = expiresAtValue !== "" && startedAtValue === "";

	// Previewed from the dates alone rather than from `getOrganizationTerm`, so
	// the countdown stays visible while a lapsed trial is being extended — that
	// is exactly when the admin needs to see how far in the past it sits.
	const trialPreview = getPlanTerm({
		expiresAt: trialEndValue || null,
		startedAt: trialStartValue || null,
		thresholds: {
			expiring: TRIAL_TERM_EXPIRING_DAYS,
			critical: TRIAL_TERM_CRITICAL_DAYS,
		},
	});

	const parsedTrialDays = Number(trialDaysValue.trim());
	const trialDaysValid =
		Number.isInteger(parsedTrialDays) &&
		parsedTrialDays > 0 &&
		parsedTrialDays <= 3650;

	const hasTrialDates = trialStartValue !== "" || trialEndValue !== "";

	const startTrial = () => {
		if (!trialDaysValid) {
			setValidationError("Trial length must be a whole number of days");
			return;
		}
		const start = todayInputValue();
		setValidationError(null);
		setTrialActiveValue(true);
		setTrialStartValue(start);
		setTrialEndValue(addCalendarDays(start, parsedTrialDays));
	};

	// Extending revives an ended trial as well as pushing a running one out: an
	// admin buying a customer more time means the trial is on again, whatever
	// state the toggle was left in.
	const extendTrial = (days: number) => {
		setValidationError(null);
		setTrialActiveValue(true);
		setTrialEndValue(
			extendTrialEnd(trialEndValue || null, days, todayInputValue()),
		);
		if (trialStartValue === "") {
			setTrialStartValue(todayInputValue());
		}
	};

	// A preset books a fresh term starting today rather than extending from the
	// existing start date — otherwise clicking "1 year" on a contract that began
	// a year ago would recompute the same expiry and appear to do nothing.
	const applyPreset = (months: number) => {
		const start = todayInputValue();
		setStartedAtValue(start);
		setExpiresAtValue(addMonths(start, months));
	};

	const handleSubmit = () => {
		const trimmedName = nameValue.trim();
		if (trimmedName === "") {
			setValidationError("Organization name is required");
			return;
		}

		let seatsToSave: number | null = null;
		const trimmed = seatsValue.trim();
		if (trimmed !== "") {
			const parsed = Number(trimmed);
			if (!Number.isInteger(parsed) || parsed < 0) {
				setValidationError("Seats must be a non-negative whole number");
				return;
			}
			seatsToSave = parsed;
		}

		let apiKeyLimitToSave: number | null = null;
		const trimmedApiKeyLimit = apiKeyLimitValue.trim();
		if (trimmedApiKeyLimit !== "") {
			const parsed = Number(trimmedApiKeyLimit);
			if (!Number.isInteger(parsed) || parsed < 0) {
				setValidationError("API key limit must be a non-negative whole number");
				return;
			}
			apiKeyLimitToSave = parsed;
		}

		let projectLimitToSave: number | null = null;
		const trimmedProjectLimit = projectLimitValue.trim();
		if (trimmedProjectLimit !== "") {
			const parsed = Number(trimmedProjectLimit);
			if (!Number.isInteger(parsed) || parsed < 0) {
				setValidationError("Project limit must be a non-negative whole number");
				return;
			}
			projectLimitToSave = parsed;
		}

		if (startedAtValue !== "" && expiresAtValue === "") {
			setValidationError("A plan start date needs an expiry date too");
			return;
		}

		if (
			startedAtValue !== "" &&
			expiresAtValue !== "" &&
			startedAtValue >= expiresAtValue
		) {
			setValidationError("Plan start date must be before the expiry date");
			return;
		}

		if (trialActiveValue && trialEndValue === "") {
			setValidationError("An active trial needs an end date");
			return;
		}

		if (
			trialStartValue !== "" &&
			trialEndValue !== "" &&
			trialStartValue >= trialEndValue
		) {
			setValidationError("Trial start date must be before the trial end date");
			return;
		}

		setValidationError(null);
		manageMutation.mutate({
			params: { path: { orgId } },
			body: {
				name: trimmedName,
				plan: planValue,
				seats: seatsToSave,
				apiKeyLimit: apiKeyLimitToSave,
				projectLimit: projectLimitToSave,
				...(trustTierOverride !== undefined
					? {
							trustTierOverride:
								trustTierValue === "auto" ? null : Number(trustTierValue),
						}
					: {}),
				...(hasContentFilterControls
					? {
							contentFilterTierOverride:
								contentFilterTierValue === "auto"
									? null
									: Number(contentFilterTierValue),
							contentFilterLogOnly: contentFilterLogOnlyValue,
						}
					: {}),
				...(contentFilterExempt !== undefined
					? { contentFilterExempt: contentFilterExemptValue }
					: {}),
				planStartedAt: startedAtValue === "" ? null : startedAtValue,
				planExpiresAt: expiresAtValue === "" ? null : expiresAtValue,
				isTrialActive: trialActiveValue,
				trialStartDate: trialStartValue === "" ? null : trialStartValue,
				trialEndDate: trialEndValue === "" ? null : trialEndValue,
				...(planValue === "enterprise"
					? { enterpriseFeatures: featuresValue }
					: {}),
			},
		});
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogTrigger asChild>
				<Button variant={primaryTrigger ? "default" : "outline"} size="sm">
					<Settings2 className="mr-1.5 h-4 w-4" />
					Manage org
				</Button>
			</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Manage {orgName}</DialogTitle>
					<DialogDescription>
						Change the plan tier, set the plan term or trial window, and
						override the team-member seat, API-key and project limits.
					</DialogDescription>
				</DialogHeader>

				<div className="space-y-4 py-4">
					<div className="space-y-2">
						<Label htmlFor="manageName">Organization name</Label>
						<Input
							id="manageName"
							value={nameValue}
							onChange={(e) => setNameValue(e.target.value)}
							placeholder="Organization name"
							maxLength={255}
						/>
					</div>

					<div className="space-y-2">
						<Label htmlFor="managePlan">Plan tier</Label>
						<Select
							value={planValue}
							onValueChange={(v) => setPlanValue(v as Plan)}
						>
							<SelectTrigger id="managePlan">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="free">Free</SelectItem>
								<SelectItem value="pro">Pro</SelectItem>
								<SelectItem value="enterprise">Enterprise</SelectItem>
							</SelectContent>
						</Select>
					</div>

					{planValue === "enterprise" && (
						<div className="space-y-3 rounded-lg border p-3">
							<div className="flex items-center justify-between gap-2">
								<Label>Enterprise features</Label>
								<div className="flex items-center gap-1">
									<Button
										type="button"
										variant="ghost"
										size="sm"
										className="h-7 px-2 text-xs"
										onClick={() => setFeaturesValue([...ENTERPRISE_FEATURES])}
									>
										Select all
									</Button>
									<Button
										type="button"
										variant="ghost"
										size="sm"
										className="text-muted-foreground h-7 px-2 text-xs"
										onClick={() => setFeaturesValue([])}
									>
										Clear
									</Button>
								</div>
							</div>
							<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
								{ENTERPRISE_FEATURES.map((feature) => (
									<label
										key={feature}
										className="flex items-start gap-2 text-sm"
										title={ENTERPRISE_FEATURE_DETAILS[feature].description}
									>
										<Checkbox
											checked={featuresValue.includes(feature)}
											onCheckedChange={(checked) =>
												toggleFeature(feature, checked === true)
											}
										/>
										{ENTERPRISE_FEATURE_DETAILS[feature].label}
									</label>
								))}
							</div>
							<p className="text-muted-foreground text-xs">
								Applies on the hosted service. Features added later are not
								granted automatically. Rate limits, seats, projects and API keys
								follow the plan and are not toggled here.
							</p>
						</div>
					)}

					<div className="space-y-3 rounded-lg border p-3">
						<div className="flex items-center justify-between gap-2">
							<Label>Plan term</Label>
							{previewTerm ? (
								<span className="text-muted-foreground text-xs tabular-nums">
									{formatPlanTermLabel(previewTerm)}
									{previewTerm.totalDays !== null
										? ` · ${previewTerm.totalDays}-day term`
										: ""}
								</span>
							) : (
								<span className="text-muted-foreground text-xs">
									{expiryNeedsStart ? "No term booked" : "No end date"}
								</span>
							)}
						</div>

						<div className="grid grid-cols-2 gap-3">
							<div className="space-y-1.5">
								<Label
									htmlFor="managePlanStartedAt"
									className="text-muted-foreground text-xs font-normal"
								>
									Starts
								</Label>
								<Input
									id="managePlanStartedAt"
									type="date"
									value={startedAtValue}
									onChange={(e) => setStartedAtValue(e.target.value)}
								/>
							</div>
							<div className="space-y-1.5">
								<Label
									htmlFor="managePlanExpiresAt"
									className="text-muted-foreground text-xs font-normal"
								>
									Expires
								</Label>
								<Input
									id="managePlanExpiresAt"
									type="date"
									value={expiresAtValue}
									onChange={(e) => setExpiresAtValue(e.target.value)}
								/>
							</div>
						</div>

						<div className="flex flex-wrap items-center gap-1.5">
							{TERM_PRESETS.map((preset) => (
								<Button
									key={preset.months}
									type="button"
									variant="outline"
									size="sm"
									className="h-7 px-2 text-xs"
									onClick={() => applyPreset(preset.months)}
								>
									{preset.label}
								</Button>
							))}
							{(startedAtValue !== "" || expiresAtValue !== "") && (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className="text-muted-foreground h-7 px-2 text-xs"
									onClick={() => {
										setStartedAtValue("");
										setExpiresAtValue("");
									}}
								>
									Clear
								</Button>
							)}
						</div>

						<p className="text-muted-foreground text-xs">
							Presets start a new term today; edit the dates directly to
							backdate one. Leave both empty for an open-ended plan.
						</p>

						{expiryNeedsStart && (
							<p className="text-muted-foreground text-xs">
								A term needs both dates, so nothing is shown to the customer
								yet. This expiry date on its own is most likely a leftover
								renewal date from an old Pro subscription — set a start date to
								book it as an agreement, or clear it.
							</p>
						)}
					</div>

					<div className="space-y-3 rounded-lg border p-3">
						<div className="flex items-center justify-between gap-2">
							<Label htmlFor="manageTrialActive">Enterprise trial</Label>
							<div className="flex items-center gap-2">
								{trialPreview ? (
									<span className="text-muted-foreground text-xs tabular-nums">
										{formatPlanTermLabel(trialPreview)}
										{trialPreview.totalDays !== null
											? ` · ${trialPreview.totalDays}-day trial`
											: ""}
										{trialActiveValue ? "" : " · inactive"}
									</span>
								) : null}
								<Switch
									id="manageTrialActive"
									checked={trialActiveValue}
									onCheckedChange={setTrialActiveValue}
								/>
							</div>
						</div>

						{(trialActiveValue || hasTrialDates) && (
							<div className="grid grid-cols-2 gap-3">
								<div className="space-y-1.5">
									<Label
										htmlFor="manageTrialStart"
										className="text-muted-foreground text-xs font-normal"
									>
										Starts
									</Label>
									<Input
										id="manageTrialStart"
										type="date"
										value={trialStartValue}
										onChange={(e) => setTrialStartValue(e.target.value)}
									/>
								</div>
								<div className="space-y-1.5">
									<Label
										htmlFor="manageTrialEnd"
										className="text-muted-foreground text-xs font-normal"
									>
										Ends
									</Label>
									<Input
										id="manageTrialEnd"
										type="date"
										value={trialEndValue}
										onChange={(e) => setTrialEndValue(e.target.value)}
									/>
								</div>
							</div>
						)}

						<div className="flex flex-wrap items-end gap-1.5">
							<div className="space-y-1.5">
								<Label
									htmlFor="manageTrialDays"
									className="text-muted-foreground text-xs font-normal"
								>
									Trial length (days)
								</Label>
								<Input
									id="manageTrialDays"
									type="number"
									min="1"
									step="1"
									className="h-7 w-24 text-xs"
									value={trialDaysValue}
									onChange={(e) => setTrialDaysValue(e.target.value)}
								/>
							</div>
							{ENTERPRISE_TRIAL_DAY_PRESETS.map((days) => (
								<Button
									key={days}
									type="button"
									variant="ghost"
									size="sm"
									className="text-muted-foreground h-7 px-2 text-xs"
									onClick={() => setTrialDaysValue(String(days))}
								>
									{days}d
								</Button>
							))}
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="ml-auto h-7 px-2 text-xs"
								onClick={startTrial}
							>
								Start trial
							</Button>
						</div>

						{trialEndValue !== "" && (
							<div className="flex flex-wrap items-center gap-1.5">
								<span className="text-muted-foreground text-xs">Extend by</span>
								{TRIAL_EXTENSION_DAY_PRESETS.map((days) => (
									<Button
										key={days}
										type="button"
										variant="outline"
										size="sm"
										className="h-7 px-2 text-xs"
										onClick={() => extendTrial(days)}
									>
										+{days}d
									</Button>
								))}
								{trialActiveValue && (
									<Button
										type="button"
										variant="ghost"
										size="sm"
										className="text-muted-foreground ml-auto h-7 px-2 text-xs"
										onClick={() => setTrialActiveValue(false)}
									>
										End trial
									</Button>
								)}
							</div>
						)}

						<p className="text-muted-foreground text-xs">
							While a trial runs it is the countdown the customer sees, ahead of
							the plan term. Extend it at any time — a lapsed trial is extended
							from today, so the customer gets the full extension. Ending one
							keeps the dates on record as history.
						</p>

						<p className="text-muted-foreground text-xs">
							The end date is indicative: nothing is revoked when a trial
							expires. The plan tier above decides what the customer can use,
							and only ever changes by hand.
						</p>
					</div>

					<div className="space-y-2">
						<Label htmlFor="manageSeats">Seat limit override</Label>
						<Input
							id="manageSeats"
							type="number"
							min="0"
							step="1"
							value={seatsValue}
							onChange={(e) => setSeatsValue(e.target.value)}
							placeholder={`Default (${PLAN_DEFAULT_SEATS[planValue]})`}
						/>
						<p className="text-xs text-muted-foreground">
							Leave empty to use the plan default (
							{PLAN_DEFAULT_SEATS[planValue]} seats). When set, this value takes
							precedence for both display and enforcement.
						</p>
					</div>

					<div className="space-y-2">
						<Label htmlFor="manageApiKeyLimit">API key limit override</Label>
						<Input
							id="manageApiKeyLimit"
							type="number"
							min="0"
							step="1"
							value={apiKeyLimitValue}
							onChange={(e) => setApiKeyLimitValue(e.target.value)}
							placeholder={`Default (${PLAN_DEFAULT_API_KEYS[planValue]})`}
						/>
						<p className="text-xs text-muted-foreground">
							Leave empty to use the plan default (
							{PLAN_DEFAULT_API_KEYS[planValue]} active API keys per
							organization). When set, this value takes precedence for both
							display and enforcement.
						</p>
					</div>

					<div className="space-y-2">
						<Label htmlFor="manageProjectLimit">Project limit override</Label>
						<Input
							id="manageProjectLimit"
							type="number"
							min="0"
							step="1"
							value={projectLimitValue}
							onChange={(e) => setProjectLimitValue(e.target.value)}
							placeholder={`Default (${PLAN_DEFAULT_PROJECTS[planValue]})`}
						/>
						<p className="text-xs text-muted-foreground">
							Leave empty to use the plan default (
							{PLAN_DEFAULT_PROJECTS[planValue]} projects per organization).
							When set, this value takes precedence when enforcing the cap on
							project creation.
						</p>
					</div>

					<div className="space-y-2">
						<Label htmlFor="manageTrustTier">Trust tier override</Label>
						<Select
							value={trustTierValue}
							onValueChange={setTrustTierValue}
							disabled={trustTierOverride === undefined}
						>
							<SelectTrigger id="manageTrustTier">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{trustTierOverride === undefined && (
									<SelectItem value="unavailable">
										Unavailable (unchanged)
									</SelectItem>
								)}
								<SelectItem value="auto">
									Automatic (age/spend ladder)
								</SelectItem>
								<SelectItem value="0">Tier 0 — tightest limits</SelectItem>
								<SelectItem value="1">Tier 1</SelectItem>
								<SelectItem value="2">Tier 2</SelectItem>
								<SelectItem value="3">Tier 3</SelectItem>
								<SelectItem value="4">Tier 4 — highest limits</SelectItem>
							</SelectContent>
						</Select>
						<p className="text-xs text-muted-foreground">
							Pins the anti-abuse trust tier (RPM multiplier, daily/monthly
							spend caps, top-up allowance). Takes precedence over the computed
							age/spend ladder in both directions — hold an abusive org down or
							lift a vetted one past the age floors. Automatic follows the
							ladder.
						</p>
					</div>

					{hasContentFilterControls ? (
						<>
							<div className="space-y-2">
								<Label htmlFor="manageContentFilterTier">
									Content filter tier override
								</Label>
								<Select
									value={contentFilterTierValue}
									onValueChange={setContentFilterTierValue}
								>
									<SelectTrigger id="manageContentFilterTier">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="auto">
											Automatic (follows trust tier)
										</SelectItem>
										<SelectItem value="0">Tier 0 — strict</SelectItem>
										<SelectItem value="1">Tier 1 — strict</SelectItem>
										<SelectItem value="2">Tier 2 — strict</SelectItem>
										<SelectItem value="3">Tier 3 — lenient</SelectItem>
										<SelectItem value="4">Tier 4 — lenient</SelectItem>
									</SelectContent>
								</Select>
								<p className="text-xs text-muted-foreground">
									Strictness of the gateway content filter. Tiers 0–2 flag on
									OpenAI moderation flags or high category scores; tiers 3–4
									only on very high scores. Automatic follows the trust tier, so
									it rises with account age and spend.
									{planValue === "enterprise"
										? " Enterprise organizations are never blocked unless enterprise enforcement is enabled globally."
										: ""}
								</p>
							</div>

							<div className="flex items-center gap-3">
								<Switch
									id="manageContentFilterLogOnly"
									checked={contentFilterLogOnlyValue}
									onCheckedChange={setContentFilterLogOnlyValue}
								/>
								<div className="space-y-0.5">
									<Label htmlFor="manageContentFilterLogOnly">
										Content filter: log only
									</Label>
									<p className="text-xs text-muted-foreground">
										Keep sampling and recording violations for this organization
										but never block its requests, even when blocking is enabled
										globally.
									</p>
								</div>
							</div>

							{contentFilterExempt !== undefined ? (
								<div className="flex items-center gap-3">
									<Switch
										id="manageContentFilterExempt"
										checked={contentFilterExemptValue}
										onCheckedChange={setContentFilterExemptValue}
									/>
									<div className="space-y-0.5">
										<Label htmlFor="manageContentFilterExempt">
											Content filter: exempt
										</Label>
										<p className="text-xs text-muted-foreground">
											Run no content filter for this organization: no moderation
											call, verdict, flagged payload or child-safety review.
											Only for organizations covered by a provider
											zero-data-retention agreement.
										</p>
									</div>
								</div>
							) : null}
						</>
					) : null}

					{error && <p className="text-sm text-destructive">{error}</p>}
				</div>

				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => setOpen(false)}
						disabled={loading}
					>
						Cancel
					</Button>
					<Button onClick={handleSubmit} disabled={loading}>
						{loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
						Save
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
