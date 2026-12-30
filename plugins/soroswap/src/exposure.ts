/**
 * What holding this venue's position depends on, for the look-through risk graph. Two layers: the venue named in
 * the mandate, and the spot asset the vault actually holds.
 *
 * XLM is the native asset and has no issuer, so it reports no issuer dependency. The venue layer names the base
 * asset's issuer: the only exit route ends in that issuer's token, and the position is valued in it.
 */
import type { Dependency, ExposureReport } from "@sync-stellar/plugin-sdk";
import { CHAINLINK, CIRCLE_USDC, PLUGIN_ID, REFLECTOR, XLM, type Pinned, type Route } from "./pins.ts";

/** Circle's testnet USDC issuer (the account behind CIRCLE_USDC). */
export const CIRCLE_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
/** Owns the Chainlink proxy and cache: can repoint or freeze the feeds (docs/preflight/oracles.md). */
export const CHAINLINK_OWNER = "CAZPM2APSKKYZEGGS3E3V6MONKF2ZQZSZVCFSZOSDYPQK3XQ2XUO2LQW";

const oracles: readonly Dependency[] = [
  { kind: "ORACLE", id: REFLECTOR.address },
  { kind: "ORACLE", id: CHAINLINK.address },
  { kind: "ADMIN", id: CHAINLINK_OWNER },
];

export function exposureReports(venue: Pinned, route: Route): readonly ExposureReport[] {
  return [
    {
      node: venue.address,
      kind: "WRAPPER",
      dependencies: [
        { kind: "PROTOCOL", id: PLUGIN_ID },
        ...oracles,
        ...(route.base === CIRCLE_USDC ? [{ kind: "ASSET_ISSUER" as const, id: CIRCLE_USDC_ISSUER }] : []),
        { kind: "CODE", id: venue.wasmHash },
        { kind: "CODE", id: route.router.wasmHash },
        { kind: "CODE", id: route.pair.wasmHash },
      ],
      underlying: [{ node: route.receipt, shareBps: 10_000 }],
    },
    // Only XLM is priced here; any other receipt is unread, which the graph treats as unknown dependence.
    { node: route.receipt, kind: "ASSET", dependencies: oracles, underlying: route.receipt === XLM ? [] : null },
  ];
}
