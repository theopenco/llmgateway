"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { CheckCircle2, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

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

import {
	ABUSE_REPORT_API_KEY_PREFIX_MAX,
	ABUSE_REPORT_CATEGORIES,
	ABUSE_REPORT_CATEGORY_LABELS,
	ABUSE_REPORT_DESCRIPTION_MAX,
	ABUSE_REPORT_REQUEST_ID_MAX,
	ABUSE_REPORT_URL_MAX,
} from "@llmgateway/shared/abuse-report";

const reportSchema = z.object({
	category: z.enum(ABUSE_REPORT_CATEGORIES, {
		error: "Please choose a category",
	}),
	description: z
		.string()
		.trim()
		.min(10, "Please describe the abuse in at least 10 characters")
		.max(ABUSE_REPORT_DESCRIPTION_MAX),
	requestId: z.string().trim().max(ABUSE_REPORT_REQUEST_ID_MAX),
	apiKeyPrefix: z
		.string()
		.trim()
		.max(
			ABUSE_REPORT_API_KEY_PREFIX_MAX,
			`Only the first ${ABUSE_REPORT_API_KEY_PREFIX_MAX} characters, never a full key`,
		),
	url: z.string().trim().max(ABUSE_REPORT_URL_MAX),
	reporterEmail: z.union([
		z.literal(""),
		z.string().trim().email("Invalid email address"),
	]),
	honeypot: z.string().optional(),
	timestamp: z.number().optional(),
});

type ReportFormData = z.infer<typeof reportSchema>;

const optional = (
	<span className="font-normal text-muted-foreground">(optional)</span>
);

export function ReportAbuseForm() {
	const api = useApi();
	const submit = api.useMutation("post", "/public/abuse-reports");
	const [formLoadTime] = useState(() => Date.now());
	const [reference, setReference] = useState<string | null>(null);
	const successHeadingRef = useRef<HTMLHeadingElement>(null);

	// The submit button unmounts on success; land keyboard users on the result.
	useEffect(() => {
		if (reference) {
			successHeadingRef.current?.focus();
		}
	}, [reference]);

	const form = useForm<ReportFormData>({
		resolver: zodResolver(reportSchema),
		defaultValues: {
			description: "",
			requestId: "",
			apiKeyPrefix: "",
			url: "",
			reporterEmail: "",
			honeypot: "",
			timestamp: formLoadTime,
		},
	});

	const onSubmit = async (data: ReportFormData) => {
		try {
			const result = await submit.mutateAsync({ body: data });
			setReference(result.reference ?? "");
			form.reset();
		} catch (error) {
			const description =
				(error as { message?: string } | undefined)?.message ??
				"Please try again later or email contact@llmgateway.io.";
			toast.error("Failed to send report", { description });
		}
	};

	if (reference !== null) {
		return (
			<div className="text-center" role="status">
				<CheckCircle2
					className="mx-auto mb-4 h-12 w-12 text-green-600 dark:text-green-400"
					aria-hidden="true"
				/>
				<h2
					ref={successHeadingRef}
					tabIndex={-1}
					className="mb-2 text-2xl font-semibold outline-none"
				>
					Report received
				</h2>
				<p className="text-muted-foreground text-balance">
					Thank you. Our trust &amp; safety team reviews every report.
					{reference ? (
						<>
							{" "}
							Your reference is{" "}
							<span className="font-mono text-foreground">{reference}</span>.
						</>
					) : null}
				</p>
				<Button
					type="button"
					variant="outline"
					className="mt-6"
					onClick={() => setReference(null)}
				>
					Submit another report
				</Button>
			</div>
		);
	}

	return (
		<Form {...form}>
			<form
				method="post"
				onSubmit={form.handleSubmit(onSubmit)}
				className="space-y-6"
				noValidate
			>
				{/* Honeypot field - hidden from users but visible to bots */}
				<FormField
					control={form.control}
					name="honeypot"
					render={({ field }) => (
						<div
							className="pointer-events-none absolute -left-[9999px] opacity-0"
							aria-hidden="true"
						>
							<FormItem>
								<FormLabel>Leave this field empty</FormLabel>
								<FormControl>
									<Input {...field} tabIndex={-1} autoComplete="off" />
								</FormControl>
							</FormItem>
						</div>
					)}
				/>

				<FormField
					control={form.control}
					name="category"
					render={({ field }) => (
						<FormItem>
							<FormLabel>
								Category <span className="text-destructive">*</span>
							</FormLabel>
							<Select onValueChange={field.onChange} value={field.value ?? ""}>
								<FormControl>
									<SelectTrigger
										ref={field.ref}
										aria-required="true"
										className="h-11 w-full bg-background"
									>
										<SelectValue placeholder="Select a category" />
									</SelectTrigger>
								</FormControl>
								<SelectContent>
									{ABUSE_REPORT_CATEGORIES.map((category) => (
										<SelectItem key={category} value={category}>
											{ABUSE_REPORT_CATEGORY_LABELS[category]}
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
					name="description"
					render={({ field }) => (
						<FormItem>
							<FormLabel>
								What happened? <span className="text-destructive">*</span>
							</FormLabel>
							<FormControl>
								<Textarea
									{...field}
									aria-required="true"
									maxLength={ABUSE_REPORT_DESCRIPTION_MAX}
									className="min-h-32 resize-y bg-background"
								/>
							</FormControl>
							<FormDescription>
								Describe the abuse and where you saw it. Never attach or paste
								child sexual abuse material; describe it and tell us where it
								is.
							</FormDescription>
							<FormMessage />
						</FormItem>
					)}
				/>

				<div className="grid gap-6 sm:grid-cols-2">
					<FormField
						control={form.control}
						name="requestId"
						render={({ field }) => (
							<FormItem>
								<FormLabel>Request ID {optional}</FormLabel>
								<FormControl>
									<Input
										{...field}
										autoComplete="off"
										maxLength={ABUSE_REPORT_REQUEST_ID_MAX}
										className="h-11 bg-background font-mono"
									/>
								</FormControl>
								<FormDescription>
									From the <code>x-request-id</code> response header.
								</FormDescription>
								<FormMessage />
							</FormItem>
						)}
					/>

					<FormField
						control={form.control}
						name="apiKeyPrefix"
						render={({ field }) => (
							<FormItem>
								<FormLabel>API key prefix {optional}</FormLabel>
								<FormControl>
									<Input
										{...field}
										autoComplete="off"
										placeholder="llmgtwy_ab12"
										maxLength={ABUSE_REPORT_API_KEY_PREFIX_MAX}
										className="h-11 bg-background font-mono"
									/>
								</FormControl>
								<FormDescription>
									The first few characters only, never a full key.
								</FormDescription>
								<FormMessage />
							</FormItem>
						)}
					/>
				</div>

				<FormField
					control={form.control}
					name="url"
					render={({ field }) => (
						<FormItem>
							<FormLabel>URL {optional}</FormLabel>
							<FormControl>
								<Input
									{...field}
									type="url"
									inputMode="url"
									autoComplete="off"
									placeholder="https://"
									maxLength={ABUSE_REPORT_URL_MAX}
									className="h-11 bg-background"
								/>
							</FormControl>
							<FormDescription>
								The app or page where the abuse appears.
							</FormDescription>
							<FormMessage />
						</FormItem>
					)}
				/>

				<FormField
					control={form.control}
					name="reporterEmail"
					render={({ field }) => (
						<FormItem>
							<FormLabel>Your email {optional}</FormLabel>
							<FormControl>
								<Input
									{...field}
									type="email"
									autoComplete="email"
									className="h-11 bg-background"
								/>
							</FormControl>
							<FormDescription>
								Only if you want us to be able to follow up. You can report
								anonymously.
							</FormDescription>
							<FormMessage />
						</FormItem>
					)}
				/>

				<Button
					type="submit"
					size="lg"
					disabled={submit.isPending}
					className="w-full sm:w-auto sm:min-w-[180px]"
				>
					{submit.isPending ? (
						<>
							<Loader2
								className="mr-2 h-4 w-4 motion-safe:animate-spin"
								aria-hidden="true"
							/>
							Sending...
						</>
					) : (
						"Send report"
					)}
				</Button>
			</form>
		</Form>
	);
}
