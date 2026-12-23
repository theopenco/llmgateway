"use client";

import { Copy, Code2 } from "lucide-react";
import { useTheme } from "next-themes";
import { Component, lazy, Suspense, useState, useEffect } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

import { getModelCodeExamples } from "./model-code-examples";

import type {
	ModelCodeExample,
	ModelCodeExampleOptions,
} from "./model-code-examples";
import type { ReactNode } from "react";

const exampleNames = new Intl.ListFormat("en-US", { type: "conjunction" });

// prism-react-renderer only paints inside the opened dialog, yet a static
// import would ship it with every models-directory page.
const ModelCodeExampleHighlight = lazy(() =>
	import("./model-code-example-highlight").then((mod) => ({
		default: mod.ModelCodeExampleHighlight,
	})),
);

function preloadHighlight() {
	void import("./model-code-example-highlight");
}

function PlainCode({ code }: { code: string }) {
	return (
		<pre className="max-h-80 overflow-auto p-4 font-mono text-xs leading-relaxed">
			{code}
		</pre>
	);
}

// Suspense only covers the pending chunk; this keeps the example readable
// when the chunk download fails (e.g. the connection drops after page load).
class HighlightErrorBoundary extends Component<
	{ fallback: ReactNode; children: ReactNode },
	{ failed: boolean }
> {
	public state = { failed: false };

	public static getDerivedStateFromError() {
		return { failed: true };
	}

	public render() {
		return this.state.failed ? this.props.fallback : this.props.children;
	}
}

export function ModelCodeExampleDialog(options: ModelCodeExampleOptions) {
	const { modelId } = options;
	const [activeTab, setActiveTab] = useState<ModelCodeExample["id"]>("curl");
	const { resolvedTheme } = useTheme();
	const [mounted, setMounted] = useState(false);

	useEffect(() => {
		setMounted(true);
	}, []);

	const examples = getModelCodeExamples(options);
	const currentExample =
		examples.find(({ id }) => id === activeTab) ?? examples[0];

	const copyToClipboard = async (text: string, languageLabel: string) => {
		try {
			await navigator.clipboard.writeText(text);
			toast.success("Copied to clipboard", {
				description: `${languageLabel} example has been copied to your clipboard.`,
				duration: 3000,
			});
		} catch (err) {
			console.error("Failed to copy text: ", err);
			toast.error("Copy failed", {
				description: "Could not copy to clipboard. Please try again.",
				duration: 3000,
			});
		}
	};

	return (
		<Dialog>
			<DialogTrigger asChild>
				<Button
					variant="ghost"
					size="sm"
					className="h-5 w-5 p-0"
					type="button"
					aria-label="View code examples"
					onPointerEnter={preloadHighlight}
					onFocus={preloadHighlight}
				>
					<Code2 className="h-3 w-3" />
				</Button>
			</DialogTrigger>
			<DialogContent className="sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>Use this model with LLM Gateway</DialogTitle>
					<DialogDescription>
						Code examples for{" "}
						<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
							{modelId}
						</code>{" "}
						using{" "}
						{exampleNames.format(
							examples.map(({ id, label }) =>
								id === "curl" ? label : `the ${label}`,
							),
						)}
						.
					</DialogDescription>
				</DialogHeader>

				<div className="space-y-4">
					<div className="flex flex-wrap gap-2">
						{examples.map(({ id, label }) => (
							<button
								key={id}
								type="button"
								onClick={() => setActiveTab(id)}
								aria-pressed={currentExample.id === id}
								className={cn(
									"rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
									currentExample.id === id
										? "bg-primary text-primary-foreground"
										: "bg-muted text-muted-foreground hover:bg-muted/80",
								)}
							>
								{label}
							</button>
						))}
					</div>

					<div className="overflow-hidden rounded-md border bg-card">
						<div className="flex items-center justify-between border-b bg-muted px-3 py-2">
							<span className="text-xs font-medium text-muted-foreground">
								{currentExample.label} example
							</span>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="h-7 px-2 text-xs"
								onClick={() =>
									copyToClipboard(currentExample.code, currentExample.label)
								}
							>
								<Copy className="mr-1 h-3 w-3" />
								Copy
							</Button>
						</div>
						<div className="bg-background">
							<HighlightErrorBoundary
								fallback={<PlainCode code={currentExample.code} />}
							>
								<Suspense fallback={<PlainCode code={currentExample.code} />}>
									<ModelCodeExampleHighlight
										code={currentExample.code}
										language={currentExample.language}
										dark={mounted && resolvedTheme === "dark"}
									/>
								</Suspense>
							</HighlightErrorBoundary>
						</div>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
