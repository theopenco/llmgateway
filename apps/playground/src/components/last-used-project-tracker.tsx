"use client";

import { useEffect } from "react";

import { setLastUsedProjectAction } from "@/lib/actions/project";

interface LastUsedProjectTrackerProps {
	orgId: string;
	projectId: string;
	/** A dashboard organization, which pages opened without ?orgId return to. */
	rememberOrg?: boolean;
}

/**
 * Client component that tracks the last used project by calling a Server Action
 */
export function LastUsedProjectTracker({
	orgId,
	projectId,
	rememberOrg = false,
}: LastUsedProjectTrackerProps) {
	useEffect(() => {
		// Set the last used project when the component mounts
		setLastUsedProjectAction(orgId, projectId, rememberOrg).catch((error) => {
			console.error("Failed to set last used project:", error);
		});
	}, [orgId, projectId, rememberOrg]);

	// This component doesn't render anything
	return null;
}
