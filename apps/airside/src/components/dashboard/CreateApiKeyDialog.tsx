"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Check, Copy, TriangleAlert } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useApi } from "@/lib/fetch-client";
import { toastApiError } from "@/lib/toast-api-error";
import { cn } from "@/lib/utils";

type Access = "read" | "read_write";

const ACCESS_OPTIONS: { value: Access; label: string; hint: string }[] = [
	{
		value: "read",
		label: "Read",
		hint: "See models, prices, filings, traffic, incidents and payouts.",
	},
	{
		value: "read_write",
		label: "Read and write",
		hint: "Also add and change models, pause them, and file prices and fees.",
	},
];

const DAY_MS = 86_400_000;
const EXPIRY_OPTIONS = [
	{ value: "30", label: "30 days" },
	{ value: "90", label: "90 days" },
	{ value: "365", label: "1 year" },
	{ value: "never", label: "No expiry" },
];

function expiryDate(days: string): string | null {
	if (days === "never") {
		return null;
	}
	const lifetime = Number(days) * DAY_MS;
	return new Date(Date.now() + lifetime).toISOString();
}

function CreatedKey({ token, onDone }: { token: string; onDone: () => void }) {
	const [copied, setCopied] = useState(false);
	return (
		<>
			<DialogHeader>
				<DialogTitle className="font-display">Copy your key</DialogTitle>
				<DialogDescription>
					This is the only time we show it. We store a hash, so nobody can look
					it up later.
				</DialogDescription>
			</DialogHeader>
			<div className="flex min-w-0 gap-2">
				<Input
					readOnly
					value={token}
					aria-label="Your new API key"
					className="min-w-0 font-mono text-xs"
					onFocus={(event) => event.currentTarget.select()}
					data-testid="api-key-token"
				/>
				<Button
					type="button"
					className="shrink-0 font-semibold"
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(token);
							setCopied(true);
						} catch {
							toast.error("Could not copy. Select the key and copy it.");
						}
					}}
				>
					{copied ? <Check className="size-4" /> : <Copy className="size-4" />}
					{copied ? "Copied" : "Copy"}
				</Button>
			</div>
			<p className="text-muted-foreground flex gap-2 text-xs">
				<TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
				Keep it in a secret store on your server, never in a browser or a
				repository.
			</p>
			<DialogFooter>
				<Button variant="outline" onClick={onDone} data-testid="api-key-done">
					I saved it
				</Button>
			</DialogFooter>
		</>
	);
}

interface NewKey {
	name: string;
	access: Access;
	expiresAt: string | null;
}

function KeyForm({
	pending,
	onSubmit,
}: {
	pending: boolean;
	onSubmit: (key: NewKey) => void;
}) {
	const id = useId();
	const [name, setName] = useState("");
	const [access, setAccess] = useState<Access>("read");
	const [expiry, setExpiry] = useState("365");

	return (
		<form
			className="space-y-5"
			onSubmit={(event) => {
				event.preventDefault();
				onSubmit({
					name: name.trim(),
					access,
					expiresAt: expiryDate(expiry),
				});
			}}
		>
			<DialogHeader>
				<DialogTitle className="font-display">New API key</DialogTitle>
				<DialogDescription>
					One key per system makes it easy to revoke just that one.
				</DialogDescription>
			</DialogHeader>
			<div className="space-y-1.5">
				<Label htmlFor={`${id}-name`}>Name</Label>
				<Input
					id={`${id}-name`}
					value={name}
					maxLength={100}
					autoComplete="off"
					placeholder="Price sync"
					onChange={(event) => setName(event.target.value)}
					data-testid="api-key-name"
				/>
			</div>
			<fieldset className="space-y-1.5">
				<legend className="mb-1.5 text-sm leading-none font-medium">
					Access
				</legend>
				<div className="grid gap-2 sm:grid-cols-2">
					{ACCESS_OPTIONS.map((option) => (
						<label
							key={option.value}
							className={cn(
								"border-border has-focus-visible:ring-ring/50 cursor-pointer rounded-md border p-3 transition-colors has-focus-visible:ring-[3px]",
								access === option.value
									? "border-primary bg-primary/8"
									: "hover:bg-muted/50",
							)}
						>
							<input
								type="radio"
								name={`${id}-access`}
								className="sr-only"
								checked={access === option.value}
								onChange={() => setAccess(option.value)}
								data-testid={`api-key-access-${option.value}`}
							/>
							<span className="block text-sm font-semibold">
								{option.label}
							</span>
							<span className="text-muted-foreground mt-1 block text-xs leading-relaxed">
								{option.hint}
							</span>
						</label>
					))}
				</div>
			</fieldset>
			<div className="space-y-1.5">
				<Label htmlFor={`${id}-expiry`}>Expires after</Label>
				<Select value={expiry} onValueChange={setExpiry}>
					<SelectTrigger
						id={`${id}-expiry`}
						className="w-full"
						data-testid="api-key-expiry"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{EXPIRY_OPTIONS.map((option) => (
							<SelectItem key={option.value} value={option.value}>
								{option.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<DialogFooter>
				<Button
					type="submit"
					className="font-semibold"
					disabled={!name.trim() || pending}
					data-testid="api-key-submit"
				>
					{pending ? "Creating…" : "Create key"}
				</Button>
			</DialogFooter>
		</form>
	);
}

/** Controlled, so it stays open while the page behind it gains its first key. */
export function CreateApiKeyDialog({
	companyId,
	open,
	onOpenChange,
}: {
	companyId: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const [token, setToken] = useState<string | null>(null);
	const create = api.useMutation("post", "/airside/companies/{id}/api-keys", {
		onSuccess: async (data) => {
			setToken(data.token);
			await queryClient.invalidateQueries({
				queryKey: ["get", "/airside/companies/{id}/api-keys"],
			});
		},
		onError: (error) => {
			toastApiError(error, "Failed to create the key");
		},
	});
	// The key is shown once, so nothing but its own button may close the dialog
	// from the moment it is being made.
	const locked = create.isPending || token !== null;

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (next || !locked) {
					onOpenChange(next);
				}
			}}
		>
			<DialogContent
				showCloseButton={!locked}
				onCloseAutoFocus={() => setToken(null)}
			>
				{token ? (
					<CreatedKey token={token} onDone={() => onOpenChange(false)} />
				) : (
					<KeyForm
						pending={create.isPending}
						onSubmit={(body) =>
							create.mutate({ params: { path: { id: companyId } }, body })
						}
					/>
				)}
			</DialogContent>
		</Dialog>
	);
}
