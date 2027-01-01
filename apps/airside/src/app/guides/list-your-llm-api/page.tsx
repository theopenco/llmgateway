import Link from "next/link";

import { ResourcePage } from "@/components/ResourcePage";
import { resourceMetadata } from "@/lib/resources";

const path = "/guides/list-your-llm-api";
export const metadata = resourceMetadata(path);

export default function ListingGuide() {
	return (
		<ResourcePage path={path}>
			<section>
				<h2>What is an LLM API listing?</h2>
				<p>
					A listing makes a provider’s deployment available through LLM Gateway.
					Airside is the provider console used to verify ownership, register
					models, submit prices and inspect aggregate traffic. A verified domain
					establishes ownership; the provider claim, model checks and initial
					pricing still need clearance before a deployment enters service.
				</p>
			</section>
			<section>
				<h2>1. Prepare your provider identity</h2>
				<p>
					Use a company email and verify it. Have your API base URL and public
					website ready. The domain checks connect those addresses to the
					provider you want to claim. If your email and API domains differ, add
					the API domain in onboarding and verify it over DNS. Existing
					catalogue providers can be claimed; a new provider can register a
					custom carrier.
				</p>
				<p className="mt-3">
					Onboarding shows the applicable listing fee or invite-code option
					before submission. Read the provider&nbsp;
					<Link href="/legal/terms">terms</Link> before registering.
				</p>
			</section>
			<section>
				<h2>2. Complete your public profile</h2>
				<p>
					Under Brand &amp; profile, add your logo, legal entity, headquarters
					and data policy. Developers read them on your provider page, and
					companies with a compliance policy only route to providers that meet
					it.
				</p>
				<p className="mt-3">
					To state SOC 2 or ISO 27001, have the auditor&apos;s document ready as
					a PDF: the Type I or Type II report, or the certificate. Airside saves
					the certification only with it attached, and only your crew and LLM
					Gateway can open the file. Without it, leave the field on Not stated
					and set it later. If you claim an existing catalogue provider, the
					status we already reviewed stays without a document.
				</p>
			</section>
			<section>
				<h2>3. Match the canonical model ID</h2>
				<p>
					The canonical model ID identifies the model across providers. The
					upstream model ID is the identifier your own API accepts. If the model
					already exists in the catalogue, use its exact canonical ID so users
					can compare deployments. Airside reuses its display name, description
					and family. A new model needs its own identity metadata.
				</p>
				<p className="mt-3">
					Check the live&nbsp;
					<a href="https://llmgateway.io/models">model catalogue</a> before
					adding a model. Providers with existing mappings should use the
					catalogue import action in Fleet.
				</p>
			</section>
			<section>
				<h2>4. Declare and verify the deployment</h2>
				<p>
					Keep Carrier default selected unless this deployment needs a different
					upstream API format. Enter the context window, output limit,
					capabilities and proposed prices before running preflight. Choose rate
					limits that your infrastructure can sustain, including whether a limit
					covers all organizations or applies separately to each one.
				</p>
				<p className="mt-3">
					Preflight uses your carrier's saved provider key, managed by you or
					LLM Gateway. It checks each declared capability, fills most of the
					declared context window and requests the full output limit. Optional
					checks show warnings instead of failing and may become required later.
					Preflight, benchmarks, load tests and enabled scheduled checks consume
					real usage on the same provider-key account. We record those requests
					as gateway inference and bill our operator project, so usage is
					included on both sides for accounting, billing and reconciliation.
					Resolve failed checks before submitting. Changing the verified
					mapping, adding capabilities or raising limits requires a new
					verification; narrowing them does not.
				</p>
				<p className="mt-3">
					A newly registered carrier supplies one provider key with its first
					preflight. Stored encrypted, the same key serves live traffic once the
					model is approved. Replacements under Settings are smoke-tested and
					reviewed by our team. Previously saved test keys are no longer used;
					you do not need to remove them or resubmit your provider key.
				</p>
				<p className="mt-3">
					Every preflight stays on the record. The Verify dialog lists past runs
					for the listing — yours and the ones we run from our side — so you can
					select an older run and see what failed before it was fixed.
				</p>
			</section>
			<section>
				<h2>5. Review and file prices</h2>
				<p>
					Enter input, output and cached-input prices per million tokens; a
					per-request charge uses a flat amount. For an existing canonical
					model, “Use catalog price” copies a selected provider’s available flat
					tariff into the form. It cannot copy tiered prices. Check the rates
					before you file.
				</p>
				<p className="mt-3">
					Estimate the effect of your rates with the&nbsp;
					<Link href="/tools/token-cost-calculator">token cost calculator</Link>
					. We review launch prices. For each provider, we decide whether to
					review later changes or approve them automatically.
				</p>
			</section>
			<section>
				<h2>6. Review demand and your routed traffic</h2>
				<p>
					The public&nbsp;
					<a href="https://llmgateway.io/rankings">model rankings</a> show usage
					on LLM Gateway. Use them to explore demand, then compare with the
					aggregate requests, errors and tokens in your Airside Traffic page.
					Rankings describe gateway usage, not the entire inference market, and
					do not guarantee future traffic to a provider.
				</p>
			</section>
			<section>
				<h2>7. Keep the listing current</h2>
				<p>
					Once your provider is approved, you can run the listing from your own
					systems. The&nbsp;
					<a href="https://docs.llmgateway.io/features/airside-api">
						Airside API
					</a>{" "}
					files prices, changes models and reads traffic, incidents and payouts.
					The&nbsp;
					<a href="https://docs.llmgateway.io/features/airside-mcp">
						Airside MCP server
					</a>{" "}
					lets an agent prepare a price update with the same keys. Both routes
					require review unless we enable automatic approval for the provider
					and extend it to API filings.
				</p>
			</section>
			<section>
				<h2>Can a provider see prompts or customer identities?</h2>
				<p>
					Airside’s traffic reports contain aggregate activity for the
					provider’s routes. They do not expose other organizations’ identities
					or request and response payloads. See the&nbsp;
					<a href="https://docs.llmgateway.io/features/airside">
						Airside documentation
					</a>{" "}
					for the operating workflow.
				</p>
			</section>
		</ResourcePage>
	);
}
