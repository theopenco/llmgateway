"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowLeft, ArrowRight, Building2, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { useSessionStatus, useUser } from "@/hooks/useUser";
import { useAuth } from "@/lib/auth-client";
import { getAuthErrorMessage } from "@/lib/auth-errors";
import { getAuthRedirect, isCliAuthRedirect } from "@/lib/auth-redirect";
import { Button } from "@/lib/components/button";
import {
	Form,
	FormControl,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@/lib/components/form";
import { Input } from "@/lib/components/input";
import { toast } from "@/lib/components/use-toast";
import { useAppConfig } from "@/lib/config";
import { usePostHog } from "@/lib/posthog";

import type { Route } from "next";

const formSchema = z.object({
	email: z.string().email({
		message: "Please enter a valid email address",
	}),
});

export default function Sso() {
	const router = useRouter();
	const posthog = usePostHog();
	const [isLoading, setIsLoading] = useState(false);
	const { signIn } = useAuth();
	const { ssoEnabled } = useAppConfig();

	const searchParams = useSearchParams();
	const redirectTarget = getAuthRedirect(searchParams.get("redirect"));
	const reauthenticate = searchParams.get("reauthenticate") === "true";
	const loginQuery = new URLSearchParams({ redirect: redirectTarget });
	if (reauthenticate) {
		loginQuery.set("reauthenticate", "true");
	}
	const loginPath = `/login?${loginQuery.toString()}` as Route;

	const defaultEmail = searchParams.get("email") ?? "";

	// Gated like login/signup so anonymous visitors don't hit /user/me's 401.
	const { isAuthenticated } = useSessionStatus();

	useUser({
		redirectTo: reauthenticate ? undefined : redirectTarget,
		redirectWhen: "authenticated",
		checkOnboarding: !isCliAuthRedirect(redirectTarget),
		enabled: isAuthenticated,
	});

	useEffect(() => {
		if (!ssoEnabled) {
			router.replace(loginPath);
		}
	}, [ssoEnabled, router, loginPath]);

	useEffect(() => {
		posthog.capture("page_viewed_sso");
	}, [posthog]);

	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		const error = params.get("error");
		if (error) {
			toast({
				title: getAuthErrorMessage(error),
				variant: "destructive",
			});
			params.delete("error");
			const query = params.toString();
			router.replace(window.location.pathname + (query ? `?${query}` : ""));
		}
	}, [router]);

	const form = useForm<z.infer<typeof formSchema>>({
		resolver: zodResolver(formSchema),
		defaultValues: {
			email: defaultEmail,
		},
	});

	async function onSubmit(values: z.infer<typeof formSchema>) {
		setIsLoading(true);
		try {
			const errorUrl = new URL("/sso", location.origin);
			errorUrl.searchParams.set("redirect", redirectTarget);
			errorUrl.searchParams.set("email", values.email);
			if (reauthenticate) {
				errorUrl.searchParams.set("reauthenticate", "true");
			}
			const res = await signIn.sso({
				email: values.email,
				callbackURL: location.protocol + "//" + location.host + redirectTarget,
				errorCallbackURL: errorUrl.toString(),
			});
			if (res?.error) {
				toast({
					title:
						res.error.message ??
						"No SSO connection found for this email domain",
					variant: "destructive",
				});
			}
		} finally {
			setIsLoading(false);
		}
	}

	return (
		<div className="animate-in fade-in-0 slide-in-from-bottom-3 mx-auto w-full max-w-[400px] duration-[400ms] ease-out">
			{/* Mobile brand header */}
			<div className="mb-6 lg:hidden">
				<p className="text-sm font-medium uppercase tracking-widest text-primary">
					LLM Gateway
				</p>
			</div>

			<div className="flex flex-col space-y-2">
				<h1 className="font-display text-2xl font-bold tracking-tight sm:text-3xl">
					Sign in with SSO
				</h1>
				<p className="text-sm text-muted-foreground">
					Enter your work email and we&apos;ll redirect you to your
					organization&apos;s identity provider.
				</p>
			</div>

			<div className="mt-8 space-y-4">
				<Form {...form}>
					<form
						method="post"
						onSubmit={form.handleSubmit(onSubmit)}
						className="space-y-4"
					>
						<FormField
							control={form.control}
							name="email"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Email</FormLabel>
									<FormControl>
										<Input
											placeholder="name@example.com"
											type="email"
											autoComplete="username"
											autoFocus
											{...field}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<Button type="submit" className="w-full" disabled={isLoading}>
							{isLoading ? (
								<>
									<Loader2 className="mr-2 h-4 w-4 animate-spin" />
									Redirecting...
								</>
							) : (
								<>
									<Building2 className="mr-2 h-4 w-4" />
									Continue with SSO
									<ArrowRight className="ml-2 h-4 w-4" />
								</>
							)}
						</Button>
					</form>
				</Form>

				<Button asChild variant="ghost" className="w-full">
					<Link href={loginPath}>
						<ArrowLeft className="mr-2 h-4 w-4" />
						Back to login
					</Link>
				</Button>
			</div>
		</div>
	);
}
