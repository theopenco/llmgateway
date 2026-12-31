"use client";

import {
	BadgeCheck,
	Building2,
	FileCheck2,
	Globe,
	Hourglass,
	ImageIcon,
	Loader2,
	ShieldCheck,
	Type,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useMemo, useState } from "react";
import { toast } from "sonner";

import { AuditReportField } from "@/components/brand/AuditReportField";
import { BrandPreview } from "@/components/brand/BrandPreview";
import {
	changedProfileKeys,
	countryName,
	draftToPublicPolicy,
	HEADQUARTERS_CODES,
	joinList,
	profileFieldError,
	profilePatchBody,
	profileToDraft,
	REQUIRED_PROFILE_KEYS,
} from "@/components/brand/carrier-profile";
import { useCompany } from "@/components/dashboard/company-context";
import { useInvalidateCompanies } from "@/components/dashboard/useInvalidateCompanies";
import { ProviderBrandingFields } from "@/components/ProviderBrandingFields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useApi } from "@/lib/fetch-client";
import { useInvalidateFleet } from "@/lib/use-invalidate-fleet";
import { cn } from "@/lib/utils";

import {
	AUDIT_REPORT_LABELS,
	AUDITED_CERTIFICATIONS,
	type AuditedCertification,
	type AuditReportKind,
	MAX_AUDIT_REPORT_SIZE_LABEL,
	requiredAuditReport,
} from "@llmgateway/shared/airside-audit-reports";

import type { MissingReport } from "@/components/brand/AuditReportField";
import type {
	CompanyClaim,
	ProfileDraft,
	ProfileKey,
	ProfilePatchBody,
	Soc2State,
	TriState,
} from "@/components/brand/carrier-profile";
import type { ReactNode } from "react";

interface SelectedReport {
	kind: AuditReportKind;
	file: File;
	previousReportId: string | null;
	previousProfileUpdatedAt: string | null;
}
type ReportFiles = Partial<Record<AuditReportKind, SelectedReport>>;

const NOT_STATED = "__none";

function errorMessage(error: unknown, fallback: string) {
	return (error as { message?: string } | null)?.message ?? fallback;
}

function Section({
	icon: Icon,
	title,
	description,
	children,
	id,
}: {
	icon: typeof Type;
	title: string;
	description: ReactNode;
	children: ReactNode;
	id: string;
}) {
	return (
		<section
			aria-labelledby={`${id}-title`}
			className="border-border bg-card rounded-xl border"
		>
			<div className="flex items-start gap-3 border-b px-5 py-4">
				<span className="bg-primary/10 text-primary flex size-8 shrink-0 items-center justify-center rounded-md">
					<Icon className="size-4" aria-hidden />
				</span>
				<div>
					<h2 id={`${id}-title`} className="font-display font-bold">
						{title}
					</h2>
					<p className="text-muted-foreground text-xs leading-relaxed">
						{description}
					</p>
				</div>
			</div>
			<div className="space-y-5 px-5 py-5">{children}</div>
		</section>
	);
}

function FieldLabel({
	htmlFor,
	children,
	required,
}: {
	htmlFor?: string;
	children: ReactNode;
	required?: boolean;
}) {
	return (
		<Label htmlFor={htmlFor} className="flex items-center gap-1.5">
			{children}
			{required ? (
				<span className="text-primary font-mono text-[0.6rem] tracking-wider uppercase">
					Required
				</span>
			) : null}
		</Label>
	);
}

function TextField({
	field,
	label,
	placeholder,
	type = "text",
	draft,
	setField,
	hint,
	maxLength,
	disabled,
}: {
	field: ProfileKey;
	label: string;
	placeholder: string;
	type?: "text" | "url";
	draft: ProfileDraft;
	setField: (key: ProfileKey, value: string) => void;
	hint?: string;
	maxLength?: number;
	disabled?: boolean;
}) {
	const id = `profile-${field}`;
	const required = (REQUIRED_PROFILE_KEYS as readonly ProfileKey[]).includes(
		field,
	);
	const error = profileFieldError(field, draft);
	const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
	return (
		<div className="space-y-1.5">
			<FieldLabel htmlFor={id} required={required}>
				{label}
			</FieldLabel>
			<Input
				id={id}
				data-testid={id}
				type={type}
				inputMode={type === "url" ? "url" : undefined}
				value={draft[field]}
				placeholder={placeholder}
				maxLength={maxLength ?? 500}
				disabled={disabled}
				aria-invalid={error ? true : undefined}
				aria-describedby={describedBy}
				onChange={(event) => setField(field, event.target.value)}
			/>
			{error ? (
				<p id={`${id}-error`} className="text-destructive text-xs">
					{error}
				</p>
			) : hint ? (
				<p id={`${id}-hint`} className="text-muted-foreground text-xs">
					{hint}
				</p>
			) : null}
		</div>
	);
}

function Segmented<T extends string>({
	label,
	value,
	options,
	onChange,
	name,
	className,
	disabled,
}: {
	label: string;
	value: T;
	options: { value: T; label: string }[];
	onChange: (value: T) => void;
	name: string;
	className?: string;
	disabled?: boolean;
}) {
	return (
		<div className={cn("space-y-1.5", className)}>
			<p id={`${name}-label`} className="text-sm font-medium">
				{label}
			</p>
			<div
				role="radiogroup"
				aria-labelledby={`${name}-label`}
				aria-disabled={disabled || undefined}
				className="bg-muted inline-flex rounded-md p-0.5"
			>
				{options.map((option) => (
					<button
						key={option.value}
						type="button"
						role="radio"
						aria-checked={value === option.value}
						data-testid={`${name}-${option.value}`}
						disabled={disabled}
						onClick={() => onChange(option.value)}
						className={cn(
							"rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-60",
							value === option.value
								? "bg-background text-foreground shadow-sm"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						{option.label}
					</button>
				))}
			</div>
		</div>
	);
}

const TRI_OPTIONS: { value: TriState; label: string }[] = [
	{ value: "yes", label: "Yes" },
	{ value: "no", label: "No" },
	{ value: "unknown", label: "Not stated" },
];

const SOC2_OPTIONS: { value: Soc2State; label: string }[] = [
	{ value: "none", label: "None" },
	{ value: "type1", label: "Type I" },
	{ value: "type2", label: "Type II" },
	{ value: "unknown", label: "Not stated" },
];

function readBase64(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const dataUrl = String(reader.result);
			resolve(dataUrl.slice(dataUrl.indexOf(",") + 1));
		};
		reader.onerror = () =>
			reject(new Error(`Could not read ${file.name}. Attach it again.`));
		reader.readAsDataURL(file);
	});
}

async function reportUploads(files: SelectedReport[]) {
	const uploads: NonNullable<ProfilePatchBody["auditReports"]> = {};
	for (const { kind, file, ...expected } of files) {
		uploads[kind] = {
			...expected,
			fileName: file.name,
			contentBase64: await readBase64(file),
		};
	}
	return uploads;
}

function brandingBaseline(claim: CompanyClaim) {
	const pending = claim.pendingBranding;
	return {
		name: pending?.name ?? claim.providerName,
		logoUrl:
			pending && "logoUrl" in pending
				? (pending.logoUrl ?? null)
				: claim.logoUrl,
		iconUrl:
			pending && "iconUrl" in pending
				? (pending.iconUrl ?? null)
				: claim.iconUrl,
	};
}

function BrandEditor({
	claim,
	onSaved,
}: {
	claim: CompanyClaim;
	onSaved: () => void;
}) {
	const api = useApi();
	const invalidateCompanies = useInvalidateCompanies();
	const { filings } = useInvalidateFleet(claim.providerCompanyId);
	const invalidate = () => Promise.all([invalidateCompanies(), filings()]);
	const baseline = brandingBaseline(claim);
	const initialProfile = useMemo(
		() => profileToDraft(claim.profile),
		[claim.profile],
	);
	const [name, setName] = useState(baseline.name);
	const [logoUrl, setLogoUrl] = useState<string | null>(baseline.logoUrl);
	const [iconUrl, setIconUrl] = useState<string | null>(baseline.iconUrl);
	// Only the edited fields: the rest follow what the crew saves elsewhere.
	const [edits, setEdits] = useState<Partial<ProfileDraft>>({});
	const profile = { ...initialProfile, ...edits };
	const [reportFiles, setReportFiles] = useState<ReportFiles>({});
	const [saving, setSaving] = useState(false);

	const updateBranding = api.useMutation("patch", "/airside/claims/{id}");
	const updateProfile = api.useMutation(
		"patch",
		"/airside/claims/{id}/profile",
	);

	const trimmedName = name.trim();
	const nameChanged = trimmedName !== baseline.name;
	const logoChanged = logoUrl !== baseline.logoUrl;
	const iconChanged = iconUrl !== baseline.iconUrl;
	const brandingDirty = nameChanged || logoChanged || iconChanged;
	const profileChanges = changedProfileKeys(profile, initialProfile);
	const profileDirty = profileChanges.length > 0;
	const statedReports = AUDITED_CERTIFICATIONS.flatMap(
		(certification) => statedReport(certification) ?? [],
	);
	const newReports = statedReports.flatMap(({ file }) => file ?? []);
	const reportsToAttach = statedReports.flatMap(
		({ kind, report, missing, file }) =>
			missing === "required" && !report && !file
				? [AUDIT_REPORT_LABELS[kind]]
				: [],
	);
	const dirty = brandingDirty || profileDirty || newReports.length > 0;
	const nameError =
		trimmedName.length < 2 ? "Use at least 2 characters." : null;
	const blockingProfileErrors = profileChanges.filter(
		(key) => profileFieldError(key, profile) !== null,
	);
	const canSave =
		dirty &&
		!saving &&
		!(nameChanged && nameError) &&
		blockingProfileErrors.length === 0 &&
		reportsToAttach.length === 0;
	const isLive = claim.status === "active";
	const policyLocked = claim.kind === "catalogue";

	// Setting a field back to its saved value is no edit.
	function setField(key: ProfileKey, value: string) {
		setEdits(({ [key]: _previous, ...others }) =>
			value === initialProfile[key] ? others : { ...others, [key]: value },
		);
	}

	/** The report behind the certification as drafted, or null without one. */
	function statedReport(certification: AuditedCertification) {
		const kind = requiredAuditReport(
			certification,
			draftToPublicPolicy(profile),
		);
		if (!kind) {
			return null;
		}
		const missing: MissingReport = profileChanges.includes(certification)
			? "required"
			: claim.auditReportsMissing.includes(kind)
				? "overdue"
				: "reviewed";
		return {
			kind,
			missing,
			report: claim.auditReports.find((report) => report.kind === kind),
			file: reportFiles[kind],
		};
	}

	function reportField(certification: AuditedCertification) {
		const stated = statedReport(certification);
		if (stated) {
			return (
				<AuditReportField
					id={`report-${certification}`}
					kind={stated.kind}
					claimId={claim.id}
					report={stated.report}
					missing={stated.missing}
					file={stated.file?.file}
					disabled={saving}
					onChange={(file) => {
						// A company refresh must not rebase a selected file onto a teammate's upload.
						const prior = requiredAuditReport(certification, claim.profile);
						const selected = file && {
							kind: stated.kind,
							file,
							previousReportId:
								claim.auditReports.find((row) => row.kind === prior)?.id ??
								null,
							previousProfileUpdatedAt: claim.profileUpdatedAt,
						};
						setReportFiles((current) => ({
							...current,
							[stated.kind]: selected,
						}));
					}}
				/>
			);
		}
		const savedKind = requiredAuditReport(certification, claim.profile);
		const withdrawn = claim.auditReports.find(
			(report) => report.kind === savedKind,
		);
		return withdrawn ? (
			<p
				className="text-muted-foreground text-xs break-words"
				data-testid={`report-${certification}-withdrawn`}
			>
				{policyLocked && profile[certification] === "unknown"
					? `Saving goes back to the status we reviewed, and deletes ${withdrawn.fileName} unless it proves that one.`
					: `Saving deletes ${withdrawn.fileName} from our records.`}
			</p>
		) : null;
	}

	function discard() {
		setName(baseline.name);
		setLogoUrl(baseline.logoUrl);
		setIconUrl(baseline.iconUrl);
		setEdits({});
		setReportFiles({});
	}

	async function save() {
		setSaving(true);
		const done: string[] = [];
		try {
			if (brandingDirty) {
				await updateBranding.mutateAsync({
					params: { path: { id: claim.id } },
					body: {
						...(nameChanged ? { name: trimmedName } : {}),
						...(logoChanged ? { logoUrl } : {}),
						...(iconChanged ? { iconUrl } : {}),
					},
				});
				done.push(isLive ? "Branding filed for review" : "Branding updated");
			}
			if (profileDirty || newReports.length > 0) {
				await updateProfile.mutateAsync({
					params: { path: { id: claim.id } },
					body: {
						...profilePatchBody(profile, initialProfile),
						...(newReports.length > 0
							? {
									auditReports: await reportUploads(newReports),
								}
							: {}),
					},
				});
				if (profileDirty) {
					done.push("Public profile updated");
				}
				if (newReports.length > 0) {
					done.push(
						newReports.length > 1 ? "Reports attached" : "Report attached",
					);
				}
			}
			await invalidate();
			toast.success(`${done.join(" · ")}.`);
			onSaved();
		} catch (error) {
			if (done.length > 0) {
				await invalidate();
			}
			toast.error(errorMessage(error, "Failed to save your changes"));
		} finally {
			setSaving(false);
		}
	}

	const requiredMissing = REQUIRED_PROFILE_KEYS.filter(
		(key) => !profile[key].trim(),
	);

	return (
		<div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
			<div className="min-w-0 space-y-5">
				<div
					className="border-border bg-card flex flex-wrap items-center gap-2 rounded-xl border px-4 py-3 text-sm"
					data-testid="brand-status"
				>
					{isLive ? (
						<Badge variant="success">
							<BadgeCheck className="size-3" aria-hidden /> Live
						</Badge>
					) : (
						<Badge variant="pending">
							<Hourglass className="size-3" aria-hidden /> Claim under review
						</Badge>
					)}
					{claim.pendingBranding ? (
						<Badge variant="pending" data-testid="branding-pending-review">
							<Hourglass className="size-3" aria-hidden /> Branding pending
							review
						</Badge>
					) : null}
					<p className="text-muted-foreground basis-full text-xs leading-relaxed">
						{isLive
							? "Branding changes on a live carrier are reviewed by our team before they go public — your current name and marks stay up until then. Public profile changes apply immediately."
							: "Your claim is with our team. Edits apply as soon as the carrier goes live; public profile changes are saved immediately."}
					</p>
				</div>

				<Section
					id="identity"
					icon={Type}
					title="Identity"
					description="The display name on your provider page, model cards and the directory."
				>
					<div className="space-y-1.5">
						<FieldLabel htmlFor="brand-name" required>
							Display name
						</FieldLabel>
						<Input
							id="brand-name"
							data-testid="brand-name-input"
							value={name}
							maxLength={100}
							aria-invalid={nameError ? true : undefined}
							aria-describedby="brand-name-hint"
							onChange={(event) => setName(event.target.value)}
						/>
						<p
							id="brand-name-hint"
							className={cn(
								"text-xs",
								nameError ? "text-destructive" : "text-muted-foreground",
							)}
						>
							{nameError ?? (
								<>
									Carrier code{" "}
									<span className="font-mono">{claim.providerId}</span> stays
									the same.
								</>
							)}
						</p>
					</div>
				</Section>

				<Section
					id="assets"
					icon={ImageIcon}
					title="Logo & icon"
					description="SVG only. Single-colour marks automatically follow light and dark themes."
				>
					<ProviderBrandingFields
						logoInputId="brand-logo"
						iconInputId="brand-icon"
						providerName={name}
						logoUrl={logoUrl}
						iconUrl={iconUrl}
						onLogoChange={setLogoUrl}
						onIconChange={setIconUrl}
					/>
				</Section>

				<Section
					id="profile"
					icon={Globe}
					title="Public profile"
					description="Self-declared details shown on your public provider page. Changes apply immediately."
				>
					{requiredMissing.length > 0 ? (
						<p
							className="border-destructive/40 bg-destructive/5 text-destructive rounded-md border px-3 py-2 text-xs"
							role="note"
						>
							Your website, privacy policy and terms of use are required on
							every public carrier page.
						</p>
					) : null}
					<div className="grid gap-4 sm:grid-cols-2">
						<TextField
							field="website"
							label="Website"
							type="url"
							placeholder="https://acme.ai"
							draft={profile}
							setField={setField}
						/>
						<TextField
							field="statusPageUrl"
							label="Status page"
							type="url"
							placeholder="https://status.acme.ai"
							draft={profile}
							setField={setField}
						/>
						<TextField
							field="privacyPolicyUrl"
							label="Privacy policy URL"
							type="url"
							placeholder="https://acme.ai/privacy"
							draft={profile}
							setField={setField}
						/>
						<TextField
							field="termsUrl"
							label="Terms of use URL"
							type="url"
							placeholder="https://acme.ai/terms"
							draft={profile}
							setField={setField}
						/>
					</div>

					<div className="border-border grid gap-4 border-t pt-5 sm:grid-cols-2">
						<p className="text-muted-foreground flex items-center gap-2 font-mono text-[0.65rem] tracking-[0.2em] uppercase sm:col-span-2">
							<Building2 className="size-3.5" aria-hidden /> Company
						</p>
						<TextField
							field="legalEntity"
							label="Legal entity"
							placeholder="Acme AI, Inc."
							draft={profile}
							setField={setField}
							maxLength={200}
						/>
						<div className="space-y-1.5">
							<FieldLabel htmlFor="profile-headquarters">
								Headquarters
							</FieldLabel>
							<Select
								value={profile.headquarters || NOT_STATED}
								onValueChange={(value) =>
									setField("headquarters", value === NOT_STATED ? "" : value)
								}
							>
								<SelectTrigger
									id="profile-headquarters"
									className="w-full"
									data-testid="profile-headquarters"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={NOT_STATED}>Not stated</SelectItem>
									{Array.from(
										new Set<string>([
											...HEADQUARTERS_CODES,
											...(profile.headquarters ? [profile.headquarters] : []),
										]),
									)
										.map((code) => ({ code, name: countryName(code) }))
										.sort((a, b) => a.name.localeCompare(b.name))
										.map(({ code, name: country }) => (
											<SelectItem key={code} value={code}>
												{country}
											</SelectItem>
										))}
								</SelectContent>
							</Select>
						</div>
					</div>

					<div className="border-border grid gap-4 border-t pt-5 sm:grid-cols-2">
						<p className="text-muted-foreground flex items-center gap-2 font-mono text-[0.65rem] tracking-[0.2em] uppercase sm:col-span-2">
							<ShieldCheck className="size-3.5" aria-hidden /> Data policy
						</p>
						{policyLocked ? (
							<p
								className="text-muted-foreground -mt-2 text-xs sm:col-span-2"
								data-testid="policy-locked-note"
							>
								Training, prompt logging and retention show the policy LLM
								Gateway reviewed; contact us to change them. The certifications
								you set below replace the reviewed ones on your provider page
								and in compliance routing.
							</p>
						) : null}
						<Segmented
							name="profile-apiTraining"
							disabled={policyLocked}
							label="Trains on API data"
							value={profile.apiTraining}
							options={TRI_OPTIONS}
							onChange={(value) => setField("apiTraining", value)}
						/>
						<Segmented
							name="profile-promptLogging"
							disabled={policyLocked}
							label="Logs prompts"
							value={profile.promptLogging}
							options={TRI_OPTIONS}
							onChange={(value) => setField("promptLogging", value)}
						/>
						<Segmented
							name="profile-gdpr"
							label="GDPR compliant"
							value={profile.gdpr}
							options={TRI_OPTIONS}
							onChange={(value) => setField("gdpr", value)}
						/>
						<Segmented
							name="profile-hipaa"
							label="HIPAA compliant"
							value={profile.hipaa}
							options={TRI_OPTIONS}
							onChange={(value) => setField("hipaa", value)}
						/>
						<TextField
							field="retentionPeriod"
							label="Retention"
							disabled={policyLocked}
							placeholder="30 days"
							draft={profile}
							setField={setField}
							maxLength={100}
							hint="How long prompts and completions are kept, if at all."
						/>
					</div>

					<div className="border-border space-y-4 border-t pt-5">
						<div className="space-y-1.5">
							<p className="text-muted-foreground flex items-center gap-2 font-mono text-[0.65rem] tracking-[0.2em] uppercase">
								<FileCheck2 className="size-3.5" aria-hidden /> Audited
								certifications
							</p>
							<p className="text-muted-foreground text-xs leading-relaxed">
								These need proof: attach the auditor&apos;s document as a PDF,
								up to {MAX_AUDIT_REPORT_SIZE_LABEL}. Only your crew and LLM
								Gateway can open it. Don&apos;t have it yet? Leave{" "}
								<span className="text-foreground font-medium">Not stated</span>{" "}
								and set it later.
							</p>
						</div>
						<div className="space-y-2">
							<Segmented
								name="profile-soc2"
								label="SOC 2"
								value={profile.soc2}
								options={SOC2_OPTIONS}
								onChange={(value) => setField("soc2", value)}
							/>
							{reportField("soc2")}
						</div>
						<div className="space-y-2">
							<Segmented
								name="profile-iso27001"
								label="ISO 27001 certified"
								value={profile.iso27001}
								options={TRI_OPTIONS}
								onChange={(value) => setField("iso27001", value)}
							/>
							{reportField("iso27001")}
						</div>
					</div>
				</Section>

				{dirty ? (
					<div
						className="border-primary/40 bg-background/95 supports-backdrop-filter:bg-background/80 sticky bottom-4 z-20 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 shadow-lg backdrop-blur"
						role="region"
						aria-label="Unsaved changes"
					>
						<div className="min-w-0 text-sm">
							<p className="font-semibold">Unsaved changes</p>
							<p className="text-muted-foreground text-xs">
								{reportsToAttach.length > 0
									? `Attach your ${joinList(reportsToAttach)} to save, or set ${reportsToAttach.length > 1 ? "them" : "it"} later`
									: [
											brandingDirty
												? isLive
													? "Branding goes to review"
													: "Branding updates"
												: null,
											profileDirty ? "Profile applies immediately" : null,
											newReports.length > 1
												? "Reports upload on save"
												: newReports.length > 0
													? "Report uploads on save"
													: null,
										]
											.filter(Boolean)
											.join(" · ")}
								{blockingProfileErrors.length > 0
									? " · fix the highlighted fields first"
									: ""}
							</p>
						</div>
						<div className="flex gap-2">
							<Button
								type="button"
								variant="ghost"
								disabled={saving}
								onClick={discard}
								data-testid="brand-discard"
							>
								Discard
							</Button>
							<Button
								type="button"
								className="font-semibold"
								disabled={!canSave}
								onClick={() => void save()}
								data-testid="brand-save"
							>
								{saving ? (
									<Loader2 className="size-4 animate-spin" aria-hidden />
								) : null}
								{saving
									? newReports.length > 0
										? "Uploading…"
										: "Saving…"
									: "Save changes"}
							</Button>
						</div>
					</div>
				) : null}
			</div>

			<div className="min-w-0 xl:sticky xl:top-20 xl:self-start">
				<BrandPreview
					providerId={claim.providerId}
					name={name}
					logoUrl={logoUrl}
					iconUrl={iconUrl}
					profile={profile}
				/>
				<p className="text-muted-foreground mt-2 text-xs">
					Updates as you type — nothing is public until you save
					{isLive && brandingDirty ? " and branding passes review" : ""}.
				</p>
			</div>
		</div>
	);
}

function BrandContent() {
	const { company, isLoading } = useCompany();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const [version, setVersion] = useState(0);

	if (isLoading) {
		return (
			<div className="flex h-64 items-center justify-center">
				<Loader2 className="text-muted-foreground size-5 animate-spin" />
			</div>
		);
	}

	const claims = (company?.claims ?? []).filter(
		(claim) => claim.status === "active" || claim.status === "pending",
	);

	if (!company || claims.length === 0) {
		return (
			<div className="space-y-3 py-20 text-center" data-testid="brand-page">
				<h1 className="font-display text-2xl font-black">Brand & profile</h1>
				<p className="text-muted-foreground text-sm">
					Claim or register a carrier first —{" "}
					<Link href="/onboarding" className="text-primary hover:underline">
						go to onboarding
					</Link>
					.
				</p>
			</div>
		);
	}

	const requested = searchParams.get("carrier");
	const claim =
		claims.find((candidate) => candidate.providerId === requested) ?? claims[0];

	return (
		<div className="space-y-6" data-testid="brand-page">
			<div className="flex flex-wrap items-end justify-between gap-4">
				<div>
					<p className="text-primary font-mono text-[0.65rem] tracking-[0.3em] uppercase">
						Brand & profile
					</p>
					<h1 className="font-display text-3xl font-black tracking-tight">
						How developers see {brandingBaseline(claim).name}
					</h1>
					<p className="text-muted-foreground mt-1 max-w-xl text-sm">
						Edit your name, logo and public profile — the preview shows your
						provider page, model cards and directory listing as you type.
					</p>
				</div>
				{claims.length > 1 ? (
					<div className="w-full space-y-1.5 sm:w-64">
						<Label htmlFor="brand-carrier">Carrier</Label>
						<Select
							value={claim.providerId}
							onValueChange={(providerId) =>
								router.replace(
									`${pathname}?carrier=${encodeURIComponent(providerId)}`,
									{ scroll: false },
								)
							}
						>
							<SelectTrigger
								id="brand-carrier"
								className="w-full"
								data-testid="brand-carrier-select"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{claims.map((candidate) => (
									<SelectItem key={candidate.id} value={candidate.providerId}>
										{candidate.providerName}
										{candidate.profileMissing.length > 0
											? " · needs links"
											: ""}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				) : null}
			</div>
			<BrandEditor
				key={`${claim.id}:${version}`}
				claim={claim}
				onSaved={() => setVersion((current) => current + 1)}
			/>
		</div>
	);
}

export default function BrandPage() {
	return (
		<Suspense>
			<BrandContent />
		</Suspense>
	);
}
