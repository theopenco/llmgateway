import { z } from "zod";

import { createLocalSetting, parseJson } from "@/lib/local-setting";

/** Raise this when the disclosure changes, so everyone is asked again. */
const VERSION = 1;

const schema = z.object({ version: z.number(), userId: z.string() });
type Consent = z.infer<typeof schema> | null;

const setting = createLocalSetting<Consent>("loungeAIConsent", (value) => {
	const saved = schema.safeParse(parseJson(value));
	return saved.success ? saved.data : null;
});

export function allowAISharing(userId: string) {
	setting.set({ version: VERSION, userId });
}

export function withdrawAISharing() {
	setting.set(null);
}

/** Whether this account allowed its content to go to AI providers. */
export function useAISharing(userId: string | undefined) {
	const consent = setting.use();
	return !!userId && consent?.userId === userId && consent.version === VERSION;
}
