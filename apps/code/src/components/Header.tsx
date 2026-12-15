"use client";

import { Menu, X } from "lucide-react";
import Link from "next/link";
import { useState, useRef } from "react";

import { ThemeToggle } from "@/components/landing/theme-toggle";
import { Button } from "@/components/ui/button";
import { Logo } from "@/components/ui/logo";
import { useUser } from "@/hooks/useUser";
import { useAppConfig } from "@/lib/config";

import type { Route } from "next";

const mobileLinks: Array<{ label: string; href: Route }> = [
	{ label: "Models", href: "/coding-models" as Route },
	{ label: "Guides", href: "/guides" as Route },
	{ label: "Pricing", href: "/pricing" as Route },
	{ label: "Compare", href: "/compare" as Route },
	{ label: "Leaderboard", href: "/leaderboard" as Route },
];

const mobileLinkClass =
	"block rounded-md py-2.5 text-sm text-muted-foreground transition-colors hover:text-foreground";

export function Header() {
	const config = useAppConfig();
	const { user, isLoading } = useUser();
	const isAuthenticated = !!user && !isLoading;
	const [menuOpen, setMenuOpen] = useState(false);
	const menuButtonRef = useRef<HTMLButtonElement>(null);

	return (
		<header
			className="border-b border-border/50"
			onKeyDown={(event) => {
				if (event.key === "Escape" && menuOpen) {
					setMenuOpen(false);
					menuButtonRef.current?.focus();
				}
			}}
		>
			<div className="container mx-auto px-4 py-4 flex items-center justify-between gap-4">
				<div className="flex min-w-0 items-center gap-2">
					<Link href="/" className="flex shrink-0 items-center gap-2">
						<div className="flex h-7 w-7 items-center justify-center rounded-lg bg-foreground text-background">
							<Logo className="h-4 w-4" />
						</div>
						<span className="font-semibold text-lg">DevPass</span>
					</Link>
					<a
						href={config.uiUrl}
						target="_blank"
						rel="noopener noreferrer"
						className="truncate py-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
					>
						by LLM Gateway
					</a>
				</div>

				{/* Desktop nav */}
				<div className="hidden lg:flex items-center gap-1 xl:gap-3">
					<Button variant="ghost" size="sm" asChild>
						<Link href="/coding-models">Models</Link>
					</Button>
					<Button variant="ghost" size="sm" asChild>
						<Link href="/guides">Guides</Link>
					</Button>
					<Button variant="ghost" size="sm" asChild>
						<Link href="/pricing">Pricing</Link>
					</Button>
					<Button variant="ghost" size="sm" asChild>
						<Link href="/compare">Compare</Link>
					</Button>
					<Button variant="ghost" size="sm" asChild>
						<Link href="/leaderboard">Leaderboard</Link>
					</Button>
					<Button variant="ghost" size="sm" asChild>
						<a href={config.docsUrl} target="_blank" rel="noopener noreferrer">
							Docs
						</a>
					</Button>
					<ThemeToggle size="compact" />
					{isAuthenticated ? (
						<Button size="sm" asChild>
							<Link href="/dashboard">Dashboard</Link>
						</Button>
					) : (
						<>
							<Button variant="ghost" size="sm" asChild>
								<Link href="/login">Sign in</Link>
							</Button>
							<Button size="sm" asChild>
								<Link href="/signup">Get Started</Link>
							</Button>
						</>
					)}
				</div>

				{/* Mobile menu button */}
				<button
					ref={menuButtonRef}
					type="button"
					onClick={() => setMenuOpen(!menuOpen)}
					className="lg:hidden p-2 -mr-2"
					aria-expanded={menuOpen}
					aria-label={menuOpen ? "Close menu" : "Open menu"}
				>
					{menuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
				</button>
			</div>

			{/* Mobile nav */}
			{menuOpen && (
				<div className="lg:hidden border-t border-border/50">
					<div className="container mx-auto px-4 py-3">
						<nav className="grid">
							{mobileLinks.map((item) => (
								<Link
									key={item.href}
									href={item.href}
									className={mobileLinkClass}
									onClick={() => setMenuOpen(false)}
								>
									{item.label}
								</Link>
							))}
							<a
								href={config.docsUrl}
								target="_blank"
								rel="noopener noreferrer"
								className={mobileLinkClass}
							>
								Docs
							</a>
							{isAuthenticated ? null : (
								<Link
									href="/login"
									className={mobileLinkClass}
									onClick={() => setMenuOpen(false)}
								>
									Sign in
								</Link>
							)}
						</nav>
						<div className="mt-3 flex items-center gap-3">
							<ThemeToggle size="compact" />
							<Button size="sm" className="flex-1" asChild>
								{isAuthenticated ? (
									<Link href="/dashboard" onClick={() => setMenuOpen(false)}>
										Dashboard
									</Link>
								) : (
									<Link href="/signup" onClick={() => setMenuOpen(false)}>
										Get Started
									</Link>
								)}
							</Button>
						</div>
					</div>
				</div>
			)}
		</header>
	);
}
