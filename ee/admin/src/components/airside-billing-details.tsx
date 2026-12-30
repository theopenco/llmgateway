"use client";

import { Eye, EyeOff, Loader2 } from "lucide-react";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { canReadFinancials, canWrite } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import { useApi } from "@/lib/fetch-client";

import {
	AIRSIDE_ACCOUNT_NUMBER_KIND_LABELS,
	AIRSIDE_PAYMENT_METHOD_LABELS,
	countryName,
} from "@llmgateway/shared/airside-billing-details";

import type { paths } from "@/lib/api/v1";
import type { ReactNode } from "react";

type BillingDetails =
	paths["/admin/airside/billing-details"]["get"]["responses"]["200"]["content"]["application/json"]["billingDetails"][number];

function Detail({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="min-w-0">
			<dt className="text-xs text-muted-foreground">{label}</dt>
			<dd className="break-words text-sm">{children}</dd>
		</div>
	);
}

function changedAt(value: string): string {
	return new Date(value).toLocaleString("en-US", {
		dateStyle: "medium",
		timeStyle: "short",
	});
}

function AccountNumber({ details }: { details: BillingDetails }) {
	const $api = useApi();
	const isAdmin = canWrite(useAdminRole());
	const reveal = $api.useMutation(
		"post",
		"/admin/airside/billing-details/{companyId}/reveal",
		{
			// Keep the full number no longer than it is on screen.
			gcTime: 0,
			meta: { errorMessage: "Could not reveal the account number" },
		},
	);
	return (
		<div className="flex flex-wrap items-center gap-2">
			<span className="font-mono break-all" data-testid="billing-account">
				{reveal.data?.accountNumber ?? `•••• ${details.accountNumberLast4}`}
			</span>
			{isAdmin ? (
				<Button
					size="sm"
					variant="outline"
					disabled={reveal.isPending}
					data-testid="billing-reveal"
					onClick={() =>
						reveal.data
							? reveal.reset()
							: reveal.mutate({
									params: { path: { companyId: details.company.id } },
								})
					}
				>
					{reveal.isPending ? (
						<Loader2 className="size-3.5 animate-spin" />
					) : reveal.data ? (
						<EyeOff className="size-3.5" />
					) : (
						<Eye className="size-3.5" />
					)}
					{reveal.data ? "Hide" : "Reveal"}
				</Button>
			) : null}
		</div>
	);
}

function BillingDetailsList({ details }: { details: BillingDetails }) {
	return (
		<dl className="grid gap-4 sm:grid-cols-2">
			<Detail label="Legal entity">{details.legalName}</Detail>
			<Detail label="Address">
				{[
					details.addressLine1,
					details.addressLine2,
					[
						details.city,
						[details.state, details.postalCode].filter(Boolean).join(" "),
					]
						.filter(Boolean)
						.join(", "),
					countryName(details.country),
				]
					.filter(Boolean)
					.map((line) => (
						<span key={line} className="block">
							{line}
						</span>
					))}
			</Detail>
			<Detail label="Method">
				{AIRSIDE_PAYMENT_METHOD_LABELS[details.paymentMethod]} · USD
				{details.bankLocation === "international" ? " · international" : ""}
				{details.accountType ? ` · ${details.accountType}` : ""}
			</Detail>
			<Detail label="Account holder">{details.accountHolderName}</Detail>
			<Detail label="Bank">{details.bankName}</Detail>
			{details.bankAddress ? (
				<Detail label="Bank address">{details.bankAddress}</Detail>
			) : null}
			{details.routingNumber ? (
				<Detail label="Routing number">
					<span className="font-mono">{details.routingNumber}</span>
				</Detail>
			) : null}
			{details.swiftBic ? (
				<Detail label="SWIFT/BIC">
					<span className="font-mono">{details.swiftBic}</span>
				</Detail>
			) : null}
			<Detail
				label={AIRSIDE_ACCOUNT_NUMBER_KIND_LABELS[details.accountNumberKind]}
			>
				<AccountNumber details={details} />
			</Detail>
			{details.intermediaryBankName ? (
				<Detail label="Intermediary bank">
					{details.intermediaryBankName}{" "}
					<span className="font-mono">{details.intermediarySwiftBic}</span>
				</Detail>
			) : null}
		</dl>
	);
}

/**
 * Billing details of every company, keyed by company id. `undefined` until
 * loaded, so a cell never claims "not submitted" by mistake.
 */
export function useAirsideBillingDetails() {
	const $api = useApi();
	const { data, isError } = $api.useQuery(
		"get",
		"/admin/airside/billing-details",
		{},
		{ enabled: canReadFinancials(useAdminRole()) },
	);
	const byCompany = useMemo(
		() =>
			data &&
			new Map(data.billingDetails.map((entry) => [entry.company.id, entry])),
		[data],
	);
	return { byCompany, isError };
}

/** Bank account summary that opens the full billing details. */
export function AirsideBillingDetailsCell({
	companyId,
	billing: { byCompany, isError },
}: {
	companyId: string;
	billing: ReturnType<typeof useAirsideBillingDetails>;
}) {
	const [open, setOpen] = useState(false);
	const details = byCompany?.get(companyId);
	if (!details) {
		return (
			<span className="text-muted-foreground whitespace-nowrap text-xs">
				{byCompany
					? "Billing details not submitted"
					: isError
						? "Could not load billing details"
						: "…"}
			</span>
		);
	}
	const changedBy = details.updatedByEmail ?? "a deleted account";
	return (
		<>
			<button
				type="button"
				onClick={() => setOpen(true)}
				className="group block cursor-pointer whitespace-nowrap text-left text-sm"
				data-testid={`billing-details-${companyId}`}
			>
				<span className="underline decoration-dotted underline-offset-4 group-hover:decoration-solid">
					{AIRSIDE_PAYMENT_METHOD_LABELS[details.paymentMethod]}{" "}
					<span className="font-mono">•••• {details.accountNumberLast4}</span>
				</span>
				<span className="text-muted-foreground block text-xs">
					changed {new Date(details.updatedAt).toLocaleDateString()}
				</span>
			</button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="max-h-[90dvh] overflow-y-auto">
					<DialogHeader>
						<DialogTitle>Billing details · {details.company.name}</DialogTitle>
						<DialogDescription>
							Last changed {changedAt(details.updatedAt)} by {changedBy}.
							Confirm a recent change with the carrier before you pay.
						</DialogDescription>
					</DialogHeader>
					<BillingDetailsList details={details} />
				</DialogContent>
			</Dialog>
		</>
	);
}
