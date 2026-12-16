import { HTTPException } from "hono/http-exception";

import { getEffectiveRetentionLevel } from "@/lib/compliance.js";
import { CodedHTTPException } from "@/lib/error-response.js";

import { and, db, eq, gt, inArray, sql, tables } from "@llmgateway/db";
import { newBatchFileId } from "@llmgateway/shared/batch";
import {
	decryptProviderKey,
	encryptProviderKey,
} from "@llmgateway/shared/provider-key-crypto";

import type { getAuthenticatedReadAccess } from "@/lib/gateway-read-access.js";

const MAX_BYTES = 1024 * 1024;
const MAX_PROJECT_FILES = 32;
const TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_MOUNTS = 4;

type Access = Awaited<ReturnType<typeof getAuthenticatedReadAccess>>;
interface Scope {
	projectId: string;
	organizationId: string;
}

export function canReadProjectFiles({ organization, apiKey }: Access) {
	return getEffectiveRetentionLevel(organization, apiKey) === "retain";
}

export function assertSandboxEnabled(access: Access) {
	if (process.env.GATEWAY_SANDBOX_FILES_ENABLED !== "true") {
		throw new HTTPException(403, { message: "Sandbox files are disabled." });
	}
	if (!canReadProjectFiles(access)) {
		throw new CodedHTTPException(400, {
			message:
				"Sandbox files require data retention without a zero data retention policy.",
			code: "zdr_storage_conflict",
		});
	}
	if (access.project.mode !== "api-keys") {
		throw new HTTPException(400, {
			message: "Sandbox files require a BYOK-only project.",
		});
	}
}

function liveProjectFiles(scope: Scope, now: Date) {
	return and(
		eq(tables.batchFile.projectId, scope.projectId),
		eq(tables.batchFile.organizationId, scope.organizationId),
		eq(tables.batchFile.purpose, "user_data"),
		gt(tables.batchFile.expiresAt, now),
	);
}

export async function uploadProjectFile(access: Access, upload: File) {
	assertSandboxEnabled(access);
	if (upload.size > MAX_BYTES) {
		throw new HTTPException(413, {
			message: "Sandbox files are limited to 1 MiB.",
		});
	}
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}\.(csv|json|txt)$/i.test(upload.name)) {
		throw new HTTPException(400, {
			message: "Use a simple .csv, .json or .txt filename.",
		});
	}
	const bytes = await upload.arrayBuffer();
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			bytes,
		);
	} catch {
		throw new HTTPException(400, {
			message: "Sandbox files must be UTF-8 text.",
		});
	}
	if (!text || text.includes("\u0000")) {
		throw new HTTPException(400, {
			message: "Sandbox files must be non-empty text without NUL bytes.",
		});
	}
	const { project, apiKey } = access;
	const id = newBatchFileId();
	const now = new Date();
	const file = {
		id,
		projectId: project.id,
		organizationId: project.organizationId,
		apiKeyId: apiKey.id,
		purpose: "user_data" as const,
		batchId: null,
		filename: upload.name,
		bytes: upload.size,
		createdAt: now,
		expiresAt: new Date(now.getTime() + TTL_MS),
	};
	const content = encryptProviderKey(
		text,
		`sandbox:${project.id}:${id}`,
		project.organizationId,
	);
	await db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`sandbox-files:${project.id}`}))`,
		);
		const existing = await tx
			.select({ id: tables.batchFile.id })
			.from(tables.batchFile)
			.where(liveProjectFiles(file, now))
			.limit(MAX_PROJECT_FILES);
		if (existing.length >= MAX_PROJECT_FILES) {
			throw new HTTPException(413, {
				message: `Delete a sandbox file first. Each project can store ${MAX_PROJECT_FILES} files.`,
			});
		}
		await tx.insert(tables.batchFile).values({ ...file, content });
	});
	return file;
}

export async function loadProjectFiles(scope: Scope, ids: string[]) {
	if (
		!ids.length ||
		ids.length > MAX_MOUNTS ||
		new Set(ids).size !== ids.length
	) {
		throw new HTTPException(400, {
			message: `Provide 1 to ${MAX_MOUNTS} distinct project file IDs.`,
		});
	}
	const rows = await db
		.select({
			id: tables.batchFile.id,
			filename: tables.batchFile.filename,
			content: tables.batchFile.content,
		})
		.from(tables.batchFile)
		.where(
			and(
				liveProjectFiles(scope, new Date()),
				inArray(tables.batchFile.id, ids),
			),
		);
	if (rows.length !== ids.length) {
		throw new HTTPException(404, { message: "Sandbox file not found." });
	}
	if (
		new Set(rows.map((row) => row.filename.toLowerCase())).size !== ids.length
	) {
		throw new HTTPException(400, {
			message: "Mounted filenames must be distinct.",
		});
	}
	return rows.map((row) => {
		if (!row.content) {
			throw new HTTPException(404, { message: "Sandbox file not found." });
		}
		const text = decryptProviderKey(
			row.content,
			`sandbox:${scope.projectId}:${row.id}`,
			scope.organizationId,
		);
		return new File([text], row.filename, { type: "text/plain" });
	});
}
