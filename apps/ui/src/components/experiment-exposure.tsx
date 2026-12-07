"use client";

import { useEffect, useLayoutEffect } from "react";

import { assignExperimentVariant } from "@/lib/experiments";
import { usePostHog } from "@/lib/posthog";

import type { Experiment } from "@/lib/experiments";

/**
 * Reports the visitor's variant once per page view and registers it as the
 * super property `<key>_variant`, so every later event, signup included,
 * carries it. Render it next to ExperimentAssignment.
 */
export function ExperimentExposure({ experiment }: { experiment: Experiment }) {
	const posthog = usePostHog();

	// Before paint, for client-side navigations where the inline script does
	// not run.
	useLayoutEffect(() => {
		assignExperimentVariant(experiment);
	}, [experiment]);

	useEffect(() => {
		const variant = assignExperimentVariant(experiment);
		posthog.register({ [`${experiment.key}_variant`]: variant });
		posthog.capture("experiment_exposed", {
			experiment: experiment.key,
			variant,
		});
	}, [experiment, posthog]);

	return null;
}
