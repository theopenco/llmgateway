import { client } from "@/api/client";
import { ApiError } from "@/api/errors";
import { createVideo } from "@/api/videos";
import { pause, takeTurns } from "@/lib/turns";

import type { VideoResult } from "@/api/videos";

const CHECK_MS = 5000;

/** Resolves once a video is no longer being made. */
async function videoEnded(videoId: string) {
	for (;;) {
		await pause(CHECK_MS);
		try {
			const { data } = await client.GET("/video/{videoId}", {
				params: { path: { videoId } },
			});
			if (data?.status !== "queued" && data?.status !== "in_progress") {
				return;
			}
		} catch (error) {
			if (error instanceof ApiError && error.status < 500) {
				return;
			}
		}
	}
}

/**
 * Asks each model for its video. Resolves when all have started, failed, or
 * been told to wait; `onLate` hears about the ones that start after that.
 */
export async function startVideos(
	projectId: string,
	requests: readonly Parameters<typeof createVideo>[1][],
	onLate: (results: VideoResult[]) => void,
) {
	const takeTurn = takeTurns();
	let results = requests.map(({ model }): VideoResult => ({
		modelId: model,
		modelName: model,
		jobId: null,
		videoUrl: null,
	}));
	let answered = false;
	const set = (index: number, result: VideoResult) => {
		results = results.map((item, at) => (at === index ? result : item));
		if (answered) {
			onLate(results);
		}
	};
	await Promise.all(
		requests.map(
			(request, index) =>
				new Promise<void>((resolve) => {
					void takeTurn(async () => {
						const result = await createVideo(projectId, request);
						set(index, result);
						resolve();
						if (result.jobId && requests.length > 1) {
							await videoEnded(result.jobId);
						}
					}, resolve)
						.catch((error: unknown) =>
							set(index, {
								...results[index],
								error:
									error instanceof Error
										? error.message
										: "Video generation failed.",
							}),
						)
						.finally(resolve);
				}),
		),
	);
	answered = true;
	return results;
}
