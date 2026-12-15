# Libros RISEx por WebSocket

El colector usa el canal público `orderbook` de RISEx por defecto (encendido salvo `FS_RISEX_WS=0`, que vuelve a REST). El canal privado y las decisiones por evento vienen APAGADOS por defecto y se activan con `FS_RISEX_PRIVATE_WS=1` y `FS_BOOK_EVENTS=1` una vez que el stream público haya funcionado un tiempo en producción. No requiere claves adicionales. El ejecutor sigue leyendo por REST: este cambio no modifica fills, posiciones, orden de patas, tamaños, bandas ni maker.

Se reconstruye el libro completo desde el snapshot y los niveles modificados, se ignoran mensajes anteriores por bloque/log y se valida cada update con CRC32 sobre enteros de 18 decimales. Un checksum ausente o incorrecto invalida el libro y fuerza una nueva suscripción. Al reiniciar el canal se invalidan todos los mercados hasta recibir sus nuevos snapshots. Tras un corte se descartan los libros y se reconecta con espera creciente. Mientras no haya libro válido, el adaptador vuelve a REST; ese respaldo conserva el riesgo conocido de datos REST atrasados.

Un libro sin cambios sigue siendo válido mientras el socket recibe tráfico; sin tráfico durante 45 segundos se deja de servir y se reconecta. El colector guarda historia cada segundo y mantiene una vista en memoria actualizada por eventos para las decisiones de spread.

Referencia de protocolo: https://developer.rise.trade/reference/orderbook-channel

Validación pública de solo lectura, 2026-11-09: XAU (17) y SOL (4), 25 segundos, dos snapshots y 262 updates, cero fallos de checksum, cero mensajes inválidos. Sin firma ni envío de órdenes. Pruebas específicas: `node --test test/engine/risex-stream.test.js`.

## Posiciones y fills privados

El motor abre una sesión privada con `auth_v2`, firmando `RegisterV2` con la clave de sesión existente y un nonce de un solo uso. Está apagado por defecto: `FS_RISEX_PRIVATE_WS=1` lo enciende, de forma independiente del libro público. No se registran claves, firmas ni mensajes de error del servidor que puedan repetir la autenticación.

Las lecturas de posiciones del ejecutor usan el snapshot privado y sus updates cuando la conexión está sana. El signo de `size` manda, también para cierres a cero. Los mensajes repetidos o anteriores por bloque/log se ignoran. Un corte, un dato inválido o un fallo de autenticación descarta el estado y reconecta. Hasta el nuevo snapshot se usa REST.

La confirmación de fills mantiene el filtro por mercado y `client_order_id`, deduplicando cada fill. La caché solo responde si cubre toda la ventana pedida; ante un hueco, reconexión o expulsión por retención vuelve al historial REST. La retención está limitada a diez minutos y 10.000 fills. La reconciliación con `notBefore`, la lectura de equity/margen y el historial contable siguen en REST; el stream no escribe fills directamente en la base ni cambia su atribución.

Los eventos privados despiertan la medición de la pata sin esperar los 400 ms del sondeo. Los fills parciales conservan un intervalo de estabilidad de 400 ms para no confundir dos notificaciones próximas con una orden terminada. Antes de registrar una apertura se sigue exigiendo que la cantidad medida coincida con los fills de esa orden.

Validación desde el VPS el 2026-11-09, con una sesión temporal de 20 segundos: autenticación aceptada, snapshot recibido, canal de fills confirmado y cero errores. No hubo updates ni fills durante esa ventana, por lo que el procesamiento de ejecuciones se validó con pruebas controladas, incluyendo un ciclo cubierto con posiciones REST e historial inaccesibles. No se desplegó ni reinició el motor y no se enviaron órdenes. El respaldo REST conserva su riesgo conocido de retraso: este cambio no garantiza eliminar todos los casos de lectura inconsistente.

Referencias: [autenticación](https://developer.rise.trade/reference/authentication-3), [posiciones](https://developer.rise.trade/reference/positions-channel), [fills](https://developer.rise.trade/reference/fills-channel).

## Decisiones por evento público

Con `FS_BOOK_EVENTS=1` (apagado por defecto) y los dos streams públicos habilitados, cada snapshot/update válido de un par seguido refresca precios y profundidad en memoria y despierta solo su estrategia de spread. En RISEx se notifica después de verificar el checksum; en TxFlow se descartan mensajes con una hora de venue anterior a la última aceptada en esa conexión. Sin `FS_BOOK_EVENTS=1` se conserva la evaluación por sondeo. Este interruptor no desactiva los streams ni los canales privados.

La ruta de eventos lee exclusivamente las cachés WebSocket: no dispara peticiones REST. Un par con un libro no disponible no genera una nueva señal; la frescura de una vista por eventos también deja de autorizar operaciones si cualquiera de sus streams deja de servir un libro. El sondeo periódico sigue siendo el respaldo. Cada activo tiene una sola evaluación en vuelo y, si llegan más eventos, como máximo una repetición pendiente con los precios más recientes. La estrategia vuelve a consultar precio y frescura después de sus esperas de funding y de adquirir su bloqueo.

La historia para percentiles y centros de bandas mantiene el muestreo de un segundo. Los eventos no añaden filas a SQLite, para no ponderar más los mercados con más actividad ni multiplicar la retención. Una respuesta REST iniciada antes de un evento no puede sobrescribir la vista nueva. Los precios en memoria y su profundidad comparten la misma marca temporal; se ha corregido el cableado del arranque para que `sizedRow` reciba esa profundidad y evalúe el tamaño del ciclo.

No cambia los parámetros de bandas, tamaños, topes diarios, orden de patas ni activación de maker/carry. Sí adelanta el momento en que una estrategia ya habilitada puede detectar una oportunidad. No está desplegado en el VPS.

## Captura de candidatos sin operar

El script público siguiente guarda una observación por evento aceptado cuando ambos libros son válidos. No necesita `.env`, firmas ni claves. Incluye el venue que originó la actualización, recepción local de cada libro, bloque/log de RISEx, hora de TxFlow, spread y coste de barrer el nocional indicado. La versión 2 añade los primeros 20 niveles por lado y la generación del libro para simular cantidades comunes y detectar reconexiones. Los eventos sin ambos libros disponibles quedan marcados como `gap`; no se rellenan con REST. El fichero usa creación exclusiva: no sobrescribe una captura existente.

```powershell
node scripts/capture-ws-books.mjs --assets BNB,ZEC,HYPE,SPY,QQQ,MU,BTC,ETH --seconds 172800 --usd 8000 --out capture/ws-candidatos.jsonl
```

Crear antes `capture/` si no existe. `--seconds` es la duración en segundos (172800 = dos días). `Ctrl+C` termina la captura y cierra el fichero. Para varios días, `scripts/capture-ws-session.mjs` añade rotación, presupuesto de disco y estado consultable; véase [WS-RESEARCH.md](WS-RESEARCH.md). La cabecera y el resumen final son JSONL con tipos `meta` y `end`. El resumen expone errores/checksums, huecos y descartes por escritura; si el disco no sigue el ritmo, los descartes son explícitos y el script termina con código 1. También termina con código 1 si no obtuvo ninguna observación. Los eventos `gap` y las horas de recepción deben respetarse al analizar: la cadencia de ambos feeds es distinta y el venue de la notificación no demuestra por sí solo causalidad económica.

Prueba pública local del 2026-11-09: XAU, SOL, BNB, ZEC, HYPE, SPY, QQQ, MU, BTC y ETH durante 20 segundos; 916 observaciones, 16 intervalos marcados sin ambos libros, cero descartes de escritura y cero errores de checksum. La prueba no se conecta al ejecutor ni modifica la base del motor. Posteriormente se arrancó la sesión local acotada `capture/session-48h-20261109`; su estado actual está en `session.json`.

El analizador `scripts/analyze-ws-books.mjs` ya mide movimientos observados y reversiones, y explora bandas con profundidad, comisiones y latencia. Uso, supuestos y límites en [WS-RESEARCH.md](WS-RESEARCH.md).

Pendiente: capturar 2–3 días y contrastar fuera de muestra antes de cambiar patas o seleccionar nuevos pares; decisiones de tamaños/maker/carry y medición directa de puntos.
