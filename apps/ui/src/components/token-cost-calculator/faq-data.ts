import { MARKETING_STATS } from "@llmgateway/shared/marketing";

export interface CalculatorFaqItem {
	question: string;
	answer: string;
}

/**
 * Shared FAQ source of truth for the token cost calculator page.
 * Used both to render the on-page FAQ and to generate FAQPage JSON-LD,
 * so the two never drift apart.
 */
export const CALCULATOR_FAQ: CalculatorFaqItem[] = [
	{
		question: "How do I count the tokens in my prompt?",
		answer:
			"Paste text to count tokens in your browser using the o200k_base encoding. Nothing is uploaded. Counts for models with other tokenizers may differ.",
	},
	{
		question: "How many tokens is 1,000 words or one page of text?",
		answer:
			"As a rule of thumb, 1,000 English words is roughly 1,300–1,500 tokens, and one token is about four characters, so 1,000 tokens is around 750 words. Code, JSON, and non-English text tokenize less efficiently and use more tokens per word, which is exactly why pasting your real text into the tokenizer gives a far more accurate count than a word-based estimate.",
	},
	{
		question: "How is the cost of LLM tokens calculated?",
		answer:
			"Multiply input and output tokens by their respective prices per million, add the results, and divide by one million. The calculator estimates this from your prompt and expected response length.",
	},
	{
		question: "What is the difference between input and output tokens?",
		answer:
			"Input tokens are everything you send to the model, including your prompt, system message, and conversation history. Output tokens are what the model generates back. Output tokens almost always cost more than input tokens, which is why the split matters when you estimate spend.",
	},
	{
		question: "Why do the same model's prices differ between providers?",
		answer:
			"Providers set their own rates. Compare prices for a model, then choose a provider or routing strategy. Actual routing also depends on availability, policies, and request features.",
	},
	{
		question: "Does LLM Gateway add a markup or platform fee?",
		answer: `Provider token rates have no platform markup. Credit purchases add a ${MARKETING_STATS.platformFee} platform fee. Direct top-ups with non-US cards add ${MARKETING_STATS.internationalCardFee}. Hosted Stripe Checkout does not add that card fee. There is no platform fee on your own provider keys.`,
	},
	{
		question: "How accurate are these cost estimates?",
		answer:
			"This is a planning estimate. Tokenizers, request formatting, output length, cache hits, reasoning tokens, pricing tiers, and the provider actually selected can change the final bill.",
	},
	{
		question: "Do different models count tokens differently?",
		answer:
			"Yes. The same text can produce different counts with different tokenizers. This tool uses o200k_base for a consistent comparison. Use the usage fields in the API response for actual counts.",
	},
	{
		question:
			"What is the cheapest way to call LLMs like GPT-4o, Claude, and Gemini?",
		answer:
			"Compare eligible providers and pick a price-focused routing strategy. Check how input, output, and cached tokens affect the cost of your workload.",
	},
	{
		question: "Is the token cost calculator free to use?",
		answer:
			"Yes, the calculator is completely free and requires no signup. You can compare as many models and token volumes as you like, then create a free LLM Gateway account when you are ready to start sending requests.",
	},
];
