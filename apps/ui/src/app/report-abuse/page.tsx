import Link from "next/link";

import Footer from "@/components/landing/footer";
import { Navbar } from "@/components/landing/navbar";
import { ReportAbuseForm } from "@/components/report-abuse/report-abuse-form";
import { pageTitle } from "@/lib/page-title";

import type { Metadata } from "next";

export const metadata: Metadata = {
	title: pageTitle("Report Abuse"),
	description:
		"Report child safety concerns, illegal content, fraud, or cyber abuse involving LLM Gateway to our trust & safety team.",
	alternates: { canonical: "/report-abuse" },
	openGraph: {
		title: "Report abuse | LLM Gateway",
		description:
			"Report child safety concerns, illegal content, fraud, or cyber abuse involving LLM Gateway.",
		url: "https://llmgateway.io/report-abuse",
		type: "website",
	},
};

const linkClass = "font-medium text-foreground underline underline-offset-4";

export default function ReportAbusePage() {
	return (
		<div className="min-h-screen bg-white text-black dark:bg-black dark:text-white">
			<Navbar />
			<main>
				<section className="mx-auto max-w-3xl px-6 pt-24 pb-8 text-center md:pt-36">
					<h1 className="text-4xl font-bold tracking-tight text-balance md:text-5xl">
						Report abuse
					</h1>
					<p className="mx-auto mt-6 max-w-2xl text-base text-muted-foreground md:text-lg">
						Seen LLM Gateway used to harm children, create illegal content,
						defraud people, or attack systems? Tell us. Our trust &amp; safety
						team reviews every report, child safety reports first, and acts
						under our{" "}
						<Link
							href="/legal/terms"
							className={`${linkClass} whitespace-nowrap`}
						>
							Terms of Use
						</Link>
						.
					</p>
				</section>

				<section className="mx-auto max-w-3xl px-4 pb-16 md:px-6">
					<div
						role="note"
						className="mb-8 rounded-xl border border-border bg-muted/40 p-4 text-sm text-muted-foreground"
					>
						If a child is in immediate danger, contact local law enforcement
						first. In the US you can also report child sexual exploitation to
						the{" "}
						<a
							href="https://report.cybertip.org/"
							className={linkClass}
							rel="noopener noreferrer"
							target="_blank"
						>
							NCMEC CyberTipline
						</a>
						.
					</div>
					<div className="rounded-2xl border border-border bg-card p-6 shadow-sm sm:p-10">
						<ReportAbuseForm />
					</div>
					<p className="mt-6 text-center text-sm text-muted-foreground">
						We handle reports as described in our{" "}
						<Link
							href="/legal/privacy"
							className={`${linkClass} whitespace-nowrap`}
						>
							Privacy Policy
						</Link>
						.
					</p>
				</section>
			</main>
			<Footer />
		</div>
	);
}
