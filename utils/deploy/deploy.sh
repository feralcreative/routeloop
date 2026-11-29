#!/usr/bin/env bash
################################################################################
# routeloop — shared deploy logic (Docker-on-NAS, templated archetype).
#
# Don't run directly — use prod.sh or stage.sh, which set DEPLOY_ENV.
#
# Ships two containers to /volume1/web/<domain> on the Synology NAS: the Hono
# app and its Postgres. Cloudflare Tunnel already routes the public hostname to
# 127.0.0.1:<HOST_PORT> on the NAS host, so nothing here touches tunnel config.
################################################################################
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

[ -f "$PROJECT_ROOT/deploy.config" ] || { echo "ERROR: deploy.config not found in project root" >&2; exit 1; }
source "$PROJECT_ROOT/deploy.config"

# Colors, logging, SSH plumbing and — the part that matters here — the single
# implementation of "which color is live". See utils/deploy/lib.sh.
source "$SCRIPT_DIR/lib.sh"

format_time() { local s=$1; if [ "$s" -lt 60 ]; then echo "${s}s"; else echo "$((s/60))m $((s%60))s"; fi; }
require_cmd() { command -v "$1" >/dev/null 2>&1 || { log_error "Required command '$1' not found. ${2:-}"; exit 1; }; }

cd "$PROJECT_ROOT"
DEPLOY_START=$(date +%s)
BUILD_TIME=0
TRANSFER_TIME=0

# ---------------------------------------------------------------- flags ------
DRY_RUN=""; FORCE=""; NO_OVERLAP=""; FORCE_COLOR=""
for arg in "$@"; do
  case "$arg" in
    --dry-run|-n) DRY_RUN=1 ;;
    --force|-f)   FORCE=1 ;;
    # THE ESCAPE HATCH FOR A MIGRATION THAT CANNOT BE MADE ADDITIVE. Ziad's
    # call, 2026-08-27: expand/contract is the rule, and a rule with no lever
    # blocks a genuine emergency. This stops the old color BEFORE starting the
    # new one, so the two never overlap and the old code never sees the new
    # schema — at the cost of one slow deploy with real downtime.
    --no-overlap) NO_OVERLAP=1 ;;
    --color=*)    FORCE_COLOR="${arg#*=}" ;;
    --help|-h)    echo "Usage: $(basename "$0") [--dry-run] [--force] [--no-overlap] [--color=blue|green]"; exit 0 ;;
    *) log_error "Unknown flag: $arg"; exit 1 ;;
  esac
done

[ -n "${DEPLOY_ENV:-}" ] || { log_error "DEPLOY_ENV not set — run prod.sh or stage.sh"; exit 1; }
[ "$DEPLOY_ENV" = "prod" ] || [ "$DEPLOY_ENV" = "stage" ] || { log_error "Invalid DEPLOY_ENV: $DEPLOY_ENV"; exit 1; }

require_cmd docker "Install Docker Desktop."
require_cmd ssh
require_cmd git
require_cmd curl

# ------------------------------------------------------------------ env ------
if [ -f "$PROJECT_ROOT/.env" ]; then
  set -a; source "$PROJECT_ROOT/.env"; set +a
fi

# ONE PASSWORD, BECAUSE THERE IS ONE DATABASE. Stage has connected to prod's
# Postgres since 2026-09-09 (#305), so it authenticates with prod's credential —
# there is no stage database left for a stage password to open. This used to
# branch on DEPLOY_ENV and pick STAGE_DB_PASSWORD.
#
# **THE CONSEQUENCE TO STATE RATHER THAN BURY: the production database password
# is now written into the stage server's .env as well.** That is a real widening
# of where it lives, it is inherent in sharing the database rather than
# incidental to how this is wired, and it is the reason the two deploy
# directories are not equally safe places to be careless in.
#
# STAGE_DB_PASSWORD is left in .env.example, unread, until stage's own volume is
# decommissioned — it is what opens the pre-cutover backup.
DB_PASSWORD="${PROD_DB_PASSWORD:-}"

# ------------------------------------------------- who writes the remote env --
#
# **SET DEPLOY_SKIP_ENV=1 AND THIS RUN NEVER LEARNS AN APPLICATION SECRET.**
# That is the whole point of the flag, and it exists for CI.
#
# deploy.sh composes the server's `.env` from about twenty-five values read out
# of the local one — both Maps keys, the Google OAuth client secret, the SMTP
# password, the database password. A workflow that did that job would need every
# one of them as an Actions secret, which is the single largest thing a GitHub
# compromise could be worth in this project.
#
# It does not need to. Those values change perhaps twice a year, and they are
# already on the server. So the split is: a deploy from a laptop writes them, as
# it always has, and a deploy from CI VERIFIES them instead — see the block
# after the allow-list. CI then needs exactly two credentials, registry and SSH,
# and neither is an application secret.
#
# The verification is the load-bearing half rather than a nicety. Skipping the
# write and not checking would ship a release whose new required key is simply
# absent, and the failure mode for that is documented and silent: the container
# starts, passes its healthcheck, and nobody can sign in.
WRITE_REMOTE_ENV=1
[ "${DEPLOY_SKIP_ENV:-}" = "1" ] && WRITE_REMOTE_ENV=""

MISSING=""
if [ -n "$WRITE_REMOTE_ENV" ]; then
[ -n "${GMAPS_KEY:-}" ]  || MISSING="${MISSING} GMAPS_KEY"
# PROD_DB_PASSWORD in both environments now — see the assignment above.
[ -n "${DB_PASSWORD}" ]  || MISSING="${MISSING} PROD_DB_PASSWORD"

# Promoted to hard failures when the Google migrations landed, because without
# them the container starts, passes its healthcheck, and is useless:
#
#   GMAPS_MAP_ID          Advanced Markers render NOTHING without a Map ID — no
#                         error, no marker, just an empty map.
#   GOOGLE_CLIENT_ID/     Both sign-in methods feature-flag themselves off when
#   GOOGLE_CLIENT_SECRET  unconfigured, and Cloudflare Access no longer backs
#   SMTP_* / MAIL_FROM    them up — so an omission here ships a site that NOBODY,
#                         including the owner, can sign in to.
#
# These used never to be shipped at all. That was survivable only while Access
# was still authenticating at the edge; it is not survivable now.
[ -n "${GMAPS_MAP_ID:-}" ] || MISSING="${MISSING} GMAPS_MAP_ID"
[ -n "${GOOGLE_CLIENT_ID:-}" ] || MISSING="${MISSING} GOOGLE_CLIENT_ID"
[ -n "${GOOGLE_CLIENT_SECRET:-}" ] || MISSING="${MISSING} GOOGLE_CLIENT_SECRET"
[ -n "${GMAPS_SERVER_KEY:-}" ] || MISSING="${MISSING} GMAPS_SERVER_KEY"

if [ -n "$MISSING" ]; then
  log_error "Missing required value(s) in .env:${MISSING}"
  log_error "See .env.example. Aborting rather than deploying a broken container."
  exit 1
fi
else
  log_info "DEPLOY_SKIP_ENV=1 — this run will verify ${NAS_DEPLOY_PATH}/.env rather than write it."
fi


# Mail is genuinely optional — Google OAuth alone is a working sign-in — so an
# incomplete SMTP triple warns rather than blocks. All three or none: a partial
# set is the case that looks configured and fails at send time.
#
# Note what "none" now costs. It is no longer only the magic-link form: the same
# three values gate every notification, so an unconfigured deploy also sends no
# waitlist confirmation, no approval notice and no new-signup alert. Riders are
# approved by hand, so that last one is how the owner learns anyone is waiting.
SMTP_SET=0
[ -n "${SMTP_USER:-}" ] && SMTP_SET=$((SMTP_SET + 1))
[ -n "${SMTP_PASS:-}" ] && SMTP_SET=$((SMTP_SET + 1))
[ -n "${MAIL_FROM:-}" ] && SMTP_SET=$((SMTP_SET + 1))
if [ "$SMTP_SET" -eq 0 ]; then
  log_warning "SMTP_USER/SMTP_PASS/MAIL_FROM unset — no mail at all: magic-link sign-in hidden, and no"
  log_warning "  waitlist, approval or new-signup notifications will be sent. Google OAuth only."
elif [ "$SMTP_SET" -lt 3 ]; then
  log_error "SMTP is partially configured ($SMTP_SET/3). Set all of SMTP_USER, SMTP_PASS, MAIL_FROM, or none."
  exit 1
fi

# MAIL_FROM travels through printf into a compose .env, where a `<` or `#` does
# not mean what it means in a shell. mailer.ts composes the display name, so the
# bracketed form is never needed and is rejected here rather than producing a
# malformed SMTP envelope that only shows up in a recipient's headers.
case "${MAIL_FROM:-}" in
  *"<"*|*">"*|*"#"*)
    log_error "MAIL_FROM must be a bare address, not a display-name form. Got: ${MAIL_FROM}"
    exit 1
    ;;
esac

# The password is interpolated into a postgresql:// URL; reserved characters
# would silently corrupt it, so reject them up front.
case "$DB_PASSWORD" in
  *[!A-Za-z0-9_-]*)
    log_error "DB password contains characters unsafe for a connection URL."
    log_error "Use only letters, digits, underscore, hyphen."
    exit 1 ;;
esac

# ------------------------------------------------------------- auth env ------
# APP_ORIGIN is always this environment's own public origin. It decides the
# Secure flag on session cookies, so the dev value must not leak into a deploy.
APP_ORIGIN="https://${DOMAIN}"

[ -f "$PROJECT_ROOT/$COMPOSE_SRC" ] || { log_error "Compose file not found: $COMPOSE_SRC"; exit 1; }

# -------------------------------------------------------------- ssh key ------
# check_ssh_key and get_ssh_cmd live in lib.sh; both scripts carried identical
# copies before blue/green gave them a third thing to agree about.
check_ssh_key
# Skipped on a dry run, which touches the NAS not at all.
[ -n "${DRY_RUN:-}" ] || check_ssh_reachable
SSH_CMD=$(get_ssh_cmd)

# ----------------------------------------------------------- env labels ------
if [ "$DEPLOY_ENV" = "prod" ]; then
  TARGET_URL="https://${DOMAIN}"; ENV_LABEL="PRODUCTION"; ENV_COLOR="$RED"
else
  TARGET_URL="https://${STAGE_DOMAIN}"; ENV_LABEL="STAGING"; ENV_COLOR="$YELLOW"
fi

# --------------------------------------------------------- safety gates ------
GIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
GIT_BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "unknown")

# The build's version, shown to riders in the footer and in the release-notes
# modal. `YYYY-MM-DD-HHMMPT` — the minute HEAD's history was assembled, on the
# clock Ziad keeps.
#
# Derived from the COMMIT rather than from the deploy, so redeploying the same
# tree reports the same version — it is the same code, and a string that moved
# would be a claim that something changed. Nothing is stored, so there is no
# counter to get out of step with reality.
#
# Pacific, and the suffix says so ALOUD. A bare timestamp is read in whatever
# zone the reader is sitting in, and a tester a few hours ahead would put the
# build they are running in the future. `PT` rather than `PDT`/`PST` because the
# zone database already swaps those for us and a rider does not care which half
# of the year it is — they care that it is not their own clock.
#
# Committer date, not author date: a rebase rewrites the second and leaves the
# first, and what this wants to say is when the build's history was actually
# assembled. The zone belongs on the `git` call, because `format-local` reads TZ.
BUILD_STAMP=$(TZ=America/Los_Angeles git show -s --format=%cd --date=format-local:%Y-%m-%d-%H%M HEAD 2>/dev/null || echo "")
if [ -n "$BUILD_STAMP" ]; then
  APP_VERSION="${BUILD_STAMP}PT"
else
  APP_VERSION="unknown"
fi
export APP_VERSION

# ---------------------------------------------------------- the image name ---
#
# THE TAG IS THE COMMIT. See IMAGE_REPO in deploy.config for why that is a
# correctness property and not bookkeeping.
#
# Composed here rather than in deploy.config because it needs GIT_SHA, which is
# resolved twenty lines above and which that file is sourced far too early to
# know.
if [ "$GIT_SHA" = "unknown" ]; then
  log_error "Could not read a commit SHA, and the image is tagged with it."
  log_error "Deploying would push a tag that describes nothing. Refusing."
  exit 1
fi

# A DIRTY TREE GETS A TAG THAT CANNOT COLLIDE WITH A CLEAN ONE. `--force` exists
# to let a genuine emergency deploy uncommitted work, and under the old local
# `routeloop:latest` the only cost was that BUILD_SHA lied. With an immutable
# per-commit tag the cost would be worse: the push would put uncommitted code
# under a name that claims to be that commit, and every later deploy of the real
# commit would find the tag already there. The suffix makes that impossible, and
# makes the lie visible in `docker images` rather than only in this script.
IMAGE_TAG_RESOLVED="$GIT_SHA"
if ! git diff --quiet 2>/dev/null || ! git diff --cached --quiet 2>/dev/null; then
  IMAGE_TAG_RESOLVED="${GIT_SHA}-dirty-$(date -u +%Y%m%dT%H%M%SZ)"
  log_warning "Working tree is dirty — tagging ${IMAGE_TAG_RESOLVED} so it cannot"
  log_warning "be mistaken for a clean build of ${GIT_SHA}."
fi

IMAGE_NAME="${IMAGE_REPO}:${IMAGE_TAG_RESOLVED}"
# The moving tag, pushed alongside. Nothing reads it — the compose file is given
# the immutable one — it is there so `docker images` on the NAS is legible.
IMAGE_MOVING="${IMAGE_REPO}:${IMAGE_TAG}"

if [ "$DEPLOY_ENV" = "prod" ] && [ -z "${FORCE:-}" ]; then
  if [ -n "$(git status --porcelain)" ]; then
    # NAME THE FILES. "Dirty" alone sent the first CI prod deploy looking for
    # an uncommitted edit on a tree actions/checkout had just created — the
    # culprit was a cloudflared .deb the workflow had downloaded into the repo
    # root, which one line of output would have identified immediately.
    log_error "Working tree is dirty. Commit/stash, or pass --force."
    git status --porcelain | sed 's/^/    /' >&2
    exit 1
  fi
  if [ "$GIT_BRANCH" != "main" ]; then
    log_error "Not on 'main' (current: $GIT_BRANCH). Switch or pass --force."; exit 1
  fi
fi

if [ "$DEPLOY_ENV" = "prod" ] && [ -z "${DRY_RUN:-}" ]; then
  echo ""
  echo -e "${RED}${BOLD}⚠  You are about to deploy to PRODUCTION${NC}"
  echo -e "   URL    : ${BOLD}${TARGET_URL}${NC}"
  echo -e "   Commit : ${BOLD}${GIT_SHA}${NC} on ${BOLD}${GIT_BRANCH}${NC}"
  echo -e "   Version: ${BOLD}${APP_VERSION}${NC}"
  echo -e "   Image  : ${BOLD}${IMAGE_NAME}${NC}"
  # NON-INTERACTIVE IS OPT-IN AND NARROW. A workflow has no TTY, so `read` would
  # either block forever or take EOF as an answer — and "no terminal" must never
  # be allowed to MEAN yes, which is what a bare `[ -t 0 ] || skip` would do.
  #
  # So: the variable is the only way past this prompt, it names the environment
  # it applies to, and a run with no terminal and no variable is refused rather
  # than assumed. That is one deliberate act per non-interactive prod deploy,
  # which is the point of the prompt in the first place.
  if [ "${DEPLOY_CONFIRM:-}" = "yes" ]; then
    log_warning "DEPLOY_CONFIRM=yes — skipping the production confirmation prompt."
  elif [ ! -t 0 ]; then
    log_error "No terminal to confirm on, and DEPLOY_CONFIRM is not set to 'yes'."
    log_error "Refusing to treat a missing answer as consent. Aborted."
    exit 1
  else
    read -r -p "Type 'yes' to continue: " CONFIRM
    [ "$CONFIRM" = "yes" ] || { log_error "Aborted."; exit 1; }
  fi
fi

echo ""
echo -e "${CYAN}═══ ${PROJECT_NAME} → ${ENV_COLOR}${ENV_LABEL}${NC}${CYAN} ═══${NC}"
echo -e "  ${MAGENTA}Target${NC}    : ${TARGET_URL}"
echo -e "  ${MAGENTA}NAS path${NC}  : ${NAS_DEPLOY_PATH}"
echo -e "  ${MAGENTA}Colors${NC}    : ${BLUE_CONTAINER_NAME} / ${GREEN_CONTAINER_NAME}"
echo -e "  ${MAGENTA}Proxy${NC}     : ${PROXY_CONTAINER_NAME} (host 127.0.0.1:${HOST_PORT}, 127.0.0.1:${ALIAS_HOST_PORT})"
[ -n "${DRY_RUN:-}" ] && echo -e "  ${YELLOW}DRY RUN — nothing will be built, pushed, pulled, or restarted${NC}"
echo ""

# ------------------------------------------------- remote environment ------
# Composed here, above the dry-run exit, so `--dry-run` exercises the guard
# below. A check that only runs during a real deploy is one nobody can test.
# Supplies every ${VAR} in docker-compose.yml. Contains secrets → mode 600.
# **EVERY KEY THE RELEASE REQUIRES — NOT EVERY KEY THAT GETS SENT, WHICH IS
# WHAT THIS COMMENT CLAIMED UNTIL 2026-08-30.** It read "named once" and "two
# lists would have drifted", and there have always been two: this one, and the
# `printf` allow-list below that actually composes the file. They had already
# diverged — OWNER_EMAIL and PURGE_ACCOUNTS are written and are not named here.
#
# The divergence is the right shape, so it is written down rather than removed.
# The two lists answer different questions:
#
#   the printf block  what gets SENT. An OPTIONAL key belongs there alone, with
#                     a `:-` default, so a laptop deploy carries it and an unset
#                     one composes to empty rather than killing the run under
#                     `set -u`.
#   REMOTE_ENV_KEYS   what is REQUIRED. Naming a key here turns its absence into
#                     a loud failure instead of a silent misconfiguration.
#
# **SO ADDING A NAME HERE MAKES IT MANDATORY, AND THE VALUE HAS TO REACH THE
# SERVER FIRST.** The verifier below refuses the deploy when a key on this list
# is missing from the server's .env, and it greps for `^KEY=.` — an EMPTY value
# does not satisfy it either. Under DEPLOY_SKIP_ENV, which is every CI deploy,
# this run has no way to supply one, and stage deploys itself on every push to
# main. So the order is: value into the local .env, `deploy-utils.sh push-env`
# for each environment, and only then the name here. Reversed, the next CI
# deploy fails after a full build.
#
# TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are in the printf block and
# deliberately NOT here, for exactly that reason. GA_MEASUREMENT_ID and
# CF_BEACON_TOKEN are the same shape: a server without them runs with the
# analytics off, and a deploy is never refused over a counter.
#
# APP_ENV is the same: sent, not required. It names the environment so the app
# can say "this is staging" on every page, and src/config.ts falls back to
# reading it out of APP_ORIGIN when it is absent — which is what makes it safe
# to ship in the deploy that introduces it, rather than the one after push-env.
REMOTE_ENV_KEYS="COMPOSE_PROJECT_NAME IMAGE_NAME DB_CONTAINER_NAME HOST_PORT ALIAS_HOST_PORT
APP_UID APP_GID GMAPS_KEY GMAPS_SERVER_KEY GMAPS_MAP_ID DB_PASSWORD APP_ORIGIN
GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET APP_VERSION BUILD_SHA DRAIN_GRACE_MS
BLUE_CONTAINER_NAME GREEN_CONTAINER_NAME PROXY_CONTAINER_NAME PROXY_IMAGE
DB_VOLUME_NAME"

# **REQUIRED ON STAGE, OPTIONAL ON PROD, AND THE ASYMMETRY IS THE POINT.**
# All three have `:-` defaults in the compose file, and on prod those defaults
# ARE the right answers — `db`, `./data/storage`, `routeloop-shared` — so prod
# must not be made to fail on their absence, which would break the very deploy
# that introduces them.
#
# On stage every one of those defaults is wrong, and they fail in two different
# ways. A missing DB_HOST falls back to `db`, which resolves to nothing on stage
# and fails the health gate LOUDLY, so that one would survive being optional.
# A missing HOST_STORAGE_PATH falls back to `./data/storage` — stage's own empty
# directory — and that is SILENT: the app comes up, passes its healthcheck, and
# serves prod's rides with every stored file missing. Requiring it is the only
# thing that turns that into a refusal.
#
# The price is the documented one: `push-env` for stage has to run before the
# first deploy that needs these. Stage is a button rather than a push trigger
# now, so that ordering is a step in the runbook rather than a trap.
if [ "$DEPLOY_ENV" = "stage" ]; then
  REMOTE_ENV_KEYS="${REMOTE_ENV_KEYS} DB_HOST HOST_STORAGE_PATH SHARED_DB_NETWORK"
fi

REMOTE_ENV=$(mktemp)
trap 'rm -f "$REMOTE_ENV"' EXIT

# COMPOSED ONLY WHEN THIS RUN IS THE ONE WRITING IT, and the mktemp above stays
# OUTSIDE the guard because two traps below name $REMOTE_ENV unconditionally.
#
# Under DEPLOY_SKIP_ENV the values below were never read out of a local .env —
# that is the entire point of the flag — so composing the file anyway walked
# into `set -u` on the first name without a `:-` default and killed the deploy
# at GMAPS_KEY, thirteen seconds in. It was invisible until stage started
# deploying itself, because every earlier CI run had failed further up.
#
# Defaulting all of them would be the wrong fix: it would generate a file full
# of empty strings, and the only thing stopping THAT from being written is one
# `if` further down. Not building it at all is what makes the skip mean skip.
if [ -n "$WRITE_REMOTE_ENV" ]; then
printf '%s\n' \
  "# Written by utils/deploy/deploy.sh — do not edit by hand." \
  "COMPOSE_PROJECT_NAME=${PROJECT_NAME}-${DEPLOY_ENV}" \
  "IMAGE_NAME=${IMAGE_NAME}" \
  "DB_CONTAINER_NAME=${DB_CONTAINER_NAME}" \
  "HOST_PORT=${HOST_PORT}" \
  "ALIAS_HOST_PORT=${ALIAS_HOST_PORT}" \
  "APP_UID=${APP_UID}" \
  "APP_GID=${APP_GID}" \
  "GMAPS_KEY=${GMAPS_KEY}" \
  "GMAPS_SERVER_KEY=${GMAPS_SERVER_KEY:-}" \
  "GMAPS_MAP_ID=${GMAPS_MAP_ID}" \
  "DB_PASSWORD=${DB_PASSWORD}" \
  "APP_ORIGIN=${APP_ORIGIN}" \
  "APP_ENV=${DEPLOY_ENV:-}" \
  "OWNER_EMAIL=${OWNER_EMAIL:-}" \
  "GOOGLE_CLIENT_ID=${GOOGLE_CLIENT_ID}" \
  "GOOGLE_CLIENT_SECRET=${GOOGLE_CLIENT_SECRET}" \
  "SMTP_HOST=${SMTP_HOST:-}" \
  "SMTP_PORT=${SMTP_PORT:-}" \
  "SMTP_USER=${SMTP_USER:-}" \
  "SMTP_PASS=${SMTP_PASS:-}" \
  "MAIL_FROM=${MAIL_FROM:-}" \
  "APP_VERSION=${APP_VERSION}" \
  "BUILD_SHA=${GIT_SHA}" \
  "PURGE_ACCOUNTS=${PURGE_ACCOUNTS:-}" \
  "TURNSTILE_SITE_KEY=${TURNSTILE_SITE_KEY:-}" \
  "TURNSTILE_SECRET_KEY=${TURNSTILE_SECRET_KEY:-}" \
  "ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY:-}" \
  "AI_KEY_ENCRYPTION_KEY=${AI_KEY_ENCRYPTION_KEY:-}" \
  "AI_FREE_MONTHLY_USD=${AI_FREE_MONTHLY_USD:-25}" \
  "GA_MEASUREMENT_ID=${GA_MEASUREMENT_ID:-}" \
  "CF_BEACON_TOKEN=${CF_BEACON_TOKEN:-}" \
  "BUGZAP_SIGNING_SECRET=${BUGZAP_SIGNING_SECRET:-}" \
  "DRAIN_GRACE_MS=${DRAIN_GRACE_MS:-10000}" \
  "BLUE_CONTAINER_NAME=${BLUE_CONTAINER_NAME}" \
  "GREEN_CONTAINER_NAME=${GREEN_CONTAINER_NAME}" \
  "PROXY_CONTAINER_NAME=${PROXY_CONTAINER_NAME}" \
  "PROXY_IMAGE=${PROXY_IMAGE}" \
  "DB_VOLUME_NAME=${DB_VOLUME_NAME}" \
  "DB_HOST=${DB_HOST}" \
  "HOST_STORAGE_PATH=${HOST_STORAGE_PATH}" \
  "SHARED_DB_NETWORK=${SHARED_DB_NETWORK}" \
  > "$REMOTE_ENV"

# Verify the artifact, not the source. The list above is an explicit allow-list,
# so a dev-only variable cannot reach the server through this script — but that
# is a property of the list, and lists get edited. This asserts it of the bytes
# actually about to be written, which is the thing that matters.
#
# It replaces a check on the local .env that refused to deploy whenever
# DEV_LOGIN_EMAIL was set. That was wrong: the variable was never going to be
# shipped, so the check only ever cost a manual edit before every deploy — which
# is how a guard earns itself deleted.
#
# ANALYTICS_DEV_COUNTRY is in the list for a different reason: it makes a laptop
# render the analytics as though it were prod, and src/config.ts already refuses
# to read it outside dev — but that is a property of one `if`, and this makes
# the exclusion a checked fact about the bytes rather than a trusted one.
for FORBIDDEN in DEV_LOGIN_EMAIL DEV_LAN_LOGIN DEV_AUTH_EMAIL ANALYTICS_DEV_COUNTRY; do
  if grep -q "^${FORBIDDEN}=" "$REMOTE_ENV"; then
    log_error "${FORBIDDEN} is in the generated remote .env. That is a dev-only variable and must never reach a server."
    log_error "Remove it from the allow-list in this script. Refusing to continue."
    rm -f "$REMOTE_ENV"
    exit 1
  fi
done
fi


# --------------------------------------------------------------- env only ----
#
# `deploy-utils.sh push-env`. Writes the server's .env and stops — no build, no
# push, no container touched. It is how the file gets onto a server for the
# first time and how a new key is added AHEAD of the release that needs it,
# which is what makes DEPLOY_SKIP_ENV's verification survivable.
#
# It takes the lock, briefly: a deploy in flight is about to write this same
# file and then start containers from it, and two writers interleaving would
# produce a file that is neither.
if [ -n "${ENV_ONLY:-}" ]; then
  # The two flags are opposites and the combination destroys data: push-env's
  # whole job is to WRITE this file, and with the skip set there is nothing
  # composed to write — so it would truncate a good server .env to nothing.
  if [ -z "$WRITE_REMOTE_ENV" ]; then
    log_error "push-env cannot run with DEPLOY_SKIP_ENV=1 — there is nothing to write."
    log_error "Run it from a machine that has the values in its .env."
    exit 1
  fi
  if [ -n "${DRY_RUN:-}" ]; then
    log_info "Would write ${NAS_DEPLOY_PATH}/.env (chmod 600) and stop."
    exit 0
  fi
  if ! acquire_deploy_lock; then exit 1; fi
  trap 'release_deploy_lock; rm -f "$REMOTE_ENV"' EXIT
  $SSH_CMD "$NAS_SSH_HOST" "mkdir -p ${NAS_DEPLOY_PATH}"
  cat "$REMOTE_ENV" | $SSH_CMD "$NAS_SSH_HOST" "cat > ${NAS_DEPLOY_PATH}/.env && chmod 600 ${NAS_DEPLOY_PATH}/.env"
  log_success "Wrote ${NAS_DEPLOY_PATH}/.env on ${DEPLOY_ENV}."
  log_info "Nothing was built or restarted — the running containers still hold the OLD"
  log_info "values until the next deploy recreates them."
  exit 0
fi

if [ -n "${DRY_RUN:-}" ]; then
  log_info "Would take the deploy lock on ${NAS_DEPLOY_PATH}/.deploy.lock"
  log_info "Would build ${IMAGE_NAME} (${DOCKER_PLATFORM}) from $PROJECT_ROOT"
  log_info "Would push it to ${IMAGE_REPO}, and ${IMAGE_MOVING} beside it"
  log_info "Would have the NAS pull ${IMAGE_NAME} over its own connection"
  log_info "Would copy ${COMPOSE_SRC} to ${NAS_SSH_HOST}:${NAS_DEPLOY_PATH}"
  if [ -n "$WRITE_REMOTE_ENV" ]; then
    log_info "Would write ${NAS_DEPLOY_PATH}/.env (chmod 600) and restart the stack"
  else
    log_info "Would VERIFY ${NAS_DEPLOY_PATH}/.env against REMOTE_ENV_KEYS and restart the stack"
  fi
  log_info "Would converge db and proxy, then run the one-shot migrate service"
  log_info "Would deploy the idle color, gate it on /healthz reporting ${GIT_SHA},"
  log_info "  cut the proxy over, verify the origin, and drain the old color"
  log_success "Dry run complete — no changes made."
  exit 0
fi

# ------------------------------------------------------- pre-build hook ------
if [ -n "${PRE_BUILD_HOOK:-}" ] && [ -f "$PROJECT_ROOT/$PRE_BUILD_HOOK" ]; then
  log_info "Running pre-build hook: $PRE_BUILD_HOOK"
  bash "$PROJECT_ROOT/$PRE_BUILD_HOOK"
fi

# ------------------------------------------------------------ the lock -------
#
# TAKEN BEFORE THE BUILD, NOT BEFORE THE CUTOVER. The cutover is the part two
# deploys must not interleave on, but taking the lock only there would mean two
# builds racing to push the same tag and the loser waiting several minutes to
# find out it was never going to be allowed to proceed. Fail early instead.
#
# The trap also carries the REMOTE_ENV cleanup that used to stand alone, because
# a second `trap ... EXIT` silently REPLACES the first rather than adding to it —
# which is how the temp file holding every production secret would have started
# surviving the script.
if ! acquire_deploy_lock; then exit 1; fi
trap 'release_deploy_lock; rm -f "$REMOTE_ENV"' EXIT

# ---------------------------------------------------------------- build ------
log_info "Building ${IMAGE_NAME} (${DOCKER_PLATFORM})..."
BUILD_START=$(date +%s)
docker build --platform "${DOCKER_PLATFORM}" -t "${IMAGE_NAME}" -t "${IMAGE_MOVING}" .
BUILD_TIME=$(($(date +%s) - BUILD_START))
log_success "Image built in $(format_time $BUILD_TIME)"

# ------------------------------------------------------------- push ----------
#
# REGISTRY LOGIN IS OPTIONAL ON PURPOSE, on both sides. A GHCR package created
# by a first push is PRIVATE regardless of whether the repository is public, so
# the NAS needs a read-only credential — until somebody decides to make the
# package public, at which point it needs none. Rather than encode that choice
# here, both logins happen only when a token is configured, so flipping the
# package's visibility is a decision made in GitHub's UI and not a code change.
#
# --password-stdin, never a token on the command line: on the NAS that would put
# the credential into the process list for every other process on the box.
if [ -n "${GHCR_TOKEN:-}" ]; then
  log_info "Signing in to ${IMAGE_REGISTRY_HOST} locally..."
  printf '%s' "${GHCR_TOKEN}" | docker login "${IMAGE_REGISTRY_HOST}" -u "${GHCR_USER:-$USER}" --password-stdin >/dev/null || {
    log_error "Registry login failed locally. Nothing has been pushed."; exit 1; }
fi

log_info "Pushing ${IMAGE_NAME}..."
PUSH_START=$(date +%s)
docker push "${IMAGE_NAME}" || { log_error "Push failed. Nothing on the NAS has been touched."; exit 1; }
docker push "${IMAGE_MOVING}" || log_warning "The moving tag ${IMAGE_MOVING} failed to push; the commit tag is what matters and is already up."
PUSH_TIME=$(($(date +%s) - PUSH_START))
log_success "Pushed in $(format_time $PUSH_TIME)"

$SSH_CMD "$NAS_SSH_HOST" "mkdir -p ${NAS_DEPLOY_PATH}/data/storage ${NAS_DEPLOY_PATH}/logs"

if [ -n "${NAS_GHCR_TOKEN:-}" ]; then
  log_info "Signing the NAS in to ${IMAGE_REGISTRY_HOST}..."
  printf '%s' "${NAS_GHCR_TOKEN}" | $SSH_CMD "$NAS_SSH_HOST" "${DOCKER} login ${IMAGE_REGISTRY_HOST} -u '${NAS_GHCR_USER:-${GHCR_USER:-$USER}}' --password-stdin >/dev/null" || {
    log_error "The NAS could not sign in to the registry. Nothing has been swapped."; exit 1; }
fi

# PULLED HERE RATHER THAN LEFT TO `up -d`, so a registry failure is its own error
# with its own message instead of surfacing as a confusing Compose failure three
# steps later, after the database has already been converged and migrated.
log_info "Pulling ${IMAGE_NAME} onto the NAS..."
PULL_START=$(date +%s)
$SSH_CMD "$NAS_SSH_HOST" "${DOCKER} pull '${IMAGE_NAME}'" || {
  log_error "The NAS could not pull ${IMAGE_NAME}."
  log_error "If the GHCR package is private, the NAS needs NAS_GHCR_TOKEN in .env."
  log_error "Nothing has been swapped — the live color is untouched."
  exit 1
}
PULL_TIME=$(($(date +%s) - PULL_START))
log_success "Pulled in $(format_time $PULL_TIME)"

# --------------------------------------------- compose file + remote env -----
log_info "Writing compose file, proxy config and environment..."
cat "$PROJECT_ROOT/$COMPOSE_SRC" | $SSH_CMD "$NAS_SSH_HOST" "cat > ${NAS_DEPLOY_PATH}/docker-compose.yml"

# THE PROXY'S CONFIG DIRECTORY HAS TO EXIST AS A DIRECTORY AND upstream.caddy
# AS A FILE, BEFORE THE PROXY IS EVER STARTED. Compose bind-mounts
# ./proxy/upstream.caddy into the container; if that path does not exist on the
# host, Docker helpfully creates a DIRECTORY there — and Caddy then fails to
# read its own config with an error that says nothing about bind mounts. The
# seed points at blue because a first deploy has no live color to preserve;
# every deploy after this one finds the file already written and leaves it
# alone, because it is the only record of which color is serving.
$SSH_CMD "$NAS_SSH_HOST" "mkdir -p ${NAS_DEPLOY_PATH}/proxy"
cat "$PROJECT_ROOT/proxy/Caddyfile" | $SSH_CMD "$NAS_SSH_HOST" "cat > ${NAS_DEPLOY_PATH}/proxy/Caddyfile"
$SSH_CMD "$NAS_SSH_HOST" "test -f ${NAS_DEPLOY_PATH}/proxy/upstream.caddy || printf 'reverse_proxy %s:6686\n' '${BLUE_CONTAINER_NAME}' > ${NAS_DEPLOY_PATH}/proxy/upstream.caddy"

if [ -n "$WRITE_REMOTE_ENV" ]; then
  cat "$REMOTE_ENV" | $SSH_CMD "$NAS_SSH_HOST" "cat > ${NAS_DEPLOY_PATH}/.env && chmod 600 ${NAS_DEPLOY_PATH}/.env"
else
  # ------------------------------------------------------ verify, not write ---
  #
  # The CI path. Every key the release needs must ALREADY be on the server with a
  # non-empty value, and this is where that is proven rather than hoped.
  #
  # The three that this run legitimately owns are rewritten in place: IMAGE_NAME
  # is the whole point of the deploy, and APP_VERSION and BUILD_SHA describe the
  # build being shipped. Everything else is the server's own and is left alone.
  log_info "Verifying ${NAS_DEPLOY_PATH}/.env carries every key this release needs..."
  REMOTE_KEYS=$($SSH_CMD "$NAS_SSH_HOST" "grep -oE '^[A-Z_]+=.' ${NAS_DEPLOY_PATH}/.env 2>/dev/null | cut -d= -f1" || true)
  if [ -z "$REMOTE_KEYS" ]; then
    log_error "Could not read ${NAS_DEPLOY_PATH}/.env, or it is empty."
    log_error "Deploy once from a machine that has the values, or run:"
    log_error "  DEPLOY_ENV=${DEPLOY_ENV} utils/deploy/deploy-utils.sh push-env"
    exit 1
  fi
  ENV_MISSING=""
  for KEY in $REMOTE_ENV_KEYS; do
    case "$KEY" in
      # Written below rather than required above — this run is their source.
      IMAGE_NAME|APP_VERSION|BUILD_SHA) continue ;;
    esac
    printf '%s\n' "$REMOTE_KEYS" | grep -qx "$KEY" || ENV_MISSING="${ENV_MISSING} ${KEY}"
  done
  if [ -n "$ENV_MISSING" ]; then
    log_error "The server's .env is missing:${ENV_MISSING}"
    log_error ""
    log_error "This release needs them and this run has no way to supply them —"
    log_error "DEPLOY_SKIP_ENV is set, so no application secret was ever read."
    log_error "Deploying anyway would start a container that passes its"
    log_error "healthcheck and cannot do the thing the key is for."
    log_error ""
    log_error "From a machine that has them:"
    log_error "  DEPLOY_ENV=${DEPLOY_ENV} utils/deploy/deploy-utils.sh push-env"
    exit 1
  fi
  log_success "Every key present"

  # sed in place over three lines rather than rewriting the file: everything else
  # in it is the server's, and this run does not have it to write back.
  $SSH_CMD "$NAS_SSH_HOST" "cd ${NAS_DEPLOY_PATH} && \
    sed -i -e 's|^IMAGE_NAME=.*|IMAGE_NAME=${IMAGE_NAME}|' \
           -e 's|^APP_VERSION=.*|APP_VERSION=${APP_VERSION}|' \
           -e 's|^BUILD_SHA=.*|BUILD_SHA=${GIT_SHA}|' .env" || {
    log_error "Could not update the build identifiers in the server's .env."; exit 1; }
fi

# --------------------------------------------------------------- deploy ------
#
# THE DATABASE IS NEVER TORN DOWN. This block used to be
# `docker-compose down || true` followed by `up -d`, and `down` takes the app
# container, the Postgres container AND the bridge network with it — after which
# `up -d` has to wait on `depends_on: db: condition: service_healthy` before the
# app can even start. That is where the 60–90 seconds of 502s came from. Nothing
# below stops db, so its healthcheck is already green and the app's dependency
# is satisfied the moment it starts.
#
# Order matters and is the point of the whole change: converge db, migrate,
# THEN recreate the app. See docs/zero-downtime-deploy.md.

# THE SHARED NETWORK COMES FIRST, IN BOTH ENVIRONMENTS. It is declared
# `external` in the compose file, which means Compose will NOT create it — it
# errors out instead — and that is deliberate: an external network is one
# neither project's `down` can take away from the other. So somebody has to
# create it, and doing it here rather than by hand is what stops a rebuilt NAS
# from having a stage that cannot reach the database with nothing to say why.
#
# `network create` on a network that exists exits non-zero, so the || true is
# load-bearing rather than sloppy: this step is idempotent by design.
log_info "Ensuring the shared database network exists..."
$SSH_CMD "$NAS_SSH_HOST" "/usr/local/bin/docker network inspect ${SHARED_DB_NETWORK} >/dev/null 2>&1 || /usr/local/bin/docker network create ${SHARED_DB_NETWORK}" || {
  log_error "Could not create or find the ${SHARED_DB_NETWORK} network."
  log_error "Both environments reach Postgres across it; refusing to continue."
  exit 1
}

# ONLY THE ENVIRONMENT THAT OWNS THE DATABASE TOUCHES IT. Stage runs on prod's
# Postgres (#305), so it converges nothing, waits on nothing and — further down —
# migrates nothing. Gating all three on one flag from deploy.config is what makes
# "only the prod deploy runs migrations" a property of the script rather than a
# rule somebody has to remember at the moment they are least likely to.
if [ -n "${RUNS_DATABASE:-}" ]; then

log_info "Converging database container..."
$SSH_CMD "$NAS_SSH_HOST" "cd ${NAS_DEPLOY_PATH} && /usr/local/bin/docker-compose up -d db" || {
  log_error "Could not bring up the database container. Refusing to continue."
  exit 1
}

# Poll rather than sleep. On a deploy where db was already running this returns
# on the first attempt; on a cold start it is the only thing standing between
# the migration and a connection refused.
log_info "Waiting for Postgres to report healthy..."
DB_READY=""
for _ in $(seq 1 60); do
  if $SSH_CMD "$NAS_SSH_HOST" "/usr/local/bin/docker exec ${DB_CONTAINER_NAME} pg_isready -U routeloop -d routeloop" >/dev/null 2>&1; then
    DB_READY="yes"; break
  fi
  sleep 1
done
if [ -z "$DB_READY" ]; then
  log_error "Postgres did not become ready within 60s. Refusing to migrate or deploy."
  $SSH_CMD "$NAS_SSH_HOST" "/usr/local/bin/docker logs --tail 30 ${DB_CONTAINER_NAME}" || true
  exit 1
fi
log_success "Database ready"

# ------------------------------------------------------------ migrations -----
#
# BEFORE the new code serves anything, which is the half of this that fixes a
# live bug rather than an inconvenience. This step used to run as a post-deploy
# hook via `docker exec` into the app container AFTER it was already serving, so
# a deploy carrying a migration had a window where new code answered requests
# against the old schema.
#
# Applying migrations is idempotent — migrate() records each one in
# drizzle.__drizzle_migrations and skips what is already there — so a re-run
# after a fixed failure is safe.
#
# Fatal on failure, and the wording below is carried over verbatim from the hook
# this replaced. That text is the record of a real outage (2026-08-03, when a
# non-fatal schema step let prod drift three sprints behind, serving 500s on
# every page that touched a table with a missing column). A deploy whose schema
# step failed has not succeeded.
log_info "Applying Drizzle migrations..."
if $SSH_CMD "$NAS_SSH_HOST" "cd ${NAS_DEPLOY_PATH} && /usr/local/bin/docker-compose run --rm --no-deps -T migrate"; then
  log_success "Migrations applied"
else
  log_error "Migration FAILED. Refusing to deploy code against a database that does not match it."
  log_error ""
  log_error "LOOK AT THE SCHEMA BEFORE YOU DO ANYTHING. Two of the three causes below"
  log_error "look identical from here and the fixes are opposites:"
  log_error ""
  log_error "  DEPLOY_ENV=${DEPLOY_ENV} utils/deploy/deploy-utils.sh schema-state"
  log_error ""
  log_error "  1. A STALE VOLUME was adopted — the tables are from an older pivot of the"
  log_error "     schema and the row counts are zero. Compose namespaces volumes by"
  log_error "     COMPOSE_PROJECT_NAME, not by deploy directory, so a \"fresh\" environment"
  log_error "     can come up on a months-old database. DO NOT BASELINE THIS. Drop the"
  log_error "     schemas and let the migrations build it from 0000:"
  log_error "       docker exec <db-container> psql -U routeloop -d routeloop -c \\"
  log_error "         'DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;'"
  log_error "     Confirm the row counts really are zero first. This destroys the database."
  log_error ""
  log_error "  2. This database PREDATES drizzle/ and was never baselined, so migrate is"
  log_error "     trying to create tables that already exist. This is cause 1 with real"
  log_error "     data in it, and the schema must ALREADY match src/db/schema.ts — check"
  log_error "     that the table list is complete, not merely non-empty. Then, ONCE:"
  log_error "       DEPLOY_ENV=${DEPLOY_ENV} utils/deploy/deploy-utils.sh db-baseline"
  log_error "     A baseline records a claim it cannot verify: run it against a database"
  log_error "     that is actually behind and every later migration is skipped forever,"
  log_error "     leaving an app that 500s on columns that will never be created."
  log_error "     See docs/database.md."
  log_error ""
  log_error "  3. A migration genuinely failed against real data — a NOT NULL on a column"
  log_error "     holding nulls, or a unique constraint on duplicates. Fix it by editing"
  log_error "     the generated SQL to backfill first, not by forcing it through."
  log_error ""
  log_error "Re-run it and see the error in full:"
  log_error "  DEPLOY_ENV=${DEPLOY_ENV} utils/deploy/deploy-utils.sh migrate"
  log_error ""
  log_error "THE OLD CONTAINER IS STILL SERVING and still matches the old schema, so the"
  log_error "site is up. Nothing has been swapped."
  exit 1
fi

else
  # STAGE. Not a silent skip: a deploy that quietly does not migrate is exactly
  # the shape of the 2026-08-03 outage this script's error text is a record of,
  # so it says out loud which database it is about to serve and that the schema
  # is prod's to change.
  log_info "Stage runs on the production database (${DB_HOST}) — skipping converge and migrate."
  log_info "  A schema change reaches this environment when PROD is deployed, not before."
  log_info "  If the app fails its health gate below, the likeliest cause is that main"
  log_info "  carries a migration prod has not had yet. Deploy prod first."
fi

# ------------------------------------------------------------- the colors ----
#
# THE OLD CONTAINER IS NEVER RECREATED. It is replaced by whichever color is not
# currently serving, and the proxy is the last thing touched — so every failure
# before the cutover is a no-op on the live site.

LIVE_COLOR=$(resolve_live_color)
if [ -n "$FORCE_COLOR" ]; then
  TARGET_COLOR="$FORCE_COLOR"
  log_warning "Deploying to ${TARGET_COLOR} because --color was given, not because it is idle"
elif [ -z "$LIVE_COLOR" ]; then
  # FIRST DEPLOY ONTO THIS TOPOLOGY. Nothing is serving, so there is no idle
  # color and nothing to drain or roll back to — say so rather than inventing
  # one. Blue by convention, so a fresh environment is predictable.
  TARGET_COLOR="blue"
else
  TARGET_COLOR=$(other_color "$LIVE_COLOR")
fi
TARGET_SERVICE=$(service_for "$TARGET_COLOR")
TARGET_CONTAINER=$(container_for "$TARGET_COLOR")

if [ -n "$LIVE_COLOR" ]; then
  LIVE_SERVICE=$(service_for "$LIVE_COLOR")
  LIVE_CONTAINER=$(container_for "$LIVE_COLOR")
  log_info "Live: ${LIVE_COLOR} (${LIVE_CONTAINER}) → deploying ${TARGET_COLOR} (${TARGET_CONTAINER})"
else
  LIVE_SERVICE=""; LIVE_CONTAINER=""
  log_warning "Nothing is serving — this is a first deploy onto the blue/green topology."
  log_warning "There is no idle color to roll back to until the next deploy."
  log_info "Deploying ${TARGET_COLOR} (${TARGET_CONTAINER})"
fi

# Bring the proxy up if it is not already. Never a bare `up -d`: that would
# start every service in the file, and the two colors are exactly what must not
# both be started. They are behind Compose profiles for that reason, so naming
# them is the only way they run at all.
log_info "Converging proxy..."
nas "cd ${NAS_DEPLOY_PATH} && $COMPOSE up -d --no-deps proxy" || {
  log_error "Could not bring up the proxy. Nothing has been swapped."
  exit 1
}

if [ -n "$NO_OVERLAP" ] && [ -n "$LIVE_COLOR" ]; then
  # THE ESCAPE HATCH, AND IT HAS REAL DOWNTIME. Used when a migration cannot be
  # made backward compatible, so the old code must never see the new schema.
  log_warning "--no-overlap: stopping ${LIVE_COLOR} BEFORE starting ${TARGET_COLOR}."
  log_warning "This deploy HAS DOWNTIME — roughly the boot time of one container."
  nas "cd ${NAS_DEPLOY_PATH} && $COMPOSE stop ${LIVE_SERVICE}" || true
fi

log_info "Starting ${TARGET_COLOR}..."
nas "cd ${NAS_DEPLOY_PATH} && $COMPOSE up -d --no-deps --force-recreate ${TARGET_SERVICE}" || {
  log_error "Failed to start ${TARGET_COLOR}."
  nas "$DOCKER logs --tail 50 ${TARGET_CONTAINER}" || true
  [ -n "$LIVE_COLOR" ] && log_error "The proxy was never touched — ${LIVE_COLOR} is still serving."
  exit 1
}

# --------------------------------------------------------- the health gate ---
#
# ASKED OF THE CONTAINER DIRECTLY, not through the proxy, because the proxy is
# still pointed at the OLD color — a probe through it would cheerfully report
# the old container healthy and pass a gate that has tested nothing.
#
# The SHA assertion is the part that earns its keep: a 200 alone proves only
# that something is listening, and a Compose that decided the service was
# up-to-date would answer 200 with the old build.
log_info "Health-gating ${TARGET_COLOR} for ${GIT_SHA} (direct, not through the proxy)..."
GATE_OK=""
GATE_LAST=""
for _ in $(seq 1 60); do
  GATE_LAST=$(color_health "$TARGET_COLOR")
  case "$GATE_LAST" in
    *"\"build\":\"${GIT_SHA}\""*) GATE_OK="yes"; break ;;
  esac
  sleep 1
done

if [ -z "$GATE_OK" ]; then
  log_error "${TARGET_COLOR} did not report healthy with build ${GIT_SHA} within 60s."
  log_error "Last response: ${GATE_LAST:-<none>}"
  nas "$DOCKER logs --tail 50 ${TARGET_CONTAINER}" || true
  echo ""
  if [ -n "$LIVE_COLOR" ]; then
    log_warning "The new color failed its health gate and the proxy was never touched —"
    log_warning "the site is still serving ${LIVE_COLOR} and never blinked."
  else
    log_warning "The new color failed its health gate. Nothing was serving before it,"
    log_warning "so this environment is down until a color comes up."
  fi
  log_warning ""
  log_warning "BUT: migrations already ran. This environment's schema is now AHEAD of"
  log_warning "the code serving it. That is safe only if the migration was backward"
  log_warning "compatible — which is exactly what the expand/contract rule in"
  log_warning "AGENTS.md exists to guarantee. If it was not, roll the schema back by"
  log_warning "hand before doing anything else."
  exit 1
fi
log_success "${TARGET_COLOR} is healthy and reporting ${GIT_SHA}"

# --------------------------------------------------------------- cutover -----
log_info "Pointing the proxy at ${TARGET_COLOR}..."
if ! point_proxy_at "$TARGET_COLOR"; then
  log_error "Cutover failed. ${LIVE_COLOR:-nothing} is still serving and the site never blinked."
  exit 1
fi

# --------------------------------------------------------------- verify ------
#
# Through the HOST PORT this time — the one the tunnel actually targets — so
# this proves the whole path rather than the container in isolation.
log_info "Verifying through the tunnel origin on 127.0.0.1:${HOST_PORT}..."
VERIFY_OK=""
VERIFY_LAST=""
for _ in $(seq 1 30); do
  VERIFY_LAST=$(nas "curl -fsS --max-time 5 http://127.0.0.1:${HOST_PORT}/healthz" 2>/dev/null || true)
  case "$VERIFY_LAST" in
    *"\"build\":\"${GIT_SHA}\""*) VERIFY_OK="yes"; break ;;
  esac
  sleep 1
done

if [ -z "$VERIFY_OK" ]; then
  log_error "The origin is not serving ${GIT_SHA} after the cutover."
  log_error "Last response: ${VERIFY_LAST:-<none>}"
  if [ -z "$LIVE_COLOR" ]; then
    log_error "There is no previous color to roll back to — this was a first deploy."
    exit 1
  fi
  log_warning "Rolling the proxy back to ${LIVE_COLOR}..."
  if point_proxy_at "$LIVE_COLOR"; then
    log_success "Rolled back — ${LIVE_COLOR} is serving again."
  else
    log_error "ROLLBACK ALSO FAILED. Do this by hand, now:"
    log_error "  DEPLOY_ENV=${DEPLOY_ENV} utils/deploy/deploy-utils.sh cutover ${LIVE_COLOR}"
  fi
  exit 1
fi
log_success "Origin serving ${TARGET_COLOR} on 127.0.0.1:${HOST_PORT}, reporting ${GIT_SHA}"

# ------------------------------------------------------------ drain the old --
#
# LAST, AND ONLY AFTER THE VERIFY PASSED. Until this line the old color is still
# running and one `cutover` away from taking traffic back, which is the whole
# rollback story. `docker-compose stop` sends SIGTERM and waits out
# stop_grace_period, so the requests it is still holding finish — see
# src/shutdown.ts.
if [ -z "$NO_OVERLAP" ] && [ -n "$LIVE_COLOR" ]; then
  log_info "Draining ${LIVE_COLOR}..."
  nas "cd ${NAS_DEPLOY_PATH} && $COMPOSE stop ${LIVE_SERVICE}" || log_warning "Could not stop ${LIVE_COLOR} — it is idle, so this is not fatal."
fi

# ------------------------------------------------------ cloudflare purge -----
purge_cloudflare_cache() {
  if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] || [ -z "${CLOUDFLARE_ZONE_ID:-}" ]; then
    log_warning "Cloudflare credentials not set — skipping purge"; return 0
  fi
  local response
  response=$(curl -s -X POST \
    "https://api.cloudflare.com/client/v4/zones/${CLOUDFLARE_ZONE_ID}/purge_cache" \
    -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
    -H "Content-Type: application/json" \
    -d '{"purge_everything":true}')
  if echo "$response" | grep -q '"success"[[:space:]]*:[[:space:]]*true'; then
    log_success "Cloudflare cache purged"
  else
    log_warning "Cloudflare cache purge failed (non-fatal)"
  fi
}
purge_cloudflare_cache

TOTAL_TIME=$(($(date +%s) - DEPLOY_START))

# -------------------------------------------------------------- summary ------
echo ""
echo -e "${CYAN}═══ ${PROJECT_NAME} — ${ENV_COLOR}${ENV_LABEL}${NC}${CYAN} deploy complete ═══${NC}"
echo -e "  Target        : ${BOLD}${TARGET_URL}${NC}"
echo -e "  Git           : ${BOLD}${GIT_SHA}${NC} (${GIT_BRANCH})"
echo -e "  Version       : ${BOLD}${APP_VERSION}${NC}"
echo -e "  Serving       : ${TARGET_COLOR} (${TARGET_CONTAINER}) → 127.0.0.1:${HOST_PORT}"
if [ -n "$LIVE_COLOR" ]; then
  # STOPPED, not warm. The drain above stops it once the origin verify passes,
  # which is deliberate — two live app containers on this NAS is memory spent on
  # nothing, and the next deploy force-recreates the idle one anyway. Rolling
  # back is therefore start-then-cutover rather than cutover alone, so the
  # command is printed rather than described.
  echo -e "  Previous      : ${LIVE_COLOR} (${LIVE_CONTAINER}), drained and stopped"
  echo -e "  ${DIM}Roll back:      docker-compose up -d --no-deps ${LIVE_SERVICE}${NC}"
  echo -e "  ${DIM}                then deploy-utils.sh cutover ${LIVE_COLOR}${NC}"
else
  echo -e "  Previous      : none — first deploy onto this topology"
fi
echo -e "  Build time    : $(format_time $BUILD_TIME)"
echo -e "  Transfer time : $(format_time $TRANSFER_TIME)"
echo -e "  Total time    : ${GREEN}$(format_time $TOTAL_TIME)${NC}"
echo -e "  Timestamp     : $(date '+%Y-%m-%d %H:%M:%S')"
echo ""
echo -e "${YELLOW}Useful commands:${NC}"
echo "  Logs:    ./utils/deploy/deploy-utils.sh logs"
echo "  Status:  ./utils/deploy/deploy-utils.sh status"
echo "  Restart: ./utils/deploy/deploy-utils.sh restart"
echo ""
