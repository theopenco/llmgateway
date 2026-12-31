"use client";

import { keepPreviousData } from "@tanstack/react-query";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useApi } from "@/lib/fetch-client";
import { cn } from "@/lib/utils";

import type { paths } from "@/lib/api/v1";

type Activity =
	paths["/admin/airside/companies/{id}/api-activity"]["get"]["responses"]["200"]["content"]["application/json"];
type ApiKey = Activity["apiKeys"][number];
type Write = Activity["writes"][number];

function formatDate(value: string | null): string {
	return value ? new Date(value).toLocaleString() : "never";
}

function formatValue(value: unknown): string {
	if (value === undefined || value === null) {
		return "none";
	}
	if (typeof value !== "object" || Array.isArray(value)) {
		return typeof value === "string" ? value : JSON.stringify(value);
	}
	return Object.entries(value)
		.filter(
			([, entry]) =>
				entry !== null && !(Array.isArray(entry) && entry.length === 0),
		)
		.map(([field, entry]) => `${field} ${formatValue(entry)}`)
		.join(", ");
}

function KeyLine({ apiKey }: { apiKey: ApiKey }) {
	return (
		<li className="flex flex-wrap items-center gap-x-3 gap-y-1">
			<span className="font-medium">{apiKey.name}</span>
			<span className="font-mono text-xs">{apiKey.maskedToken}</span>
			<Badge variant="outline">
				{apiKey.access === "read_write" ? "read + write" : "read"}
			</Badge>
			<Badge variant={apiKey.status === "active" ? "secondary" : "outline"}>
				{apiKey.status}
			</Badge>
			<span className="text-xs text-muted-foreground">
				last used {formatDate(apiKey.lastUsedAt)} · created{" "}
				{formatDate(apiKey.createdAt)}
				{apiKey.createdByEmail ? ` by ${apiKey.createdByEmail}` : ""}
				{apiKey.expiresAt ? ` · expires ${formatDate(apiKey.expiresAt)}` : ""}
				{apiKey.revokedAt ? ` · revoked ${formatDate(apiKey.revokedAt)}` : ""}
			</span>
		</li>
	);
}

function WriteLine({ write }: { write: Write }) {
	const ok = write.statusCode !== null && write.statusCode < 400;
	return (
		<li className="space-y-1 border-t py-2 first:border-t-0 first:pt-0">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<span className="font-mono text-xs">{write.action}</span>
				<Badge variant={ok ? "secondary" : "destructive"}>
					{write.statusCode ?? "interrupted"}
				</Badge>
				<span className="text-xs text-muted-foreground">
					{formatDate(write.createdAt)} · {write.keyName ?? "deleted key"}
					{write.userEmail ? ` (${write.userEmail})` : ""}
				</span>
			</div>
			{write.changes ? (
				<ul className="space-y-0.5 text-xs">
					{Object.entries(write.changes).map(([field, change]) => (
						<li key={field} className="break-words">
							<span className="text-muted-foreground">{field}:</span>{" "}
							{change.old === undefined ? null : (
								<>
									<span className="line-through opacity-70">
										{formatValue(change.old)}
									</span>{" "}
								</>
							)}
							{change.new === undefined ? null : formatValue(change.new)}
						</li>
					))}
				</ul>
			) : null}
			<p className="font-mono text-[11px] break-all text-muted-foreground">
				{[
					write.resourceId,
					write.filingId ? `filing ${write.filingId}` : null,
					write.requestId,
				]
					.filter(Boolean)
					.join(" · ")}
			</p>
		</li>
	);
}

/** A carrier's API keys and the changes made with them, newest first. */
export function AirsideApiActivity({ companyId }: { companyId: string }) {
	const api = useApi();
	const [cursors, setCursors] = useState<string[]>([]);
	const cursor = cursors.at(-1);
	const { data, isError, isFetching, refetch } = api.useQuery(
		"get",
		"/admin/airside/companies/{id}/api-activity",
		{ params: { path: { id: companyId }, query: { cursor } } },
		{ placeholderData: keepPreviousData },
	);

	return (
		<div data-testid="airside-api-activity">
			<h3 className="text-sm font-semibold">API keys and changes</h3>
			{isError ? (
				<p className="text-sm text-muted-foreground">
					Could not load.{" "}
					<button
						type="button"
						className="underline"
						onClick={() => void refetch()}
					>
						Retry
					</button>
				</p>
			) : !data ? (
				<p className="text-sm text-muted-foreground">Loading…</p>
			) : data.apiKeys.length === 0 ? (
				<p className="text-sm text-muted-foreground">No API keys yet.</p>
			) : (
				<div
					className={cn("mt-2 space-y-3", isFetching && "opacity-60")}
					aria-busy={isFetching}
				>
					<ul className="space-y-1.5 text-sm">
						{data.apiKeys.map((apiKey) => (
							<KeyLine key={apiKey.id} apiKey={apiKey} />
						))}
					</ul>
					{data.writes.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							No changes through the API yet.
						</p>
					) : (
						<ul className="rounded-md border p-3 text-sm">
							{data.writes.map((write) => (
								<WriteLine key={write.id} write={write} />
							))}
						</ul>
					)}
					{cursors.length > 0 || data.pagination.nextCursor ? (
						<div className="flex gap-2">
							<Button
								size="sm"
								variant="outline"
								disabled={cursors.length === 0}
								aria-disabled={isFetching}
								onClick={() => {
									// Disabled while loading, it would lose the focus.
									if (!isFetching) {
										setCursors((all) => all.slice(0, -1));
									}
								}}
							>
								Newer
							</Button>
							<Button
								size="sm"
								variant="outline"
								disabled={!data.pagination.nextCursor}
								aria-disabled={isFetching}
								onClick={() => {
									const next = data.pagination.nextCursor;
									if (next && !isFetching) {
										setCursors((all) => [...all, next]);
									}
								}}
							>
								Older
							</Button>
						</div>
					) : null}
				</div>
			)}
		</div>
	);
}
