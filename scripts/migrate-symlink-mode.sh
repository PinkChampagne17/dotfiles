#!/usr/bin/env sh
set -eu

DRY_RUN=0
TMP_CONFIG_FILE=""

usage() {
	cat <<'EOF'
Usage: migrate-symlink-mode.sh [options]

Migrate an already-initialized machine to chezmoi native symlink mode:
  1. Add or update `mode = "symlink"` in chezmoi.toml (preserving local [data]).
  2. Sync chezmoi configState template SHA-256 to clear template-drift warnings.
  3. Run `chezmoi apply --mode=symlink -v`.
  4. Remove obsolete file copies under ~/mydotfiles/ (keeping non-empty dirs).

Options:
  -n, --dry-run  Preview all actions without modifying config, state, or files
  -h, --help     Show this help message and exit
EOF
}

parse_args() {
	while [ "$#" -gt 0 ]; do
		case "$1" in
		-n | --dry-run)
			DRY_RUN=1
			;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			printf 'error: unknown option: %s\n\n' "$1" >&2
			usage >&2
			exit 2
			;;
		esac
		shift
	done
}

cleanup_tmp() {
	if [ -n "$TMP_CONFIG_FILE" ] && [ -f "$TMP_CONFIG_FILE" ]; then
		rm -f -- "$TMP_CONFIG_FILE"
	fi
}

compute_sha256() {
	file_path=$1
	if command -v shasum >/dev/null 2>&1; then
		shasum -a 256 -- "$file_path" | awk '{print tolower($1)}'
	elif command -v sha256sum >/dev/null 2>&1; then
		sha256sum -- "$file_path" | awk '{print tolower($1)}'
	elif command -v openssl >/dev/null 2>&1; then
		openssl dgst -sha256 "$file_path" | awk '{print tolower($NF)}'
	else
		printf 'error: no SHA-256 tool found (tried shasum, sha256sum, openssl)\n' >&2
		return 1
	fi
}

inspect_config_mode() {
	config_file=$1
	awk '
		BEGIN {
			in_root = 1
			status = "missing"
		}
		{
			if (in_root && $0 ~ /^[[:space:]]*\[/) {
				in_root = 0
			}
			if (in_root && status == "missing") {
				if ($0 ~ /^[[:space:]]*mode[[:space:]]*=[[:space:]]*"symlink"[[:space:]]*(#.*)?$/) {
					status = "already_symlink"
				} else if ($0 ~ /^[[:space:]]*mode[[:space:]]*=/) {
					status = "replace"
				}
			}
		}
		END {
			print status
		}
	' "$config_file"
}

rewrite_config_with_symlink_mode() {
	config_file=$1
	action=$2
	out_file=$3

	if [ "$action" = "prepend" ]; then
		{
			printf 'mode = "symlink"\n\n'
			cat -- "$config_file"
		} >"$out_file"
		return
	fi

	awk '
		BEGIN {
			in_root = 1
			replaced = 0
		}
		{
			if (in_root && $0 ~ /^[[:space:]]*\[/) {
				in_root = 0
			}
			if (in_root && !replaced && $0 ~ /^[[:space:]]*mode[[:space:]]*=/) {
				print "mode = \"symlink\""
				replaced = 1
			} else {
				print $0
			}
		}
	' "$config_file" >"$out_file"
}

update_chezmoi_config() {
	config_file=$1

	if [ ! -f "$config_file" ]; then
		printf 'error: chezmoi config file not found: %s\n' "$config_file" >&2
		printf 'This migration script is for already-initialized machines; run `chezmoi init` or `task init` on fresh machines.\n' >&2
		return 1
	fi

	status=$(inspect_config_mode "$config_file")
	case "$status" in
	already_symlink)
		printf '[ok] mode = "symlink" is already configured in %s\n' "$config_file"
		return 0
		;;
	replace)
		action="replace"
		;;
	missing)
		action="prepend"
		;;
	*)
		printf 'error: unexpected config inspection state: %s\n' "$status" >&2
		return 1
		;;
	esac

	if [ "$DRY_RUN" -eq 1 ]; then
		if [ "$action" = "replace" ]; then
			printf '[dry-run] update root `mode = ...` to `mode = "symlink"` in %s (with backup)\n' "$config_file"
		else
			printf '[dry-run] prepend `mode = "symlink"` to %s (with backup)\n' "$config_file"
		fi
		return 0
	fi

	backup_file="${config_file}.bak.$(date +%Y%m%d-%H%M%S)"
	cp -p -- "$config_file" "$backup_file"
	printf '[backup] saved %s\n' "$backup_file"

	TMP_CONFIG_FILE=$(umask 077 && mktemp "${TMPDIR:-/tmp}/chezmoi-migrate.XXXXXX")
	trap cleanup_tmp EXIT INT TERM

	rewrite_config_with_symlink_mode "$config_file" "$action" "$TMP_CONFIG_FILE"
	cat -- "$TMP_CONFIG_FILE" >"$config_file"
	cleanup_tmp
	TMP_CONFIG_FILE=""

	actual_mode=$(chezmoi execute-template '{{ .chezmoi.config.mode }}' 2>/dev/null || true)
	if [ "$actual_mode" != "symlink" ]; then
		cat -- "$backup_file" >"$config_file"
		printf 'error: failed to verify mode = "symlink" after updating %s (got "%s"); restored from backup\n' "$config_file" "$actual_mode" >&2
		return 1
	fi

	printf '[ok] configured mode = "symlink" in %s\n' "$config_file"
}

sync_config_state() {
	source_dir=$1
	template_file="${source_dir}/.chezmoi.toml.tmpl"

	if [ ! -f "$template_file" ]; then
		printf '[skip] config template not found: %s\n' "$template_file"
		return 0
	fi

	sha256=$(compute_sha256 "$template_file")
	state_json="{\"configTemplateContentsSHA256\":\"${sha256}\"}"

	if [ "$DRY_RUN" -eq 1 ]; then
		printf '[dry-run] sync chezmoi configState SHA-256 to %s\n' "$sha256"
		return 0
	fi

	chezmoi state set --bucket=configState --key=configState --value="$state_json" 2>/dev/null
	printf '[ok] synced chezmoi configState template SHA-256 (%s)\n' "$sha256"
}

apply_symlink_mode() {
	if [ "$DRY_RUN" -eq 1 ]; then
		printf '[dry-run] running: chezmoi apply --dry-run --mode=symlink -v\n'
		chezmoi apply --dry-run --mode=symlink -v 2>/dev/null
		return 0
	fi

	printf '[run] chezmoi apply --mode=symlink -v\n'
	chezmoi apply --mode=symlink -v
}

LEGACY_FILES="
mydotfiles/.prototools
mydotfiles/claude/settings.json
mydotfiles/ghostty/config
mydotfiles/sh/zprofile.sh
mydotfiles/sh/zshrc.sh
mydotfiles/windows/winget-export.json
mydotfiles/agents/AGENTS.md
mydotfiles/agents/claude.md
mydotfiles/agents/codex.md
mydotfiles/agents/opencode.md
mydotfiles/nu/config.nu
mydotfiles/nu/env.nu
mydotfiles/zed/settings.json
"

LEGACY_DIRS="
mydotfiles/agents
mydotfiles/claude
mydotfiles/ghostty
mydotfiles/windows
mydotfiles/zed
"

is_legacy_file_rel() {
	candidate=$1
	for rel in $LEGACY_FILES; do
		if [ "$candidate" = "$rel" ]; then
			return 0
		fi
	done
	return 1
}

dir_would_be_empty_after_cleanup() {
	dest_dir=$1
	rel_dir=$2
	full_dir="${dest_dir}/${rel_dir}"

	for entry in "${full_dir}"/* "${full_dir}"/.*; do
		if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
			continue
		fi
		base=$(basename -- "$entry")
		if [ "$base" = "." ] || [ "$base" = ".." ]; then
			continue
		fi
		if ! is_legacy_file_rel "${rel_dir}/${base}"; then
			return 1
		fi
	done
	return 0
}

cleanup_legacy_mydotfiles() {
	dest_dir=$1

	for rel in $LEGACY_FILES; do
		target="${dest_dir}/${rel}"
		if [ -f "$target" ] || [ -L "$target" ]; then
			if [ "$DRY_RUN" -eq 1 ]; then
				printf '[dry-run] remove file %s\n' "$target"
			else
				rm -- "$target"
				printf '[ok] removed legacy file %s\n' "$target"
			fi
		fi
	done

	for rel_dir in $LEGACY_DIRS; do
		dir="${dest_dir}/${rel_dir}"
		if [ ! -d "$dir" ] || [ -L "$dir" ]; then
			continue
		fi
		if [ "$DRY_RUN" -eq 1 ]; then
			if dir_would_be_empty_after_cleanup "$dest_dir" "$rel_dir"; then
				printf '[dry-run] rmdir %s\n' "$dir"
			else
				printf '[dry-run] keep %s (contains other entries)\n' "$dir"
			fi
		else
			if rmdir -- "$dir" 2>/dev/null; then
				printf '[ok] removed empty legacy directory %s\n' "$dir"
			else
				printf '[keep] %s (directory is not empty; inspect manually)\n' "$dir"
			fi
		fi
	done
}

main() {
	parse_args "$@"

	if ! command -v chezmoi >/dev/null 2>&1; then
		printf 'error: chezmoi is not installed or not in PATH\n' >&2
		exit 1
	fi

	config_file=$(chezmoi execute-template '{{ .chezmoi.configFile }}' 2>/dev/null || true)
	dest_dir=$(chezmoi execute-template '{{ .chezmoi.destDir }}' 2>/dev/null || true)
	source_dir=$(chezmoi source-path 2>/dev/null || true)

	if [ -z "$config_file" ] || [ -z "$dest_dir" ] || [ -z "$source_dir" ]; then
		printf 'error: failed to resolve chezmoi paths (configFile="%s", destDir="%s", sourceDir="%s")\n' \
			"$config_file" "$dest_dir" "$source_dir" >&2
		exit 1
	fi

	update_chezmoi_config "$config_file"
	sync_config_state "$source_dir"
	apply_symlink_mode
	cleanup_legacy_mydotfiles "$dest_dir"
}

main "$@"
