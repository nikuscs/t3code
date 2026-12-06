import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

const repoEnvOverrides = vi.hoisted((): Record<string, string> => ({}));

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT, ...repoEnvOverrides }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of Object.keys(repoEnvOverrides)) delete repoEnvOverrides[key];
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("signs every iOS identity with the overridden team and bundle ID base", async () => {
  repoEnvOverrides.T3CODE_IOS_BUNDLE_ID_BASE = "com.example.t3code";
  repoEnvOverrides.T3CODE_IOS_TEAM_ID = "TEAM123456";
  const config = await loadConfig("preview");
  expect(config.ios?.bundleIdentifier).toBe("com.example.t3code.preview");
  expect(config.ios?.appleTeamId).toBe("TEAM123456");
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    "$(AppIdentifierPrefix)com.example.t3code.preview",
  ]);
  expect(JSON.stringify(config.plugins)).toContain('"group.com.example.t3code.preview"');
  expect(config.android?.package).toBe("com.t3tools.t3code.preview");
});
