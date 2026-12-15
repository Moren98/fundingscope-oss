#!/usr/bin/env bash
# Actualiza el motor desde GitHub y lo recrea, con comprobaciones. Se ejecuta EN EL VPS, desde el clon del repo.
#   deploy/update.sh [rama] [--force] [--rollback]
#     rama        rama a desplegar (por defecto, la rama actual del clon)
#     --force     sigue aunque haya operaciones abiertas o cambios locales en ficheros versionados
#     --rollback  vuelve al commit anterior al último despliegue (guardado en .deploy-prev) y recrea
# Pasos: 1) git fetch  2) se niega si hay operaciones abiertas (parar/recrear no toca posiciones, pero así no se corta una
# maker a medias)  3) git checkout de la rama  4) docker compose up -d --build --force-recreate  5) espera a que el motor
# responda  6) muestra el log. No toca .env ni /etc/fundingscope/secrets.env (no están en git).
set -euo pipefail
cd "$(dirname "$0")/.."

CONTAINER="${FS_CONTAINER:-fundingscope-engine-1}"
COMPOSE=(docker compose --env-file .env -f deploy/docker-compose.yml)
FORCE=0; ROLLBACK=0; BRANCH=""
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    --rollback) ROLLBACK=1 ;;
    -*) echo "opción desconocida: $a" >&2; exit 2 ;;
    *) BRANCH="$a" ;;
  esac
done

[ -d .git ] || { echo "Esto no es un clon de git (falta .git). Mira deploy/DEPLOY.md, «Despliegue por git»." >&2; exit 1; }
[ -f .env ] || { echo "Falta .env en $(pwd)" >&2; exit 1; }

CUR="$(git rev-parse HEAD)"
if [ "$FORCE" = 0 ] && [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Hay cambios locales en ficheros versionados (se perderían). Revísalos con «git status» o usa --force." >&2
  exit 1
fi

if [ "$ROLLBACK" = 1 ]; then
  [ -f .deploy-prev ] || { echo "No hay despliegue anterior guardado (.deploy-prev)." >&2; exit 1; }
  TARGET="$(cat .deploy-prev)"
  echo "== volviendo a ${TARGET:0:8}"
  git checkout -q --detach "$TARGET"
else
  [ -n "$BRANCH" ] || BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  [ "$BRANCH" != "HEAD" ] || { echo "El clon está en HEAD suelto: indica la rama (deploy/update.sh <rama>)." >&2; exit 1; }
  echo "== git fetch origin $BRANCH"
  git fetch -q origin "$BRANCH"
  NEW="$(git rev-parse "origin/$BRANCH")"
  if [ "$NEW" = "$CUR" ] && [ "$FORCE" = 0 ]; then
    echo "Ya está en ${NEW:0:8} (rama $BRANCH). Nada que desplegar (usa --force para reconstruir igualmente)."
    exit 0
  fi
  echo "== cambios: ${CUR:0:8} -> ${NEW:0:8}"
  git log --oneline --no-decorate "${CUR}..${NEW}" 2>/dev/null | head -20 || true
fi

echo "== operaciones abiertas del motor"
OPEN="$(docker exec "$CONTAINER" node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/data/engine.db');console.log(db.prepare(\"select count(*) n from ops where status not in ('done','failed','unwound')\").get().n)" 2>/dev/null || echo "?")"
echo "abiertas: $OPEN"
if [ "$OPEN" != "0" ] && [ "$OPEN" != "?" ] && [ "$FORCE" = 0 ]; then
  echo "Hay operaciones abiertas: no se despliega ahora (espera a que terminen o usa --force)." >&2
  exit 1
fi

if [ "$ROLLBACK" = 0 ]; then
  echo "$CUR" > .deploy-prev
  git checkout -q -B "$BRANCH" "origin/$BRANCH"
fi

echo "== reconstruir y recrear"
"${COMPOSE[@]}" up -d --build --force-recreate

echo "== esperando al motor"
OK=0
TRIES="${FS_WAIT_TRIES:-30}"; PAUSE="${FS_WAIT_SLEEP:-2}"
for _ in $(seq 1 "$TRIES"); do
  if docker exec "$CONTAINER" node -e "fetch('http://127.0.0.1:5180/').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then OK=1; break; fi
  sleep "$PAUSE"
done
docker logs "$CONTAINER" --tail 15 2>&1 | grep -v ExperimentalWarning || true
if [ "$OK" = 1 ]; then
  echo "== OK: desplegado $(git rev-parse --short HEAD) (antes ${CUR:0:8}). Para volver atrás: deploy/update.sh --rollback"
else
  echo "== EL MOTOR NO RESPONDE tras $((TRIES * PAUSE)) s. Mira el log de arriba. Para volver atrás: deploy/update.sh --rollback" >&2
  exit 1
fi
