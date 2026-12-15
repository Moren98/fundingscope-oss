#!/usr/bin/env bash
# Vigía del motor, EN EL HOST del VPS (cron cada 10 min; ver deploy/DEPLOY.md, «Vigía por Telegram»). Solo lee; nunca opera.
#   - motor caído o reiniciado: lo mira desde fuera (el motor no puede avisar de su propia caída)
#   - el resto (ciclos cerrados, bucles, contabilidad, pausas, ops colgadas) lo decide deploy/vigia.js dentro del contenedor
# Manda los avisos al mismo bot y chats que el motor (FS_TG_BOT_TOKEN / FS_TG_CHAT_IDS de /etc/fundingscope/secrets.env).
# El token nunca aparece en la línea de comandos (curl lee la URL por stdin). Estado en $STATE (since, avisos enviados, pausas).
#   deploy/vigia.sh          una pasada
#   deploy/vigia.sh --test   manda un mensaje de prueba y sale
set -uo pipefail
cd "$(dirname "$0")/.."
C="${FS_CONTAINER:-fundingscope-engine-1}"
SECRETS="${FS_SECRETS:-/etc/fundingscope/secrets.env}"
STATE="${VIGIA_STATE_FILE:-/var/lib/fundingscope-vigia/state.json}"
mkdir -p "$(dirname "$STATE")"

TOKEN="$(sed -n 's/^FS_TG_BOT_TOKEN=//p' "$SECRETS" | tail -1 | tr -d '"'"'"' \r')"
CHATS="$(sed -n 's/^FS_TG_CHAT_IDS=//p' "$SECRETS" | tail -1 | tr -d '"'"'"' \r')"
[ -n "$TOKEN" ] && [ -n "$CHATS" ] || { echo "$(date -u +%FT%TZ) falta FS_TG_BOT_TOKEN o FS_TG_CHAT_IDS en $SECRETS" >&2; exit 1; }

send() {
  local text="🛰 Vigía FundingScope
$1" chat
  for chat in ${CHATS//,/ }; do
    printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TOKEN" \
      | curl -s -m 20 -o /dev/null -w '%{http_code}' -K - --data-urlencode "chat_id=$chat" --data-urlencode "text=$text" \
      | grep -q '^200$' || echo "$(date -u +%FT%TZ) Telegram no aceptó el aviso para el chat $chat" >&2
  done
  echo "$(date -u +%FT%TZ) aviso: ${1%%$'\n'*}"
}

if [ "${1:-}" = "--test" ]; then send "Prueba: el vigía está instalado y puede escribirte."; exit 0; fi

PREV="$(cat "$STATE" 2>/dev/null || echo '{}')"
jq -e . >/dev/null 2>&1 <<<"$PREV" || PREV='{}'

# ---- el contenedor ----
INFO="$(docker inspect -f '{{.State.Status}} {{.RestartCount}} {{.State.StartedAt}}' "$C" 2>/dev/null || echo 'missing 0 -')"
read -r STATUS RESTARTS STARTED <<<"$INFO"
WAS_DOWN="$(jq -r '.down // false' <<<"$PREV")"
if [ "$STATUS" != "running" ]; then
  [ "$WAS_DOWN" = "true" ] || send "EL MOTOR NO ESTÁ EN MARCHA (estado: $STATUS). Las posiciones abiertas no tienen vigilancia. docker ps -a / docker logs $C"
  jq -c '.down = true' <<<"$PREV" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
  exit 0
fi
[ "$WAS_DOWN" = "true" ] && send "El motor vuelve a estar en marcha (arranque $STARTED)."
PREV_STARTED="$(jq -r '.started // empty' <<<"$PREV")"
if [ -n "$PREV_STARTED" ] && [ "$PREV_STARTED" != "$STARTED" ] && [ "$WAS_DOWN" != "true" ]; then
  send "El motor se ha reiniciado (arranque $STARTED, reinicios $RESTARTS). Si no lo has desplegado tú, mira docker logs $C."
fi

# ---- lo de dentro ----
OUT="$(docker exec -i -e VIGIA_STATE="$(jq -c '.engine // {}' <<<"$PREV")" ${VIGIA_FROM:+-e VIGIA_FROM="$VIGIA_FROM"} "$C" node --no-warnings - < deploy/vigia.js 2>&1)"
ENGINE_STATE="$(sed -n 's/^STATE //p' <<<"$OUT" | tail -1)"
FAIL=false
if [ -z "$ENGINE_STATE" ]; then
  FAIL=true
  echo "$(date -u +%FT%TZ) vigia.js falló: $(tail -3 <<<"$OUT")" >&2
  [ "$(jq -r '.fail // false' <<<"$PREV")" = "true" ] || send "El vigía no puede leer la base del motor: $(tail -1 <<<"$OUT" | cut -c1-200)"
  ENGINE_STATE="$(jq -c '.engine // {}' <<<"$PREV")"
fi
while IFS= read -r line; do
  [ -n "$line" ] && send "$(jq -r . <<<"$line")"
done < <(sed -n 's/^MSG //p' <<<"$OUT")

jq -n -c --argjson e "$ENGINE_STATE" --arg s "$STARTED" --argjson f "$FAIL" '{down: false, fail: $f, started: $s, engine: $e}' > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
