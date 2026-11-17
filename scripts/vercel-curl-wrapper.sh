#!/usr/bin/env bash
# VERCEL_CLI_BIN wrapper for validate-staging-hosted.mjs
# Translates: curl <path> --deployment <dpl> --scope <team> -- <curl_args...>
# into guarded authenticated requests to the staging candidate.
set -euo pipefail

if [[ "${1:-}" == "curl" ]]; then
  shift
fi

PATH_ARG="${1:-/}"
shift

DEPLOYMENT_ARG=""
SCOPE_ARG=""
while [[ $# -gt 0 && "$1" != "--" ]]; do
  case "$1" in
    --deployment)
      DEPLOYMENT_ARG="${2:-}"
      shift 2
      ;;
    --scope)
      SCOPE_ARG="${2:-}"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done
if [[ "${1:-}" == "--" ]]; then
  shift
fi

BASE_URL="${STAGING_BASE_URL:?STAGING_BASE_URL must identify the exact immutable candidate}"
BASE_URL="${BASE_URL%/}"
EXPECTED_DEPLOYMENT="${STAGING_VERCEL_DEPLOYMENT_ID:?STAGING_VERCEL_DEPLOYMENT_ID is required}"
EXPECTED_SCOPE="${STAGING_VERCEL_SCOPE:?STAGING_VERCEL_SCOPE is required}"

if [[ "$DEPLOYMENT_ARG" != "$EXPECTED_DEPLOYMENT" ]]; then
  echo "Refusing mismatched Vercel deployment" >&2
  exit 2
fi
if [[ "$SCOPE_ARG" != "$EXPECTED_SCOPE" ]]; then
  echo "Refusing mismatched Vercel scope" >&2
  exit 2
fi

COOKIE_ARGS=()
if [[ -n "${STAGING_VERCEL_JWT:-}" ]]; then
  COOKIE_ARGS=("-H" "Cookie: _vercel_jwt=${STAGING_VERCEL_JWT}")
  exec curl "${COOKIE_ARGS[@]}" "${BASE_URL}${PATH_ARG}" "$@"
fi

AUTHENTICATED_VERCEL_CLI="${STAGING_AUTHENTICATED_VERCEL_CLI_BIN:?Set STAGING_AUTHENTICATED_VERCEL_CLI_BIN to a Vercel CLI with curl support}"
if [[ "$AUTHENTICATED_VERCEL_CLI" == "$0" ]]; then
  echo "Refusing recursive Vercel CLI wrapper configuration" >&2
  exit 2
fi

exec "$AUTHENTICATED_VERCEL_CLI" curl "$PATH_ARG" \
  --deployment "$DEPLOYMENT_ARG" --scope "$SCOPE_ARG" -- "$@"
