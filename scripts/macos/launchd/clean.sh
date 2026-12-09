#!/usr/bin/env bash
set -euo pipefail

readonly LABEL_PREFIX="com.pinkchampagne.dotfiles."
readonly AGENTS_DIR="${HOME}/Library/LaunchAgents"
readonly GUI_DOMAIN="gui/$(id -u)"

keep_state=0
for arg in "$@"; do
	case "${arg}" in
	--keep-state)
		keep_state=1
		;;
	*)
		printf 'Unknown option: %s\n' "${arg}" >&2
		exit 1
		;;
	esac
done

shopt -s nullglob

removed_count=0

if [[ -d "${AGENTS_DIR}" ]]; then
	for plist in "${AGENTS_DIR}/${LABEL_PREFIX}"*.plist; do
		filename="$(basename "${plist}")"
		if [[ "${filename}" != "${LABEL_PREFIX}"*.plist ]]; then
			continue
		fi

		label="${filename%.plist}"
		launchctl bootout "${GUI_DOMAIN}/${label}" 2>/dev/null ||
			launchctl bootout "${GUI_DOMAIN}" "${plist}" 2>/dev/null ||
			true
		rm -f "${plist}"
		printf 'Removed LaunchAgent: %s\n' "${label}"
		removed_count=$((removed_count + 1))
	done
fi

# Unload any lingering managed job that lost its plist file.
while IFS= read -r loaded_label; do
	if [[ -n "${loaded_label}" && "${loaded_label}" == "${LABEL_PREFIX}"* ]]; then
		launchctl bootout "${GUI_DOMAIN}/${loaded_label}" 2>/dev/null || true
		printf 'Unloaded lingering LaunchAgent: %s\n' "${loaded_label}"
		removed_count=$((removed_count + 1))
	fi
done < <(launchctl list 2>/dev/null | awk -v prefix="${LABEL_PREFIX}" 'NR > 1 && index($3, prefix) == 1 { print $3 }')

if [[ "${keep_state}" -eq 0 ]]; then
	user_tmpdir="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || printf '%s' "${TMPDIR:-/tmp}")"
	user_tmpdir="${user_tmpdir%/}"

	runtime_dirs=(
		"${user_tmpdir}/zed-memory-watchdog"
		"/tmp/zed-memory-watchdog"
	)

	for dir in "${runtime_dirs[@]}"; do
		if [[ -d "${dir}" ]]; then
			rm -rf "${dir}"
			printf 'Removed runtime temp directory: %s\n' "${dir}"
		fi
	done
fi

if [[ "${removed_count}" -eq 0 ]]; then
	printf 'No %s* LaunchAgents found to remove.\n' "${LABEL_PREFIX}"
fi
