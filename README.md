# Pink Champagne's dotfiles

Personal dotfiles managed with [chezmoi](https://www.chezmoi.io/) and [Task](https://taskfile.dev/).

## Overview

- **OS Support**: macOS, Windows, NixOS, and Linux
- **Dotfile Engine**: chezmoi with modular templates and symlinks
- **Task Automation**: Taskfile for setup, updates, and maintenance
- **Toolchain**: proto for tool and language versioning
- **Shells**: Zsh, Nushell, and Starship prompt
- **Terminal and Editor**: Ghostty (Terminal), Zed (Editor)
- **AI Coding Agents**: Unified agent rules (`AGENTS.md`) and global skills

---

## Quickstart

### 1. Prerequisites

Install `chezmoi` and `task` with your package manager:

- **macOS**:
  ```bash
  brew install chezmoi go-task
  ```
- **Windows**:
  ```powershell
  winget install twpayne.chezmoi
  winget install Task.Task
  # or: scoop install chezmoi task
  ```
  > **Note (Windows Symlinks)**: `task apply` runs `sudo chezmoi apply --mode=symlink -v` to create symlinks, which assumes Windows `sudo` is enabled (**Settings → System → For developers → Enable sudo**, or `gsudo`). To run `chezmoi apply` directly without elevation, enable Windows **Developer Mode** instead.
- **NixOS and Linux**:
  ```bash
  nix-env -iA nixpkgs.chezmoi nixpkgs.go-task
  # or use your system package manager (pacman, apt)
  ```

You can also download prebuilt binaries from the official [chezmoi](https://www.chezmoi.io/install/) and [Task](https://taskfile.dev/installation/) installation guides.

### 2. Initialize and Apply

```bash
chezmoi init git@github.com:PinkChampagne17/dotfiles.git
task init
```

> **Note**:
>
> - `task init` opens `~/.config/chezmoi/chezmoi.toml` to configure local template variables (such as Git identities and API keys), then applies configurations and installs skills.
> - This repository uses chezmoi's native symlink mode (`mode = "symlink"`): static files in `home/` are applied as symlinks so edits take effect immediately, while `.tmpl` files are rendered as regular files. On Windows, `task apply` invokes `sudo chezmoi apply --mode=symlink -v`.

### 3. Migrating an Existing Machine

If this machine was initialized before `mode = "symlink"` was enabled, do **not** run `chezmoi init` blindly (it would overwrite local `[data]` variables in `~/.config/chezmoi/chezmoi.toml`). Instead, run:

```bash
# Preview changes first
task migrate-symlink-mode -- --dry-run

# Apply the migration
task migrate-symlink-mode
```

The migration script performs four steps safely:

1. Backs up `~/.config/chezmoi/chezmoi.toml` and sets `mode = "symlink"` while preserving local `[data]` and permissions.
2. Syncs `chezmoi`'s `configState` template SHA-256 hash so config-template drift warnings stop.
3. Applies dotfiles in symlink mode (`chezmoi apply --mode=symlink -v`, or with `sudo` on Windows).
4. Removes obsolete legacy copies under `~/mydotfiles/` while preserving any non-empty directories.

---

## Daily Workflows

| Command                         | Description                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------- |
| `task` / `task apply`           | Apply chezmoi changes, sync npm config, skills, launchd agents, and macOS default apps |
| `task init`                     | Run initial setup (edit config, install dependencies, and apply)                       |
| `task macos:apply`              | _(macOS only)_ Sync `launchd` agents and set Zed as the default app for code files     |
| `task macos:default-apps:check` | _(macOS only)_ Verify macOS default code file associations                             |
| `task macos:launchd:sync`       | _(macOS only)_ Clean and reinstall repo-managed `launchd` agents                       |
| `task macos:launchd:clean`      | _(macOS only)_ Unload and remove repo-managed `launchd` agents                         |
| `task os:ut`                    | Upgrade system packages (Brew) and proto toolchains                                    |
| `task os:clean`                 | Clean package caches (Brew / Scoop, proto, pnpm) and agent worktrees                   |
| `task nixos:routine`            | _(NixOS only)_ Update Nix channels, collect garbage, and rebuild                       |
| `task fmt`                      | Format config files with `dprint`                                                      |
| `task check`                    | Validate YAML, JSON, and JSONC files with Lintel                                       |
| `task ocf`                      | Open the chezmoi configuration file in `$EDITOR`                                       |

---

## Repository Layout

- `home/`: Managed configuration files and templates applied to `$HOME`
- `configs/`: System package manifests and dump scripts (such as Brewfile)
- `nixos/`: NixOS flake configuration and tasks
- `scripts/`: Setup, package export/import, migration helpers, and platform scripts (including the macOS [Zed Memory Watchdog](scripts/macos/zed-memory-watchdog/README.md))
- `taskfile.yml`: Root automation task definitions
