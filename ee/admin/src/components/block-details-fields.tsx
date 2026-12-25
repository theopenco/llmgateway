"use client";

import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

import {
	ACCOUNT_BLOCK_REASONS,
	ORGANIZATION_BLOCK_CATEGORIES,
	ORGANIZATION_BLOCK_CATEGORY_LABELS,
} from "@llmgateway/shared/account-block";

import type {
	AccountBlockReason,
	OrganizationBlockCategory,
} from "@llmgateway/shared/account-block";

export interface BlockDetails {
	category: OrganizationBlockCategory | "";
	internalComment: string;
	/** No default: the admin picks what the customer is told. */
	reason: AccountBlockReason | "";
}

export const EMPTY_BLOCK_DETAILS: BlockDetails = {
	category: "",
	internalComment: "",
	reason: "",
};

/** Category and comment are required on the server for every block. */
export function blockDetailsComplete(details: BlockDetails): boolean {
	return details.category !== "" && details.internalComment.trim() !== "";
}

interface BlockDetailsFieldsProps {
	idPrefix: string;
	value: BlockDetails;
	onChange: (next: BlockDetails) => void;
	disabled?: boolean;
	/** Hide the customer-visible reason (disabling sets none). */
	showReason?: boolean;
}

export function BlockDetailsFields({
	idPrefix,
	value,
	onChange,
	disabled,
	showReason = true,
}: BlockDetailsFieldsProps) {
	return (
		<div className="space-y-4">
			<div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
				<p className="text-xs font-medium uppercase tracking-wide text-amber-700 dark:text-amber-400">
					Internal, admins only
				</p>
				<div className="space-y-2">
					<Label htmlFor={`${idPrefix}-category`}>Category</Label>
					<Select
						value={value.category}
						onValueChange={(category) =>
							onChange({
								...value,
								category: category as OrganizationBlockCategory,
							})
						}
						disabled={disabled}
					>
						<SelectTrigger id={`${idPrefix}-category`} className="w-full">
							<SelectValue placeholder="Choose a category" />
						</SelectTrigger>
						<SelectContent>
							{ORGANIZATION_BLOCK_CATEGORIES.map((category) => (
								<SelectItem key={category} value={category}>
									{ORGANIZATION_BLOCK_CATEGORY_LABELS[category]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				<div className="space-y-2">
					<Label htmlFor={`${idPrefix}-comment`}>Internal comment</Label>
					<Textarea
						id={`${idPrefix}-comment`}
						value={value.internalComment}
						onChange={(event) =>
							onChange({ ...value, internalComment: event.target.value })
						}
						maxLength={4000}
						disabled={disabled}
						placeholder="What happened and what you checked. Never shown to the customer."
					/>
				</div>
			</div>
			{showReason ? (
				<div className="space-y-2">
					<Label htmlFor={`${idPrefix}-reason`}>
						Reason shown to the customer
					</Label>
					<Select
						value={value.reason}
						onValueChange={(reason) =>
							onChange({ ...value, reason: reason as AccountBlockReason })
						}
						disabled={disabled}
					>
						<SelectTrigger id={`${idPrefix}-reason`} className="w-full">
							<SelectValue placeholder="Choose a reason" />
						</SelectTrigger>
						<SelectContent>
							{ACCOUNT_BLOCK_REASONS.map((reason) => (
								<SelectItem key={reason} value={reason}>
									{reason}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<p className="text-sm text-muted-foreground">
						Shown to members at sign-in and in API and gateway errors. Pick the
						one that is true for this block.
					</p>
				</div>
			) : null}
		</div>
	);
}
