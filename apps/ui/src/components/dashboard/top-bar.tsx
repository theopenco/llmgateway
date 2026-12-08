"use client";

import { usePathname } from "next/navigation";

import { ChangelogNotifications } from "@/components/dashboard/changelog-notifications";
import { UsageNotifications } from "@/components/dashboard/usage-notifications";
import { ThemeToggle } from "@/components/landing/theme-toggle";
import { ModelSearch } from "@/components/shared/model-search";
import { Separator } from "@/lib/components/separator";
import { SidebarTrigger } from "@/lib/components/sidebar";

import { ProjectSwitcher } from "./project-switcher";

import type { AnnouncementEntry } from "@/components/dashboard/changelog-notifications";
import type { Organization, Project } from "@/lib/types";

interface TopBarProps {
	projects: Project[];
	selectedProject: Project | null;
	onSelectProject: (project: Project | null) => void;
	selectedOrganization: Organization | null;
	onProjectCreated: (project: Project) => void;
	announcementEntries?: AnnouncementEntry[];
}

export function TopBar({
	projects,
	selectedProject,
	onSelectProject,
	selectedOrganization,
	onProjectCreated,
	announcementEntries = [],
}: TopBarProps) {
	const pathname = usePathname();

	// Hide project switcher on org-only pages
	const isOrgOnlyPage = pathname.includes("/org/");

	return (
		<header className="sticky md:top-0 top-13 z-40 flex h-16 flex-shrink-0 items-center gap-2 border-b border-border bg-background px-4 sm:px-6">
			<SidebarTrigger className="hidden md:flex" />
			<Separator orientation="vertical" className="mr-2 hidden h-4 md:block" />
			{selectedOrganization && !isOrgOnlyPage && (
				<ProjectSwitcher
					projects={projects}
					selectedProject={selectedProject}
					onSelectProject={onSelectProject}
					currentOrganization={selectedOrganization}
					onProjectCreated={onProjectCreated}
				/>
			)}
			<div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
				<div className="w-[120px] sm:w-[200px] md:w-[160px] lg:w-[200px]">
					<ModelSearch />
				</div>
				<ChangelogNotifications entries={announcementEntries} />
				<UsageNotifications />
				<ThemeToggle size="compact" className="hidden lg:inline-flex" />
			</div>
		</header>
	);
}
