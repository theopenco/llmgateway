"use client";
import { useQuery } from "@tanstack/react-query";
import { Check, Copy, ArrowUpRight, Unlink } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";

import {
	botMarks,
	botNames,
	type BotPlatform,
} from "@/components/integrations/bot-marks";
import { useAuth } from "@/lib/auth-client";
import { Button } from "@/lib/components/button";
import { Input } from "@/lib/components/input";
import { useApi, useFetchClient } from "@/lib/fetch-client";

export function BotSettings() {
	const { useSession } = useAuth();
	const session = useSession();
	if (session.isPending) {
		return <p>Loading connections…</p>;
	}
	if (!session.data) {
		return (
			<Button asChild>
				<Link href="/login?redirect=%2Fbots">Sign in to connect</Link>
			</Button>
		);
	}
	if (!session.data.user.emailVerified) {
		return <p>Verify your email before connecting a channel.</p>;
	}
	return (
		<Connections key={session.data.user.id} userId={session.data.user.id} />
	);
}
function Connections({ userId }: { userId: string }) {
	const api = useApi();
	const search = useSearchParams();
	const client = useFetchClient();
	const { data, isPending, isError, refetch } = useQuery({
		queryKey: ["channel-bots", userId],
		gcTime: 0,
		retry: false,
		queryFn: async ({ signal }) => {
			const { data } = await client.GET("/bots", { signal });
			if (!data) {
				throw new Error("Connections unavailable");
			}
			return data;
		},
	});
	const install = api.useMutation("post", "/bots/install", {
		onSuccess: ({ url }) => window.location.assign(url),
	});
	const disconnect = api.useMutation("post", "/bots/disconnect", {
		onSuccess: async () => {
			await refetch();
		},
	});
	const alerts = api.useMutation("post", "/bots/alerts", {
		onSuccess: async () => {
			await refetch();
		},
	});
	const [confirm, setConfirm] = useState("");
	if (isPending) {
		return <p>Loading connections…</p>;
	}
	if (isError || !data) {
		return (
			<Button variant="outline" onClick={() => void refetch()}>
				Retry loading connections
			</Button>
		);
	}
	const platforms: BotPlatform[] =
		search.get("platform") === "discord"
			? ["discord", "slack"]
			: ["slack", "discord"];
	return (
		<div className="space-y-6">
			{search.has("installed") && (
				<p
					role="status"
					className="text-sm text-emerald-700 dark:text-emerald-400"
				>
					Channel connected. Link your project key below.
				</p>
			)}
			{(search.has("failed") || install.isError) && (
				<p role="alert">
					Installation didn’t finish. Check channel permissions and whether this
					channel is already connected.
				</p>
			)}
			<section className="space-y-3">
				<h2 className="text-lg font-semibold">Add a channel</h2>
				<div className="grid gap-3 sm:grid-cols-2">
					{platforms.map((platform) => {
						const Mark = botMarks[platform];
						const enabled = data.available.includes(platform);
						return (
							<Button
								className="h-14 gap-3 justify-start px-4"
								variant="outline"
								key={platform}
								disabled={!enabled || install.isPending}
								onClick={() => install.mutate({ body: { platform } })}
							>
								<Mark className="size-6" />
								{enabled
									? "Add to " + botNames[platform]
									: botNames[platform] + " not configured"}
								{enabled && <ArrowUpRight className="ml-auto" />}
							</Button>
						);
					})}
				</div>
			</section>
			<PairKey
				initial={
					search.get("installed") === "discord" ||
					search.get("platform") === "discord"
						? "discord"
						: "slack"
				}
				onDone={() => void refetch()}
			/>
			{data.links.length > 0 && (
				<section className="space-y-2">
					<h2 className="text-lg font-semibold">Your linked keys</h2>
					{data.links.map((link) => (
						<div
							key={link.id}
							className="flex items-center justify-between gap-3 rounded-xl border p-4"
						>
							<div className="min-w-0 break-words">
								<p>{link.label}</p>
								<p className="text-muted-foreground text-sm">{link.keyName}</p>
							</div>
							<Button
								variant="outline"
								disabled={disconnect.isPending}
								onClick={() =>
									disconnect.mutate({ body: { id: link.id, kind: "link" } })
								}
							>
								<Unlink />
								Unlink
							</Button>
						</div>
					))}
				</section>
			)}
			{data.channels.length > 0 && (
				<section className="space-y-3">
					<h2 className="text-lg font-semibold">Channels you manage</h2>
					{data.channels.map((channel) => (
						<div key={channel.id} className="space-y-4 rounded-xl border p-5">
							<div className="flex flex-wrap items-center justify-between gap-3">
								<strong className="min-w-0 break-all font-medium">
									{channel.label}
								</strong>
								<Button
									variant="outline"
									onClick={() =>
										setConfirm(confirm === channel.id ? "" : channel.id)
									}
								>
									{confirm === channel.id ? "Cancel" : "Disconnect"}
								</Button>
							</div>
							{confirm === channel.id && (
								<div className="flex flex-wrap items-center justify-between gap-3 text-sm">
									<p>This stops alerts and unlinks everyone here.</p>
									<Button
										variant="destructive"
										disabled={disconnect.isPending}
										onClick={() =>
											disconnect.mutate({
												body: { kind: "channel", id: channel.id },
											})
										}
									>
										Disconnect channel
									</Button>
								</div>
							)}
							{(data.providers.length > 0 || channel.alertProviderId) && (
								<div className="space-y-2 border-t pt-3 text-sm">
									<label className="flex flex-wrap items-center justify-between gap-2">
										Airside alerts
										<select
											className="bg-background max-w-full rounded-md border p-2"
											disabled={alerts.isPending}
											value={channel.alertProviderId ?? ""}
											onChange={(event) =>
												alerts.mutate({
													body: {
														id: channel.id,
														providerId: event.target.value || null,
													},
												})
											}
										>
											<option value="">Off</option>
											{channel.alertProviderId &&
												!data.providers.includes(channel.alertProviderId) && (
													<option value={channel.alertProviderId} disabled>
														{channel.alertProviderId} (inactive claim)
													</option>
												)}
											{data.providers.map((id) => (
												<option key={id} value={id}>
													{id}
												</option>
											))}
										</select>
									</label>
									<p className="text-muted-foreground">
										Everyone in this channel can see model error rates and
										request counts. Alerts start at 40% errors across at least
										250 credit requests in four hours, excluding retries.
									</p>
								</div>
							)}
						</div>
					))}
				</section>
			)}
			{(disconnect.isError || alerts.isError) && (
				<p role="alert">
					Could not save this change. Check your access and try again.
				</p>
			)}
		</div>
	);
}
function PairKey({
	initial,
	onDone,
}: {
	initial: BotPlatform;
	onDone: () => void;
}) {
	const api = useApi();
	const [copied, setCopied] = useState(false);
	const [platform, setPlatform] = useState(initial);
	const discord = platform === "discord";
	const pair = api.useMutation("post", "/bots/pair", {
		gcTime: 0,
		retry: false,
	});
	const command = pair.data
		? (discord ? "link " : "/llmgateway link ") + pair.data.code
		: "";
	return (
		<section className="ph-no-capture space-y-4 rounded-2xl border bg-card p-5 sm:p-6">
			<div className="space-y-2">
				<h2 className="text-lg font-semibold">Link your project key</h2>
				<p className="text-muted-foreground text-sm leading-relaxed">
					Use a dedicated key you created with a spending limit. We encrypt it
					and bill generation to its project. Never paste the key into chat.
				</p>
			</div>
			{!command && (
				<div
					className="flex gap-2"
					role="group"
					aria-label="Link code platform"
				>
					{(["slack", "discord"] as const).map((name) => {
						const Mark = botMarks[name];
						return (
							<Button
								type="button"
								key={name}
								variant={name === platform ? "default" : "outline"}
								aria-pressed={name === platform}
								disabled={pair.isPending}
								onClick={() => setPlatform(name)}
							>
								<Mark className="size-4" />
								{botNames[name]}
							</Button>
						);
					})}
				</div>
			)}
			{command ? (
				<div className="space-y-3">
					<p className="text-sm">
						{discord
							? "In Discord, select /llmgateway and paste only the text below into the prompt field. Never post it as a message."
							: "Run the private slash command below in the connected Slack channel."}{" "}
						The code works once for five minutes. Keep it private.
					</p>
					<code className="block break-all rounded-lg bg-muted p-3 text-sm">
						{command}
					</code>
					<div className="flex flex-wrap gap-2">
						<Button
							onClick={async () => {
								await navigator.clipboard.writeText(command);
								setCopied(true);
							}}
						>
							{copied ? <Check /> : <Copy />}
							{copied ? "Copied" : discord ? "Copy prompt" : "Copy command"}
						</Button>
						<Button
							variant="ghost"
							onClick={() => {
								setCopied(false);
								pair.reset();
								onDone();
							}}
						>
							Done
						</Button>
					</div>
				</div>
			) : (
				<form
					className="flex flex-col gap-3 sm:flex-row"
					onSubmit={(event) => {
						event.preventDefault();
						const form = event.currentTarget;
						const token = String(new FormData(form).get("token") ?? "");
						form.reset();
						pair.mutate({ body: { token, platform } });
					}}
				>
					<Input
						className="min-w-0 flex-1"
						type="password"
						required
						name="token"
						autoComplete="off"
						placeholder="Project API key"
						aria-label="Project API key"
					/>
					<Button disabled={pair.isPending}>Create link code</Button>
				</form>
			)}
			{pair.isError && (
				<p className="text-sm text-destructive" role="alert">
					Use an active key from your LLM Gateway project. Zero data retention
					keys aren’t supported.
				</p>
			)}
		</section>
	);
}
