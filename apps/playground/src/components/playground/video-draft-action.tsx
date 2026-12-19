"use client";

import { ArrowUpRight } from "lucide-react";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useApi } from "@/lib/fetch-client";
import { isKling45Preview } from "@/lib/video-gen";

export interface DraftRender {
	jobId: string;
	modelId: string;
	prompt: string;
	seconds: number;
}

export function VideoDraftAction({
	jobId,
	modelId,
	prompt,
	projectId,
	disabled,
	onRender,
}: Omit<DraftRender, "seconds"> & {
	projectId: string;
	disabled: boolean;
	onRender: (draft: DraftRender) => void;
}) {
	const api = useApi();
	const { data } = api.useQuery(
		"get",
		"/video/{videoId}",
		{ params: { path: { videoId: jobId } } },
		{ retry: false },
	);
	const draft = data?.draft;
	if (
		!data ||
		!draft ||
		draft.projectId !== projectId ||
		!isKling45Preview(data.model) ||
		data.status !== "completed"
	) {
		return null;
	}
	const estimate = `$${draft.estimatedCostUsd.toFixed(2)}`;
	return (
		<AlertDialog>
			<AlertDialogTrigger asChild>
				<Button size="sm" variant="outline" disabled={disabled}>
					<ArrowUpRight className="size-4" />
					Finish draft at 1080p · ≈ {estimate}
				</Button>
			</AlertDialogTrigger>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>
						Finish this {draft.seconds}s draft at 1080p?
					</AlertDialogTitle>
					<AlertDialogDescription>
						Kling will keep the original shot, timing and sound. The new render
						costs approximately {estimate} in addition to the draft. Your draft
						stays in history.
					</AlertDialogDescription>
				</AlertDialogHeader>
				<AlertDialogFooter>
					<AlertDialogCancel>Cancel</AlertDialogCancel>
					<AlertDialogAction
						disabled={disabled}
						onClick={() =>
							onRender({ jobId, modelId, prompt, seconds: draft.seconds })
						}
					>
						Render at 1080p
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
