# Zed Memory Watchdog

A macOS `launchd` watchdog that monitors Zed memory usage and restarts Zed gracefully when usage crosses configured limits.

## Why This Exists

Long-running Zed sessions on macOS can leak or retain large amounts of physical memory. In practice, the main Zed process can exceed 11 GiB and the full process tree (including language servers) can grow past 20 GiB. This growth causes macOS memory pressure, heavy swap usage, and system slowdowns.

Zed restores open workspaces cleanly after a normal quit. A background restart reclaims memory and preserves open workspaces. This watchdog automates that workaround until upstream Zed fixes the underlying memory growth.

## Design Decisions

- **Measure `phys_footprint`, not RSS**: The watchdog runs `/usr/bin/footprint --noCategories --json` on the main Zed process and all descendant processes. `phys_footprint` matches macOS Activity Monitor and reflects real memory pressure better than RSS.
- **Avoid interrupting active work**: If Zed is frontmost (`NSWorkspace`) and HID idle time (`CGEventSourceSecondsSinceLastEventType`) is below 5 minutes, the watchdog defers the restart. It sends a macOS notification instead.
- **Never force-kill**: The watchdog requests a graceful quit through AppleScript (`dev.zed.Zed`). If Zed does not exit within 15 seconds (for example, because of unsaved changes), the watchdog aborts the restart and notifies you.
- **Keep runtime files ephemeral**: Cooldown state (`state.json`) and logs (`launchd.log`) live under `os.tmpdir()/zed-memory-watchdog`. The watchdog does not write runtime files into this repository.

## Default Policy

| Setting                | Default  | Env Override                            |
| ---------------------- | -------- | --------------------------------------- |
| Main process threshold | `8 GiB`  | `ZED_WATCHDOG_MAIN_THRESHOLD_GIB`       |
| Process tree threshold | `16 GiB` | `ZED_WATCHDOG_TREE_THRESHOLD_GIB`       |
| Restart cooldown       | `60m`    | `ZED_WATCHDOG_RESTART_COOLDOWN_MINUTES` |
| Notification cooldown  | `15m`    | `ZED_WATCHDOG_NOTIFY_COOLDOWN_MINUTES`  |
| Active idle threshold  | `5m`     | `ZED_WATCHDOG_ACTIVE_IDLE_MINUTES`      |
| Graceful quit timeout  | `15s`    | `ZED_WATCHDOG_QUIT_TIMEOUT_SECONDS`     |
| `launchd` interval     | `1h`     | —                                       |

## Usage

From the repository root:

- `task macos:launchd:sync`: Reload the `LaunchAgent` while keeping existing state and logs.
- `task zed-watchdog:dry-run`: Run one check without quitting, relaunching, or notifying.
- `task zed-watchdog:test`: Run TypeScript type checks and unit tests.
- `task macos:launchd:clean`: Unload and remove repo-managed `LaunchAgent` files and temp data.
