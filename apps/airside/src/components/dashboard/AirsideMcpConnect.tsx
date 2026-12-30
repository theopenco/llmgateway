"use client";

import { BookOpen, Copy } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { useAppConfig } from "@/lib/config";

function clientSetups(baseUrl: string) {
	const endpoint = `${baseUrl.replace(/\/+$/, "")}/v1/airside/mcp`;
	return [
		{
			name: "Claude Code",
			code: `claude mcp add --transport http --scope user airside ${endpoint} --header "Authorization: Bearer $AIRSIDE_API_KEY"`,
		},
		{
			name: "Codex",
			code: `codex mcp add airside --url ${endpoint} --bearer-token-env-var AIRSIDE_API_KEY`,
		},
		{
			name: "Cursor",
			code: JSON.stringify(
				{
					mcpServers: {
						airside: {
							url: endpoint,
							headers: { Authorization: "Bearer ${env:AIRSIDE_API_KEY}" },
						},
					},
				},
				null,
				2,
			),
		},
	];
}

export function AirsideMcpConnect() {
	const { apiUrl, docsUrl } = useAppConfig();
	const [selected, setSelected] = useState(0);
	const setups = clientSetups(apiUrl);
	const setup = setups[selected];

	async function copy() {
		try {
			await navigator.clipboard.writeText(setup.code);
			toast.success(`${setup.name} setup copied.`);
		} catch {
			toast.error("Could not copy. Select the setup text to copy it manually.");
		}
	}

	return (
		<Card data-testid="airside-mcp-connect">
			<CardHeader>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<CardTitle className="font-display">
						<h2>Connect with MCP</h2>
					</CardTitle>
					<Button variant="outline" size="sm" asChild>
						<a
							href={`${docsUrl}/features/airside-mcp`}
							target="_blank"
							rel="noopener noreferrer"
						>
							<BookOpen className="size-4" /> MCP docs
						</a>
					</Button>
				</div>
				<CardDescription>
					Use your Airside API key to manage models and filings from an MCP
					client. Start with a read key. For writes that need confirmation,
					review the preview before approving.
				</CardDescription>
			</CardHeader>
			<CardContent className="min-w-0 space-y-3">
				<p className="text-muted-foreground text-sm">
					Set <code>AIRSIDE_API_KEY</code> in your client’s environment, then
					copy its setup. For Cursor, add it to <code>~/.cursor/mcp.json</code>{" "}
					and restart Cursor.
				</p>
				<div className="flex flex-wrap items-end justify-between gap-2">
					<div
						className="flex flex-wrap gap-2"
						role="group"
						aria-label="MCP client"
					>
						{setups.map(({ name }, index) => (
							<Button
								key={name}
								type="button"
								variant={index === selected ? "default" : "outline"}
								className="min-h-10"
								aria-pressed={index === selected}
								onClick={() => setSelected(index)}
							>
								{name}
							</Button>
						))}
					</div>
					<Button
						type="button"
						variant="outline"
						className="min-h-10"
						onClick={() => void copy()}
					>
						<Copy className="size-4" /> Copy setup
					</Button>
				</div>
				<pre className="bg-muted rounded-md p-3 text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
					<code>{setup.code}</code>
				</pre>
			</CardContent>
		</Card>
	);
}
