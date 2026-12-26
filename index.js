// mcp.reloadpi.com — Reloadpi MCP Server
// Exposes Reloadpi catalog as MCP tools.
//
// Two modes, decided by whether EVM_PRIVATE_KEY is present:
//
//   • Browse-only mode (NO EVM_PRIVATE_KEY) — safe for public hosting.
//       Browse / filter / order tools only. They hit the FREE /ai API, so the
//       server never holds or spends a wallet. This is what mcp.reloadpi.com runs.
//
//   • Purchase mode (EVM_PRIVATE_KEY set) — for self-hosters (npx / local).
//       Adds get_*_offer (paid detail) and purchase_* tools that settle x402
//       payments from the operator's OWN wallet. Never set this on the public host.
//
// Transport: Streamable HTTP — compatible with Claude Desktop 2025/2026.

import "dotenv/config";
import axios from "axios";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { wrapAxiosWithPaymentFromConfig } from "@x402/axios";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { randomUUID } from "crypto";
import { normalizeRoamingCountries, toCountryName } from "./lib/countries.js";
import { qrErrorResult } from "./lib/qrErrors.js";
import { TRUSTED_PROXIES, requestContext, makeRateGate, makeSpendPolicy } from "./lib/guards.js";

// ── Config ────────────────────────────────────────────────────────────────────

// Paid x402 routes (offer detail + purchase). Only used in purchase mode.
const API_BASE = process.env.RELOADPI_API_BASE ?? "https://api.reloadpi.com/api/catalog";
// Free, walletless browse API. Used for all browse/filter tools in both modes.
const AI_BASE  = process.env.RELOADPI_AI_BASE  ?? "https://api.reloadpi.com/ai";
const PORT     = process.env.PORT ?? 3100;

// Optional shared-secret gate for /mcp. OFF by default so the public browse
// server stays open to anonymous MCP clients. Set MCP_AUTH_TOKEN to require
// `Authorization: Bearer <token>` (useful for a private self-hosted instance).
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN?.trim() || null;

const HAS_WALLET = Boolean(process.env.EVM_PRIVATE_KEY);

// Transport: default HTTP (for the hosted server). Pass --stdio (or MCP_STDIO=1)
// when an MCP client spawns this process locally via `command`/`args` — Claude
// Desktop and Cursor talk to spawned servers over stdio, not HTTP.
const STDIO = process.argv.includes("--stdio") || process.env.MCP_STDIO === "1";

// FAIL CLOSED: an HTTP server that can sign payments and has no auth lets ANYONE spend the wallet.
if (!STDIO && HAS_WALLET && !MCP_AUTH_TOKEN && process.env.ALLOW_WALLET_ON_HTTP !== "1") {
  console.error(
    "Refusing to start: EVM_PRIVATE_KEY is set on the HTTP server but MCP_AUTH_TOKEN is not.\n" +
    "Anyone who can reach /mcp could make purchases from this wallet. Use --stdio, set MCP_AUTH_TOKEN, " +
    "or (local testing only) ALLOW_WALLET_ON_HTTP=1."
  );
  process.exit(1);
}

process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});

// ── HTTP clients ────────────────────────────────────────────────────────────

// Tag every outbound call so the Reloadpi API logs can tell MCP traffic apart
// from direct API users. Set on axios defaults so freeApi, the paid client and
// the bare axios.get/post calls all carry it.
axios.defaults.headers.common["User-Agent"] = "reloadpi-mcp/1.5.0";
axios.defaults.headers.common["X-Reloadpi-Source"] = "mcp";

// Free browse client — no wallet, never pays.
const freeApi = axios.create({ baseURL: AI_BASE });

// Paid x402 client — built lazily, only when a wallet is configured.
function buildPaidClient() {
  if (!HAS_WALLET) {
    throw new Error(
      "This tool requires a funded wallet. Self-host reloadpi-mcp with EVM_PRIVATE_KEY " +
      "in your MCP config env to enable offer-detail and purchase tools."
    );
  }
  const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY);
  return wrapAxiosWithPaymentFromConfig(axios.create({ baseURL: API_BASE }), {
    // A server (or anything impersonating it) can ask for any amount: cap what one payment may cost.
    policies: [makeSpendPolicy({ maxUsd: Number(process.env.MAX_PURCHASE_USD) || 25 })],
    schemes: [
      {
        network: "eip155:8453",
        client: new ExactEvmScheme(account),
      },
    ],
  });
}

// Every tool result goes out through here, so this is the one place that has
// to normalize the payload: ISO-2 codes in `roamingCountries` are expanded to
// full country names (with the raw codes kept as `roamingCountriesCodes`) so a
// client reading the response can tell what a bundle covers without knowing the
// code table. Upstream requests and the offer schema are untouched.
const asText = (data) => ({
  content: [{ type: "text", text: JSON.stringify(normalizeRoamingCountries(data)) }],
});

// The /ai browse API caps a page at 50. That is as far as the miss-path probes
// and the label re-check in the coverage branch can see, so both say only what
// they can actually confirm rather than extrapolating past it.
const PROBE_LIMIT = 50;

// Does this bundle actually cover `code` (already trimmed + uppercased)?
//
// The platform API filters coverage itself now (`covers`, matched against each
// bundle's roaming list), so this is only used to score near-misses when a
// coverage search comes back empty. Tolerant by design: coverage arrays carry
// the occasional non-ISO value (e.g. "CYP" in the Western Europe set), so
// nothing here assumes the array is clean — an unrecognised entry simply fails
// to match.

function coversCountry(offer, code) {
  const list = offer?.roamingCountries;
  if (!Array.isArray(list)) return false;
  return list.some((c) => typeof c === "string" && c.trim().toUpperCase() === code);
}

// The API sees this server's address, not the end user's. For the anonymous QR endpoints we pass the real
// client IP, signed with a shared key (RELOADPI_MCP_KEY, same value as PAY_INTENT_MCP_KEY on the API), so
// the API can rate-limit per user instead of treating every MCP user as one client.
function qrForwardHeaders() {
  const key = process.env.RELOADPI_MCP_KEY?.trim();
  const ip = requestContext.getStore()?.ip;
  return key && ip ? { "X-Reloadpi-Mcp-Key": key, "X-Reloadpi-Client-Ip": ip } : {};
}

// ── MCP server factory (one per session) ─────────────────────────────────────

function createMcpServer() {
  const server = new McpServer({
    name:    "reloadpi",
    version: "1.5.0",
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // FREE TOOLS — always available, no wallet. Backed by the /ai browse API.
  // ═══════════════════════════════════════════════════════════════════════════

  // ── Vouchers (browse) ──────────────────────────────────────────────────────

  server.tool(
    "browse_voucher_offers",
    "Search gift cards and vouchers from 5000+ brands across 150+ countries (Amazon, Google Play, Netflix, Steam, Visa and more). Filter by brand, country or category. Free — no payment. Returns offer IDs and prices; use them with purchase_voucher (requires a self-hosted wallet).",
    {
      brand:    z.string().optional().describe("Brand name filter e.g. Amazon"),
      country:  z.string().optional().describe("ISO country code e.g. US"),
      category: z.string().optional().describe("Category slug e.g. shopping, gaming, entertainment"),
      limit:    z.number().optional().default(10).describe("Results per page (max 50)"),
      offset:   z.number().optional().default(0).describe("Pagination offset"),
    },
    async ({ brand, country, category, limit, offset }) => {
      const res = await freeApi.get("/vouchers", {
        params: { brand, country, subType: category, limit, offset },
      });
      return asText(res.data);
    }
  );

  server.tool(
    "get_voucher_filters",
    "Get all valid filter values for the voucher catalog — available brand names, ISO country codes, category slugs and regions. Free — no payment. Use before browse_voucher_offers to know what filter values are accepted.",
    {},
    async () => {
      const res = await freeApi.get("/capabilities");
      return asText(res.data?.vouchers ?? res.data);
    }
  );

  // ── Topups (browse) ────────────────────────────────────────────────────────

  server.tool(
    "browse_topup_offers",
    "Search prepaid mobile airtime and data top-up offers across 500+ operators in 150+ countries — including MTN, Airtel, Orange, Movistar, Digicel and more. Filter by country or operator. Free — no payment. Returns offer IDs and prices; use them with purchase_topup (requires a self-hosted wallet).",
    {
      country:  z.string().optional().describe("ISO country code e.g. GH, ES, NG"),
      operator: z.string().optional().describe("Operator name filter e.g. MTN, Airtel"),
      limit:    z.number().optional().default(10),
      offset:   z.number().optional().default(0),
    },
    async ({ country, operator, limit, offset }) => {
      const res = await freeApi.get("/topups", {
        params: { country, brand: operator, limit, offset },
      });
      return asText(res.data);
    }
  );

  // ── eSIMs (browse) ─────────────────────────────────────────────────────────

  // The catalog tags every offer with exactly ONE region, and that taxonomy
  // PARTITIONS rather than nests: "Asia" does not contain Thailand or Vietnam
  // (both "Southeast Asia") or India ("South Asia"). Two disjoint valid sets
  // follow from that, so each browse mode gets its own enum:
  //
  //   REGION_TAGS      — every tag in the catalog; valid for single-country browse.
  //   REGIONAL_REGIONS — the only tags that have multi-country bundles behind them.
  //
  // "South America" (340 plans), "Southeast Asia" (225) and "South Asia" (116)
  // are deliberately absent from REGIONAL_REGIONS: they have single-country
  // plans but ZERO regional bundles, so offering them as a regional scope would
  // advertise a menu option that cannot return anything.
  //
  // These are static rather than derived at runtime because an MCP tool's
  // inputSchema must exist synchronously at registration time — deriving them
  // from a live fetch would make tool registration depend on the catalog API
  // being reachable at boot, and would leave the enum empty (an invalid schema)
  // if that call failed. Re-check both lists whenever Zendit's catalog changes:
  //   curl -s 'https://api.reloadpi.com/ai/esims?regional=true&limit=200' \
  //     | jq -r '.items[].regions[]' | sort -u   # → REGIONAL_REGIONS
  //   curl -s 'https://api.reloadpi.com/ai/esims?limit=200' \
  //     | jq -r '.items[].regions[]' | sort -u   # → REGION_TAGS
  const REGION_TAGS = [
    "Global", "Africa", "Asia", "Caribbean", "Central America",
    "Eastern Europe", "Western Europe", "North America", "Oceania",
    "South America", "South Asia", "Southeast Asia",
    "Middle East and North Africa",
  ];
  const REGIONAL_REGIONS = [
    "Africa", "Asia", "Caribbean", "Central America", "Eastern Europe",
    "Global", "Middle East and North Africa", "North America", "Oceania",
    "Western Europe",
  ];

  server.tool(
    "browse_esim_offers",
    "Browse eSIM data plans across 190+ countries — single-country plans and multi-country regional bundles. " +
    "CHOOSE THE RIGHT FILTER: `country` (ISO-2, e.g. JP) for one specific country; " +
    "`regions` to browse SINGLE-COUNTRY plans grouped by area; " +
    "`regional_region` to get MULTI-COUNTRY regional bundles covering an area (this already implies regional-only — do not also set `regional`); " +
    "`regional:true` on its own to list every regional bundle. " +
    "`covers_country` (ISO-2) to find the multi-country bundles that ACTUALLY cover a country. " +
    "COVERAGE IS NOT THE LABEL: a bundle's `regions` tag describes how the provider filed it, not what it covers — the \"Asia\" bundle covers AU, NZ and UZ but NOT Japan, India or China, which are covered only by \"Global\" bundles. So when the user names a country, use `country` (single-country plans) or `covers_country` (bundles covering it), never `regional_region`. " +
    "IMPORTANT — the region taxonomy PARTITIONS and does NOT nest: \"Asia\" does NOT include Thailand or Vietnam (both \"Southeast Asia\") or India (\"South Asia\"). " +
    "So for a Thailand plan use country:\"TH\", or regions:\"Southeast Asia\" for all single-country plans in that area. " +
    "Regional bundles exist only for the values offered by `regional_region`; \"Southeast Asia\", \"South Asia\" and \"South America\" have single-country plans but no bundles, which is why `regional_region` does not offer them. " +
    "Results include roamingCountries / roamingCount, the countries a regional bundle actually covers — roamingCountries holds full country names (with the raw ISO-2 codes in roamingCountriesCodes); check these to confirm a bundle includes the countries the user needs. " +
    "PRICES: each plan's `agent_price_usd` is its final price — the exact USDC that purchase_esim charges. Quote it to the user. " +
    "Free — no payment. Returns offer IDs and prices; use them with purchase_esim (requires a self-hosted wallet).",
    {
      country: z.string().optional().describe("ISO-2 country code for one specific country, e.g. ES, US, JP."),
      regions: z.enum(REGION_TAGS).optional().describe("Browse SINGLE-COUNTRY plans by area (exact tag). Partitions, does not nest: Thailand/Vietnam are \"Southeast Asia\", India is \"South Asia\", Japan/Hong Kong are \"Asia\". Do NOT use this to find regional bundles — use regional_region instead. These tags apply to single-country plans only: the single-country \"Asia\" tag covers JP and CN, but the multi-country regional_region:\"Asia\" bundle does NOT include them, so for a bundle that actually covers a given country use `covers_country`."),
      regional_region: z.enum(REGIONAL_REGIONS).optional().describe("Get MULTI-COUNTRY regional bundles covering this area. Implies regional-only, so `regional` need not be set. Every value offered here has bundles behind it. Takes precedence over `regions`."),
      regional: z.boolean().optional().describe("true → return ONLY multi-country regional bundles. Use alone to list them all; to scope to one area use regional_region instead."),
      covers_country: z.string().optional().describe("ISO-2 code of a country the bundle must ACTUALLY cover, e.g. JP. USE THIS, NOT `regional_region`, whenever the user names a country. `regional_region` filters on the provider's region LABEL, which does not describe coverage and is frequently wrong: regional_region:\"Asia\" returns bundles covering Australia, New Zealand and Uzbekistan while MISSING Japan, India and China. This parameter instead matches each bundle's real roamingCountries list. Expect JP, IN and CN to come back tagged \"Global\" — they are covered by no other bundle, so a \"Global\" result is correct, not a fallback. Returns multi-country bundles only: if the user just wants a plan for that one country, use `country` (more plans, usually cheaper). Implies regional-only. Cannot be combined with `country`."),
      covers_countries: z.array(z.string()).optional().describe("ISO-2 codes a SINGLE bundle must cover ALL of, e.g. [\"BR\",\"AR\",\"CL\"] for a multi-stop trip. Matched against real roamingCountries, so it works where region labels do not: there is no \"South America\" bundle tag, but bundles covering BR/AR/CL/CO/EC/PE/UY exist under the \"Central America\" tag. If no single bundle covers everything, the closest bundles are returned under `closest` with what each one misses. Implies regional-only. Cannot be combined with `country`."),
      q:       z.string().optional().describe("Free-text filter e.g. \"10GB\", \"unlimited\""),
      limit:   z.number().optional().default(10),
      offset:  z.number().optional().default(0),
    },
    async ({ country, regions, regional_region, regional, covers_country, covers_countries, q, limit, offset }) => {
      // Two scopes imply regional-only: regional_region (scoped by the provider's
      // label) and covers_country (scoped by what a bundle actually covers).
      // `regions` stays the single-country scope, and regional_region wins over it.
      // covers_country is the one-country spelling of covers_countries; both feed
      // a single normalized list, so the rest of the handler has one thing to read.
      const covers = [...new Set(
        [covers_country, ...(covers_countries ?? [])]
          .filter((c) => typeof c === "string")
          .map((c) => c.trim().toUpperCase())
          .filter(Boolean)
      )];
      const regionalOnly = regional === true || Boolean(regional_region) || covers.length > 0;
      const region = regional_region ?? regions;

      // `country` and the regional flags are two different questions: `country`
      // asks for single-country plans, the regional flags for multi-country
      // bundles. The platform API would now answer the combination as coverage,
      // but a caller who wrote both has said two things at once — so name the
      // one they meant instead of guessing, the same reason the guard below
      // refuses to widen a regional search.
      if (country && regionalOnly) {
        const flag = covers.length
          ? (covers_countries?.length ? "covers_countries" : "covers_country")
          : regional_region ? "regional_region" : "regional:true";
        return asText({
          total: 0,
          items: [],
          error: `country cannot be combined with ${flag} — country selects single-country plans while ${flag} selects multi-country bundles, so the request asks for two different things at once.`,
          hint: covers.length
            ? `${flag} already asks which multi-country bundles cover ${covers.join(", ")} — drop country. For single-country plans instead, pass country:"${country}" alone.`
            : `For single-country plans in ${country}, pass country:"${country}" and omit ${flag}. To find multi-country regional bundles that cover ${country}, use covers_country:"${country}".`,
        });
      }

      // `regional_region` is enum-constrained, but `regional:true` + `regions`
      // can still express a region that has no bundles (e.g. "Southeast Asia").
      // Answer with explicit guidance rather than an unexplained empty list —
      // and never by silently widening the search, which would let the caller
      // present an unrelated bundle as if it matched the requested area.
      if (regionalOnly && region && !REGIONAL_REGIONS.includes(region)) {
        return asText({
          total: 0,
          items: [],
          error: `No regional bundle carries the "${region}" tag.`,
          valid_regional_regions: REGIONAL_REGIONS,
          // Deliberately NOT "no bundle exists for this area": the catalog files a
          // bundle covering AR/BR/CL/CO/EC/PE/UY under "Central America", so the
          // coverage is real even though the tag is not. Point at the countries.
          hint: `Coverage for that area may still exist under a different tag — the bundle covering AR/BR/CL/CO/EC/PE/UY is tagged "Central America", and the "Asia" bundle covers TH/VN/ID/MY/SG. Name the countries instead: covers_countries:["XX","YY"]. For single-country plans in this area, pass regions:"${region}" and omit regional.`,
        });
      }

      // Coverage-scoped browse, answered entirely by the platform API: `covers`
      // matches each bundle's real roaming list, and multiple codes are ANDed
      // there, so filtering and pagination both happen server-side and `total`
      // is the true match count.
      //
      // One code path serves covers_country and covers_countries: the singular is
      // just a one-element list. Multiple codes are ANDed — a trip needs ONE
      // bundle covering every stop, not one bundle per stop.
      if (covers.length) {
        const names = covers.map(toCountryName);
        const label = names.join(", ");

        const res = await freeApi.get("/esims", {
          params: {
            covers:   covers.join(","),
            regions:  region,
            regional: "true",
            q, limit, offset,
          },
        });
        const matched = res.data?.items ?? [];
        const total   = Number(res.data?.total ?? matched.length);

        if (total === 0) {
          // Nothing matched. Ask what each country CAN reach — one request per
          // code, unscoped — so the reply can say whether the region scope was
          // the problem and what comes closest. Only on the miss path: the hit
          // path above is a single request.
          const probes = await Promise.all(covers.map((code) =>
            freeApi
              .get("/esims", { params: { covers: code, regional: "true", q, limit: PROBE_LIMIT } })
              .then((r) => r.data?.items ?? [])
          ));
          const union = new Map();
          for (const offer of probes.flat()) union.set(offer.offerId, offer);

          // Score every candidate by how much of the request it covers, so a
          // partial match can be reported instead of a bare "nothing found".
          const scored = [...union.values()].map((offer) => ({
            offer,
            hit: covers.filter((code) => coversCountry(offer, code)),
          }));

          // A label scope is the usual reason for an empty result: these probes
          // carry no region scope, so anything covering every code here was
          // excluded by `regions`/`regional_region` alone.
          const widerLabels = region
            ? [...new Set(
                scored
                  .filter((s) => s.hit.length === covers.length)
                  .flatMap((s) => s.offer.regions ?? [])
              )]
            : [];

          // Otherwise show what comes closest. Bundles collapse to a handful of
          // coverage sets, so dedupe by set — five plans from one bundle family
          // is noise.
          const seen    = new Set();
          const closest = scored
            .filter((s) => s.hit.length > 0)
            .sort((a, b) => b.hit.length - a.hit.length)
            .filter((s) => {
              const sig = (s.offer.regions ?? []).join("+") + "|" +
                          (s.offer.roamingCountries ?? []).slice().sort().join(",");
              if (seen.has(sig)) return false;
              seen.add(sig);
              return true;
            })
            .slice(0, 3)
            .map((s) => ({
              offerId: s.offer.offerId,
              regions: s.offer.regions,
              covers:  s.hit.map(toCountryName),
              missing: covers.filter((c) => !s.hit.includes(c)).map(toCountryName),
            }));

          return asText({
            total: 0,
            items: [],
            requested_countries: names,
            error: covers.length > 1
              ? `No single regional bundle covers all of ${label}.`
              : region
                ? `No bundle tagged "${region}" covers ${label}.`
                : `No regional bundle covers ${label}.`,
            ...(widerLabels.length ? { covered_by_regions: widerLabels } : {}),
            ...(closest.length ? { closest } : {}),
            hint: widerLabels.length
              ? `${label} is covered by bundles tagged ${widerLabels.map((l) => `"${l}"`).join(", ")}. Drop regions/regional_region to see them.`
              : closest.length
                ? `No one bundle covers every country. Closest options are listed under "closest" — buy per-country plans with country:"XX", or re-run covers_countries with a shorter list.`
                : `Nothing in the regional catalog covers ${label}. For single-country plans, pass country:"${covers[0]}" on its own.`,
          });
        }

        // `covered_by_regions` describes the WHOLE match, not this page, so it
        // is only reported when the page holds every match — one extra request
        // when it does not, and nothing claimed when even that cannot see them
        // all. A page-scoped label list would read as the complete answer.
        let labels = [...new Set(matched.flatMap((offer) => offer.regions ?? []))];
        let labelsComplete = matched.length === total;
        if (!labelsComplete && total <= PROBE_LIMIT) {
          const full = await freeApi.get("/esims", {
            params: { covers: covers.join(","), regions: region, regional: "true", q, limit: PROBE_LIMIT },
          });
          labels = [...new Set((full.data?.items ?? []).flatMap((offer) => offer.regions ?? []))];
          labelsComplete = true;
        }

        return asText({
          total,
          items: matched,
          matched_on: "roamingCountries",
          requested_countries: names,
          ...(labelsComplete ? { covered_by_regions: labels } : {}),
          // Worth spelling out when there is only one tag: "Global" is the sole
          // tag covering Japan, India and China, which reads like a glitch
          // otherwise.
          ...(labelsComplete && labels.length === 1
            ? { note: `Every regional bundle covering ${label} is tagged "${labels[0]}" — no narrower regional bundle includes ${covers.length > 1 ? "them all" : "it"}.` }
            : {}),
        });
      }


      const res = await freeApi.get("/esims", {
        params: {
          country,
          regions:  region,
          regional: regionalOnly ? "true" : undefined,
          q, limit, offset,
        },
      });
      return asText(res.data);
    }
  );

  // ── Order polling & refunds (free — no payment) ────────────────────────────

  server.tool(
    "get_order",
    "Poll the fulfillment state of any purchase. Returns status (PROCESSING / FULFILLED / FULFILLMENT_FAILED / EXPIRED), delivery payload (ICCID, QR code, pin code, redeem URL), refund eligibility, and whether to keep polling. Use the orderId returned from any purchase tool. Free — no payment required.",
    {
      orderId: z.string().describe("Order UUID returned from any purchase tool"),
    },
    async ({ orderId }) => {
      const res = await axios.get(`${API_BASE}/orders/${orderId}`);
      return asText(res.data);
    }
  );

  // ── Pay by QR (no wallet on this server: the BUYER pays from their own wallet) ─────────────────
  server.tool(
    "create_payment_qr",
    "Start a pay-by-QR purchase of an eSIM so the USER pays from their own wallet, with no private key or local server. Returns a QR image plus the exact amount, token (USDC) and network (Base). Show the QR and tell the user to send EXACTLY that amount (all 6 decimals) in USDC on the BASE network, to the given address; a different amount or network cannot be matched. Valid ~30 minutes. Then call check_payment_qr with the intentId every 10-15 seconds until status is 'fulfilled', and finally get_order with the returned orderId for the eSIM QR / install details. eSIM plans only for now. Free — creating the QR costs nothing; the buyer pays only if they send the transfer.",
    {
      offerId: z.string().describe("eSIM offer ID from browse_esim_offers"),
      iccid:   z.string().optional().describe("Existing ICCID — only for top-up/recharge of an installed eSIM"),
    },
    async ({ offerId, iccid }) => {
      let res;
      try {
        res = await axios.post(`${API_BASE}/pay-intents`, { offerId, ...(iccid && { iccid }) }, { headers: qrForwardHeaders() });
      } catch (err) { return qrErrorResult(err, { during: "create" }); }
      const { qrCodeUrl, ...info } = res.data ?? {};
      const content = [{ type: "text", text: JSON.stringify(info, null, 2) }];
      const b64 = typeof qrCodeUrl === "string" ? qrCodeUrl.replace(/^data:image\/png;base64,/, "") : null;
      if (b64) content.push({ type: "image", data: b64, mimeType: "image/png" });
      return { content };
    }
  );

  server.tool(
    "check_payment_qr",
    "Check a pay-by-QR purchase created with create_payment_qr. Each call looks for the payment on Base and, once found, delivers the order. status: 'pending' (waiting for the transfer: keep polling every 10-15 s, up to the expiry), 'paid' (received, delivering), 'fulfilled' (done: call get_order with orderId for the eSIM QR / install details), 'failed' (paid but the provider could not deliver; refunds on this payment method are manual, give the user the orderId and txHash to contact support), 'expired' (nothing received in time: create a new QR; do NOT tell the user to pay an expired one). Free.",
    {
      intentId: z.string().describe("intentId returned by create_payment_qr"),
    },
    async ({ intentId }) => {
      try {
        const res = await axios.get(`${API_BASE}/pay-intents/${encodeURIComponent(intentId)}`, { headers: qrForwardHeaders() });
        return asText(res.data);
      } catch (err) { return qrErrorResult(err, { during: "check" }); }
    }
  );

  server.tool(
    "recover_order_by_txhash",
    "Look up the STATUS of an order by its on-chain transaction hash (productType, offerId, status, refund eligibility, deadlines). Returns status only: no orderId and no delivery, because a txHash is public on-chain. To get the delivery (QR / PIN / redeem URL) call get_order with the orderId from your purchase response; if you lost the orderId, use get_recovery_challenge + recover_order_signed (the paying wallet signs a challenge). Free — no payment required.",
    {
      txHash: z.string().describe("On-chain transaction hash from the purchase settlement e.g. 0xdeaed4..."),
    },
    async ({ txHash }) => {
      const res = await axios.get(`${API_BASE}/orders`, { params: { txHash } });
      return asText(res.data);
    }
  );

  // Signed recovery. The MCP server NEVER signs: the caller signs `message` with the wallet that paid
  // (keeps the public, keyless host keyless).
  server.tool(
    "get_recovery_challenge",
    "Step 1 of signed order recovery (you lost the orderId). Returns { nonce, message, expires_at }; valid 5 minutes, single use. Sign `message` EXACTLY as given with the wallet that PAID the order (EOA, EIP-191 personal_sign), then call recover_order_signed. Free — no payment required.",
    {
      txHash: z.string().describe("On-chain transaction hash of the purchase settlement (0x + 64 hex)"),
    },
    async ({ txHash }) => {
      const res = await axios.post(`${API_BASE}/orders/recover/challenge`, { txHash });
      return asText(res.data);
    }
  );

  server.tool(
    "recover_order_signed",
    "Step 2 of signed order recovery. Returns the full order (orderId + delivery: QR / PIN / redeem URL) only if `signature` was made by the wallet that paid. Any other outcome is a generic 403 (including smart-contract wallets: only EOA signatures are supported). Each challenge works once; a newer challenge for the same txHash invalidates it. Free — no payment required.",
    {
      txHash:    z.string().describe("Same txHash used for the challenge"),
      nonce:     z.string().describe("nonce from get_recovery_challenge"),
      signature: z.string().describe("0x + 130 hex: personal_sign signature of `message` by the paying wallet"),
    },
    async ({ txHash, nonce, signature }) => {
      const res = await axios.post(`${API_BASE}/orders/recover`, { txHash, nonce, signature });
      return asText(res.data);
    }
  );

  server.tool(
    "claim_refund",
    "Claim a refund for a failed or expired eSIM order, or a carrier-rejected topup. Only eligible when status is FULFILLMENT_FAILED or EXPIRED and refund_policy is auto_on_fail. Requires the txHash from the original purchase response as proof of payment. Voucher orders and successfully delivered topups are non-refundable. Free — no payment required.",
    {
      orderId:        z.string().describe("Order UUID from the purchase response"),
      txHash:         z.string().describe("On-chain txHash from the purchase response — proves you are the original payer"),
      idempotencyKey: z.string().describe("Unique UUID for this refund request — prevents double submission"),
    },
    async ({ orderId, txHash, idempotencyKey }) => {
      const res = await axios.post(
        `${API_BASE}/orders/${orderId}/refund`,
        { txHash },
        { headers: { "Idempotency-Key": idempotencyKey } }
      );
      return asText(res.data);
    }
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // PAID TOOLS — only registered when EVM_PRIVATE_KEY is set (self-host).
  // These settle x402 payments from the operator's OWN wallet. They are NOT
  // present on the public hosted server, so it can never spend.
  // ═══════════════════════════════════════════════════════════════════════════

  if (!HAS_WALLET) {
    return server;
  }

  // ── Offer detail (paid $0.001 x402) ────────────────────────────────────────

  server.tool(
    "get_voucher_offer",
    "Get full details for a specific voucher or gift card offer by ID — exact price, denomination, currency, priceType (FIXED or RANGE), and requiredFields for the recipient. Costs a small x402 fee from your wallet. Call before purchasing to confirm the exact payment amount.",
    {
      offerId: z.string().describe("Voucher offer ID e.g. 1-800-BASKETS_US_002_EGIFT"),
    },
    async ({ offerId }) => {
      const api = buildPaidClient();
      const res = await api.get(`/vouchers/offers/${offerId}`);
      return asText(res.data);
    }
  );

  server.tool(
    "get_topup_offer",
    "Get full details for a specific mobile top-up offer by ID — price, operator, country, and required recipient fields. Costs a small x402 fee from your wallet.",
    {
      offerId: z.string().describe("Topup offer ID e.g. AIRTELTIGO_GH_025"),
    },
    async ({ offerId }) => {
      const api = buildPaidClient();
      const res = await api.get(`/topups/offers/${offerId}`);
      return asText(res.data);
    }
  );

  server.tool(
    "get_esim_offer",
    "Get full details for a specific eSIM plan by ID — exact price, data allowance, duration, coverage countries, and whether data is unlimited. `price` here (minor units, divide by priceCurrencyDivisor) is the exact USDC amount purchase_esim charges — the same as agent_price_usd in browse_esim_offers. Costs a small x402 fee from your wallet.",
    {
      offerId: z.string().describe("eSIM offer ID e.g. ESIM-ES-7D-10GB-NOROAM"),
    },
    async ({ offerId }) => {
      const api = buildPaidClient();
      const res = await api.get(`/esims/offers/${offerId}`);
      return asText(res.data);
    }
  );

  // ── Purchase (paid, x402) ──────────────────────────────────────────────────
  // Vouchers/topups: product price + markup. eSIM: the plan's agent_price_usd,
  // priced by the backend (services/pricing/esimAgentPrice.js), never here — a
  // backend pricing change reaches these tools without a new MCP release.

  server.tool(
    "purchase_voucher",
    "Purchase a gift card or voucher. The x402 payment (USDC on Base) settles automatically from YOUR wallet. Provide offerId from browse_voucher_offers. For RANGE priceType (open-value cards like Amazon), also supply value in USD. Returns orderId, txHash, and delivery (pinCode / redeemUrl) when available.",
    {
      offerId:   z.string().describe("Voucher offer ID from browse_voucher_offers"),
      firstName: z.string().describe("Recipient first name"),
      lastName:  z.string().describe("Recipient last name"),
      email:     z.string().optional().describe("Recipient email — required for some brands, check requiredFields on the offer"),
      country:   z.string().optional().describe("Recipient ISO country code — required for some brands"),
      value:     z.number().optional().describe("USD amount — RANGE priceType only (open-value cards). Omit for FIXED."),
    },
    async ({ offerId, firstName, lastName, email, country, value }) => {
      const api = buildPaidClient();
      const body = {
        offerId,
        recipient: { firstName, lastName, ...(email && { email }), ...(country && { country }) },
        ...(value !== undefined && { value }),
      };
      try {
        const res = await api.post("/vouchers/purchase", body);
        return asText(res.data);
      } catch (err) {
        console.error("[purchase_voucher error]", err?.message);
        console.error("[purchase_voucher status]", err?.response?.status);
        console.error("[purchase_voucher data]", JSON.stringify(err?.response?.data));
        throw err;
      }
    }
  );

  server.tool(
    "purchase_topup",
    "Purchase a prepaid mobile airtime or data top-up. The x402 payment (USDC on Base) settles automatically from YOUR wallet. Provide offerId from browse_topup_offers and the recipient phone number in E.164 format. Delivered directly to the recipient's SIM. Returns orderId and txHash — poll get_order for delivery confirmation.",
    {
      offerId: z.string().describe("Topup offer ID from browse_topup_offers"),
      msisdn:  z.string().describe("Recipient phone number in E.164 format e.g. +233201234567"),
    },
    async ({ offerId, msisdn }) => {
      const api = buildPaidClient();
      const res = await api.post("/topups/purchase", {
        offerId,
        recipient: { msisdn },
      });
      return asText(res.data);
    }
  );

  server.tool(
    "purchase_esim",
    "Purchase an eSIM data plan. The x402 payment (USDC on Base) settles automatically from YOUR wallet and is exactly the plan's agent_price_usd from browse_esim_offers (the `price` from get_esim_offer). Provide offerId from browse_esim_offers. Returns orderId, txHash, ICCID and QR code (base64 PNG) when ready. If QR is not immediately available, poll get_order with the returned orderId.",
    {
      offerId: z.string().describe("eSIM offer ID from browse_esim_offers"),
      iccid:   z.string().optional().describe("Existing ICCID — only for top-up/recharge of an installed eSIM"),
    },
    async ({ offerId, iccid }) => {
      const api = buildPaidClient();
      const res = await api.post("/esims/purchase", {
        offerId,
        ...(iccid && { iccid }),
      });
      return asText(res.data);
    }
  );

  return server;
}

// ─────────────────────────────────────────────────────────────────────────────
// Streamable HTTP transport
// ─────────────────────────────────────────────────────────────────────────────

const app = express();
app.set("trust proxy", TRUSTED_PROXIES);   // req.ip = the real client behind Cloudflare/Render
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));

// Abuse limits (per client IP). All in memory: this server is a single instance.
const MAX_SESSIONS = Number(process.env.MCP_MAX_SESSIONS) || 1000;
const SESSION_IDLE_MS = (Number(process.env.MCP_SESSION_IDLE_MIN) || 30) * 60_000;
const allowRequest = makeRateGate({ windowMs: 60_000, max: Number(process.env.MCP_RATE_PER_MIN) || 240 });
const allowNewSession = makeRateGate({ windowMs: 10 * 60_000, max: Number(process.env.MCP_NEW_SESSIONS_PER_10MIN) || 30 });

// Access log for /mcp — one JSON line per request so agents vs. people are easy
// to tell apart. Records who (ip, user-agent, MCP clientInfo) and what (JSON-RPC
// method, tool name). Tool arguments are deliberately NOT logged.
app.use("/mcp", (req, res, next) => {
  const msgs = Array.isArray(req.body) ? req.body : req.body ? [req.body] : [];
  const rpc = msgs.map((m) => ({
    method: m?.method,
    tool: m?.method === "tools/call" ? m?.params?.name : undefined,
    client: m?.method === "initialize"
      ? `${m?.params?.clientInfo?.name ?? "?"}/${m?.params?.clientInfo?.version ?? "?"}`
      : undefined,
  }));
  // req.ip is resolved through the trusted-proxy chain (a forged X-Forwarded-For cannot spoof it).
  const ip = req.ip;
  const sid = req.headers["mcp-session-id"];
  const known = sid && sessions.has(sid);
  let blocked;
  if (!allowRequest(ip)) blocked = "rate_limited";
  else if (!known && req.method === "POST" && !allowNewSession(ip)) blocked = "too_many_new_sessions";
  else if (!known && req.method === "POST" && sessions.size >= MAX_SESSIONS) blocked = "server_busy";
  if (known) sessions.get(sid).lastSeen = Date.now();
  console.log(JSON.stringify({
    t: new Date().toISOString(),
    http: req.method,
    ip,
    ua: req.headers["user-agent"],
    session: sid,
    rpc: rpc.length ? rpc : undefined,
    blocked,
  }));
  if (blocked) return res.status(blocked === "server_busy" ? 503 : 429).set("Retry-After", "30").json({ error: blocked });
  requestContext.run({ ip }, next);
});

// Optional bearer-token gate. No-op unless MCP_AUTH_TOKEN is set.
function authorized(req, res) {
  if (!MCP_AUTH_TOKEN) return true;
  const header = req.headers["authorization"] ?? "";
  if (header === `Bearer ${MCP_AUTH_TOKEN}`) return true;
  res.status(401).json({ error: "Unauthorized" });
  return false;
}

const sessions = new Map(); // sessionId → { server, transport, lastSeen }

app.post("/mcp", async (req, res) => {
  if (!authorized(req, res)) return;
  try {
    const sessionId = req.headers["mcp-session-id"];

    // Existing session
    if (sessionId && sessions.has(sessionId)) {
      const { transport } = sessions.get(sessionId);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    // New session — must be an initialize request
    if (!isInitializeRequest(req.body)) {
      return res.status(400).json({ error: "Expected initialize request for new session" });
    }

    const newSessionId = randomUUID();
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => newSessionId,
      onsessioninitialized: (id) => {
        sessions.set(id, { server, transport, lastSeen: Date.now() });
      },
    });

    // Clean up on close
    transport.onclose = () => sessions.delete(newSessionId);

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP error:", err);
    if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
  }
});

// SSE notifications (GET /mcp)
app.get("/mcp", async (req, res) => {
  if (!authorized(req, res)) return;
  const sessionId = req.headers["mcp-session-id"];
  if (!sessionId || !sessions.has(sessionId)) {
    return res.status(400).json({ error: "Invalid or missing session ID" });
  }
  const { transport } = sessions.get(sessionId);
  await transport.handleRequest(req, res);
});

// Session termination (DELETE /mcp)
app.delete("/mcp", async (req, res) => {
  if (!authorized(req, res)) return;
  const sessionId = req.headers["mcp-session-id"];
  if (!sessionId || !sessions.has(sessionId)) {
    return res.status(404).json({ error: "Session not found" });
  }
  const { transport } = sessions.get(sessionId);
  await transport.handleRequest(req, res);
  sessions.delete(sessionId);
});

// Drop sessions idle for too long: clients that vanish never send DELETE, and each one holds memory.
setInterval(() => {
  const cutoff = Date.now() - SESSION_IDLE_MS;
  for (const [id, s] of sessions) {
    if (s.lastSeen < cutoff) { sessions.delete(id); s.transport.close().catch(() => {}); }
  }
}, 5 * 60_000).unref();

app.get("/health", (_req, res) =>
  res.json({ status: "ok", name: "reloadpi-mcp", mode: HAS_WALLET ? "purchase" : "browse-only" })
);

// In stdio mode we must NOT write to stdout (it's the MCP channel) — log to stderr.
function logModeToStderr(prefix) {
  if (HAS_WALLET) {
    try {
      const addr = privateKeyToAccount(process.env.EVM_PRIVATE_KEY).address;
      console.error(`${prefix}💳 Purchase mode — signing from ${addr}`);
    } catch {
      console.error(`${prefix}💳 Purchase mode — EVM_PRIVATE_KEY set`);
    }
  } else {
    console.error(`${prefix}🔎 Browse-only mode — no wallet; purchase tools disabled`);
  }
}

if (STDIO) {
  // Local, client-spawned server (npx via Claude/Cursor `command`/`args`).
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  logModeToStderr("reloadpi-mcp (stdio) ready — ");
} else {
  // Hosted / HTTP server.
  app.listen(PORT, () => {
    console.log(`🚀 Reloadpi MCP server listening on port ${PORT}`);
    console.log(`   MCP endpoint: http://localhost:${PORT}/mcp`);
    if (HAS_WALLET) {
      logModeToStderr("   ");
      console.error(`   ⚠️  Do NOT run this on a public host; anyone who connects could spend`);
      console.error(`      this wallet. Public hosting must omit EVM_PRIVATE_KEY.`);
    } else {
      console.log(`   🔎 Browse-only mode — no wallet; purchase tools disabled (safe for public hosting)`);
    }
    if (MCP_AUTH_TOKEN) console.log(`   🔒 /mcp requires Authorization: Bearer <MCP_AUTH_TOKEN>`);
  });
}
