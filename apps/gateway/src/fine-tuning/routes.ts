import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import { standardErrorResponses } from "@/lib/error-schemas.js";
import { getAuthenticatedReadAccess } from "@/lib/gateway-read-access.js";

import { authorizeTraining } from "./access.js";
import {
	createJob,
	createParams,
	jobParams,
	jobSchema,
	listJobs,
	listParams,
	listSchema,
	manageJob,
} from "./jobs.js";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export const fineTuning = new OpenAPIHono<ServerTypes>({
	defaultHook: (result) => {
		if (!result.success) {
			throw new HTTPException(400, {
				message:
					"Invalid fine-tuning request. Check the model, file or job identifiers and parameters.",
			});
		}
	},
});

function json<T>(schema: T) {
	return { "application/json": { schema } };
}
const security = [{ bearerAuth: [] }];
const errors = standardErrorResponses();
const jobResponses = {
	200: {
		content: json(jobSchema),
		description: "The provider's fine-tuning job.",
	},
	409: {
		...errors[400],
		description:
			"The training file was already submitted or the job is finished.",
	},
	...errors,
};

async function authorize(
	c: Context<ServerTypes>,
	operation: "submit" | "manage" = "manage",
) {
	return await authorizeTraining(
		await getAuthenticatedReadAccess(c),
		c.req.raw,
		operation,
	);
}

fineTuning.openapi(
	createRoute({
		operationId: "v1_fine_tuning_jobs_create",
		summary:
			"Create a supervised fine-tuning job using your own provider account",
		method: "post",
		path: "/",
		security,
		middleware: [
			bodyLimit({
				maxSize: 4096,
				onError: () => {
					throw new HTTPException(413, {
						message: "Fine-tuning requests are limited to 4 KiB",
					});
				},
			}),
		] as const,
		request: { body: { required: true, content: json(createParams) } },
		responses: jobResponses,
	}),
	async (c) => {
		const access = await authorize(c, "submit");
		return c.json(await createJob(access, c.req.valid("json")), 200);
	},
);

fineTuning.openapi(
	createRoute({
		operationId: "v1_fine_tuning_jobs_list",
		summary: "List fine-tuning jobs created with this key and binding",
		method: "get",
		path: "/",
		security,
		request: { query: listParams },
		responses: {
			200: {
				content: json(listSchema),
				description: "Scoped fine-tuning jobs, newest first.",
			},
			...errors,
		},
	}),
	async (c) =>
		c.json(await listJobs(await authorize(c), c.req.valid("query")), 200),
);

fineTuning.openapi(
	createRoute({
		operationId: "v1_fine_tuning_jobs_retrieve",
		summary: "Retrieve a fine-tuning job",
		method: "get",
		path: "/{fine_tuning_job_id}",
		security,
		request: { params: jobParams },
		responses: jobResponses,
	}),
	async (c) =>
		c.json(
			await manageJob(
				await authorize(c),
				c.req.valid("param").fine_tuning_job_id,
			),
			200,
		),
);

fineTuning.openapi(
	createRoute({
		operationId: "v1_fine_tuning_jobs_cancel",
		summary: "Cancel an unfinished fine-tuning job",
		method: "post",
		path: "/{fine_tuning_job_id}/cancel",
		security,
		request: { params: jobParams },
		responses: jobResponses,
	}),
	async (c) =>
		c.json(
			await manageJob(
				await authorize(c),
				c.req.valid("param").fine_tuning_job_id,
				true,
			),
			200,
		),
);
