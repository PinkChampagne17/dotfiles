// Sources & references:
// - https://clashparty.org/docs/guide/override/javascript
// - https://wiki.metacubex.one/en/config/
// - https://github.com/SukkaW/Surge
const CN_DOH_DOT = [
  "https://223.5.5.5/dns-query",
  "https://120.53.53.53/dns-query",
  "tls://223.5.5.5",
  "tls://120.53.53.53",
];

const GLOBAL_DOH = ["https://1.1.1.1/dns-query#RULES", "https://8.8.8.8/dns-query#RULES"];

const TAILSCALE_CIDRS = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];

const TUN_DNS_HIJACK = ["any:53", "tcp://any:53"];

const RFC1918_REVERSE_DOMAINS = [
  "+.10.in-addr.arpa",
  ...Array.from({ length: 16 }, (_, index) => `+.${16 + index}.172.in-addr.arpa`),
  "+.168.192.in-addr.arpa",
  "+.254.169.in-addr.arpa",
];

// Local, router, Tailscale, and captive-portal domains (adapted from SukkaW)
const LOCAL_DOMAINS = [
  "localhost",
  "+.lan",
  "+.local",
  "+.localdomain",
  "+.home.arpa",
  "+.ts.net",
  "*.m2m",
  "+._hotspot_.m2m",
  "*.bogon",
  "+._adb-tls-connect._tcp",
  "+.captive.apple.com",
  "+.msftconnecttest.com",
  "+.msftncsi.com",
  "+.securelogin.com.cn",
  "+.hotspot.cslwifi.com",
  "+.instant.arubanetworks.com",
  "+.setmeup.arubanetworks.com",
  "+.router.asus.com",
  "+.repeater.asus.com",
  "+.asusrouter.com",
  "+.routerlogin.net",
  "+.routerlogin.com",
  "+.tendawifi.com",
  "+.tplinkwifi.net",
  "+.tplogin.cn",
  "+.tplinkap.net",
  "+.tplinkeap.net",
  "+.tplinkmodem.net",
  "+.tplinkplclogin.net",
  "+.tplinkrepeater.net",
  "+.miwifi.com",
  "+.zte.home",
  "*.ui.direct",
  "unifi",
  "+.hiwifi.com",
  "+.huaweimobilewifi.com",
  "+.my.router",
  "+.phicomm.me",
  "+.router.ctc",
  "+.peiluyou.com",
  "+.airbox.home",
  "+.arcor.easybox",
  "+.aterm.me",
  "+.bthub.home",
  "+.bthomehub.home",
  "+.congstar.box",
  "+.connect.box",
  "+.console.gl-inet.com",
  "+.easy.box",
  "+.fritz.box",
  "+.fritz.nas",
  "+.fritz.repeater",
  "+.giga.cube",
  "+.hi.link",
  "+.hitronhub.home",
  "+.homerouter.cpe",
  "+.myfritz.box",
  "+.mobile.hotspot",
  "+.ntt.setup",
  "+.pi.hole",
  "+.samsung.router",
  "+.speedport.ip",
  "+.web.setup",
  "+.web.setup.home",
  ...RFC1918_REVERSE_DOMAINS,
];

// Public domains that break under fake-ip (NTP, STUN, Apple OTA, loopback callbacks).
// Keep these out of LOCAL_DOMAINS so they still resolve via encrypted DoH/DoT instead of system DNS.
const FAKE_IP_BYPASS_DOMAINS = [
  "time.*.com",
  "time.*.gov",
  "time.*.edu.cn",
  "time.*.apple.com",
  ...Array.from({ length: 7 }, (_, index) => `time${index + 1}.*.com`),
  "ntp.*.com",
  ...Array.from({ length: 7 }, (_, index) => `ntp${index + 1}.*.com`),
  "*.time.edu.cn",
  "*.ntp.org.cn",
  "+.pool.ntp.org",
  "time1.cloud.tencent.com",
  "stun.*.*",
  "stun.*.*.*",
  "+.stun.*.*",
  "+.stun.*.*.*",
  "swscan.apple.com",
  "mesu.apple.com",
  "localhost.ptlogin2.qq.com",
  "localhost.sec.qq.com",
  "+.steamloopback.host",
  "+.plex.direct",
];

const readNonEmptyString = (value, fallback) => {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback;
};

function main(config) {
  const existingDns = config.dns || {};
  const existingFakeIpFilter = Array.isArray(existingDns["fake-ip-filter"])
    ? existingDns["fake-ip-filter"]
    : [];
  const existingTun = config.tun || {};
  const existingDnsHijack = Array.isArray(existingTun["dns-hijack"])
    ? existingTun["dns-hijack"]
    : [];
  const existingRouteExclude = Array.isArray(existingTun["route-exclude-address"])
    ? existingTun["route-exclude-address"]
    : [];

  const localPolicy = Object.fromEntries(LOCAL_DOMAINS.map((domain) => [domain, ["system"]]));
  const nameserverPolicy = {
    ...localPolicy,
    "geosite:cn,private": [...CN_DOH_DOT],
  };

  // Clash Party overwrites top-level core/tun/geo fields from mihomo.yaml after running JS overrides.
  // Keep these here for plain Mihomo / other clients, and mirror them in Clash Party's mihomo.yaml.
  config.ipv6 = false;
  config["tcp-concurrent"] = true;
  config["geo-auto-update"] = true;
  config.tun = {
    ...existingTun,
    "dns-hijack": Array.from(new Set([...existingDnsHijack, ...TUN_DNS_HIJACK])),
    "route-exclude-address": Array.from(new Set([...existingRouteExclude, ...TAILSCALE_CIDRS])),
  };
  config.dns = {
    ...existingDns,
    enable: true,
    listen: readNonEmptyString(existingDns.listen, "127.0.0.1:7874"),
    ipv6: false,
    "enhanced-mode": "fake-ip",
    "fake-ip-range": readNonEmptyString(existingDns["fake-ip-range"], "198.18.0.0/15"),
    "fake-ip-filter-mode": "blacklist",
    "respect-rules": false,
    "use-hosts": true,
    "use-system-hosts": true,
    "default-nameserver": ["223.5.5.5", "119.29.29.29"],
    "proxy-server-nameserver": [...CN_DOH_DOT],
    "direct-nameserver": [...CN_DOH_DOT],
    nameserver: [...CN_DOH_DOT],
    fallback: [...GLOBAL_DOH],
    "fallback-filter": {
      geoip: true,
      "geoip-code": "CN",
      ipcidr: ["240.0.0.0/4", "0.0.0.0/32"],
    },
    "nameserver-policy": nameserverPolicy,
    "fake-ip-filter": Array.from(
      new Set([...existingFakeIpFilter, ...LOCAL_DOMAINS, ...FAKE_IP_BYPASS_DOMAINS]),
    ),
  };

  return config;
}
