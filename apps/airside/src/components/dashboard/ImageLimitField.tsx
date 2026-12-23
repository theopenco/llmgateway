"use client";

import { Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useApi } from "@/lib/fetch-client";
import { toastApiError } from "@/lib/toast-api-error";
import { useInvalidateFleet } from "@/lib/use-invalidate-fleet";

import { formatNumber } from "@llmgateway/shared/number-format";

import type { AirsideModel } from "@/app/dashboard/fleet/page";

// The API rejects more; a test request carries this many images at most.
const MAX_IMAGE_LIMIT = 100;

/**
 * The carrier's own cap on images per chat request. It saves on its own, apart
 * from the listing form: a value applies once its test passes, without review.
 */
export function ImageLimitField({ model }: { model: AirsideModel }) {
	const api = useApi();
	const invalidate = useInvalidateFleet(model.providerCompanyId);
	const { inForce, source, carrier, test } = model.imageLimit;
	const [value, setValue] = useState(
		String(
			(test?.status === "verified" ? carrier : test?.value) ?? carrier ?? "",
		),
	);
	const save = api.useMutation("put", "/airside/models/{id}/image-limit", {
		onSuccess: async (_, { body }) => {
			toast.success(
				body.maxChatInputImages === null
					? "Image limit removed."
					: "Testing the image limit.",
			);
			await invalidate.models();
		},
		onError: (error) => toastApiError(error, "Failed to save the image limit"),
	});

	const trimmed = value.trim();
	const parsed = trimmed === "" ? null : Number(trimmed);
	const valid =
		parsed === null ||
		(Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_IMAGE_LIMIT);
	const pending = test?.status === "pending";
	const unchanged = parsed === carrier && (!test || test.status === "verified");
	const locked = source === "catalogue";

	return (
		<div
			className="border-border space-y-2 rounded-lg border p-3"
			data-testid="image-limit"
		>
			<Label htmlFor="edit-image-limit">Images per request</Label>
			<p id="edit-image-limit-help" className="text-muted-foreground text-xs">
				{locked
					? `The model catalogue sets this limit to ${formatNumber(inForce ?? 0)}.`
					: "Set this if your endpoint refuses chat requests above a number of images. We send your endpoint one test request with exactly that many, on your provider key, and apply the limit without review once it passes. Leave it empty for no limit."}
			</p>
			{locked ? null : (
				<div className="flex gap-2">
					<Input
						id="edit-image-limit"
						data-testid="edit-image-limit"
						inputMode="numeric"
						placeholder="No limit"
						value={value}
						disabled={save.isPending}
						aria-invalid={!valid}
						aria-describedby="edit-image-limit-help edit-image-limit-status"
						onChange={(event) => setValue(event.target.value)}
						onKeyDown={(event) => {
							// Enter would submit the listing form around this field.
							if (event.key === "Enter") {
								event.preventDefault();
							}
						}}
					/>
					<Button
						type="button"
						variant="outline"
						data-testid="edit-image-limit-save"
						disabled={
							!valid ||
							unchanged ||
							(pending && parsed !== null) ||
							save.isPending
						}
						onClick={() =>
							save.mutate({
								params: { path: { id: model.id } },
								body: { maxChatInputImages: parsed },
							})
						}
					>
						{(pending && parsed !== null) || save.isPending ? (
							<Loader2 className="size-4 animate-spin" aria-hidden />
						) : null}
						{parsed === null ? "Remove limit" : "Test and apply"}
					</Button>
				</div>
			)}
			<div
				id="edit-image-limit-status"
				role="status"
				className="space-y-1 text-xs"
			>
				{valid ? null : (
					<p className="text-destructive">
						Enter a whole number from 1 to {MAX_IMAGE_LIMIT}, or leave it empty.
					</p>
				)}
				{pending ? (
					<p>
						Pending: testing a request with {formatNumber(test.value)}{" "}
						{test.value === 1 ? "image" : "images"}.
					</p>
				) : null}
				{test?.status === "failed" ? (
					<p className="text-destructive break-words">
						Failed at {formatNumber(test.value)}: {test.error}
					</p>
				) : null}
				{test?.status === "verified" && carrier !== null ? (
					<p>Verified at {formatNumber(carrier)}.</p>
				) : null}
				{locked ? null : (
					<p className="text-muted-foreground">
						In force: {inForce === null ? "no limit" : formatNumber(inForce)}
						{source === "admin"
							? ", set by LLM Gateway. It takes precedence over yours."
							: "."}
					</p>
				)}
			</div>
		</div>
	);
}
