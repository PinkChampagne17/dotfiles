import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import * as v from "valibot";

const OVERRIDE_PATH = path.resolve(import.meta.dirname, "override.js");

const OverrideContextSchema = v.object({
  main: v.function(),
});

const OverrideResultSchema = v.object({
  ipv6: v.boolean(),
  "tcp-concurrent": v.boolean(),
  "geo-auto-update": v.boolean(),
  tun: v.object({
    stack: v.optional(v.string()),
    "dns-hijack": v.array(v.string()),
    "route-exclude-address": v.array(v.string()),
  }),
  dns: v.object({
    enable: v.boolean(),
    listen: v.string(),
    ipv6: v.boolean(),
    "enhanced-mode": v.string(),
    "fake-ip-range": v.string(),
    "fake-ip-filter-mode": v.string(),
    "respect-rules": v.boolean(),
    "use-hosts": v.boolean(),
    "use-system-hosts": v.boolean(),
    "default-nameserver": v.array(v.string()),
    "proxy-server-nameserver": v.array(v.string()),
    "direct-nameserver": v.array(v.string()),
    nameserver: v.array(v.string()),
    fallback: v.array(v.string()),
    "fallback-filter": v.object({
      geoip: v.boolean(),
      "geoip-code": v.string(),
      ipcidr: v.array(v.string()),
    }),
    "nameserver-policy": v.record(v.string(), v.array(v.string())),
    "fake-ip-filter": v.array(v.string()),
  }),
  hosts: v.optional(v.record(v.string(), v.string())),
  proxies: v.optional(v.array(v.record(v.string(), v.unknown()))),
  "proxy-groups": v.optional(v.array(v.record(v.string(), v.unknown()))),
  rules: v.optional(v.array(v.string())),
});

type OverrideResult = v.InferOutput<typeof OverrideResultSchema>;

const runOverride = (input: Record<string, unknown>): OverrideResult => {
  const source = fs.readFileSync(OVERRIDE_PATH, "utf8");
  const context = vm.createContext({});
  vm.runInContext(source, context, { filename: OVERRIDE_PATH });
  const { main } = v.parse(OverrideContextSchema, context);
  const rawResult: unknown = main(structuredClone(input));
  return v.parse(OverrideResultSchema, rawResult);
};

describe("override.js main(config)", () => {
  it("populates required core, tun, and dns defaults on an empty config", () => {
    const result = runOverride({});
    const expectedDomestic = [
      "https://223.5.5.5/dns-query",
      "https://120.53.53.53/dns-query",
      "tls://223.5.5.5",
      "tls://120.53.53.53",
    ];
    const expectedFallback = ["https://1.1.1.1/dns-query#RULES", "https://8.8.8.8/dns-query#RULES"];

    assert.equal(result.ipv6, false);
    assert.equal(result["tcp-concurrent"], true);
    assert.equal(result["geo-auto-update"], true);
    assert.deepEqual(result.tun["dns-hijack"], ["any:53", "tcp://any:53"]);
    assert.deepEqual(result.tun["route-exclude-address"], ["100.64.0.0/10", "fd7a:115c:a1e0::/48"]);

    assert.equal(result.dns.enable, true);
    assert.equal(result.dns.listen, "127.0.0.1:7874");
    assert.equal(result.dns.ipv6, false);
    assert.equal(result.dns["enhanced-mode"], "fake-ip");
    assert.equal(result.dns["fake-ip-range"], "198.18.0.0/15");
    assert.equal(result.dns["fake-ip-filter-mode"], "blacklist");
    assert.equal(result.dns["respect-rules"], false);
    assert.equal(result.dns["use-hosts"], true);
    assert.equal(result.dns["use-system-hosts"], true);
    assert.deepEqual(result.dns["default-nameserver"], ["223.5.5.5", "119.29.29.29"]);
    assert.deepEqual(result.dns["proxy-server-nameserver"], expectedDomestic);
    assert.deepEqual(result.dns["direct-nameserver"], expectedDomestic);
    assert.deepEqual(result.dns.nameserver, expectedDomestic);
    assert.deepEqual(result.dns["nameserver-policy"]["geosite:cn,private"], expectedDomestic);

    assert.deepEqual(result.dns.fallback, expectedFallback);
    assert.equal(
      result.dns.fallback.some((entry) => entry.includes("#Proxies")),
      false,
    );
    assert.deepEqual(result.dns["fallback-filter"], {
      geoip: true,
      "geoip-code": "CN",
      ipcidr: ["240.0.0.0/4", "0.0.0.0/32"],
    });
  });

  it("preserves unrelated subscription fields and deduplicates merged arrays", () => {
    const input = {
      hosts: { "internal.example": "10.0.0.2" },
      proxies: [{ name: "node-a", type: "trojan" }],
      "proxy-groups": [{ name: "Main", type: "select", proxies: ["node-a"] }],
      rules: ["MATCH,Main"],
      tun: {
        stack: "mixed",
        "dns-hijack": ["udp://1.1.1.1:53", "any:53"],
        "route-exclude-address": ["192.168.50.0/24", "100.64.0.0/10"],
      },
      dns: {
        listen: "127.0.0.1:1053",
        "fake-ip-range": "198.18.0.1/16",
        "fake-ip-filter": ["+.custom.example", "+.ts.net"],
      },
    };

    const result = runOverride(input);

    assert.deepEqual(result.hosts, input.hosts);
    assert.deepEqual(result.proxies, input.proxies);
    assert.deepEqual(result["proxy-groups"], input["proxy-groups"]);
    assert.deepEqual(result.rules, input.rules);
    assert.equal(result.tun.stack, "mixed");
    assert.equal(result.dns.listen, "127.0.0.1:1053");
    assert.equal(result.dns["fake-ip-range"], "198.18.0.1/16");

    assert.deepEqual(result.tun["dns-hijack"], ["udp://1.1.1.1:53", "any:53", "tcp://any:53"]);
    assert.deepEqual(result.tun["route-exclude-address"], [
      "192.168.50.0/24",
      "100.64.0.0/10",
      "fd7a:115c:a1e0::/48",
    ]);

    const fakeIpFilter = result.dns["fake-ip-filter"];
    assert.equal(fakeIpFilter[0], "+.custom.example");
    assert.equal(fakeIpFilter.filter((entry) => entry === "+.ts.net").length, 1);
  });

  it("replaces malformed non-array fields cleanly without throwing", () => {
    const result = runOverride({
      tun: {
        "dns-hijack": "any:53",
        "route-exclude-address": "10.0.0.0/8",
      },
      dns: {
        "fake-ip-filter": null,
      },
    });

    assert.deepEqual(result.tun["dns-hijack"], ["any:53", "tcp://any:53"]);
    assert.deepEqual(result.tun["route-exclude-address"], ["100.64.0.0/10", "fd7a:115c:a1e0::/48"]);
    assert.ok(result.dns["fake-ip-filter"].includes("localhost"));
    assert.ok(result.dns["fake-ip-filter"].includes("+.ts.net"));
  });

  it("keeps domestic DNS lists isolated when a caller mutates one field", () => {
    const expectedDomestic = [
      "https://223.5.5.5/dns-query",
      "https://120.53.53.53/dns-query",
      "tls://223.5.5.5",
      "tls://120.53.53.53",
    ];
    const result = runOverride({});

    result.dns.nameserver.push("https://1.0.0.1/dns-query");
    result.dns["proxy-server-nameserver"].push("https://2.0.0.2/dns-query");
    result.dns["direct-nameserver"].push("https://3.0.0.3/dns-query");

    assert.deepEqual(result.dns.nameserver, [...expectedDomestic, "https://1.0.0.1/dns-query"]);
    assert.deepEqual(result.dns["proxy-server-nameserver"], [
      ...expectedDomestic,
      "https://2.0.0.2/dns-query",
    ]);
    assert.deepEqual(result.dns["direct-nameserver"], [
      ...expectedDomestic,
      "https://3.0.0.3/dns-query",
    ]);
    assert.deepEqual(result.dns["nameserver-policy"]["geosite:cn,private"], expectedDomestic);
  });

  it("routes local, Tailscale, captive-portal, and RFC1918 reverse domains to system and bypasses fake-ip", () => {
    const result = runOverride({});
    const domains = [
      "localhost",
      "+.ts.net",
      "+.captive.apple.com",
      "+.10.in-addr.arpa",
      "+.16.172.in-addr.arpa",
      "+.31.172.in-addr.arpa",
      "+.168.192.in-addr.arpa",
      "+.254.169.in-addr.arpa",
    ];

    domains.forEach((domain) => {
      assert.deepEqual(
        result.dns["nameserver-policy"][domain],
        ["system"],
        `nameserver-policy[${domain}] should use ["system"]`,
      );
      assert.ok(
        result.dns["fake-ip-filter"].includes(domain),
        `fake-ip-filter should include ${domain}`,
      );
    });
  });

  it("bypasses fake-ip for public NTP, STUN, Apple OTA, and loopback domains without routing them to system DNS", () => {
    const result = runOverride({});
    const bypassDomains = [
      "time.*.apple.com",
      "time1.*.com",
      "ntp7.*.com",
      "+.pool.ntp.org",
      "stun.*.*",
      "+.stun.*.*",
      "swscan.apple.com",
      "mesu.apple.com",
      "localhost.ptlogin2.qq.com",
      "+.steamloopback.host",
      "+.plex.direct",
    ];
    const removedDomains = [
      "+.app.plex.tv",
      "+.setapp.click",
      "injections.adguard.org",
      "local.adguard.org",
      "+.etxr",
      "+.amplifi.lan",
    ];

    bypassDomains.forEach((domain) => {
      assert.ok(
        result.dns["fake-ip-filter"].includes(domain),
        `fake-ip-filter should include ${domain}`,
      );
      assert.equal(
        Object.hasOwn(result.dns["nameserver-policy"], domain),
        false,
        `nameserver-policy must not route ${domain} to system DNS`,
      );
    });

    removedDomains.forEach((domain) => {
      assert.equal(
        Object.hasOwn(result.dns["nameserver-policy"], domain),
        false,
        `nameserver-policy must not include removed domain ${domain}`,
      );
      assert.equal(
        result.dns["fake-ip-filter"].includes(domain),
        false,
        `fake-ip-filter must not include removed domain ${domain}`,
      );
    });
  });

  it("overrides unsafe subscription ipv6 and dns policy settings", () => {
    const result = runOverride({
      ipv6: true,
      dns: {
        listen: "   ",
        ipv6: true,
        "enhanced-mode": "redir-host",
        "fake-ip-range": "",
        "fake-ip-filter-mode": "whitelist",
        "respect-rules": true,
      },
    });

    assert.equal(result.ipv6, false);
    assert.equal(result.dns.listen, "127.0.0.1:7874");
    assert.equal(result.dns.ipv6, false);
    assert.equal(result.dns["enhanced-mode"], "fake-ip");
    assert.equal(result.dns["fake-ip-range"], "198.18.0.0/15");
    assert.equal(result.dns["fake-ip-filter-mode"], "blacklist");
    assert.equal(result.dns["respect-rules"], false);
  });
});
