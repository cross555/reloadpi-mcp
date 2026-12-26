// lib/qrErrors.js — turn backend errors of the pay-by-QR endpoints into messages an agent can act on.
const BY_CODE = {
  offerId_required:  "The offerId is missing or invalid. Use an offerId from browse_esim_offers.",
  invalid_iccid:     "The iccid is invalid. Omit it unless you are recharging an installed eSIM.",
  offer_not_found:   "That eSIM offer does not exist (or is no longer available). Search again with browse_esim_offers and use a current offerId.",
  too_many_pending_for_client:
    "This user already has the maximum number of unpaid QR codes open (3). Ask them to pay one of them, or wait ~30-60 minutes for the unpaid ones to expire, then try again. Do not retry in a loop.",
  rate_limited:      "Too many requests in a short time. Wait about a minute and try again.",
  too_many_pending_intents: "The payment service is busy right now (too many open QR codes). Try again in a few minutes.",
  amount_slots_busy: "The payment service could not reserve a unique amount right now. Try again in a minute.",
  pay_to_not_configured: "QR payments are not available at the moment (service not configured). Tell the user to try later.",
  price_unavailable: "The price for this offer could not be determined. Try another offer or try later.",
  chain_lookup_unavailable:
    "The payment network lookup is temporarily unavailable. The payment, if made, is NOT lost: wait ~10 seconds and call check_payment_qr again.",
};

/** @returns an MCP tool result with isError:true */
export function qrErrorResult(err, { during = "create" } = {}) {
  const status = err?.response?.status;
  const code = err?.response?.data?.error;
  let text = BY_CODE[code];
  if (!text) {
    if (status === 404) {
      text = during === "check"
        ? "Unknown payment: the intentId was not found. It may be wrong, or it expired and was removed. If the user already paid, do not ask them to pay again: use recover_order_by_txhash with their transaction hash."
        : "QR payments are not available right now. Tell the user to try later.";
    } else if (status === 429) text = BY_CODE.rate_limited;
    else if (status === 503) text = "The payment service is temporarily unavailable. Wait a bit and try again; a payment already sent is not lost.";
    else if (status >= 500) text = "The payment service had an internal error. A payment already sent is not lost: try check_payment_qr again shortly.";
    else if (!err?.response) text = "Could not reach the payment service. Try again in a moment.";
    else text = `The payment service rejected the request (HTTP ${status}).`;
  }
  return { content: [{ type: "text", text }], isError: true };
}
