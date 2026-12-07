"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowRight, CalendarCheck, Check, Info, Loader2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { AuthLink } from "@/components/shared/auth-link";
import { Button } from "@/lib/components/button";
import {
	Form,
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@/lib/components/form";
import { Input } from "@/lib/components/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import { Textarea } from "@/lib/components/textarea";
import { useApi } from "@/lib/fetch-client";
import { usePostHog } from "@/lib/posthog";
import { cn } from "@/lib/utils";

import { ENTERPRISE_BOOKING_URL, MARKETING_STATS } from "@llmgateway/shared";
import {
	ENTERPRISE_CONTACT_NEED_DETAILS,
	ENTERPRISE_CONTACT_NEEDS,
	ENTERPRISE_CONTACT_SEATS,
	enterpriseContactFreePlanReason,
} from "@llmgateway/shared/enterprise-contact";

import { CalendlyInline } from "./calendly-inline";
import { AirsideRedirect, ContactAudiencePicker } from "./contact-audience";

import type { ContactAudience } from "./contact-audience";
import type {
	EnterpriseContactNeed,
	FreePlanReason,
} from "@llmgateway/shared/enterprise-contact";

const companySizes = [
	"1-5",
	"6-10",
	"11-25",
	"26-50",
	"51-200",
	"201-500",
	"501-1000",
	"1000+",
] as const;

const contactFormSchema = z.object({
	email: z.string().email("Invalid email address"),
	size: z.string().min(1, "Please select company size"),
	seats: z.enum(ENTERPRISE_CONTACT_SEATS, {
		error: "Please select how many seats you need",
	}),
	needs: z.array(z.enum(ENTERPRISE_CONTACT_NEEDS)).min(1, "Pick at least one"),
	message: z.string().max(5000).optional(),
	honeypot: z.string().optional(),
	timestamp: z.number().optional(),
});

type ContactFormData = z.infer<typeof contactFormSchema>;

const freePlanCopy: Record<FreePlanReason, { title: string; body: string }> = {
	seats: {
		title: "Teams of up to 3 seats don't need Enterprise",
		body: `The free plan already gives you every model, routing, fallbacks, and cost tracking. Enterprise is priced from ${MARKETING_STATS.enterpriseSmallTeamPrice} a year for small teams, so it rarely pays off at 3 seats or fewer.`,
	},
	needs: {
		title: "You don't need Enterprise for that",
		body: "The gateway API, routing, and cost tracking are free, in the cloud or self-hosted from the open-source repo. Building LLM Gateway into your own product or API needs no sales call. Need SSO, audit logs, or compliance as well? Pick them above to book a call.",
	},
};

function FreePlanNotice({
	reason,
	needs,
}: {
	reason: FreePlanReason;
	needs: EnterpriseContactNeed[];
}) {
	const posthog = usePostHog();

	useEffect(() => {
		posthog.capture("enterprise_contact_free_plan_shown", { reason });
	}, [posthog, reason]);

	const copy = freePlanCopy[reason];
	return (
		<div className="flex gap-3 rounded-xl border border-border bg-muted/40 p-4">
			<Info className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
			<div className="space-y-2 text-sm">
				<p className="font-medium">{copy.title}</p>
				<p className="text-muted-foreground">{copy.body}</p>
				{reason === "needs" && needs.includes("embed") && (
					<p className="text-muted-foreground">
						To charge your own users per request, see the{" "}
						<a
							href="https://docs.llmgateway.io/features/embeddable-payments"
							className="whitespace-nowrap font-medium text-foreground underline underline-offset-4"
						>
							Payments SDK
						</a>
						.
					</p>
				)}
				<div className="flex flex-wrap gap-2 pt-1">
					<Button asChild size="sm">
						<AuthLink
							href="/signup"
							onClick={() =>
								posthog.capture("enterprise_contact_free_plan_clicked", {
									reason,
								})
							}
						>
							Get started for free
							<ArrowRight className="ml-2 h-4 w-4" />
						</AuthLink>
					</Button>
					<Button asChild size="sm" variant="outline">
						<a href="https://docs.llmgateway.io">Read the docs</a>
					</Button>
				</div>
			</div>
		</div>
	);
}

export function ContactFormEnterprise() {
	const api = useApi();
	const posthog = usePostHog();
	const submitContact = api.useMutation("post", "/public/contact/enterprise");
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [isSuccess, setIsSuccess] = useState(false);
	const [submittedEmail, setSubmittedEmail] = useState("");
	const [formLoadTime] = useState(() => Date.now());
	const [audience, setAudience] = useState<ContactAudience>("company");
	const startedRef = useRef(false);
	const successHeadingRef = useRef<HTMLHeadingElement>(null);

	// The submit button unmounts on success; land keyboard users on the next step.
	useEffect(() => {
		if (isSuccess) {
			successHeadingRef.current?.focus();
		}
	}, [isSuccess]);

	const form = useForm<ContactFormData>({
		resolver: zodResolver(contactFormSchema),
		defaultValues: {
			email: "",
			size: "",
			needs: [],
			message: "",
			honeypot: "",
			timestamp: formLoadTime,
		},
	});

	const freePlanReason = enterpriseContactFreePlanReason({
		seats: form.watch("seats"),
		needs: form.watch("needs"),
	});

	// Update timestamp when form loads
	useEffect(() => {
		form.setValue("timestamp", formLoadTime);
	}, [form, formLoadTime]);

	const trackStart = () => {
		if (startedRef.current) {
			return;
		}
		startedRef.current = true;
		posthog.capture("enterprise_contact_started");
	};

	const onSubmit = async (data: ContactFormData) => {
		if (enterpriseContactFreePlanReason(data)) {
			return;
		}
		posthog.capture("enterprise_contact_submitted", {
			companySize: data.size,
			seats: data.seats,
			needs: data.needs,
		});
		setIsSubmitting(true);
		try {
			const result = await submitContact.mutateAsync({
				body: { ...data, message: data.message?.trim() || undefined },
			});

			if (result.success) {
				posthog.capture("enterprise_contact_success", {
					companySize: data.size,
				});
				setSubmittedEmail(data.email);
				setIsSuccess(true);
				form.reset();
			} else {
				toast.error("Failed to send message", {
					description: result.message ?? "Please try again later.",
				});
			}
		} catch (error) {
			// Spam/rate-limit responses come back as typed error bodies with a
			// message; fall back to a generic note for transport failures.
			const description =
				(error as { message?: string } | undefined)?.message ??
				"Please try again later or contact us directly.";
			toast.error("Failed to send message", { description });
		} finally {
			setIsSubmitting(false);
		}
	};

	return (
		<section className="py-20 sm:py-28" id="contact">
			<div className="container mx-auto px-4 sm:px-6 lg:px-8">
				<div className="mx-auto max-w-4xl">
					<div className="text-center mb-12">
						<h2 className="mb-4 text-3xl font-bold tracking-tight sm:text-4xl lg:text-5xl text-balance">
							Book a call with our team
						</h2>
						<p className="text-lg text-muted-foreground text-balance leading-relaxed max-w-2xl mx-auto">
							A few questions, then pick a time. You talk to the engineers who
							run the gateway, and every plan starts with the 30-Day Production
							Pilot. Inference providers listing their models start on Airside
							instead.
						</p>
					</div>

					<div className="rounded-2xl border border-border bg-card/50 backdrop-blur-sm p-8 sm:p-10 shadow-lg">
						{isSuccess ? (
							<div>
								<div className="mb-8 text-center">
									<div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-green-100 dark:bg-green-900/20 mb-6">
										<CalendarCheck className="w-8 h-8 text-green-600 dark:text-green-400" />
									</div>
									<h3
										ref={successHeadingRef}
										tabIndex={-1}
										className="text-2xl font-semibold mb-2 outline-none"
									>
										Pick a time
									</h3>
									<p className="text-muted-foreground text-balance">
										Choose a slot below. We also sent a confirmation link to{" "}
										<span className="font-medium text-foreground">
											{submittedEmail}
										</span>
										. Open it so your request reaches our team even if no slot
										fits.
									</p>
								</div>
								<CalendlyInline
									url={ENTERPRISE_BOOKING_URL}
									email={submittedEmail}
								/>
								<div className="mt-6 text-center">
									<Button
										onClick={() => setIsSuccess(false)}
										variant="outline"
										size="lg"
									>
										Use a different email
									</Button>
								</div>
							</div>
						) : (
							<div className="space-y-8">
								<ContactAudiencePicker
									value={audience}
									onChange={setAudience}
								/>
								{audience === "provider" ? (
									<AirsideRedirect />
								) : (
									<Form {...form}>
										<form
											onSubmit={form.handleSubmit(onSubmit)}
											onFocusCapture={trackStart}
											className="space-y-6"
										>
											{/* Honeypot field - hidden from users but visible to bots */}
											<FormField
												control={form.control}
												name="honeypot"
												render={({ field }) => (
													<div
														className="absolute -left-[9999px] opacity-0 pointer-events-none"
														aria-hidden="true"
													>
														<FormItem>
															<FormLabel>Leave this field empty</FormLabel>
															<FormControl>
																<Input
																	{...field}
																	tabIndex={-1}
																	autoComplete="off"
																/>
															</FormControl>
														</FormItem>
													</div>
												)}
											/>

											<FormField
												control={form.control}
												name="email"
												render={({ field }) => (
													<FormItem>
														<FormLabel>
															Work Email{" "}
															<span className="text-destructive">*</span>
														</FormLabel>
														<FormControl>
															<Input
																type="email"
																placeholder="john@company.com"
																{...field}
																className="bg-background h-11"
															/>
														</FormControl>
														<FormMessage />
													</FormItem>
												)}
											/>

											<div className="grid gap-6 sm:grid-cols-2">
												<FormField
													control={form.control}
													name="size"
													render={({ field }) => (
														<FormItem>
															<FormLabel>
																Company Size{" "}
																<span className="text-destructive">*</span>
															</FormLabel>
															<Select
																onValueChange={field.onChange}
																value={field.value}
															>
																<FormControl>
																	<SelectTrigger className="w-full bg-background h-11">
																		<SelectValue placeholder="Select size" />
																	</SelectTrigger>
																</FormControl>
																<SelectContent>
																	{companySizes.map((size) => (
																		<SelectItem key={size} value={size}>
																			{size} employees
																		</SelectItem>
																	))}
																</SelectContent>
															</Select>
															<FormMessage />
														</FormItem>
													)}
												/>

												<FormField
													control={form.control}
													name="seats"
													render={({ field }) => (
														<FormItem>
															<FormLabel>
																Seats Needed{" "}
																<span className="text-destructive">*</span>
															</FormLabel>
															<Select
																onValueChange={field.onChange}
																value={field.value ?? ""}
															>
																<FormControl>
																	<SelectTrigger className="w-full bg-background h-11">
																		<SelectValue placeholder="Select seats" />
																	</SelectTrigger>
																</FormControl>
																<SelectContent>
																	{ENTERPRISE_CONTACT_SEATS.map((seats) => (
																		<SelectItem key={seats} value={seats}>
																			{seats} seats
																		</SelectItem>
																	))}
																</SelectContent>
															</Select>
															<FormDescription>
																People on your team who sign in to LLM Gateway,
																not your end users.
															</FormDescription>
															<FormMessage />
														</FormItem>
													)}
												/>
											</div>

											<FormField
												control={form.control}
												name="needs"
												render={({ field }) => (
													<FormItem>
														<FormLabel>
															What are you looking for?{" "}
															<span className="text-destructive">*</span>
														</FormLabel>
														<FormControl>
															<div
																role="group"
																className="grid gap-2 sm:grid-cols-2"
															>
																{ENTERPRISE_CONTACT_NEEDS.map((need) => {
																	const selected = field.value.includes(need);
																	return (
																		<button
																			key={need}
																			type="button"
																			aria-pressed={selected}
																			onClick={() =>
																				field.onChange(
																					selected
																						? field.value.filter(
																								(value) => value !== need,
																							)
																						: [...field.value, need],
																				)
																			}
																			className={cn(
																				"flex min-h-11 items-center gap-2.5 rounded-lg border px-3 py-2 text-left text-sm transition-colors",
																				selected
																					? "border-primary bg-primary/5"
																					: "border-border bg-background hover:border-foreground/30",
																			)}
																		>
																			<span
																				className={cn(
																					"flex h-4 w-4 shrink-0 items-center justify-center rounded border",
																					selected
																						? "border-primary bg-primary text-primary-foreground"
																						: "border-muted-foreground/40",
																				)}
																			>
																				{selected && (
																					<Check className="h-3 w-3" />
																				)}
																			</span>
																			{
																				ENTERPRISE_CONTACT_NEED_DETAILS[need]
																					.label
																			}
																		</button>
																	);
																})}
															</div>
														</FormControl>
														<FormMessage />
													</FormItem>
												)}
											/>

											{freePlanReason && (
												<FreePlanNotice
													reason={freePlanReason}
													needs={form.watch("needs")}
												/>
											)}

											{!freePlanReason &&
												form.watch("needs").includes("resell") && (
													<div className="flex gap-3 rounded-xl border border-border bg-muted/40 p-4">
														<Info className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
														<div className="space-y-1 text-sm">
															<p className="font-medium">
																Reselling needs our written permission
															</p>
															<p className="text-muted-foreground">
																Our{" "}
																<Link
																	href="/legal/terms"
																	className="whitespace-nowrap font-medium text-foreground underline underline-offset-4"
																>
																	terms of use
																</Link>{" "}
																don't allow reselling, sublicensing, or
																redistributing LLM Gateway without our prior
																written permission. Book a call and we'll go
																through your setup.
															</p>
														</div>
													</div>
												)}

											<FormField
												control={form.control}
												name="message"
												render={({ field }) => (
													<FormItem>
														<FormLabel>
															Anything we should know?{" "}
															<span className="text-muted-foreground font-normal">
																(optional)
															</span>
														</FormLabel>
														<FormControl>
															<Textarea
																placeholder="Use case, providers, compliance needs, self-hosted or cloud..."
																{...field}
																className="min-h-24 bg-background resize-none"
															/>
														</FormControl>
														<FormMessage />
													</FormItem>
												)}
											/>

											<div className="flex flex-col sm:flex-row items-start sm:items-center gap-4 sm:justify-between pt-2">
												<p className="text-sm text-muted-foreground">
													Pick a time on the next screen. NDA and DPA on
													request.
												</p>
												<Button
													type="submit"
													size="lg"
													disabled={isSubmitting || freePlanReason !== null}
													className="w-full sm:w-auto min-w-[180px]"
												>
													{isSubmitting ? (
														<>
															<Loader2 className="mr-2 h-4 w-4 animate-spin" />
															Sending...
														</>
													) : (
														<>
															Book a call
															<ArrowRight className="ml-2 h-4 w-4" />
														</>
													)}
												</Button>
											</div>
										</form>
									</Form>
								)}
							</div>
						)}
					</div>
				</div>
			</div>
		</section>
	);
}
