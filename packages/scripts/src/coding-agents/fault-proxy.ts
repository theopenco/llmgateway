// Pass-through proxy in front of an Azure OpenAI resource that injects the
// failures coding agents must survive. Point a local gateway at it with
// LLM_AZURE_BASE_URL=http://localhost:<port> (and ALLOW_INSECURE_PROVIDER_URLS=true),
// then switch modes with POST /__fault?mode=<mode>.
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const MODES = [
	"pass",
	"429",
	"timeout",
	"content_filter",
	"404",
	"no_quota",
	"408",
	"424",
	"500",
	"stream_cut",
] as const;
type Mode = (typeof MODES)[number];

const { values } = parseArgs({
	options: {
		port: { type: "string", default: "14199" },
		upstream: { type: "string" },
		"idle-minutes": { type: "string", default: "30" },
	},
});

const upstream =
	values.upstream ??
	(process.env.LLM_AZURE_RESOURCE
		? `https://${process.env.LLM_AZURE_RESOURCE}.openai.azure.com`
		: undefined);
if (!upstream) {
	throw new Error("pass --upstream or set LLM_AZURE_RESOURCE");
}

const idleMinutes = Number(values["idle-minutes"]);
if (!(idleMinutes > 0)) {
	throw new Error("--idle-minutes must be a positive number");
}
const idleMs = idleMinutes * 60_000;

// A forgotten proxy must not keep running.
const idleTimer = setTimeout(() => {
	process.stdout.write(`no request for ${idleMinutes} minutes, stopping\n`);
	process.exit(0);
}, idleMs);

let mode: Mode = "pass";
const hits: Record<string, number> = {};

function azureError(code: string, message: string) {
	return JSON.stringify({ error: { code, message, type: code } });
}

const server = createServer((req, res) => {
	idleTimer.refresh();
	const url = new URL(req.url ?? "/", "http://proxy");
	if (url.pathname === "/__fault") {
		const next = url.searchParams.get("mode") as Mode | null;
		if (req.method === "POST" && next && MODES.includes(next)) {
			mode = next;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ mode, hits }));
		return;
	}
	hits[mode] = (hits[mode] ?? 0) + 1;
	const chunks: Buffer[] = [];
	req.on("data", (c: Buffer) => chunks.push(c));
	req.on("end", () => {
		switch (mode) {
			case "429":
				res.writeHead(429, {
					"content-type": "application/json",
					"retry-after": "1",
				});
				res.end(
					azureError(
						"429",
						"Requests to the Responses API have exceeded token rate limit of your current AIServices S0 pricing tier. Please retry after 1 second.",
					),
				);
				return;
			case "timeout":
				// Never answer; the gateway's own deadline must fire.
				return;
			case "content_filter":
				res.writeHead(400, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						error: {
							message:
								"The response was filtered due to the prompt triggering Azure OpenAI's content management policy.",
							type: null,
							param: "prompt",
							code: "content_filter",
							status: 400,
							innererror: {
								code: "ResponsibleAIPolicyViolation",
								content_filter_result: {
									violence: { filtered: true, severity: "high" },
								},
							},
						},
					}),
				);
				return;
			case "404":
				res.writeHead(404, { "content-type": "application/json" });
				res.end(
					azureError(
						"DeploymentNotFound",
						"The API deployment for this resource does not exist. If you created the deployment within the last 5 minutes, please wait a moment and try again.",
					),
				);
				return;
			case "no_quota":
				res.writeHead(400, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						error: {
							message: "Insufficient quota available for instant inference.",
						},
					}),
				);
				return;
			case "408":
				res.writeHead(408, { "content-type": "application/json" });
				res.end(azureError("408", "Reading the request body timed out"));
				return;
			case "424":
				res.writeHead(424, { "content-type": "application/json" });
				res.end(azureError("424", "Failed Dependency"));
				return;
			case "500":
				res.writeHead(500, { "content-type": "application/json" });
				res.end(azureError("InternalServerError", "Internal server error"));
				return;
			default:
				break;
		}
		const headers = new Headers();
		for (const [k, v] of Object.entries(req.headers)) {
			if (typeof v === "string" && !["host", "content-length"].includes(k)) {
				headers.set(k, v);
			}
		}
		// A caller that leaves must stop Azure too, or it keeps generating.
		const abort = new AbortController();
		res.on("close", () => abort.abort());
		void fetch(`${upstream}${url.pathname}${url.search}`, {
			method: req.method,
			headers,
			body: chunks.length ? Buffer.concat(chunks) : undefined,
			signal: abort.signal,
		})
			.then(async (up) => {
				const out: Record<string, string> = {};
				up.headers.forEach((v, k) => {
					if (!["content-encoding", "content-length"].includes(k)) {
						out[k] = v;
					}
				});
				res.writeHead(up.status, out);
				if (!up.body) {
					res.end();
					return;
				}
				let sent = 0;
				for await (const chunk of up.body) {
					res.write(chunk);
					sent += chunk.length;
					if (mode === "stream_cut" && sent > 2_000) {
						res.destroy();
						return;
					}
				}
				res.end();
			})
			.catch((err: unknown) => {
				res.destroy(err instanceof Error ? err : undefined);
			});
	});
});

// Loopback only: anyone who reaches it can switch faults and relay to Azure.
server.listen(Number(values.port), "127.0.0.1", () => {
	process.stdout.write(
		`fault proxy on 127.0.0.1:${values.port} -> ${upstream}\n`,
	);
});
