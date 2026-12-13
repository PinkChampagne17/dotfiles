/**
 * Verify Mihomo Party override configuration, DNS upstream selection, and live network routing.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Resolver } from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import tls from "node:tls";
import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";
import * as v from "valibot";
import { parse as parseYaml } from "yaml";

const getDefaultPaths = (): { bin: string; partyDir: string } => {
  switch (process.platform) {
    case "darwin":
      return {
        bin: "/Applications/Clash Party.app/Contents/Resources/sidecar/mihomo",
        partyDir: path.join(os.homedir(), "Library/Application Support/mihomo-party"),
      };
    case "win32":
      return {
        bin: path.join(
          process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData/Local"),
          "Programs/Clash Party/resources/sidecar/mihomo.exe",
        ),
        partyDir: path.join(
          process.env.APPDATA ?? path.join(os.homedir(), "AppData/Roaming"),
          "mihomo-party",
        ),
      };
    default:
      return {
        bin: "/opt/clash-party/resources/sidecar/mihomo",
        partyDir: path.join(
          process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"),
          "mihomo-party",
        ),
      };
  }
};

const DEFAULT_PATHS = getDefaultPaths();
const MIHOMO_BIN = process.env.MIHOMO_BIN ?? DEFAULT_PATHS.bin;
const MIHOMO_PARTY_DIR = process.env.MIHOMO_PARTY_DIR ?? DEFAULT_PATHS.partyDir;
const WORK_DIR = path.join(MIHOMO_PARTY_DIR, "work");
const CONFIG_PATH = path.join(WORK_DIR, "config.yaml");
const PROFILE_INDEX_PATH = path.join(MIHOMO_PARTY_DIR, "profile.yaml");
const PROFILES_DIR = path.join(MIHOMO_PARTY_DIR, "profiles");
const OVERRIDE_INDEX_PATH = path.join(MIHOMO_PARTY_DIR, "override.yaml");
const OVERRIDES_DIR = path.join(MIHOMO_PARTY_DIR, "override");
const REPO_OVERRIDE_PATH = path.resolve(import.meta.dirname, "override.js");

const DOMESTIC_UPSTREAMS = ["223.5.5.5", "120.53.53.53"];
const GLOBAL_UPSTREAMS = ["1.1.1.1", "8.8.8.8"];
const TAILSCALE_CIDRS = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];

// RFC 1035 wireformat query: ID=0xabcd, RD=1, QDCOUNT=1, QNAME=www.qq.com, QTYPE=A, QCLASS=IN
const DNS_WIRE_QUERY_QQ_A = Buffer.from(
  "abcd010000010000000000000377777702717103636f6d0000010001",
  "hex",
);

const DnsAnswerSchema = v.object({
  name: v.optional(v.string()),
  type: v.optional(v.number()),
  TTL: v.optional(v.number()),
  data: v.optional(v.string()),
});

const DnsQueryResponseSchema = v.object({
  Status: v.optional(v.number()),
  Answer: v.optional(v.array(DnsAnswerSchema)),
});

const MihomoRuntimeConfigSchema = v.object({
  mode: v.string(),
});

const MihomoLogEventSchema = v.object({
  type: v.optional(v.string()),
  payload: v.optional(v.string()),
});

const MergedConfigSchema = v.object({
  "mixed-port": v.optional(v.number()),
  "tcp-concurrent": v.optional(v.boolean()),
  "geo-auto-update": v.optional(v.boolean()),
  "external-controller": v.optional(v.string()),
  secret: v.optional(v.string()),
  tun: v.optional(
    v.object({
      "route-exclude-address": v.optional(v.array(v.string())),
    }),
  ),
  dns: v.object({
    listen: v.optional(v.string()),
    "default-nameserver": v.array(v.string()),
    "proxy-server-nameserver": v.array(v.string()),
    "direct-nameserver": v.optional(v.array(v.string())),
    nameserver: v.array(v.string()),
    fallback: v.array(v.string()),
    "fallback-filter": v.record(v.string(), v.unknown()),
    "nameserver-policy": v.record(v.string(), v.union([v.string(), v.array(v.string())])),
    "fake-ip-filter": v.optional(v.array(v.string())),
  }),
  hosts: v.optional(v.record(v.string(), v.unknown())),
});

const ProfileIndexSchema = v.object({
  current: v.string(),
});

const ProfileHostsSchema = v.object({
  hosts: v.optional(v.record(v.string(), v.unknown())),
});

const OverrideIndexSchema = v.object({
  items: v.optional(
    v.array(
      v.object({
        id: v.string(),
        name: v.optional(v.string()),
        ext: v.optional(v.string()),
        global: v.optional(v.boolean()),
      }),
    ),
  ),
});

type MergedConfig = v.InferOutput<typeof MergedConfigSchema>;
type DnsQueryResponse = v.InferOutput<typeof DnsQueryResponseSchema>;

type ControllerTarget =
  | { kind: "unix"; socketPath: string; secret?: string }
  | { kind: "pipe"; pipePath: string; secret?: string }
  | { kind: "tcp"; baseUrl: string; secret?: string };

const readActiveOverridePath = (): string => {
  const rawIndex = parseYaml(fs.readFileSync(OVERRIDE_INDEX_PATH, "utf8")) as unknown;
  const { items = [] } = v.parse(OverrideIndexSchema, rawIndex);
  const globalJsOverrides = items.filter((item) => item.ext === "js" && item.global === true);
  const active =
    globalJsOverrides.find((item) => item.name === "override.js") ?? globalJsOverrides[0];
  if (!active) {
    throw new Error(`No global JS override found in ${OVERRIDE_INDEX_PATH}`);
  }
  return path.join(OVERRIDES_DIR, `${active.id}.js`);
};

const readMergedConfig = (): MergedConfig => {
  const rawConfig = parseYaml(fs.readFileSync(CONFIG_PATH, "utf8")) as unknown;
  return v.parse(MergedConfigSchema, rawConfig);
};

const readActiveProfileHosts = (): Record<string, unknown> => {
  const rawIndex = parseYaml(fs.readFileSync(PROFILE_INDEX_PATH, "utf8")) as unknown;
  const { current } = v.parse(ProfileIndexSchema, rawIndex);
  const profilePath = path.join(PROFILES_DIR, `${current}.yaml`);
  const rawProfile = parseYaml(fs.readFileSync(profilePath, "utf8")) as unknown;
  const profile = v.parse(ProfileHostsSchema, rawProfile);
  return profile.hosts ?? {};
};

const probeDohEndpoint = async (url: string): Promise<void> => {
  const res = await undiciFetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/dns-message",
      accept: "application/dns-message",
    },
    body: DNS_WIRE_QUERY_QQ_A,
    signal: AbortSignal.timeout(5000),
  });
  const responseBytes = Buffer.from(await res.arrayBuffer());
  assert.equal(res.status, 200, `DoH ${url} returned HTTP ${res.status}`);
  assert.ok(responseBytes.length >= 12, `DoH ${url} returned truncated DNS payload`);
  const rcode = (responseBytes[3] ?? 0) & 0x0f;
  assert.equal(rcode, 0, `DoH ${url} returned DNS RCODE ${rcode}`);
};

const probeDotEndpoint = async (rawUrl: string): Promise<void> => {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 853;
  const framedQuery = Buffer.allocUnsafe(2 + DNS_WIRE_QUERY_QQ_A.length);
  framedQuery.writeUInt16BE(DNS_WIRE_QUERY_QQ_A.length, 0);
  DNS_WIRE_QUERY_QQ_A.copy(framedQuery, 2);

  const responsePayload = await new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const settleResolve = (value: Buffer): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
    const settleReject = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    };

    const chunks: Buffer[] = [];
    const socket = tls.connect({ host, port, timeout: 5000 }, () => {
      if (!socket.authorized) {
        socket.destroy();
        settleReject(new Error(`DoT ${rawUrl} TLS certificate unauthorized`));
        return;
      }
      socket.write(framedQuery);
    });

    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      const combined = Buffer.concat(chunks);
      if (combined.length < 2) {
        return;
      }
      const expectedLength = combined.readUInt16BE(0);
      if (combined.length >= 2 + expectedLength) {
        socket.end();
        settleResolve(combined.subarray(2, 2 + expectedLength));
      }
    });
    socket.on("timeout", () => {
      socket.destroy();
      settleReject(new Error(`DoT ${rawUrl} timed out`));
    });
    socket.on("error", (err) => {
      settleReject(new Error(`DoT ${rawUrl} failed: ${err.message}`));
    });
    socket.on("end", () => {
      if (!settled) {
        socket.destroy();
        settleReject(new Error(`DoT ${rawUrl} closed before returning a complete DNS response`));
      }
    });
    socket.on("close", () => {
      if (!settled) {
        settleReject(new Error(`DoT ${rawUrl} closed before returning a complete DNS response`));
      }
    });
  });

  assert.ok(responsePayload.length >= 12, `DoT ${rawUrl} returned truncated DNS payload`);
  const rcode = (responsePayload[3] ?? 0) & 0x0f;
  assert.equal(rcode, 0, `DoT ${rawUrl} returned DNS RCODE ${rcode}`);
};

const isFakeIp = (ip: string): boolean => {
  const octets = ip.split(".").map((part) => Number(part));
  return octets.length === 4 && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
};

const resolveIpv4 = async (
  dnsServer: string,
  domain: string,
  allowNotFound = false,
): Promise<string[]> => {
  const resolver = new Resolver();
  resolver.setServers([dnsServer]);
  try {
    return await resolver.resolve4(domain);
  } catch (err: unknown) {
    if (
      allowNotFound &&
      err instanceof Error &&
      "code" in err &&
      (err.code === "ENOTFOUND" || err.code === "ENODATA" || err.code === "ESERVFAIL")
    ) {
      return [];
    }
    throw err;
  }
};

const normalizeControllerUrl = (raw: string): string => {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.hostname === "0.0.0.0") {
    parsed.hostname = "127.0.0.1";
  }
  return parsed.toString().replace(/\/+$/, "");
};

const discoverUnixController = (secret?: string): ControllerTarget | undefined => {
  const output = execFileSync("ps", ["-ax", "-o", "args="], { encoding: "utf8" });
  const mihomoLine = output
    .split("\n")
    .find((line) => line.includes("/sidecar/mihomo") && line.includes("-ext-ctl-unix"));
  const match = mihomoLine?.match(/-ext-ctl-unix\s+(\S+)/);
  if (!match?.[1]) {
    return undefined;
  }
  return {
    kind: "unix",
    socketPath: match[1],
    ...(secret ? { secret } : {}),
  };
};

const resolveControllerTarget = (config: MergedConfig): ControllerTarget => {
  const secret = process.env.MIHOMO_CTL_SECRET ?? (config.secret || undefined);
  const secretField = secret ? { secret } : {};

  const envUrl = process.env.MIHOMO_CTL_URL?.trim();
  if (envUrl) {
    return {
      kind: "tcp",
      baseUrl: normalizeControllerUrl(envUrl),
      ...secretField,
    };
  }

  const envSocket = process.env.MIHOMO_CTL_SOCKET?.trim();
  if (envSocket) {
    if (process.platform === "win32" || envSocket.startsWith("\\\\.\\pipe\\")) {
      return { kind: "pipe", pipePath: envSocket, ...secretField };
    }
    return { kind: "unix", socketPath: envSocket, ...secretField };
  }

  const configController = config["external-controller"]?.trim();
  const tcpFallback = (): ControllerTarget | undefined => {
    if (!configController) {
      return undefined;
    }
    return {
      kind: "tcp",
      baseUrl: normalizeControllerUrl(configController),
      ...secretField,
    };
  };

  switch (process.platform) {
    case "darwin":
    case "linux": {
      const discovered = discoverUnixController(secret) ?? tcpFallback();
      if (!discovered) {
        throw new Error(
          "Active Mihomo controller not found. Start Clash Party or set MIHOMO_CTL_SOCKET / MIHOMO_CTL_URL.",
        );
      }
      return discovered;
    }
    case "win32": {
      const fallback = tcpFallback();
      if (!fallback) {
        throw new Error(
          "Automatic controller discovery is not implemented on win32 yet. Set MIHOMO_CTL_SOCKET (named pipe) or MIHOMO_CTL_URL.",
        );
      }
      return fallback;
    }
    default: {
      const fallback = tcpFallback();
      if (!fallback) {
        throw new Error(
          `Automatic controller discovery is unsupported on platform "${process.platform}". Set MIHOMO_CTL_SOCKET or MIHOMO_CTL_URL.`,
        );
      }
      return fallback;
    }
  }
};

const createControllerSession = (
  target: ControllerTarget,
): {
  baseUrl: string;
  headers: Record<string, string>;
  dispatcher?: Agent;
  close: () => Promise<void>;
} => {
  const headers: Record<string, string> = target.secret
    ? { authorization: `Bearer ${target.secret}` }
    : {};

  if (target.kind === "tcp") {
    return {
      baseUrl: target.baseUrl,
      headers,
      close: async () => {},
    };
  }

  const socketPath = target.kind === "unix" ? target.socketPath : target.pipePath;
  const agent = new Agent({ connect: { socketPath } });
  return {
    baseUrl: "http://localhost",
    headers,
    dispatcher: agent,
    close: async () => {
      await agent.destroy();
    },
  };
};

const createLineSplitStream = (): TransformStream<string, string> => {
  let remainder = "";
  return new TransformStream<string, string>({
    transform(chunk, controller) {
      const lines = (remainder + chunk).split("\n");
      remainder = lines.pop() ?? "";
      lines
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .forEach((line) => {
          controller.enqueue(line);
        });
    },
    flush(controller) {
      const trailing = remainder.trim();
      if (trailing.length > 0) {
        controller.enqueue(trailing);
      }
    },
  });
};

const resolveProxyUrl = (config: MergedConfig): string => {
  const envProxyUrl = process.env.MIHOMO_PROXY_URL?.trim();
  if (envProxyUrl) {
    return envProxyUrl;
  }
  const mixedPort = config["mixed-port"] ?? 7890;
  return `http://127.0.0.1:${mixedPort}`;
};

const normalizeDnsServer = (listen: string): string => {
  const trimmed = listen.trim();
  if (trimmed.startsWith(":")) {
    return `127.0.0.1${trimmed}`;
  }
  if (trimmed.startsWith("0.0.0.0:")) {
    return `127.0.0.1:${trimmed.slice("0.0.0.0:".length)}`;
  }
  if (trimmed.startsWith("[::]:")) {
    return `127.0.0.1:${trimmed.slice("[::]:".length)}`;
  }
  return trimmed;
};

const fetchRuntimeConfig = async (
  target: ControllerTarget,
): Promise<v.InferOutput<typeof MihomoRuntimeConfigSchema>> => {
  const session = createControllerSession(target);
  try {
    const res = await undiciFetch(`${session.baseUrl}/configs`, {
      headers: session.headers,
      ...(session.dispatcher ? { dispatcher: session.dispatcher } : {}),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Mihomo /configs returned HTTP ${res.status}`);
    }
    return v.parse(MihomoRuntimeConfigSchema, await res.json());
  } finally {
    await session.close();
  }
};

const flushDnsCache = async (target: ControllerTarget): Promise<void> => {
  const session = createControllerSession(target);
  try {
    const res = await undiciFetch(`${session.baseUrl}/cache/dns/flush`, {
      method: "POST",
      headers: session.headers,
      ...(session.dispatcher ? { dispatcher: session.dispatcher } : {}),
    });
    if (!res.ok) {
      throw new Error(`Mihomo /cache/dns/flush returned HTTP ${res.status}`);
    }
    await res.body?.cancel();
  } finally {
    await session.close();
  }
};

const queryDns = async (
  target: ControllerTarget,
  domain: string,
  qtype = "A",
): Promise<DnsQueryResponse> => {
  const session = createControllerSession(target);
  try {
    const query = new URLSearchParams({ name: domain, type: qtype }).toString();
    const res = await undiciFetch(`${session.baseUrl}/dns/query?${query}`, {
      headers: session.headers,
      ...(session.dispatcher ? { dispatcher: session.dispatcher } : {}),
    });
    if (!res.ok) {
      throw new Error(`Mihomo /dns/query returned HTTP ${res.status}`);
    }
    return v.parse(DnsQueryResponseSchema, await res.json());
  } finally {
    await session.close();
  }
};

const captureMihomoLogs = async <T>(
  target: ControllerTarget,
  level: string,
  action: () => Promise<T>,
  until: (logs: readonly string[]) => boolean,
  timeoutMs = 5000,
): Promise<{ logs: string[]; result: T }> => {
  const session = createControllerSession(target);
  const controller = new AbortController();
  const logs: string[] = [];
  let resolveMatched: (() => void) | undefined;
  let streamDone: Promise<void> | undefined;
  let streamError: unknown;

  const matched = new Promise<void>((resolve) => {
    resolveMatched = resolve;
  });

  try {
    const res = await undiciFetch(`${session.baseUrl}/logs?level=${encodeURIComponent(level)}`, {
      headers: session.headers,
      ...(session.dispatcher ? { dispatcher: session.dispatcher } : {}),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`Mihomo /logs returned HTTP ${res.status}`);
    }

    streamDone = res.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(createLineSplitStream())
      .pipeTo(
        new WritableStream<string>({
          write(line) {
            const event = v.parse(MihomoLogEventSchema, JSON.parse(line));
            if (event.payload) {
              logs.push(event.payload);
              if (until(logs)) {
                resolveMatched?.();
              }
            }
          },
        }),
      )
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === "AbortError") {
          return;
        }
        streamError = err;
        resolveMatched?.();
      });

    const result = await action();

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!until(logs) && streamError === undefined) {
        await Promise.race([
          matched,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]);
      }
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }

    controller.abort();
    await streamDone;
    if (streamError !== undefined) {
      throw streamError;
    }
    return { logs, result };
  } finally {
    controller.abort();
    await streamDone;
    await session.close();
  }
};

const fetchViaProxy = async (proxyUrl: string, url: string): Promise<number> => {
  const proxyAgent = new ProxyAgent(proxyUrl);
  try {
    const res = await undiciFetch(url, {
      dispatcher: proxyAgent,
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    return res.status;
  } finally {
    await proxyAgent.destroy();
  }
};

describe("Mihomo Party override verification", () => {
  it("keeps active Clash Party override synced with repo override.js", () => {
    const activeOverridePath = readActiveOverridePath();
    const activeContent = fs.readFileSync(activeOverridePath, "utf8");
    const repoContent = fs.readFileSync(REPO_OVERRIDE_PATH, "utf8");
    assert.equal(
      activeContent,
      repoContent,
      `Active override ${activeOverridePath} drifted from ${REPO_OVERRIDE_PATH}`,
    );
  });

  it("validates merged config syntax with mihomo -t", () => {
    assert.doesNotThrow(() => {
      execFileSync(MIHOMO_BIN, ["-t", "-d", WORK_DIR], { encoding: "utf8" });
    });
  });

  it("merges override keys and preserves subscription hosts in work/config.yaml", () => {
    const config = readMergedConfig();
    const activeProfileHosts = readActiveProfileHosts();

    assert.equal(config["tcp-concurrent"], true, "tcp-concurrent should be enabled");
    assert.equal(config["geo-auto-update"], true, "geo-auto-update should be enabled");
    const routeExclude = config.tun?.["route-exclude-address"] ?? [];
    TAILSCALE_CIDRS.forEach((cidr) => {
      assert.ok(
        routeExclude.includes(cidr),
        `tun.route-exclude-address should include Tailscale CIDR ${cidr}`,
      );
    });
    assert.ok(
      config.dns["default-nameserver"].length > 0,
      "default-nameserver should not be empty",
    );
    assert.equal(
      config.dns["proxy-server-nameserver"].includes("udp://127.0.0.1:7874"),
      false,
      "proxy-server-nameserver must not contain self-loop udp://127.0.0.1:7874",
    );
    assert.ok(
      (config.dns["direct-nameserver"] ?? []).length > 0,
      "direct-nameserver should be configured",
    );
    assert.ok(
      config.dns.fallback.includes("https://1.1.1.1/dns-query#RULES"),
      "fallback should include 1.1.1.1#RULES",
    );
    assert.ok(
      config.dns.fallback.includes("https://8.8.8.8/dns-query#RULES"),
      "fallback should include 8.8.8.8#RULES",
    );
    assert.equal(
      config.dns.fallback.some((entry) => entry.includes("#Proxies")),
      false,
      "fallback must not hardcode subscription-specific #Proxies",
    );
    assert.ok(
      Object.hasOwn(config.dns["nameserver-policy"], "geosite:cn,private"),
      "nameserver-policy should include geosite:cn,private",
    );
    assert.ok(
      Object.hasOwn(config.dns["nameserver-policy"], "+.ts.net"),
      "nameserver-policy should include +.ts.net",
    );
    assert.ok(
      Object.hasOwn(config.dns["nameserver-policy"], "+.168.192.in-addr.arpa"),
      "nameserver-policy should include +.168.192.in-addr.arpa",
    );
    assert.ok(
      (config.dns["fake-ip-filter"] ?? []).includes("+.ts.net"),
      "fake-ip-filter should include +.ts.net",
    );
    assert.deepEqual(
      config.hosts ?? {},
      activeProfileHosts,
      "subscription hosts should be preserved from active profile",
    );
  });

  it("responds cleanly from every configured domestic DoH/DoT upstream", async () => {
    const config = readMergedConfig();
    const uniqueUpstreams = Array.from(
      new Set([
        ...config.dns.nameserver,
        ...(config.dns["direct-nameserver"] ?? []),
        ...config.dns["proxy-server-nameserver"],
      ]),
    ).filter((server) => !server.includes("#"));

    assert.ok(uniqueUpstreams.length > 0, "Expected at least one domestic DoH/DoT upstream");

    await Promise.all(
      uniqueUpstreams.map(async (server) => {
        if (server.startsWith("https://")) {
          await probeDohEndpoint(server);
          return;
        }
        if (server.startsWith("tls://")) {
          await probeDotEndpoint(server);
          return;
        }
        assert.fail(`Unexpected non-DoH/DoT domestic upstream: ${server}`);
      }),
    );
  });

  it("bypasses fake-ip for local domains and assigns fake-ip to regular domains", async () => {
    const config = readMergedConfig();
    const dnsListen = config.dns.listen;
    assert.ok(dnsListen, "dns.listen should be configured in work/config.yaml");
    const dnsServer = normalizeDnsServer(dnsListen);

    const [regularIps, localhostIps, captiveIps, tailscaleIps] = await Promise.all([
      resolveIpv4(dnsServer, "www.google.com"),
      resolveIpv4(dnsServer, "localhost"),
      resolveIpv4(dnsServer, "captive.apple.com"),
      resolveIpv4(dnsServer, "example.ts.net", true),
    ]);

    assert.ok(
      regularIps.length > 0 && regularIps.every((ip) => isFakeIp(ip)),
      `Expected www.google.com to return fake-ip in 198.18.0.0/15, got ${regularIps.join(", ")}`,
    );
    assert.ok(
      localhostIps.includes("127.0.0.1"),
      `Expected localhost to resolve to 127.0.0.1, got ${localhostIps.join(", ")}`,
    );
    assert.ok(
      captiveIps.length > 0 && captiveIps.every((ip) => !isFakeIp(ip)),
      `Expected captive.apple.com to bypass fake-ip, got ${captiveIps.join(", ")}`,
    );
    assert.equal(
      tailscaleIps.some((ip) => isFakeIp(ip)),
      false,
      `Expected example.ts.net to bypass fake-ip, got ${tailscaleIps.join(", ")}`,
    );
  });

  it("resolves CN and Global domains via live /dns/query", async () => {
    const target = resolveControllerTarget(readMergedConfig());
    const targets: ReadonlyArray<readonly [string, string]> = [
      ["www.baidu.com", "CN"],
      ["www.taobao.com", "CN"],
      ["www.google.com", "Global"],
      ["github.com", "Global"],
    ];

    const isIpv4Answer = (
      ans: v.InferOutput<typeof DnsAnswerSchema>,
    ): ans is { type: 1; data: string } => {
      return ans.type === 1 && typeof ans.data === "string";
    };

    const results = await Promise.all(
      targets.map(async ([domain, label]) => {
        const data = await queryDns(target, domain, "A");
        const answers = (data.Answer ?? []).filter(isIpv4Answer).map((ans) => ans.data);
        return { domain, label, status: data.Status, answers };
      }),
    );

    results.forEach(({ domain, label, status, answers }) => {
      assert.equal(status, 0, `${label} domain ${domain} should return Status=0`);
      assert.ok(answers.length > 0, `${label} domain ${domain} should return A records`);
    });
  });

  it("routes CN DNS queries to domestic DoH/DoT and Global queries to 1.1.1.1/8.8.8.8 DoH", async () => {
    const target = resolveControllerTarget(readMergedConfig());
    const cnDomain = "www.qq.com";
    const globalDomain = "www.google.com";

    await flushDnsCache(target);

    const hasCnLog = (lines: readonly string[]): boolean => {
      return lines
        .filter((line) => line.includes(`[DNS] resolve ${cnDomain} `))
        .some((line) => DOMESTIC_UPSTREAMS.some((ip) => line.includes(ip)));
    };
    const hasGlobalLog = (lines: readonly string[]): boolean => {
      return lines
        .filter(
          (line) =>
            line.includes(`[DNS] ${globalDomain} -->`) ||
            line.includes(`[DNS] resolve ${globalDomain} `),
        )
        .some((line) => GLOBAL_UPSTREAMS.some((ip) => line.includes(ip)));
    };

    const { logs } = await captureMihomoLogs(
      target,
      "debug",
      async () => {
        await Promise.all([queryDns(target, cnDomain, "A"), queryDns(target, globalDomain, "A")]);
      },
      (lines) => hasCnLog(lines) && hasGlobalLog(lines),
    );

    const cnLogs = logs.filter((line) => line.includes(`[DNS] resolve ${cnDomain} `));
    assert.ok(hasCnLog(logs), `Expected ${cnDomain} to use domestic DoH/DoT`);
    assert.equal(
      cnLogs.some((line) => GLOBAL_UPSTREAMS.some((ip) => line.includes(ip))),
      false,
      `Expected ${cnDomain} not to use Global DoH`,
    );
    assert.ok(hasGlobalLog(logs), `Expected ${globalDomain} to use 1.1.1.1/8.8.8.8 DoH`);
  });

  it("routes CN traffic DIRECT and Global traffic through proxy", async () => {
    const config = readMergedConfig();
    const target = resolveControllerTarget(config);
    const proxyUrl = resolveProxyUrl(config);
    const runtimeConfig = await fetchRuntimeConfig(target);
    assert.equal(
      runtimeConfig.mode,
      "rule",
      `Expected Mihomo runtime mode to be "rule" before split-routing test, got "${runtimeConfig.mode}"`,
    );

    const hasCnRoute = (lines: readonly string[]): boolean => {
      return lines.some((line) => line.includes("www.baidu.com") && line.includes("using DIRECT"));
    };
    const hasGlobalRoute = (lines: readonly string[]): boolean => {
      return lines.some(
        (line) =>
          line.includes("www.google.com") &&
          line.includes("using ") &&
          !line.includes("using DIRECT"),
      );
    };

    const {
      logs,
      result: [baiduStatus, googleStatus],
    } = await captureMihomoLogs(
      target,
      "info",
      async () => {
        return Promise.all([
          fetchViaProxy(proxyUrl, "https://www.baidu.com"),
          fetchViaProxy(proxyUrl, "https://www.google.com/generate_204"),
        ]);
      },
      (lines) => hasCnRoute(lines) && hasGlobalRoute(lines),
    );

    assert.equal(baiduStatus, 200, "CN HTTPS request should return 200");
    assert.ok(hasCnRoute(logs), "CN traffic should route via DIRECT");

    assert.equal(googleStatus, 204, "Global HTTPS request should return 204");
    assert.ok(hasGlobalRoute(logs), "Global traffic should route via proxy");
  });
});
