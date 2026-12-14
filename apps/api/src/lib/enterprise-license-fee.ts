/**
 * Enterprise license fees paid by card are billed as one-off Stripe invoices
 * from the Dashboard: Customers → customer → Create invoice → add the
 * "LLM Gateway Enterprise" product with a custom one-time amount → "Automatically
 * charge a payment method on file" → finalize. The invoice webhook books the
 * paid invoice as an `enterprise_license_fee` transaction.
 *
 * An invoice counts as an enterprise fee when its own metadata has
 * `type=enterprise_license_fee`, or when one of its lines bills a product whose
 * metadata has `llmgateway_type=enterprise_license_fee` (so the reusable product
 * needs no per-invoice setup). Create that product with
 * `pnpm --filter api stripe:create-enterprise-product`.
 */
export const ENTERPRISE_LICENSE_FEE_TYPE = "enterprise_license_fee";
export const ENTERPRISE_LICENSE_FEE_PRODUCT_METADATA_KEY = "llmgateway_type";
export const ENTERPRISE_LICENSE_FEE_PRODUCT_NAME = "LLM Gateway Enterprise";
