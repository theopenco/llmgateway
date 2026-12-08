"use client";

import { Code, Copy } from "lucide-react";
import { useState } from "react";

import { Button } from "@/lib/components/button";
import { Card, CardContent } from "@/lib/components/card";
import { toast } from "@/lib/components/use-toast";

export function QuickStartSection({
	apiKey,
	onCopy,
}: {
	apiKey?: string;
	onCopy?: () => void;
}) {
	const [activeTab, setActiveTab] = useState<
		"curl" | "typescript" | "python" | "ai-sdk"
	>("curl");

	const keyPlaceholder = apiKey ?? "YOUR_API_KEY";

	const curlExample = `curl -X POST https://api.llmgateway.io/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${keyPlaceholder}" \\
  -d '{
  "model": "auto",
  "messages": [
    {"role": "user", "content": "Hello!"}
  ]
}'`;

	const tsExample = `import OpenAI from "openai";

const client = new OpenAI({
  apiKey: "${keyPlaceholder}",
  baseURL: "https://api.llmgateway.io/v1/"
});

const response = await client.chat.completions.create({
  model: "auto",
  messages: [{ role: "user", content: "Hello!" }],
});`;

	const pythonExample = `from openai import OpenAI

client = OpenAI(
    api_key="${keyPlaceholder}",
    base_url="https://api.llmgateway.io/v1/",
)

response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Hello!"}],
)`;

	const aiSdkExample = `import { createLLMGateway } from "@llmgateway/ai-sdk-provider";
import { generateText } from "ai";

const llmgateway = createLLMGateway({
  apiKey: "${keyPlaceholder}",
});

const { text } = await generateText({
  model: llmgateway("auto"),
  prompt: "Hello!",
});`;

	const code =
		activeTab === "curl"
			? curlExample
			: activeTab === "typescript"
				? tsExample
				: activeTab === "python"
					? pythonExample
					: aiSdkExample;

	async function copyCode() {
		try {
			await navigator.clipboard.writeText(code);
		} catch {
			toast({
				title: "Copy failed",
				description:
					"Could not copy to clipboard. Select the snippet and copy it manually.",
				variant: "destructive",
			});
			return;
		}
		onCopy?.();
		toast({
			title: "Copied to clipboard",
			description: "Code snippet copied to clipboard",
		});
	}

	return (
		<Card>
			<CardContent className="pt-6">
				<div className="flex flex-col gap-3">
					<div className="flex items-center gap-2">
						<Code className="h-5 w-5 text-muted-foreground" />
						<span className="font-medium">Quick Start</span>
					</div>
					<p className="text-sm text-muted-foreground">
						Use your API key to make requests. LLM Gateway is compatible with
						the OpenAI SDK — just change the base URL — or use our dedicated AI
						SDK provider.
					</p>
					<div className="flex flex-wrap gap-2">
						<Button
							variant={activeTab === "curl" ? "default" : "outline"}
							size="sm"
							onClick={() => setActiveTab("curl")}
							type="button"
						>
							cURL
						</Button>
						<Button
							variant={activeTab === "typescript" ? "default" : "outline"}
							size="sm"
							onClick={() => setActiveTab("typescript")}
							type="button"
						>
							TypeScript
						</Button>
						<Button
							variant={activeTab === "python" ? "default" : "outline"}
							size="sm"
							onClick={() => setActiveTab("python")}
							type="button"
						>
							Python
						</Button>
						<Button
							variant={activeTab === "ai-sdk" ? "default" : "outline"}
							size="sm"
							onClick={() => setActiveTab("ai-sdk")}
							type="button"
						>
							AI SDK
						</Button>
					</div>
					<div className="relative rounded-md border bg-muted/50">
						<Button
							variant="ghost"
							size="sm"
							onClick={() => void copyCode()}
							type="button"
							className="absolute right-2 top-2 h-7 w-7 p-0"
						>
							<Copy className="h-3.5 w-3.5" />
							<span className="sr-only">Copy code</span>
						</Button>
						<pre className="overflow-x-auto p-4 pr-12 text-xs font-mono leading-relaxed">
							{code}
						</pre>
					</div>
				</div>
			</CardContent>
		</Card>
	);
}
