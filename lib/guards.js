// lib/guards.js — abuse guards for the public HTTP server. No dependencies.
import { AsyncLocalStorage } from "node:async_hooks";

// Cloudflare ranges (same list the Reloadpi API trusts). Express walks X-Forwarded-For from the right,
// skipping these hops and private space, and stops at the first real client address.
export const TRUSTED_PROXIES = [
  "loopback", "linklocal", "uniquelocal",
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
  "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
  "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

/** Per-request context (client IP) readable from inside MCP tool handlers. */
export const requestContext = new AsyncLocalStorage();

/** Fixed-window counter per key. Returns true when the call is ALLOWED. Self-cleaning. */
export function makeRateGate({ windowMs, max }) {
  const hits = new Map(); // key -> { n, reset }
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, Math.max(windowMs, 30_000));
  timer.unref?.();
  return (key) => {
    const now = Date.now();
    let e = hits.get(key);
    if (!e || e.reset <= now) { e = { n: 0, reset: now + windowMs }; hits.set(key, e); }
    e.n += 1;
    return e.n <= max;
  };
}

/** x402 spend policy: only USDC on Base, and never more than `maxUsd` per payment. */
export function makeSpendPolicy({ maxUsd = 25, usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", network = "eip155:8453" } = {}) {
  const maxMicro = BigInt(Math.round(maxUsd * 1_000_000));
  return (_version, requirements) =>
    requirements.filter((r) => {
      try {
        const amount = BigInt(r.amount ?? r.maxAmountRequired ?? "-1");
        return String(r.asset ?? "").toLowerCase() === usdc && (!r.network || r.network === network) && amount > 0n && amount <= maxMicro;
      } catch { return false; }
    });
}
