#!/usr/bin/env bash
set -euo pipefail

readonly LABEL="com.pinkchampagne.dotfiles.zed-memory-watchdog"
readonly SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly REPO_DIR="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
readonly WATCHDOG_DIR="${REPO_DIR}/scripts/macos/zed-memory-watchdog"
readonly WATCHDOG_ENTRY="${WATCHDOG_DIR}/src/cli.ts"
readonly TEMPLATE_PATH="${SCRIPT_DIR}/${LABEL}.plist.tmpl"
readonly RENDER_SCRIPT="${SCRIPT_DIR}/render-plist.mts"
readonly AGENTS_DIR="${HOME}/Library/LaunchAgents"
readonly TARGET_PLIST="${AGENTS_DIR}/${LABEL}.plist"
readonly GUI_DOMAIN="gui/$(id -u)"

readonly PROTO_HOME_DIR="${PROTO_HOME:-${HOME}/.proto}"
if [[ -x "${PROTO_HOME_DIR}/shims/node" ]]; then
	NODE_BIN="${PROTO_HOME_DIR}/shims/node"
elif command -v node >/dev/null 2>&1; then
	NODE_BIN="$(command -v node)"
else
	printf 'Error: could not locate node executable (checked %s/shims/node and PATH)\n' "${PROTO_HOME_DIR}" >&2
	exit 1
fi

user_tmpdir="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || printf '%s' "${TMPDIR:-/tmp}")"
user_tmpdir="${user_tmpdir%/}"
readonly RUNTIME_DIR="${user_tmpdir}/zed-memory-watchdog"
readonly LOG_PATH="${RUNTIME_DIR}/launchd.log"
readonly LAUNCHD_PATH="${PROTO_HOME_DIR}/shims:${PROTO_HOME_DIR}/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

mkdir -p "${AGENTS_DIR}" "${RUNTIME_DIR}"

"${NODE_BIN}" "${RENDER_SCRIPT}" "${TEMPLATE_PATH}" "${TARGET_PLIST}" \
	"__LABEL__=${LABEL}" \
	"__NODE_BIN__=${NODE_BIN}" \
	"__SCRIPT_PATH__=${WATCHDOG_ENTRY}" \
	"__WORKDIR__=${WATCHDOG_DIR}" \
	"__HOME__=${HOME}" \
	"__PROTO_HOME__=${PROTO_HOME_DIR}" \
	"__PATH__=${LAUNCHD_PATH}" \
	"__TMPDIR__=${user_tmpdir}" \
	"__LOG_PATH__=${LOG_PATH}"

plutil -lint "${TARGET_PLIST}" >/dev/null

# Make install idempotent by unloading any existing instance before bootstrap.
launchctl bootout "${GUI_DOMAIN}/${LABEL}" 2>/dev/null ||
	launchctl bootout "${GUI_DOMAIN}" "${TARGET_PLIST}" 2>/dev/null ||
	true

launchctl bootstrap "${GUI_DOMAIN}" "${TARGET_PLIST}"
launchctl print "${GUI_DOMAIN}/${LABEL}" >/dev/null

printf 'Installed and loaded LaunchAgent: %s\n' "${LABEL}"
printf 'Plist: %s\n' "${TARGET_PLIST}"
printf 'Logs:  %s\n' "${LOG_PATH}"
