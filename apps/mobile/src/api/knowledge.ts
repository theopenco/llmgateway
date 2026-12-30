import { client } from "@/api/client";
import { withGatewayKey } from "@/api/gateway-fetch";

import type { pickFile } from "@/lib/files";

/**
 * Adds a file to a project. The server keeps a file it could not index, so when
 * only the key was at fault, that copy goes before the file is sent once more.
 */
export async function addKnowledgeFile({
	projectId,
	billingProjectId,
	file,
	listed,
}: {
	projectId: string;
	billingProjectId: string;
	file: NonNullable<Awaited<ReturnType<typeof pickFile>>>;
	/** The files the project already had. */
	listed: string[];
}) {
	const params = { path: { id: projectId } };
	await withGatewayKey(
		billingProjectId,
		(token) =>
			client.POST("/chat-projects/{id}/files", {
				params,
				body: {
					name: file.name,
					mimeType: file.mimeType,
					contentBase64: file.base64,
				},
				headers: { "x-llmgateway-key": token },
			}),
		{
			clearFailed: async () => {
				const { data } = await client.GET("/chat-projects/{id}", { params });
				const copy = data?.files.find(
					({ id, name, status }) =>
						status === "error" && name === file.name && !listed.includes(id),
				);
				if (copy) {
					await client.DELETE("/chat-projects/{id}/files/{fileId}", {
						params: { path: { id: projectId, fileId: copy.id } },
					});
				}
				return !!copy;
			},
		},
	);
}
