"use client";

import { usePathname, useSearchParams } from "next/navigation";
import Script from "next/script";
import { Suspense, useEffect } from "react";

import { startGoogleTag, updateGoogleTagPage } from "@/lib/google-tag";

interface GoogleTagProps {
	googleTagId?: string;
	googleAdsSignupConversion?: string;
	googleAdsPurchaseConversion?: string;
}

/** Keeps the tag on the page now shown. */
export function GoogleTagPage() {
	const pathname = usePathname();
	const search = useSearchParams().toString();
	useEffect(() => {
		updateGoogleTagPage();
	}, [pathname, search]);
	return null;
}

export function GoogleTag({
	googleTagId,
	googleAdsSignupConversion,
	googleAdsPurchaseConversion,
}: GoogleTagProps) {
	const signupAdsTagId = googleAdsSignupConversion?.split("/")[0];
	const purchaseAdsTagId = googleAdsPurchaseConversion?.split("/")[0];
	const tagIds = [googleTagId, signupAdsTagId, purchaseAdsTagId]
		.filter(
			(id, index, ids): id is string =>
				Boolean(id) && ids.indexOf(id) === index,
		)
		.join(",");

	useEffect(() => {
		if (tagIds) {
			startGoogleTag(tagIds.split(","));
		}
	}, [tagIds]);

	if (!tagIds) {
		return null;
	}

	return (
		<>
			<Suspense>
				<GoogleTagPage />
			</Suspense>
			<Script
				src={`https://www.googletagmanager.com/gtag/js?id=${tagIds.split(",")[0]}`}
				strategy="afterInteractive"
			/>
		</>
	);
}
