// Type-only dependency so this stays testable without a Supabase instance.
interface RefundClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ error: unknown }>;
}

/**
 * Gives one reserved scan back after a failure on our side.
 * `admin` must be the service-role client: end users may not execute
 * refund_extraction(). `userId` must come from a verified session.
 */
export async function refundScan(admin: RefundClient, userId: string): Promise<boolean> {
  const { error } = await admin.rpc("refund_extraction", { p_user: userId });
  if (error) console.error("[quota] refund_extraction failed", error);
  return !error;
}
