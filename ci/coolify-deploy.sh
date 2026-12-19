#!/usr/bin/env bash
# =============================================================================
# coolify-deploy.sh — trigger a Coolify deployment and wait for the result.
# Works from any CI (GitHub Actions, GitLab, Gitea/Forgejo, Jenkins) or a laptop.
# Needs: bash, curl, jq.
#
# Required
#   COOLIFY_TOKEN           API token (Keys & Tokens → API Tokens) with "deploy"
#                           (+ "write" if you use COOLIFY_IMAGE_TAG)
#   and ONE of:
#   COOLIFY_WEBHOOK         the app's "Deploy Webhook" URL (Coolify → app → Webhooks)
#   COOLIFY_URL + COOLIFY_APP_UUID    e.g. https://coolify.example.com + abc123
#   COOLIFY_URL + COOLIFY_TAG         deploy every resource with this tag
#
# Optional
#   COOLIFY_IMAGE_TAG       pin a Docker Image app to this tag before deploying
#                           (e.g. sha-<commit>) — immutable deploys + easy rollback
#   COOLIFY_PR              pull request number → preview deployment
#   COOLIFY_DOCKER_TAG      image tag for a Docker Image preview (needs COOLIFY_PR)
#   COOLIFY_FORCE=false     true = rebuild without cache
#   COOLIFY_WAIT=true       wait until the deployment finishes (fails the job on failure)
#   COOLIFY_TIMEOUT=1200    seconds to wait
#   CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET
#                           Cloudflare Access service token, if Coolify sits behind Access
# =============================================================================
set -euo pipefail

: "${COOLIFY_TOKEN:?COOLIFY_TOKEN is required}"
FORCE="${COOLIFY_FORCE:-false}"
WAIT="${COOLIFY_WAIT:-true}"
TIMEOUT="${COOLIFY_TIMEOUT:-1200}"

log() { printf '[coolify-deploy] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }
command -v jq >/dev/null || die "jq is required"

# ---- work out base URL + target --------------------------------------------
APP_UUID="${COOLIFY_APP_UUID:-}"
TAG="${COOLIFY_TAG:-}"
BASE="${COOLIFY_URL:-}"
if [[ -n "${COOLIFY_WEBHOOK:-}" ]]; then
  BASE="${COOLIFY_WEBHOOK%%/api/v1/*}"
  q="${COOLIFY_WEBHOOK#*\?}"
  [[ "$q" == "$COOLIFY_WEBHOOK" ]] && q=""
  if [[ -z "$APP_UUID" && -z "$TAG" ]]; then
    APP_UUID="$(tr '&' '\n' <<< "$q" | sed -n 's/^uuid=//p' | head -1)"
    TAG="$(tr '&' '\n' <<< "$q" | sed -n 's/^tag=//p' | head -1)"
  fi
fi
BASE="${BASE%/}"
[[ -n "$BASE" ]] || die "set COOLIFY_WEBHOOK, or COOLIFY_URL with COOLIFY_APP_UUID / COOLIFY_TAG"
[[ -n "$APP_UUID" || -n "$TAG" ]] || die "no app uuid or tag (COOLIFY_APP_UUID / COOLIFY_TAG)"
[[ -n "$APP_UUID" && -n "$TAG" ]] && die "set either an app uuid or a tag, not both"

api() {   # api <METHOD> <path> [json-body]  → prints body; non-2xx = error
  local method="$1" path="$2" body="${3:-}" out code
  local -a args=(-sS -X "$method" -H "Authorization: Bearer ${COOLIFY_TOKEN}" -H "Accept: application/json"
                 --connect-timeout 15 --max-time 60 -w '\n%{http_code}')
  [[ -n "${CF_ACCESS_CLIENT_ID:-}" ]] && args+=(-H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}" -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET:-}")
  [[ -n "$body" ]] && args+=(-H "Content-Type: application/json" --data "$body")
  out="$(curl "${args[@]}" "${BASE}/api/v1${path}")" || die "request to ${BASE} failed (network / DNS / tunnel?)"
  code="${out##*$'\n'}"; out="${out%$'\n'*}"
  if [[ "$code" -lt 200 || "$code" -ge 300 ]]; then
    case "$code" in
      401|403) hint="token invalid or missing permission (needs 'deploy'; 'write' for image tag) — or Cloudflare Access blocked the request" ;;
      404)     hint="app/tag not found, or API Access is off (Coolify → Settings → Advanced → API Access)" ;;
      *)       hint="" ;;
    esac
    if [[ "$out" == *"<html"* || "$out" == *"<!DOCTYPE"* ]]; then out="(HTML page — probably a login/Access page, not the Coolify API)"; fi
    die "HTTP ${code} on ${method} ${path}: ${out:0:300} ${hint:+— $hint}"
  fi
  printf '%s' "$out"
}

# ---- optionally pin the image tag (Docker Image apps) -------------------------
if [[ -n "${COOLIFY_IMAGE_TAG:-}" ]]; then
  [[ -n "$APP_UUID" ]] || die "COOLIFY_IMAGE_TAG needs an app uuid (not a tag)"
  log "Setting image tag of app ${APP_UUID} → ${COOLIFY_IMAGE_TAG}"
  api PATCH "/applications/${APP_UUID}" "$(jq -nc --arg t "$COOLIFY_IMAGE_TAG" '{docker_registry_image_tag: $t}')" >/dev/null
fi

# ---- trigger --------------------------------------------------------------------
query="force=${FORCE}"
if [[ -n "$APP_UUID" ]]; then query="uuid=${APP_UUID}&${query}"; else query="tag=${TAG}&${query}"; fi
if [[ -n "${COOLIFY_PR:-}" ]]; then
  [[ -z "$TAG" ]] || die "COOLIFY_PR can't be combined with a tag deploy"
  query="${query}&pr=${COOLIFY_PR}"
  [[ -n "${COOLIFY_DOCKER_TAG:-}" ]] && query="${query}&docker_tag=${COOLIFY_DOCKER_TAG}"
fi
log "Triggering deployment: ${BASE}/api/v1/deploy?${query}"
resp="$(api POST "/deploy?${query}")"
printf '%s\n' "$resp" | jq . 2>/dev/null || printf '%s\n' "$resp"

ids="$(printf '%s' "$resp" | jq -r '[.. | objects | .deployment_uuid? // empty] | unique | .[]' 2>/dev/null || true)"
if [[ "$WAIT" != "true" ]]; then log "Not waiting (COOLIFY_WAIT=$WAIT)"; exit 0; fi
if [[ -z "$ids" ]]; then
  log "No deployment id returned (services / tag deploys may not report one) — check Coolify for the result."
  exit 0
fi

# ---- wait for each deployment ------------------------------------------------------
fail=0
deadline=$(( $(date +%s) + TIMEOUT ))
for id in $ids; do
  log "Waiting for deployment ${id}"
  last=""
  while :; do
    d="$(api GET "/deployments/${id}")"
    st="$(printf '%s' "$d" | jq -r '.status // "unknown"')"
    [[ "$st" != "$last" ]] && log "  ${id}: ${st}" && last="$st"
    case "$st" in
      finished|success|succeeded|completed) break ;;
      failed|error|cancelled*|canceled*)
        log "  Deployment ${id} ${st}. Last log lines:"
        printf '%s' "$d" | jq -r '.logs // empty' 2>/dev/null \
          | jq -r 'if type == "array" then .[] | select((.hidden // false) | not) | .output else . end' 2>/dev/null \
          | tail -n 25 >&2 || true
        url="$(printf '%s' "$d" | jq -r '.deployment_url // empty')"
        [[ -n "$url" ]] && log "  Full log: ${BASE}${url}"
        fail=1; break ;;
    esac
    if [[ "$(date +%s)" -ge "$deadline" ]]; then log "  Timed out after ${TIMEOUT}s (still ${st})"; fail=1; break; fi
    sleep 5
  done
done
[[ $fail -eq 0 ]] && log "Deployment finished successfully." || die "Deployment did not succeed."
