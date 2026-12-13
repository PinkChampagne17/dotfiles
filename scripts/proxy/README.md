# Proxy Override & Verification

This directory holds the cross-platform Mihomo / Clash Party JavaScript override and its TypeScript verification suite.

- `override.js`: Configures DNS routing, fake-ip behavior, Tailscale route exclusions, and core defaults for any subscription profile.
- `override.test.ts`: Tests `override.js` in isolation inside `node:vm`.
- `verify.ts`: Verifies the active Clash Party override, merged `work/config.yaml`, upstream DoH/DoT health, fake-ip bypass, live DNS logs, and split traffic routing.

## Design Decisions

- **Split DNS routing**: `CN` and `geosite:cn,private` domains use domestic DoH/DoT (`223.5.5.5` and `120.53.53.53`). Fallback DNS uses `1.1.1.1` and `8.8.8.8` DoH with `#RULES` so queries follow Mihomo routing without hardcoding subscription proxy group names. Local, Tailscale, captive-portal, and RFC1918 reverse domains use `system` DNS and bypass fake-ip. Public fake-ip bypass domains (NTP, STUN, Apple OTA, loopback callbacks) stay in `fake-ip-filter` without routing to `system` DNS, so they resolve through encrypted DoH/DoT.
- **Explicit DNS and core defaults**: `override.js` sets `ipv6: false`, `respect-rules: false`, `enhanced-mode: "fake-ip"`, `fake-ip-filter-mode: "blacklist"`, `tcp-concurrent: true`, `geo-auto-update: true`, `tun.dns-hijack` (`any:53` and `tcp://any:53`), and Tailscale CIDRs in `tun.route-exclude-address`. These values prevent unsafe defaults from leaking when you switch subscriptions.
- **Clash Party precedence**: Clash Party overwrites top-level `ipv6`, `tcp-concurrent`, `geo-auto-update`, and `tun` fields from `mihomo.yaml` after it executes JS overrides. Keep those fields in `override.js` for standalone Mihomo, and mirror them in Clash Party settings when needed.

## Setup

On a new machine, link Clash Party to `scripts/proxy/override.js`:

1. Import `scripts/proxy/override.js` as a global JavaScript override in Clash Party.
2. Locate the generated `override/<id>.js` file inside the platform `mihomo-party` directory:
   - macOS: `~/Library/Application Support/mihomo-party`
   - Linux: `$XDG_CONFIG_HOME/mihomo-party`
   - Windows: `%APPDATA%\mihomo-party`
3. Replace that generated file with a symlink pointing to `scripts/proxy/override.js` in this repository.
4. Reload the profile in Clash Party.

## Environment Overrides

`verify.ts` reads these optional environment variables:

| Variable            | Default                                                          | Purpose                                                                        |
| ------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `MIHOMO_BIN`        | Platform Clash Party sidecar `mihomo` binary                     | Binary used for `mihomo -t -d <work>` syntax checks                            |
| `MIHOMO_PARTY_DIR`  | Platform `mihomo-party` data directory                           | Root directory for `work/config.yaml`, `profile.yaml`, and `override.yaml`     |
| `MIHOMO_CTL_URL`    | Unset                                                            | Explicit HTTP controller base URL (overrides socket discovery)                 |
| `MIHOMO_CTL_SOCKET` | Auto-discovered Unix socket on macOS/Linux                       | Unix socket path (macOS/Linux) or named pipe path (Windows) for the controller |
| `MIHOMO_CTL_SECRET` | `secret` from `work/config.yaml`                                 | Bearer token for the Mihomo controller API                                     |
| `MIHOMO_PROXY_URL`  | `http://127.0.0.1:<mixed-port>` from `work/config.yaml` (`7890`) | Proxy URL used by the live split-routing HTTP checks                           |

## Usage

From the repository root:

- `task proxy:test` (or `pnpm --filter proxy run test`): Run TypeScript type checks and isolated unit tests for `override.js`.
- `task proxy:verify` (or `pnpm --filter proxy run verify`): Run unit tests and live Clash Party / Mihomo checks.
- `pnpm --filter proxy run typecheck`: Run TypeScript type checks only.

You can also run `task test` and `task verify` directly inside `scripts/proxy/`.
