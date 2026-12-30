import {
	Activity,
	ExternalLink,
	Play,
	ShieldCheck,
	ShieldAlert,
	MapPin,
	Database,
	Eye,
	Clock,
	Fingerprint,
} from "lucide-react";
import Link from "next/link";

import { AuthLink } from "@/components/shared/auth-link";
import { Button } from "@/lib/components/button";
import { getConfig } from "@/lib/config-server";
import Logo from "@/lib/icons/Logo";
import { listedProviders } from "@/lib/providers-catalog";
import { cn } from "@/lib/utils";

import {
	applyDeclaredCompliance,
	getOwnKeyTrainingNote,
	providers as providerDefinitions,
	type ProviderId,
} from "@llmgateway/models";
import { CarrierMark } from "@llmgateway/shared/carrier-mark";
import {
	AirworthyStamp,
	providerLogoUrls,
	type ApiAirsideCertification,
	type ApiAirsideProfile,
} from "@llmgateway/shared/components";

interface HeroProps {
	/** Carrier-uploaded logo (Airside claim); wins over the built-in mark. */
	uploadedLogo?: string;
	providerId: ProviderId;
	/** DB-only providers (custom Airside carriers): the static catalogue has
	 *  no entry, so the page supplies the display fields itself. */
	dynamicProvider?: {
		name: string;
		description: string | null;
		website?: string | null;
	};
	/** The live Airside claim's saved profile. Its links replace the
	 *  catalogue's; a null dataPolicy keeps the reviewed catalogue policy,
	 *  with any declared certifications layered on top. */
	airsideProfile?: ApiAirsideProfile | null;
	/** A valid Airworthy certificate: the stamp and its verified-claims note. */
	certification?: ApiAirsideCertification | null;
}

function formatCertificateDate(iso: string) {
	return new Date(iso).toLocaleDateString("en-US", {
		month: "short",
		year: "numeric",
		timeZone: "UTC",
	});
}

function DataPolicyBadge({
	value,
	labelTrue,
	labelFalse,
	dangerIfTrue = false,
}: {
	value: boolean | null;
	labelTrue: string;
	labelFalse: string;
	dangerIfTrue?: boolean;
}) {
	if (value === null) {
		return (
			<span className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">
				Unknown
			</span>
		);
	}

	const isDanger = dangerIfTrue ? value : !value;

	if (isDanger) {
		return (
			<span className="inline-flex items-center gap-1 rounded-md bg-red-500/10 px-2 py-1 text-xs text-red-600 dark:text-red-400">
				{value ? labelTrue : labelFalse}
			</span>
		);
	}

	return (
		<span className="inline-flex items-center gap-1 rounded-md bg-green-500/10 px-2 py-1 text-xs text-green-600 dark:text-green-400">
			{value ? labelTrue : labelFalse}
		</span>
	);
}

export function Hero({
	providerId,
	uploadedLogo,
	dynamicProvider,
	airsideProfile,
	certification,
}: HeroProps) {
	const config = getConfig();
	const airworthyUrl = `${config.airsideUrl}/airworthy`;
	const staticProvider = providerDefinitions.find((p) => p.id === providerId);
	const ownKeyTrainingNote = getOwnKeyTrainingNote(staticProvider);
	const baseProvider = staticProvider ?? {
		id: providerId,
		name: dynamicProvider?.name ?? providerId,
		description: dynamicProvider?.description ?? "",
		website: dynamicProvider?.website ?? null,
		announcement: null,
		statusPageUrl: null,
		termsUrl: null,
		privacyPolicyUrl: null,
		headquarters: undefined,
		forwardsSafetyIdentifier: false,
		dataPolicy: undefined,
		additionalLinks: undefined,
	};
	const declaredPolicy = airsideProfile?.dataPolicy;
	const provider = airsideProfile
		? {
				...baseProvider,
				website: airsideProfile.website,
				statusPageUrl: airsideProfile.statusPageUrl,
				termsUrl: airsideProfile.termsUrl,
				privacyPolicyUrl: airsideProfile.privacyPolicyUrl,
				headquarters: airsideProfile.headquarters ?? undefined,
				dataPolicy: declaredPolicy
					? {
							...declaredPolicy,
							// Catalogue semantics: null = not certified, undefined = hidden.
							soc2:
								declaredPolicy.soc2 === null
									? undefined
									: declaredPolicy.soc2 === 0
										? null
										: declaredPolicy.soc2,
						}
					: applyDeclaredCompliance(
							baseProvider.dataPolicy,
							airsideProfile.compliance,
						),
			}
		: baseProvider;
	const referenceLinks = [
		provider.statusPageUrl
			? { label: "Status Page", href: provider.statusPageUrl }
			: null,
		provider.termsUrl
			? { label: "Terms of Service", href: provider.termsUrl }
			: null,
		provider.privacyPolicyUrl
			? { label: "Privacy Policy", href: provider.privacyPolicyUrl }
			: null,
	].filter((link): link is { label: string; href: string } => link !== null);
	const hasStatusPage = listedProviders.some(
		(listed) => listed.id === providerId,
	);

	const getProviderIcon = (providerId: ProviderId) => {
		if (uploadedLogo) {
			// Wide wordmarks keep their aspect ratio; monochrome marks follow
			// currentColor so they work in both themes.
			return (
				<CarrierMark
					src={uploadedLogo}
					className="h-24 w-full object-contain"
				/>
			);
		}
		const LogoComponent = providerLogoUrls[providerId];
		if (LogoComponent) {
			return <LogoComponent className="h-24 w-24 object-contain" />;
		}

		return <Logo className="h-24 w-24" />;
	};

	return (
		<div className="relative isolate overflow-hidden bg-background">
			<div className="mx-auto container px-6 pb-24 pt-10 sm:pb-32 lg:grid lg:grid-cols-2 lg:gap-x-8 lg:px-0 lg:py-40">
				<div className="mx-auto max-w-2xl lg:mx-0 lg:max-w-xl lg:pt-8">
					{provider.announcement !== null && (
						<div className="mt-24 sm:mt-32 lg:mt-16">
							<div className="inline-flex space-x-6">
								<span className="rounded-full bg-primary/10 px-3 py-1 text-sm font-semibold leading-6 text-primary ring-1 ring-inset ring-primary/10">
									{provider.announcement}
								</span>
							</div>
						</div>
					)}
					<h1 className="mt-10 text-4xl font-bold tracking-tight sm:text-6xl">
						{provider.name} API
					</h1>
					<p className="mt-6 text-lg leading-8 text-muted-foreground">
						{provider.description}
					</p>
					<div className="mt-10 flex items-center gap-x-6">
						<Button asChild>
							<AuthLink href="/signup">Get started</AuthLink>
						</Button>
						<Button variant="outline" asChild>
							<a
								href={config.playgroundUrl}
								target="_blank"
								rel="noopener noreferrer"
							>
								<Play className="h-4 w-4" />
								Try in Lounge
							</a>
						</Button>
						{provider.website ? (
							<Button variant="ghost" asChild>
								<a
									href={`${provider.website}?utm_source=llmgateway-models`}
									target="_blank"
								>
									Visit company
								</a>
							</Button>
						) : null}
					</div>

					<div className="mt-8 rounded-lg border bg-card p-4">
						<h3 className="text-sm font-semibold mb-3 flex items-center gap-2">
							{provider.dataPolicy?.apiTraining === false ? (
								<ShieldCheck className="h-4 w-4 text-green-600 dark:text-green-400" />
							) : (
								<ShieldAlert className="h-4 w-4 text-muted-foreground" />
							)}
							Data & Privacy
						</h3>
						<div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
							{provider.headquarters && (
								<div className="flex items-center gap-2">
									<MapPin className="h-3.5 w-3.5 text-muted-foreground" />
									<span className="text-muted-foreground">HQ:</span>
									<span className="font-medium">{provider.headquarters}</span>
								</div>
							)}
							<div className="flex items-center gap-2">
								<Fingerprint className="h-3.5 w-3.5 text-muted-foreground" />
								<span className="text-muted-foreground">
									Safety identifier:
								</span>
								<span className="inline-flex items-center rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">
									{provider.forwardsSafetyIdentifier
										? "Forwarded"
										: "Not forwarded"}
								</span>
							</div>
							{provider.dataPolicy && (
								<>
									<div className="flex items-center gap-2">
										<Database className="h-3.5 w-3.5 text-muted-foreground" />
										<span className="text-muted-foreground">API Training:</span>
										<DataPolicyBadge
											value={provider.dataPolicy.apiTraining}
											labelTrue="Yes"
											labelFalse="No"
											dangerIfTrue
										/>
									</div>
									<div className="flex items-center gap-2">
										<Eye className="h-3.5 w-3.5 text-muted-foreground" />
										<span className="text-muted-foreground">
											Prompt Logging:
										</span>
										<DataPolicyBadge
											value={provider.dataPolicy.promptLogging}
											labelTrue="Yes"
											labelFalse="No"
											dangerIfTrue
										/>
									</div>
									{provider.dataPolicy.retentionPeriod !== undefined && (
										<div className="flex items-center gap-2">
											<Clock className="h-3.5 w-3.5 text-muted-foreground" />
											<span className="text-muted-foreground">Retention:</span>
											<span className="font-medium">
												{provider.dataPolicy.retentionPeriod ?? "Unknown"}
											</span>
										</div>
									)}
									{provider.dataPolicy.gdpr !== undefined && (
										<div className="flex items-center gap-2">
											<ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" />
											<span className="text-muted-foreground">GDPR:</span>
											<DataPolicyBadge
												value={provider.dataPolicy.gdpr}
												labelTrue="Compliant"
												labelFalse="No"
											/>
										</div>
									)}
									{provider.dataPolicy.soc2 !== undefined && (
										<div className="flex items-center gap-2">
											<ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" />
											<span className="text-muted-foreground">SOC2:</span>
											<DataPolicyBadge
												value={Boolean(provider.dataPolicy.soc2)}
												labelTrue={`Type ${
													provider.dataPolicy.soc2 === 1 ? "I" : "II"
												} Certified`}
												labelFalse="No"
											/>
										</div>
									)}
									{provider.dataPolicy.iso27001 !== undefined && (
										<div className="flex items-center gap-2">
											<ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" />
											<span className="text-muted-foreground">ISO 27001:</span>
											<DataPolicyBadge
												value={provider.dataPolicy.iso27001}
												labelTrue="Certified"
												labelFalse="No"
											/>
										</div>
									)}
									{typeof provider.dataPolicy.hipaa === "boolean" && (
										<div className="flex items-center gap-2">
											<ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" />
											<span className="text-muted-foreground">HIPAA:</span>
											<DataPolicyBadge
												value={provider.dataPolicy.hipaa}
												labelTrue="Compliant"
												labelFalse="No"
											/>
										</div>
									)}
								</>
							)}
						</div>
						{ownKeyTrainingNote ? (
							<p className="mt-3 text-sm text-muted-foreground">
								{ownKeyTrainingNote}
							</p>
						) : null}
						{provider.additionalLinks &&
							provider.additionalLinks.length > 0 && (
								<div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t pt-3 text-sm text-muted-foreground">
									{provider.additionalLinks.map((additionalLink) => (
										<a
											key={additionalLink.link}
											href={additionalLink.link}
											target="_blank"
											rel="noopener noreferrer"
											className="inline-flex items-center gap-1 transition-colors hover:text-foreground"
										>
											{additionalLink.desc}
											<ExternalLink className="h-3 w-3" />
										</a>
									))}
								</div>
							)}
						{certification ? (
							<a
								href={airworthyUrl}
								className="group mt-3 flex items-center gap-3 border-t pt-3 text-sm"
								data-testid="airworthy-certification"
							>
								<AirworthyStamp
									texture={false}
									className="h-10 w-10 shrink-0 text-amber-600 dark:text-amber-400"
									aria-hidden="true"
								/>
								<span className="text-muted-foreground">
									<span className="font-medium text-foreground">
										Airworthy certified.
									</span>{" "}
									LLM Gateway verified these claims against evidence.
									Certificate{" "}
									<span className="font-mono text-xs text-foreground">
										{certification.certificateNumber}
									</span>
									, valid until {formatCertificateDate(certification.expiresAt)}
									.{" "}
									<span className="whitespace-nowrap text-foreground underline-offset-4 group-hover:underline">
										What this means
									</span>
								</span>
							</a>
						) : null}
					</div>

					{(referenceLinks.length > 0 || hasStatusPage) && (
						<div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted-foreground">
							{hasStatusPage ? (
								<Link
									href={`/status/${providerId}`}
									className="inline-flex items-center gap-1 hover:text-foreground transition-colors"
								>
									<Activity className="h-3 w-3" />
									Live status
								</Link>
							) : null}
							{referenceLinks.map((link, index) => (
								<div key={link.href} className="flex items-center gap-x-4">
									{(index > 0 || hasStatusPage) && (
										<span className="text-muted-foreground/50">|</span>
									)}
									<a
										href={link.href}
										target="_blank"
										rel="noopener noreferrer"
										className="inline-flex items-center gap-1 hover:text-foreground transition-colors"
									>
										{link.label}
										<ExternalLink className="h-3 w-3" />
									</a>
								</div>
							))}
						</div>
					)}
				</div>
				<div className="flex items-center justify-center gap-8 relative mt-20 lg:mt-0">
					<div className="h-24 w-24 relative -top-12">
						<Logo className="h-full w-full" />
					</div>
					<div className="flex items-center h-32">
						<div className="w-0.5 h-52 bg-muted-foreground opacity-50 rounded rotate-[30deg]" />
					</div>
					<div
						className={cn(
							"relative top-10",
							// Uploaded carrier wordmarks get the full slot width instead
							// of the square icon treatment.
							uploadedLogo
								? "flex h-24 w-56 items-center sm:w-64"
								: "h-24 w-24",
						)}
					>
						{getProviderIcon(providerId)}
					</div>
					{certification ? (
						<a
							href={airworthyUrl}
							title={`Airworthy certified · ${certification.certificateNumber}`}
							className="absolute -bottom-20 right-4 block h-36 w-36 -rotate-12 text-amber-600 opacity-90 transition-transform duration-300 hover:-rotate-6 hover:scale-105 sm:right-12 lg:-bottom-6 lg:right-24 lg:h-40 lg:w-40 dark:text-amber-400"
						>
							<AirworthyStamp
								certificateNumber={certification.certificateNumber}
								className="h-full w-full"
							/>
						</a>
					) : null}
				</div>
			</div>
		</div>
	);
}
