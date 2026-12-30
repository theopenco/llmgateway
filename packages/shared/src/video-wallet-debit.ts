/**
 * Set on a finished video job (in `upstreamCreateResponse`) to the USD its
 * wallet still has to pay, and removed when the wallet is debited.
 */
export const VIDEO_WALLET_DEBIT_PENDING_KEY =
	"llmgateway_wallet_debit_pending_usd";
