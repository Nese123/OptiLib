#!/usr/bin/env bash
# Monthly MolPort maintenance for the production Docker stack.
#
# Runs the "Database maintenance" procedure from DEPLOYMENT.md unattended:
# stop the app, back up molport.db, apply the MolPort delta, prepare the
# databases for read-only mounts, restart, check /health and rebuild the
# example result. Meant to be started as root by optilib-molport-update.timer.
#
# The services are restarted even when the update fails. A failed update rolls
# back its own transaction, so the backup is only needed if the database is
# damaged some other way. The exit status is non-zero on any failure, so
# systemd marks the unit failed.
#
# Environment (all optional):
#   OPTILIB_BACKUP_DIR   where the pre-update copy goes (default /var/backups/optilib)
#   OPTILIB_HEALTH_HOST  Host header for the health check (default: first TRUSTED_HOSTS entry)
#   COMPOSE_FILE         honoured by docker compose, for servers that use override files
set -Eeuo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${OPTILIB_BACKUP_DIR:-/var/backups/optilib}"
LOCK_FILE="/run/lock/optilib-molport-update.lock"
HEALTH_URL="http://127.0.0.1:5000/health"
HEALTH_ATTEMPTS=24   # 5 s apart: two minutes for startup

cd "$REPO_DIR"

log() { printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
    log "Another MolPort update is already running; exiting."
    exit 1
fi

env_value() {
    # Last assignment of $1 in .env, without surrounding quotes.
    sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" .env | tail -n 1 | tr -d "\"'" | tr -d '[:space:]'
}

# Check what can be checked before taking the site down.
[[ -f .env ]] || { log "No .env in $REPO_DIR"; exit 1; }
[[ -f database/molport.db ]] || { log "database/molport.db not found"; exit 1; }
if [[ -z "$(env_value MOLPORT_FTP_USER)" || -z "$(env_value MOLPORT_FTP_PASS)" ]]; then
    log "MOLPORT_FTP_USER and MOLPORT_FTP_PASS must be set in .env"
    exit 1
fi
HEALTH_HOST="${OPTILIB_HEALTH_HOST:-$(env_value TRUSTED_HOSTS | cut -d, -f1)}"

install -d -m 700 "$BACKUP_DIR"
needed_kb=$(du -k database/molport.db | cut -f1)
free_kb=$(df -Pk "$BACKUP_DIR" | awk 'NR==2 {print $4}')
if (( free_kb < needed_kb * 11 / 10 )); then
    log "Not enough space in $BACKUP_DIR for a backup of molport.db"
    exit 1
fi

services_stopped=0
restart_services() {
    if (( services_stopped )); then
        log "Starting computation and optilib..."
        docker compose up -d computation optilib || log "Restart FAILED: start the services by hand"
        services_stopped=0
    fi
}
on_exit() {
    local status=$?
    if (( services_stopped )); then
        # Leave the databases in the read-only-mount state before restarting.
        docker compose --profile maintenance run --rm --no-deps molport-updater \
            python scripts/prepare_readonly_databases.py || true
        restart_services
    fi
    if (( status != 0 )); then
        log "MolPort update FAILED (exit $status)."
    fi
}
trap on_exit EXIT
trap 'exit 143' TERM INT

log "Stopping optilib and computation (running computations are cancelled)..."
services_stopped=1
docker compose stop optilib computation

backup="$BACKUP_DIR/molport.db.$(date -u +%Y%m%d)"
log "Backing up molport.db to $backup..."
cp --sparse=always database/molport.db "$backup.partial"
mv "$backup.partial" "$backup"
# Keep the two most recent backups.
ls -1t "$BACKUP_DIR"/molport.db.* 2>/dev/null | grep -v '\.partial$' | tail -n +3 | xargs -r rm -f --

log "Applying the MolPort delta..."
docker compose --profile maintenance run --rm --no-deps molport-updater

log "Preparing databases for read-only mounts..."
docker compose --profile maintenance run --rm --no-deps molport-updater \
    python scripts/prepare_readonly_databases.py

restart_services

log "Waiting for /health..."
healthy=0
for (( i = 0; i < HEALTH_ATTEMPTS; i++ )); do
    if curl -fsS -o /dev/null -H "Host: $HEALTH_HOST" "$HEALTH_URL"; then
        healthy=1
        break
    fi
    sleep 5
done
if (( ! healthy )); then
    log "/health did not return 200 after restart; see: docker compose logs optilib computation"
    exit 1
fi

log "Rebuilding the example result..."
docker compose run --rm --no-deps computation python scripts/build_example_results.py

log "MolPort update finished."
