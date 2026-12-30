"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	Activity,
	AlertTriangle,
	Banknote,
	BarChart3,
	Building2,
	Cpu,
	Droplet,
	Eye,
	Flag,
	FlaskConical,
	Gauge,
	GitMerge,
	Handshake,
	KeyRound,
	LayoutDashboard,
	LogOut,
	Mail,
	Menu,
	MessageCircle,
	MessageSquare,
	Percent,
	PlaneLanding,
	PlaneTakeoff,
	Route,
	Server,
	Settings,
	ShieldAlert,
	ShieldCheck,
	Sparkles,
	Wallet,
	Zap,
	Stamp,
	TrendingUp,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";

import { FailingCredentialsWarning } from "@/components/failing-credentials-warning";
import { ThemeToggle } from "@/components/landing/theme-toggle";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarInset,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarProvider,
	SidebarTrigger,
	useSidebar,
} from "@/components/ui/sidebar";
import { WhiteLabelSeatWarning } from "@/components/white-label-seat-warning";
import { useUser } from "@/hooks/useUser";
import { isStaffHiddenPage, canReadFinancials } from "@/lib/admin-role";
import { useAdminRole } from "@/lib/admin-role-context";
import { useAuth } from "@/lib/auth-client";

import {
	formatPlanTermLabel,
	getEnterpriseLicenseTerm,
} from "@llmgateway/shared";

import { Logo } from "./ui/logo";

import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

interface NavItem {
	href: string;
	label: string;
	icon: LucideIcon;
	/**
	 * "prefix" highlights the entry on its detail routes too; "exact" keeps the
	 * highlight on the index page only.
	 */
	match: "exact" | "prefix";
}

const navItems: NavItem[] = [
	{ href: "/", label: "Dashboard", icon: LayoutDashboard, match: "exact" },
	{
		href: "/organizations",
		label: "Organizations",
		icon: Building2,
		match: "prefix",
	},
	{ href: "/growth", label: "Growth", icon: TrendingUp, match: "prefix" },
	{ href: "/crm", label: "Enterprise CRM", icon: Handshake, match: "prefix" },
	{ href: "/devpass", label: "DevPass", icon: Sparkles, match: "prefix" },
	{
		href: "/chat-plans",
		label: "Lounge Plans",
		icon: MessageSquare,
		match: "prefix",
	},
	{ href: "/sdk", label: "LLM SDK", icon: Wallet, match: "prefix" },
	{
		href: "/global-stats",
		label: "Global Stats",
		icon: BarChart3,
		match: "prefix",
	},
	{
		href: "/load",
		label: "Gateway Load",
		icon: Zap,
		match: "prefix",
	},
	{
		href: "/blood-gateway",
		label: "Blood gateway",
		icon: Droplet,
		match: "prefix",
	},
	{ href: "/discounts", label: "Discounts", icon: Percent, match: "exact" },
	{
		href: "/rate-limits",
		label: "Global Rate Limits",
		icon: Gauge,
		match: "exact",
	},
	{ href: "/providers", label: "Providers", icon: Server, match: "exact" },
	{
		href: "/provider-credentials",
		label: "Provider Credentials",
		icon: KeyRound,
		match: "prefix",
	},
	{ href: "/models", label: "Models", icon: Cpu, match: "exact" },
	{
		href: "/model-provider-mappings",
		label: "Model Mappings",
		icon: GitMerge,
		match: "exact",
	},
	{
		href: "/routing-analytics",
		label: "Routing Analytics",
		icon: Route,
		match: "prefix",
	},
	{
		href: "/unstable-mappings",
		label: "Unstable Mappings",
		icon: Activity,
		match: "prefix",
	},
	{
		href: "/benchmarks",
		label: "Benchmarks",
		icon: FlaskConical,
		match: "prefix",
	},
	{
		href: "/contact-submissions",
		label: "Contact Submissions",
		icon: Mail,
		match: "prefix",
	},
	{
		href: "/provider-listing-requests",
		label: "Provider Requests",
		icon: Building2,
		match: "prefix",
	},
	{
		href: "/airside-filings",
		label: "Airside Filings",
		icon: PlaneTakeoff,
		match: "prefix",
	},
	{
		href: "/airside-carriers",
		label: "Airside Carriers",
		icon: PlaneLanding,
		match: "prefix",
	},
	{
		href: "/airside-payouts",
		label: "Airside Payouts",
		icon: Banknote,
		match: "prefix",
	},
	{
		href: "/airside-certification",
		label: "Airworthy Certification",
		icon: Stamp,
		match: "prefix",
	},
	{
		href: "/chat-support-logs",
		label: "Chat Support Logs",
		icon: MessageCircle,
		match: "prefix",
	},
	{
		href: "/payment-failures",
		label: "Payment Failures",
		icon: AlertTriangle,
		match: "prefix",
	},
	{
		href: "/flagged-accounts",
		label: "Flagged Accounts",
		icon: ShieldAlert,
		match: "prefix",
	},
	{
		href: "/sign-in-flags",
		label: "Sign-in Flags",
		icon: ShieldAlert,
		match: "prefix",
	},
	{
		href: "/limit-hits",
		label: "Limit Hits",
		icon: ShieldAlert,
		match: "prefix",
	},
	{
		href: "/content-filter",
		label: "Content Filter",
		icon: ShieldCheck,
		match: "exact",
	},
	{
		href: "/abuse-reports",
		label: "Abuse Reports",
		icon: Flag,
		match: "prefix",
	},
	{ href: "/settings", label: "Settings", icon: Settings, match: "exact" },
];

function isActive(item: NavItem, pathname: string): boolean {
	if (item.href === "/") {
		return pathname === "/" || pathname === "";
	}
	return item.match === "exact"
		? pathname === item.href
		: pathname.startsWith(item.href);
}

function formatDate(date: Date): string {
	return date.toLocaleDateString("en-US", {
		timeZone: "UTC",
		month: "long",
		day: "numeric",
		year: "numeric",
	});
}

interface AdminShellProps {
	children: ReactNode;
	/**
	 * Server-rendered session-cookie presence. Used only as the fallback while
	 * `/user/me` is still in flight, so the navigation does not flash in or out
	 * on every full page load.
	 */
	signedIn: boolean;
	defaultSidebarOpen: boolean;
}

function SidebarNavLink({
	href,
	children,
}: {
	href: string;
	children: ReactNode;
}) {
	const { setOpenMobile } = useSidebar();

	return (
		<Link
			href={href}
			prefetch={true}
			className="block"
			onClick={() => setOpenMobile(false)}
		>
			{children}
		</Link>
	);
}

function MobileHeader() {
	const { toggleSidebar } = useSidebar();

	return (
		<header className="sticky top-0 z-40 flex h-14 items-center gap-4 border-b border-border/60 bg-background px-4 lg:hidden">
			<Button
				variant="ghost"
				size="icon"
				className="h-9 w-9"
				onClick={toggleSidebar}
			>
				<Menu className="h-5 w-5" />
				<span className="sr-only">Toggle menu</span>
			</Button>
			<div className="flex items-center gap-2">
				<div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary/10 text-primary">
					<Logo className="h-4 w-4" />
				</div>
				<div className="flex flex-col">
					<span className="text-sm font-semibold leading-tight">
						LLM Gateway
					</span>
					<span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
						Admin
					</span>
				</div>
			</div>
			<ThemeToggle className="ml-auto" />
		</header>
	);
}

export function AdminShell({
	children,
	signedIn,
	defaultSidebarOpen,
}: AdminShellProps) {
	const pathname = usePathname();
	const router = useRouter();
	const { signOut } = useAuth();
	const queryClient = useQueryClient();
	const { user, isLoading, error, sessionRejected, data } = useUser();
	const adminRole = useAdminRole();
	const visibleNavItems = canReadFinancials(adminRole)
		? navItems
		: navItems.filter((item) => !isStaffHiddenPage(item.href));

	// Visitors without an admin session never see the navigation: the section
	// list would suggest there is something reachable behind it, and a sign out
	// button makes no sense when nobody is signed in.
	//
	// The cookie fallback covers the first load only. A stale cookie makes
	// `/user/me` 401; hiding the navigation then moves the page to a different
	// tree, which remounts it, and its fresh `useUser` refetches. The refetch
	// clears `error` while in flight, so without `sessionRejected` the
	// navigation would flash back, remount the page again, and loop forever.
	const showNav = user
		? !!user.adminRole
		: isLoading && !error && !sessionRejected && signedIn;
	const license = data?.enterpriseLicense;
	const licenseTerm = getEnterpriseLicenseTerm(license?.expiresAt);
	const whiteLabelExpiryTerm =
		license?.kind === "white_label" &&
		license.status === "active" &&
		licenseTerm !== null &&
		(licenseTerm.status === "expiring" || licenseTerm.status === "critical")
			? licenseTerm
			: null;

	if (!showNav) {
		return (
			<div className="relative min-h-svh w-full">
				<div className="absolute right-4 top-4 z-50">
					<ThemeToggle size="compact" />
				</div>
				{children}
			</div>
		);
	}

	const handleSignOut = async () => {
		await signOut({
			fetchOptions: {
				onSuccess: () => {
					queryClient.clear();
					router.push("/login");
				},
			},
		});
	};

	return (
		<SidebarProvider defaultOpen={defaultSidebarOpen}>
			<Sidebar variant="inset" collapsible="icon">
				<SidebarHeader className="border-b border-sidebar-border/60">
					<div className="flex h-12 items-center justify-between px-2 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
						<div className="flex items-center gap-2 px-1 group-data-[collapsible=icon]:hidden">
							<div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary/10 text-primary">
								<Logo className="h-4 w-4" />
							</div>
							<div className="flex flex-col">
								<span className="text-sm font-semibold leading-tight">
									LLM Gateway
								</span>
								<span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
									Admin
								</span>
							</div>
						</div>
						<SidebarTrigger className="hidden lg:flex" />
					</div>
				</SidebarHeader>
				<SidebarContent className="group-data-[collapsible=icon]:overflow-auto group-data-[collapsible=icon]:[scrollbar-width:none]">
					<SidebarGroup>
						<SidebarGroupLabel>Main</SidebarGroupLabel>
						<SidebarMenu>
							{visibleNavItems.map((item) => {
								const Icon = item.icon;
								return (
									<SidebarMenuItem key={item.href}>
										<SidebarNavLink href={item.href}>
											<SidebarMenuButton
												isActive={isActive(item, pathname)}
												size="lg"
												tooltip={item.label}
												className="group-data-[collapsible=icon]:justify-center"
											>
												<Icon className="h-4 w-4" />
												<span className="group-data-[collapsible=icon]:sr-only">
													{item.label}
												</span>
											</SidebarMenuButton>
										</SidebarNavLink>
									</SidebarMenuItem>
								);
							})}
						</SidebarMenu>
					</SidebarGroup>
				</SidebarContent>
				<SidebarFooter className="border-t border-sidebar-border/60">
					<div className="flex justify-center group-data-[collapsible=icon]:hidden">
						<ThemeToggle size="compact" />
					</div>
					<Button
						variant="ghost"
						size="sm"
						className="w-full justify-start gap-2 text-xs text-muted-foreground group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
						title="Sign out"
						onClick={handleSignOut}
					>
						<LogOut className="h-3.5 w-3.5" />
						<span className="group-data-[collapsible=icon]:sr-only">
							Sign out
						</span>
					</Button>
				</SidebarFooter>
			</Sidebar>
			<SidebarInset>
				<MobileHeader />
				{adminRole && adminRole !== "admin" && (
					<Alert className="rounded-none border-x-0 border-t-0 border-sky-500/40 bg-sky-500/10 px-6 text-sky-950 dark:text-sky-100">
						<Eye />
						<AlertTitle>
							{adminRole === "support" ? "Support access" : "Read-only access"}
						</AlertTitle>
						<AlertDescription className="text-current/90">
							{adminRole === "support"
								? "You can issue refunds and view non-financial admin data. Other changes need an administrator."
								: "You can view everything. Changes need an administrator."}
						</AlertDescription>
					</Alert>
				)}
				{adminRole && <FailingCredentialsWarning />}
				{user?.isAdmin && license?.kind === "white_label" && (
					<WhiteLabelSeatWarning />
				)}
				{whiteLabelExpiryTerm && (
					<Alert
						className={
							whiteLabelExpiryTerm.status === "critical"
								? "rounded-none border-x-0 border-t-0 border-red-500/40 bg-red-500/10 px-6 text-red-950 dark:text-red-100"
								: "rounded-none border-x-0 border-t-0 border-orange-500/40 bg-orange-500/10 px-6 text-orange-950 dark:text-orange-100"
						}
					>
						<AlertTriangle />
						<AlertTitle>White-label license expires soon</AlertTitle>
						<AlertDescription className="text-current/90">
							Install a renewed license before{" "}
							{formatDate(whiteLabelExpiryTerm.expiresAt)} (
							{formatPlanTermLabel(whiteLabelExpiryTerm).toLowerCase()}) to keep
							admin access.
						</AlertDescription>
					</Alert>
				)}
				{license?.kind === "white_label" && license.status === "grace" && (
					<Alert className="rounded-none border-x-0 border-t-0 border-red-500/40 bg-red-500/10 px-6 text-red-950 dark:text-red-100">
						<AlertTriangle />
						<AlertTitle>White-label license expired</AlertTitle>
						<AlertDescription className="text-current/90">
							Admin access remains available during the seven-day grace period.
							Install a renewed license
							{license.graceEndsAt
								? ` before ${formatDate(new Date(license.graceEndsAt))}`
								: " before grace ends"}
							.
						</AlertDescription>
					</Alert>
				)}
				{children}
			</SidebarInset>
		</SidebarProvider>
	);
}
