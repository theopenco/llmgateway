"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Landmark, Loader2, Pencil } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";

import { QueryError } from "@/components/dashboard/IncidentsTable";
import { useInvalidateCompanies } from "@/components/dashboard/useInvalidateCompanies";
import { RelativeDate } from "@/components/RelativeDate";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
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
import { toastApiError } from "@/lib/toast-api-error";
import { cn } from "@/lib/utils";

import {
	AIRSIDE_ACCOUNT_NUMBER_KIND_LABELS,
	AIRSIDE_PAYMENT_METHOD_LABELS,
	airsideBillingDetailsInputSchema,
	COUNTRY_CODES,
	countryName,
	type AirsideAccountNumberKind,
	type AirsideAccountType,
	type AirsideBankLocation,
	type AirsidePaymentMethod,
} from "@llmgateway/shared/airside-billing-details";

import type { AirsideCompany } from "@/components/dashboard/company-context";
import type { paths } from "@/lib/api/v1";
import type { ComponentProps, ReactNode } from "react";

type BillingDetails = NonNullable<
	paths["/airside/companies/{id}/billing-details"]["get"]["responses"]["200"]["content"]["application/json"]["billingDetails"]
>;

const COUNTRIES = [...COUNTRY_CODES]
	.map((code) => ({ code, name: countryName(code) }))
	.sort((a, b) => a.name.localeCompare(b.name, "en"));

const DESCRIPTION =
	"The legal entity and US dollar bank account we pay your earnings to, by ACH or wire.";

function SectionTitle({ children }: { children: ReactNode }) {
	return <h3 className="text-sm font-semibold sm:col-span-2">{children}</h3>;
}

function Field({
	label,
	hint,
	error,
	optional,
	className,
	...input
}: {
	label: string;
	hint?: string;
	error?: string;
	optional?: boolean;
} & ComponentProps<typeof Input>) {
	const id = useId();
	const message = error ?? hint;
	return (
		<div className={cn("space-y-1.5", className)}>
			<Label htmlFor={id}>
				{label}
				{optional ? (
					<span className="text-muted-foreground font-normal">Optional</span>
				) : null}
			</Label>
			<Input
				id={id}
				autoComplete="off"
				aria-invalid={Boolean(error)}
				aria-describedby={message ? `${id}-message` : undefined}
				{...input}
			/>
			{message ? (
				<p
					id={`${id}-message`}
					className={cn(
						"text-xs",
						error ? "text-destructive" : "text-muted-foreground",
					)}
				>
					{message}
				</p>
			) : null}
		</div>
	);
}

function Choice<T extends string>({
	label,
	value,
	options,
	onChange,
	error,
}: {
	label: string;
	value: T | null;
	options: readonly { value: T; label: string }[];
	onChange: (value: T) => void;
	error?: string;
}) {
	const id = useId();
	return (
		<fieldset
			className="space-y-1.5"
			aria-describedby={error ? `${id}-error` : undefined}
		>
			<legend className="mb-1.5 text-sm leading-none font-medium">
				{label}
			</legend>
			<div className="border-border bg-muted/40 inline-flex max-w-full flex-wrap gap-1 rounded-md border p-1">
				{options.map((option) => (
					<label
						key={option.value}
						className={cn(
							"has-focus-visible:ring-ring/50 cursor-pointer rounded px-3 py-1.5 text-sm font-medium transition-colors has-focus-visible:ring-[3px]",
							value === option.value
								? "bg-primary text-primary-foreground"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						<input
							type="radio"
							name={id}
							className="sr-only"
							checked={value === option.value}
							onChange={() => onChange(option.value)}
						/>
						{option.label}
					</label>
				))}
			</div>
			{error ? (
				<p id={`${id}-error`} className="text-destructive text-xs">
					{error}
				</p>
			) : null}
		</fieldset>
	);
}

type TextField =
	| "legalName"
	| "addressLine1"
	| "addressLine2"
	| "city"
	| "state"
	| "postalCode"
	| "accountHolderName"
	| "bankName"
	| "routingNumber"
	| "swiftBic"
	| "bankAddress"
	| "intermediaryBankName"
	| "intermediarySwiftBic";

function initialText(saved: BillingDetails | null): Record<TextField, string> {
	return {
		legalName: saved?.legalName ?? "",
		addressLine1: saved?.addressLine1 ?? "",
		addressLine2: saved?.addressLine2 ?? "",
		city: saved?.city ?? "",
		state: saved?.state ?? "",
		postalCode: saved?.postalCode ?? "",
		accountHolderName: saved?.accountHolderName ?? "",
		bankName: saved?.bankName ?? "",
		routingNumber: saved?.routingNumber ?? "",
		swiftBic: saved?.swiftBic ?? "",
		bankAddress: saved?.bankAddress ?? "",
		intermediaryBankName: saved?.intermediaryBankName ?? "",
		intermediarySwiftBic: saved?.intermediarySwiftBic ?? "",
	};
}

/** Someone saved other details while the form was open. */
function isConflict(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		error.status === 409
	);
}

function BillingDetailsForm({
	companyId,
	current,
	onSettled,
	onCancel,
}: {
	companyId: string;
	current: BillingDetails | null;
	/** Loads the record on file and closes the form. */
	onSettled: () => Promise<void>;
	onCancel: () => void;
}) {
	const api = useApi();
	const countryId = useId();
	// The record this edit starts from, whatever a refetch brings meanwhile.
	const [saved] = useState(current);
	const [text, setText] = useState(() => initialText(saved));
	const [country, setCountry] = useState(saved?.country ?? "");
	const [paymentMethod, setPaymentMethod] = useState<AirsidePaymentMethod>(
		saved?.paymentMethod ?? "ach",
	);
	const [wireLocation, setWireLocation] = useState<AirsideBankLocation>(
		saved?.bankLocation ?? "us",
	);
	const [accountType, setAccountType] = useState<AirsideAccountType | null>(
		saved?.accountType ?? null,
	);
	const [numberKind, setNumberKind] = useState<AirsideAccountNumberKind>(
		saved?.bankLocation === "international" ? saved.accountNumberKind : "iban",
	);
	const [accountNumber, setAccountNumber] = useState("");
	const [showErrors, setShowErrors] = useState(false);

	const bankLocation = paymentMethod === "ach" ? "us" : wireLocation;
	const international = bankLocation === "international";
	const activeKind = international ? numberKind : "account_number";
	const numberField = activeKind === "iban" ? "iban" : "accountNumber";
	// The number on file survives any edit that keeps its kind and bank country.
	const numberOnFile =
		saved?.bankLocation === bankLocation &&
		saved.accountNumberKind === activeKind;

	const parsed = airsideBillingDetailsInputSchema.safeParse({
		...text,
		expectedUpdatedAt: saved?.updatedAt ?? null,
		country,
		paymentMethod,
		bankLocation,
		accountType: paymentMethod === "ach" ? accountType : null,
		...(accountNumber.trim() ? { [numberField]: accountNumber } : {}),
	});
	const errors: Record<string, string> = {};
	if (showErrors) {
		for (const issue of parsed.error?.issues ?? []) {
			errors[String(issue.path[0])] ??= issue.message;
		}
		if (!accountNumber.trim() && !numberOnFile) {
			errors[numberField] = "Required";
		}
	}

	const save = api.useMutation(
		"put",
		"/airside/companies/{id}/billing-details",
		{
			gcTime: 0,
			onSuccess: async () => {
				await onSettled();
				toast.success("Billing details saved.");
			},
			onError: async (error: unknown) => {
				toastApiError(error, "Could not save the billing details.");
				if (isConflict(error)) {
					await onSettled();
				}
			},
		},
	);

	function field(name: TextField) {
		return {
			name,
			value: text[name],
			error: errors[name],
			onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
				const { value } = event.target;
				setText((current) => ({ ...current, [name]: value }));
			},
		};
	}

	// The other payment route has its own fields: start those without errors.
	function switchTo<T>(change: (value: T) => void) {
		return (value: T) => {
			change(value);
			setShowErrors(false);
		};
	}

	function submit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (parsed.success && (accountNumber.trim() || numberOnFile)) {
			save.mutate({ params: { path: { id: companyId } }, body: parsed.data });
			return;
		}
		const form = event.currentTarget;
		setShowErrors(true);
		requestAnimationFrame(() =>
			form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
		);
	}

	return (
		<form
			onSubmit={submit}
			noValidate
			className="space-y-8"
			data-testid="billing-details-form"
		>
			<div className="grid gap-4 sm:grid-cols-2">
				<SectionTitle>Legal entity</SectionTitle>
				<Field
					label="Entity name"
					hint="As registered, for example Acme Inc."
					className="sm:col-span-2"
					{...field("legalName")}
				/>
				<Field label="Address line 1" {...field("addressLine1")} />
				<Field label="Address line 2" optional {...field("addressLine2")} />
				<Field label="City" {...field("city")} />
				<Field
					label="State or region"
					optional={country !== "US"}
					{...field("state")}
				/>
				<Field
					label="Postal code"
					optional={country !== "US"}
					{...field("postalCode")}
				/>
				<div className="space-y-1.5">
					<Label htmlFor={countryId}>Country</Label>
					<Select value={country} onValueChange={setCountry}>
						<SelectTrigger
							id={countryId}
							className="w-full"
							aria-invalid={Boolean(errors.country)}
							data-testid="billing-country"
						>
							<SelectValue placeholder="Choose a country" />
						</SelectTrigger>
						<SelectContent className="max-h-72">
							{COUNTRIES.map(({ code, name }) => (
								<SelectItem key={code} value={code}>
									{name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{errors.country ? (
						<p className="text-destructive text-xs">{errors.country}</p>
					) : null}
				</div>
			</div>

			<div className="space-y-4">
				<SectionTitle>Payment in USD</SectionTitle>
				<div className="flex flex-wrap gap-x-8 gap-y-4">
					<Choice
						label="Method"
						value={paymentMethod}
						onChange={switchTo(setPaymentMethod)}
						options={[
							{ value: "ach", label: AIRSIDE_PAYMENT_METHOD_LABELS.ach },
							{ value: "wire", label: AIRSIDE_PAYMENT_METHOD_LABELS.wire },
						]}
					/>
					{paymentMethod === "wire" ? (
						<Choice
							label="Bank location"
							value={wireLocation}
							onChange={switchTo(setWireLocation)}
							options={[
								{ value: "us", label: "United States" },
								{ value: "international", label: "Outside the US" },
							]}
						/>
					) : (
						<Choice
							label="Account type"
							value={accountType}
							onChange={setAccountType}
							error={errors.accountType}
							options={[
								{ value: "checking", label: "Checking" },
								{ value: "savings", label: "Savings" },
							]}
						/>
					)}
					{international ? (
						<Choice
							label="Account identified by"
							value={numberKind}
							onChange={switchTo(setNumberKind)}
							options={[
								{ value: "iban", label: "IBAN" },
								{ value: "account_number", label: "Account number" },
							]}
						/>
					) : null}
				</div>
				<div className="grid gap-4 sm:grid-cols-2">
					<Field label="Account holder name" {...field("accountHolderName")} />
					<Field label="Bank name" {...field("bankName")} />
					{international ? (
						<Field
							label="SWIFT/BIC"
							hint="8 or 11 characters"
							{...field("swiftBic")}
						/>
					) : (
						<Field
							label={
								paymentMethod === "ach"
									? "ACH routing number"
									: "Wire routing number"
							}
							hint={
								paymentMethod === "ach"
									? "9 digits"
									: "9 digits. Banks often use a different one than for ACH."
							}
							inputMode="numeric"
							{...field("routingNumber")}
						/>
					)}
					<Field
						label={AIRSIDE_ACCOUNT_NUMBER_KIND_LABELS[activeKind]}
						name={numberField}
						value={accountNumber}
						onChange={(event) => setAccountNumber(event.target.value)}
						error={errors[numberField]}
						inputMode={international ? "text" : "numeric"}
						placeholder={
							numberOnFile ? `•••• ${saved.accountNumberLast4}` : undefined
						}
						hint={
							numberOnFile ? "Leave empty to keep the one on file." : undefined
						}
					/>
					{international ? (
						<>
							<Field
								label="Bank address"
								className="sm:col-span-2"
								{...field("bankAddress")}
							/>
							<Field
								label="Intermediary bank"
								optional
								{...field("intermediaryBankName")}
							/>
							<Field
								label="Intermediary SWIFT/BIC"
								optional
								{...field("intermediarySwiftBic")}
							/>
						</>
					) : null}
				</div>
			</div>

			<div className="flex flex-wrap items-center gap-2">
				<Button
					type="submit"
					disabled={save.isPending}
					data-testid="billing-details-save"
				>
					{save.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
					Save billing details
				</Button>
				<Button
					type="button"
					variant="ghost"
					disabled={save.isPending}
					onClick={onCancel}
				>
					Cancel
				</Button>
				<p className="text-muted-foreground text-xs">
					Account numbers are encrypted. After saving, only the last 4
					characters are shown.
				</p>
			</div>
		</form>
	);
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="min-w-0 space-y-0.5">
			<dt className="text-muted-foreground text-xs">{label}</dt>
			<dd className="text-sm break-words">{children}</dd>
		</div>
	);
}

function BillingDetailsSummary({
	details,
	onEdit,
}: {
	details: BillingDetails;
	onEdit: () => void;
}) {
	const international = details.bankLocation === "international";
	return (
		<div className="space-y-4" data-testid="billing-details-summary">
			<dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
				<Detail label="Entity">{details.legalName}</Detail>
				<Detail label="Address">
					{[
						details.addressLine1,
						details.addressLine2,
						details.city,
						[details.state, details.postalCode].filter(Boolean).join(" "),
						countryName(details.country),
					]
						.filter(Boolean)
						.join(", ")}
				</Detail>
				<Detail label="Method">
					{AIRSIDE_PAYMENT_METHOD_LABELS[details.paymentMethod]} · USD
					{details.accountType ? (
						<span className="capitalize"> · {details.accountType}</span>
					) : null}
				</Detail>
				<Detail label="Account holder">{details.accountHolderName}</Detail>
				<Detail label="Bank">
					{details.bankName}
					{details.bankAddress ? (
						<span className="text-muted-foreground block text-xs">
							{details.bankAddress}
						</span>
					) : null}
				</Detail>
				<Detail label={international ? "SWIFT/BIC" : "Routing number"}>
					<span className="font-mono">
						{details.swiftBic ?? details.routingNumber}
					</span>
				</Detail>
				<Detail
					label={AIRSIDE_ACCOUNT_NUMBER_KIND_LABELS[details.accountNumberKind]}
				>
					<span className="font-mono" data-testid="billing-account-masked">
						•••• {details.accountNumberLast4}
					</span>
				</Detail>
				{details.intermediaryBankName ? (
					<Detail label="Intermediary bank">
						{details.intermediaryBankName}{" "}
						<span className="font-mono">{details.intermediarySwiftBic}</span>
					</Detail>
				) : null}
			</dl>
			<div className="flex flex-wrap items-center gap-3">
				<Button
					size="sm"
					variant="outline"
					onClick={onEdit}
					data-testid="billing-details-edit"
				>
					<Pencil className="size-3.5" />
					Edit
				</Button>
				<p className="text-muted-foreground text-xs">
					Last changed <RelativeDate date={details.updatedAt} />
				</p>
			</div>
		</div>
	);
}

function OwnerBillingDetails({ company }: { company: AirsideCompany }) {
	const api = useApi();
	const queryClient = useQueryClient();
	const invalidateCompanies = useInvalidateCompanies();
	const [editing, setEditing] = useState(false);
	const request = { params: { path: { id: company.id } } };
	const query = api.useQuery(
		"get",
		"/airside/companies/{id}/billing-details",
		request,
	);
	const details = query.data?.billingDetails ?? null;

	return (
		<Card data-testid="billing-details">
			<CardHeader>
				<CardTitle className="font-display">Billing details</CardTitle>
				<CardDescription>{DESCRIPTION}</CardDescription>
			</CardHeader>
			<CardContent>
				{query.isLoading ? (
					<Loader2 className="text-muted-foreground size-5 animate-spin" />
				) : query.isError ? (
					<QueryError
						message="Could not load the billing details."
						onRetry={() => void query.refetch()}
						retrying={query.isFetching}
					/>
				) : editing ? (
					<BillingDetailsForm
						companyId={company.id}
						current={details}
						onCancel={() => setEditing(false)}
						onSettled={async () => {
							await Promise.all([
								queryClient.invalidateQueries({
									queryKey: api.queryOptions(
										"get",
										"/airside/companies/{id}/billing-details",
										request,
									).queryKey,
								}),
								invalidateCompanies(),
							]);
							setEditing(false);
						}}
					/>
				) : details ? (
					<BillingDetailsSummary
						details={details}
						onEdit={() => setEditing(true)}
					/>
				) : (
					<div className="flex flex-wrap items-center justify-between gap-3">
						<p className="text-muted-foreground flex items-center gap-2 text-sm">
							<Landmark className="size-4 shrink-0" />
							Not submitted yet. We need them to pay you.
						</p>
						<Button
							size="sm"
							onClick={() => setEditing(true)}
							data-testid="billing-details-add"
						>
							Add billing details
						</Button>
					</div>
				)}
			</CardContent>
		</Card>
	);
}

/** Owners manage the details; members only learn whether they are on file. */
export function BillingDetailsCard({ company }: { company: AirsideCompany }) {
	if (company.role === "owner") {
		return <OwnerBillingDetails key={company.id} company={company} />;
	}
	return (
		<Card data-testid="billing-details">
			<CardHeader>
				<CardTitle className="font-display">Billing details</CardTitle>
				<CardDescription>{DESCRIPTION}</CardDescription>
			</CardHeader>
			<CardContent>
				<p
					className="text-muted-foreground flex items-center gap-2 text-sm"
					data-testid="billing-details-member"
				>
					<Landmark className="size-4 shrink-0" />
					{company.billingDetailsOnFile
						? "On file. Only company owners can view or change them."
						: "Not submitted yet. Ask a company owner to add them."}
				</p>
			</CardContent>
		</Card>
	);
}
