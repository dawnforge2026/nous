#!/usr/bin/env bash
set -euo pipefail

# Build and assemble the hidden background macOS bundle `NousCuaHelper.app`.
#
# Usage:
#   bash native/nous-cua-macos/Bundle/build-app-bundle.sh \
#     [--arch <arm64|x86_64|universal|arm64-apple-macosx13.3|x86_64-apple-macosx13.3>] \
#     [--out-dir <dir>] \
#     [--version <semver>] \
#     [--skip-sign]
#
# Environment fallbacks:
#   ARCH, OUT_DIR, VERSION, APPLE_SIGNING_IDENTITY

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PLIST_TEMPLATE="${SCRIPT_DIR}/Info.plist.tmpl"
APP_ICON_ICNS="${SCRIPT_DIR}/AppIcon.icns"

ARCH="${ARCH:-$(uname -m)}"
OUT_DIR="${OUT_DIR:-}"
VERSION="${VERSION:-0.8.0}"
SKIP_SIGN="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch)
      ARCH="$2"
      shift 2
      ;;
    --arch=*)
      ARCH="${1#--arch=}"
      shift
      ;;
    --out-dir)
      OUT_DIR="$2"
      shift 2
      ;;
    --out-dir=*)
      OUT_DIR="${1#--out-dir=}"
      shift
      ;;
    --version)
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#--version=}"
      shift
      ;;
    --skip-sign)
      SKIP_SIGN="1"
      shift
      ;;
    arm64|x86_64|x64|aarch64|universal|arm64-apple-macosx*|x86_64-apple-macosx*)
      ARCH="$1"
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--arch <arm64|x86_64|universal>] [--out-dir <dir>] [--version <semver>] [--skip-sign]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

case "${ARCH}" in
  arm64|aarch64|arm64-apple-macosx*)
    NORMALIZED_ARCH="arm64"
    ;;
  x86_64|x64|x86_64-apple-macosx*)
    NORMALIZED_ARCH="x86_64"
    ;;
  universal)
    NORMALIZED_ARCH="universal"
    ;;
  *)
    echo "Unsupported macOS architecture: ${ARCH}" >&2
    exit 2
    ;;
esac

# Strip optional leading 'v' from tag versions (e.g. v0.8.0 -> 0.8.0)
VERSION="${VERSION#v}"
if [[ -z "${VERSION}" ]]; then
  VERSION="0.8.0"
fi

if [[ -z "${OUT_DIR}" ]]; then
  OUT_DIR="${PKG_DIR}/dist/${NORMALIZED_ARCH}"
fi

APP_DIR="${OUT_DIR}/NousCuaHelper.app"
CONTENTS_DIR="${APP_DIR}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"
BIN_TARGET="${MACOS_DIR}/nous-cua-macos"
ICON_TARGET="${RESOURCES_DIR}/AppIcon.icns"

if [[ ! -f "${PLIST_TEMPLATE}" ]]; then
  echo "Missing Info.plist template at ${PLIST_TEMPLATE}" >&2
  exit 1
fi
if [[ ! -f "${APP_ICON_ICNS}" ]]; then
  echo "Missing AppIcon.icns at ${APP_ICON_ICNS}" >&2
  exit 1
fi

build_arch_binary() {
  local target_arch="$1"
  echo "=== Building nous-cua-macos (${target_arch}, release) ===" >&2
  swift build -c release --package-path "${PKG_DIR}" --arch "${target_arch}" >&2
  local bin_dir
  bin_dir="$(swift build -c release --package-path "${PKG_DIR}" --arch "${target_arch}" --show-bin-path)"
  local built_bin="${bin_dir}/nous-cua-macos"
  if [[ ! -x "${built_bin}" ]]; then
    echo "Built executable not found at ${built_bin}" >&2
    exit 1
  fi
  echo "${built_bin}"
}

rm -rf "${APP_DIR}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

if [[ "${NORMALIZED_ARCH}" == "universal" ]]; then
  ARM64_BIN="$(build_arch_binary arm64)"
  X64_BIN="$(build_arch_binary x86_64)"
  lipo -create -output "${BIN_TARGET}" "${ARM64_BIN}" "${X64_BIN}"
else
  BUILT_BIN="$(build_arch_binary "${NORMALIZED_ARCH}")"
  cp -f "${BUILT_BIN}" "${BIN_TARGET}"
fi

chmod 0755 "${BIN_TARGET}"

# Render Info.plist from template (safe literal substitution for __VERSION__).
sed "s/__VERSION__/${VERSION//\//\\/}/g" "${PLIST_TEMPLATE}" > "${CONTENTS_DIR}/Info.plist"
printf 'APPL????' > "${CONTENTS_DIR}/PkgInfo"

# Copy pre-generated Prism Facet companion icon into Resources/AppIcon.icns before codesign.
cp -f "${APP_ICON_ICNS}" "${ICON_TARGET}"
if [[ ! -s "${ICON_TARGET}" ]]; then
  echo "Failed to bundle AppIcon.icns into ${ICON_TARGET}" >&2
  exit 1
fi

if [[ "${SKIP_SIGN}" == "0" ]]; then
  SIGN_ID="${APPLE_SIGNING_IDENTITY:-}"
  if [[ -n "${SIGN_ID}" ]]; then
    echo "=== Signing ${APP_DIR} with Developer ID (${SIGN_ID}) ===" >&2
    codesign --force --deep --options runtime --timestamp --sign "${SIGN_ID}" "${APP_DIR}"
  else
    echo "=== Signing ${APP_DIR} with \$0 ad-hoc signature ===" >&2
    codesign --force --deep --sign - "${APP_DIR}"
  fi
  codesign --verify --deep --strict "${APP_DIR}"
fi

echo "${APP_DIR}"
