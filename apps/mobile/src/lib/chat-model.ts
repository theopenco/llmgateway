import { createModelPreference } from "@/lib/model-preference";

const preference = createModelPreference("chat", "auto");

/** The model a new conversation starts with: the last one chosen. */
export const useChatModel = preference.useModel;
export const clearChatModel = preference.clear;
