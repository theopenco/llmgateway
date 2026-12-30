interface PartnerRequestCardProps {
	name: string;
	providerId: string;
	modelId: string;
	prompt: string;
	/** Adds the header that keeps every other provider out of the request. */
	exclusive?: boolean;
}

export function PartnerRequestCard({
	name,
	providerId,
	modelId,
	prompt,
	exclusive = false,
}: PartnerRequestCardProps) {
	return (
		<div className="flex min-w-0 flex-col justify-center">
			<div className="overflow-hidden rounded-2xl border border-white/10 bg-black/60">
				<div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-2.5 font-mono text-xs text-white/50">
					<span className="truncate">POST /v1/chat/completions</span>
					<span className="inline-flex shrink-0 items-center gap-1.5 text-(--partner-accent)">
						<span className="size-1.5 rounded-full bg-(--partner-accent)" />
						{providerId}
					</span>
				</div>
				<pre className="overflow-x-auto p-4 font-mono text-xs leading-relaxed text-white/80 md:text-[13px]">
					<code>{`curl https://api.llmgateway.io/v1/chat/completions \\
  -H "Authorization: Bearer $LLM_GATEWAY_API_KEY" \\
  -H "Content-Type: application/json" \\${exclusive ? '\n  -H "X-No-Fallback: true" \\' : ""}
  -d '{
    "model": "${providerId}/${modelId}",
    "messages": [
      { "role": "user", "content": "${prompt}" }
    ]
  }'`}</code>
				</pre>
			</div>
			<p className="mt-3 text-xs text-white/50">
				{exclusive ? null : "Same endpoint, same key. Add "}
				<code className="font-mono text-white/70">
					X-No-Fallback: true
				</code>{" "}
				{exclusive
					? `sends the request to ${name} or fails it. Not available on DevPass.`
					: `to require ${name} for the request.`}
			</p>
		</div>
	);
}
