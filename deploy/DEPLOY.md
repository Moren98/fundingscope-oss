# Despliegue del motor en el VPS

Despliegue del motor en un VPS propio con Docker Compose.
Las claves y el token del bot solo se escriben en el
`.env` del VPS, nunca por chat, nunca en el repo.

## 0. Antes de empezar

- Host probable: `<tu-vps>`; confirma host y usuario SSH con el operador.
- El motor lee `.env` con `--env-file`; **no** instales dependencias nuevas fuera de `npm ci`.

## 1. Inspección en solo lectura (no cambies nada)

Objetivo: saber cómo se sirve ya la otra mini app por HTTPS, para servir esta igual sin romperla.

```bash
ssh <usuario>@<host>
node -v                                   # hace falta >= 22.13
ss -ltnp                                  # puertos en escucha (¿80/443? ¿qué proceso?)
systemctl --user list-units --type=service
systemctl list-units --type=service --state=running
ls /etc/nginx/sites-enabled /etc/caddy 2>/dev/null; cat /etc/caddy/Caddyfile 2>/dev/null
pgrep -a cloudflared                      # ¿túnel de Cloudflare?
```

Anota en este fichero (sección "Hallazgos") qué mecanismo hay (nginx / caddy / cloudflared / otro), el dominio y el puerto
de la mini app existente, y que el puerto `5180` está libre. Si Node es < 22.13, instálalo **en el usuario** con fnm/nvm.

## 2. Código y dependencias

```bash
git clone <repo> ~/fundingscope && cd ~/fundingscope   # o git pull si ya existe
git checkout <rama a desplegar>
npm ci
npm test                                                # debe terminar con "# cancelled 0" y "# fail 0"
```

## 3. HTTPS por el mismo mecanismo que la mini app existente

El motor escucha solo en local (`FS_ENGINE_HOST=127.0.0.1`, `FS_ENGINE_PORT=5180`) y sirve la mini app (`/`) y la API (`/api/*`).
Publícalo con el mecanismo hallado en el paso 1, **añadiendo** una ruta o un subdominio propio sin tocar la configuración existente:

- nginx/caddy: un `server`/ruta nuevo que haga proxy a `127.0.0.1:5180`; recarga con `nginx -t && systemctl reload nginx`
  (o `caddy reload`) solo después de comprobar la sintaxis.
- cloudflared: una entrada de ingress nueva (hostname propio → `http://127.0.0.1:5180`). Si el túnel es rápido y su URL cambia,
  el motor actualiza el botón de menú con `setMenuButton` en cada arranque (hace falta `FS_TG_WEBAPP_URL` con la URL vigente).

`FS_TG_WEBAPP_URL` debe empezar por `https://`: con `NODE_ENV=production` el motor se niega a arrancar si no.
Comprueba que la mini app existente sigue respondiendo igual que antes.

## 4. Bot nuevo y `.env`

1. El operador crea un bot nuevo en **@BotFather** (exclusivo de este servicio; no reutilices el de otra app).
2. Crea `~/fundingscope/.env` en el VPS (el operador pega los valores él mismo) a partir de `.env.example`:
   `FS_TG_BOT_TOKEN`, `FS_TG_CHAT_IDS`, `FS_TG_WEBAPP_URL`, `FS_TXFLOW_ACCOUNT`, `FS_TXFLOW_AGENT_KEY`, `FS_RISEX_ACCOUNT`,
   `FS_RISEX_SIGNER_KEY`, y los topes. **Sube** `FS_MAX_LEG_NOTIONAL_USD` y `FS_MAX_LEVERAGE` (los valores de prueba 50 y 3 no
   sirven para operar la estrategia; ajústalos a tu capital y mira `.env.example`).
3. Permisos estrictos:

```bash
chmod 600 ~/fundingscope/.env
ls -l ~/fundingscope/.env        # -rw------- 
```

Nunca `FS_ENGINE_DEV_NOAUTH=1` en el VPS (el motor lo rechaza con `NODE_ENV=production`).

## 5. Servicio systemd de usuario

```bash
mkdir -p ~/.config/systemd/user
cp ~/fundingscope/deploy/fundingscope-engine.service ~/.config/systemd/user/
systemctl --user daemon-reload
loginctl enable-linger "$USER"                 # el servicio sobrevive al cierre de sesión y arranca al reiniciar el VPS
systemctl --user enable --now fundingscope-engine.service
systemctl --user status fundingscope-engine.service
journalctl --user -u fundingscope-engine.service -f
```

La unidad usa `/usr/bin/env node`: si Node está instalado con fnm/nvm y no está en el `PATH` de systemd, añade una línea
`Environment=PATH=...` con su directorio (o enlaza `node` en `~/.local/bin` y añádelo).

## 6. Verificación

1. **Arranque:** llega al Telegram del operador la alerta 🟢 `engine_started` (con el apalancamiento en vigor, operaciones pendientes y resultado de la reconciliación).
2. **Mini app:** se abre desde el botón de menú del bot nuevo; fuera de Telegram muestra "Ábrelo desde Telegram".
3. **Saldos reales:** `/api/state` (desde la mini app, pestaña Estado) muestra los valores de cuenta de RISEx y TxFlow y coinciden con las webs.
   Sin Telegram no se puede llamar a la API (initData); mira la pestaña Estado, no `curl`.
4. **Parada y reinicio limpios:**

```bash
systemctl --user kill --signal=SIGTERM fundingscope-engine.service    # equivale a `kill -TERM <pid>`
journalctl --user -u fundingscope-engine.service -n 30                 # "parando (las posiciones se quedan como están)" y "parado"
```

   systemd reinicia el servicio solo (`Restart=always`): debe llegar **otra** alerta `engine_started` y la reconciliación debe
   salir limpia ("sin cambios externos"). Las posiciones no se tocan al parar.
5. **Estrategia de spread:** pestaña Oro: el colector acumula datos desde el arranque; no abre nada hasta tener las horas
   mínimas (6 h por defecto) y hasta que pulses ARRANCAR en Control. Empieza con un tamaño pequeño (`FS_SPREAD_SIZE`).

## Hallazgos del VPS (rellenar en el paso 1)

- Node: …
- Mecanismo HTTPS de la mini app existente: …
- Dominio / puerto: …
- Puerto 5180 libre: …

## Variante Docker + Traefik (el VPS real, hallado el 2026-11-03)

Hallazgos: Node 22.22.1; 80/443 los publica `traefik-traefik-1` (Traefik v3, solo provider Docker con
`exposedbydefault=false`, resolver `le` con TLS challenge, red `traefik-net`); otro contenedor ya detrás de él;
puerto 5180 libre. Como Traefik solo ve contenedores, el motor corre en el suyo, con etiquetas, **sin tocar Traefik**
(se saltan los pasos 3 y 5 de arriba: no hay systemd; Docker lo reinicia con `restart: always`).

```bash
git clone https://github.com/Moren98/fundingscope.git /opt/fundingscope && cd /opt/fundingscope
```
```bash
git checkout feat/vps-import
```
Los secretos (claves, token de Telegram) van en `/etc/fundingscope/secrets.env` (chmod 600, fuera del repo; el compose lo lee tras `.env`).
El motor lee el entorno SOLO al arrancar: tras cambiar cualquiera de los dos ficheros, `docker compose ... up -d --force-recreate`.
Crea `.env` (paso 4 de arriba) con además `FS_DOMAIN=<subdominio que apunta a este servidor>` y
`FS_TG_WEBAPP_URL=https://<ese subdominio>/`; después `chmod 600 .env`.
```bash
docker compose --env-file .env -f deploy/docker-compose.yml up -d --build
```
```bash
docker logs -f fundingscope-engine-1
```
Parada limpia y reinicio: `docker stop fundingscope-engine-1` (SIGTERM; espera hasta 45 s) y `docker start fundingscope-engine-1`.
La base SQLite persiste en el volumen `fundingscope_engine-data`. Actualizar: `git pull` y repetir el `up -d --build`.

## Despliegue por git (sin descargar ZIP ni `scp`)

El VPS tira del código directamente de GitHub. Se configura UNA vez y después cada despliegue es un comando.

**Una sola vez (como root en el VPS):**

1. En GitHub: Settings → Developer settings → Fine-grained tokens → Generate new token. Solo el repo `Moren98/fundingscope`,
   permiso **Contents: Read-only**, caducidad 90 días. (Si la organización no deja crearlo, usa el método del ZIP de arriba.)
2. Guardarlo en el VPS sin que salga por pantalla (queda en `~/.git-credentials`, permisos 600, solo root):
   ```bash
   read -rs -p "Token: " T; echo
   git config --global credential.helper store
   printf 'https://Moren98:%s@github.com\n' "$T" > ~/.git-credentials; chmod 600 ~/.git-credentials; unset T
   ```
3. Clon nuevo conservando el `.env` (los secretos están fuera, en `/etc/fundingscope/secrets.env`):
   ```bash
   mv /opt/fundingscope /opt/fundingscope.old
   git clone -b <rama> https://github.com/Moren98/fundingscope.git /opt/fundingscope
   cp /opt/fundingscope.old/.env /opt/fundingscope/.env
   cd /opt/fundingscope && deploy/update.sh --force
   ```
   Cuando funcione: `rm -rf /opt/fundingscope.old`.

**Cada despliegue:**

```bash
cd /opt/fundingscope && deploy/update.sh            # la rama actual del clon
cd /opt/fundingscope && deploy/update.sh <rama>     # o cambiar de rama
cd /opt/fundingscope && deploy/update.sh --rollback # volver al commit anterior
```

`update.sh` hace `git fetch`, muestra los commits nuevos, **se niega si hay operaciones abiertas** (usa `--force` para saltarlo),
no pisa cambios locales en ficheros versionados, recrea el contenedor, espera a que el motor responda y enseña el log. No toca
`.env` ni `secrets.env`. Si el motor no responde, sale con error y te dice cómo volver atrás (`--rollback`).
Para revocar el acceso: borra el token en GitHub y `rm ~/.git-credentials`.

## Vigía por Telegram (cron en el host)

`deploy/vigia.sh` corre en el host cada 10 min. Solo lee: nunca opera. Avisa por el mismo bot y a los mismos chats que el motor
(`FS_TG_BOT_TOKEN` / `FS_TG_CHAT_IDS` de `/etc/fundingscope/secrets.env`) de lo que el motor no puede o no suele avisar:

- **El motor:** está caído (y cuando vuelve) o se ha reiniciado.
- **Ciclos:** cada ciclo real de spread o carry cerrado, con el acumulado del activo desde `VIGIA_FROM`.
- **Bucles:** ≥ 8 ops de un activo, o ≥ 5 órdenes rechazadas, en una pasada.
- **Contabilidad:** un dueño `bot:*` con las patas descuadradas, o con posición y sin ciclo abierto.
- **Pausas y ops:** un activo entra en pausa, o una op sigue abierta más de 10 min.

Un mismo aviso no se repite antes de 6 h. El estado se guarda en `/var/lib/fundingscope-vigia/state.json`, y el registro de
avisos en `/var/log/fundingscope-vigia.log`.

```bash
cat > /etc/cron.d/fundingscope-vigia <<'CRON'
*/10 * * * * root /opt/fundingscope/deploy/vigia.sh >> /var/log/fundingscope-vigia.log 2>&1
CRON
/opt/fundingscope/deploy/vigia.sh --test   # mensaje de prueba
```

`deploy/update.sh` actualiza el clon, y con él el vigía. Para quitarlo: `rm /etc/cron.d/fundingscope-vigia`.
