# Investigación con libros WebSocket

Estas herramientas públicas no usan claves ni envían órdenes. Generan datos y escenarios para revisar las propuestas de pares y bandas; no actualizan la configuración del motor.

## Capturar

Desde la raíz del repositorio, crear `capture/` si no existe y ejecutar:

```powershell
node scripts/capture-ws-books.mjs --assets XAU,SOL,XRP,BNB,ZEC,HYPE,SPY,QQQ,MU,BTC,ETH --seconds 172800 --usd 8000 --depth 20 --out capture/ws-48h.jsonl
```

La versión 2 guarda hasta 20 niveles por lado y venue por defecto. `--depth` permite entre 1 y 1000 niveles; la simulación rechazará un fill que no quepa en los niveles guardados. Esto evita extrapolar liquidez, aunque puede descartar operaciones que habrían cabido en niveles no capturados. `--usd` es el nocional inicial de referencia; cada ciclo simulado mantiene una cantidad base común constante en ambos venues hasta su cierre.

El fichero crece con cada evento y con la profundidad solicitada. El capturador simple no rota; para varios días conviene el supervisor de la sección siguiente. El script no sobrescribe ficheros existentes; `Ctrl+C` cierra la captura y escribe el resumen. Los registros `gap` identifican intervalos sin ambos libros disponibles. Si se satura la escritura, cuenta las observaciones descartadas y termina con código 1. También guarda la generación de cada libro: una reconexión o un snapshot de resincronización rompe la continuidad aunque haya durado menos de dos segundos.

## Sesión acotada de varios días

```powershell
node scripts/capture-ws-session.mjs --dir capture/sesion-nueva --hours 48 --segment-seconds 3600 --max-gb 16 --min-free-gb 10 --depth 20
```

El directorio debe ser nuevo; su padre debe existir. Por defecto observa XAU, SOL, XRP, BNB, ZEC, HYPE, SPY, QQQ, MU, BTC y ETH a 8.000 USD de nocional de investigación. `--assets` y `--usd` permiten cambiarlos sin afectar a las cuentas.

El supervisor crea segmentos de hasta una hora, un registro `capture.log` y `session.json` actualizado atómicamente cada dos segundos. Comprueba bytes consumidos por la sesión y espacio libre. Al llegar a 48 horas, a 16 GiB consumidos o a menos de 10 GiB libres, solicita al hijo un cierre cooperativo mediante archivo, conserva el resumen y deja el motivo en el estado. Los límites de espacio son umbrales de parada comprobados cada dos segundos: puede escribir algo por encima antes de cerrar. Si el hijo no termina en 30 segundos se fuerza su parada y la sesión queda fallida, sin presentar el segmento como completo.

Consultar o pedir la parada sin matar procesos por PID:

```powershell
node scripts/ws-session-status.mjs --dir capture/sesion-nueva
node scripts/ws-session-status.mjs --dir capture/sesion-nueva --stop
```

También se puede crear `STOP` dentro del directorio. El estado informa de procesos ausentes o de un latido de más de 30 segundos como `stale`. No hay reanudación automática tras apagar/reiniciar el equipo; un directorio nuevo conserva separados los datos de cada sesión. `--hours` admite hasta 168 horas y los segmentos como máximo 3600 segundos.

El 2026-11-09 se arrancó localmente `capture/session-48h-20261109`, con los once activos, profundidad 20 y los límites anteriores. Su estado real se consulta en el archivo de sesión; esa captura depende de que este equipo siga encendido. El motor del VPS no se desplegó ni se cambió.

## Analizar

```powershell
node scripts/analyze-ws-books.mjs --input capture/ws-48h.jsonl --out capture/ws-informe.json
```

Para una sesión con rotación:

```powershell
node scripts/analyze-ws-books.mjs --session capture/sesion-nueva --out capture/informe-sesion.json
```

Solo lee los segmentos cerrados enumerados en `session.json`. Excluye el archivo activo y marca el informe como provisional si la sesión aún no ha terminado. También admite `--input archivo1.jsonl,archivo2.jsonl` en orden cronológico. Rechaza segmentos incompatibles o solapados, conserva la historia pasada para el centro y reinicia la exposición simulada en cada frontera de archivo. Los tramos sin datos durante la rotación no se convierten en fills.

El análisis lee JSONL progresivamente. Su memoria queda limitada por la ventana de historia de cada activo, los escenarios y el histograma de retornos. No carga toda la captura. El informe también usa creación exclusiva.

Opciones de investigación, independientes del motor:

| Opción | Valor por defecto |
|---|---|
| `--half-bps` | `3,6,9,12` |
| `--latencies-ms` | `0,500,1500` |
| `--window-hours` | `12` |
| `--warmup-hours` | `6` |
| `--validation-hours` | `24` |
| `--risex-fee-bps` | `3` |
| `--txflow-fee-bps` | `4.275` |

Los costes son supuestos configurables por ejecución taker, no una consulta de la tarifa actual de la cuenta. No incluyen maker, funding ni puntos.

## Leer el informe

`quality` verifica la cabecera, el resumen final, su recuento de observaciones, la secuencia y las pérdidas de escritura. Una captura incompleta, un resumen contradictorio, datos inválidos o huecos de secuencia impiden publicar simulaciones; el CLI termina con código 1. Los huecos explícitos o las generaciones nuevas dividen la captura en segmentos independientes. Las capturas v1 permiten estudiar movimientos y reversiones, pero sus costes medios no se convierten en fills simulados.

`observedJumps` cuenta cambios de al menos 1 pb en la diferencia de medios. Atribuye el salto solo si cambió el medio de un único venue y coincide con el emisor registrado; los demás son ambiguos. `risexShare` usa exclusivamente los saltos atribuibles. Es atribución de movimientos observados en los feeds: sus cadencias y latencias diferentes impiden tomarla como prueba de quién originó económicamente un movimiento.

`halfReversion` mide el tiempo hasta deshacer al menos la mitad de un salto, con un máximo de 120 segundos. Sigue una excursión cada vez, sin solaparlas. Las que atraviesan un hueco, superan el plazo o siguen abiertas al acabar se cuentan como `censored`; nunca como retornos instantáneos. La mediana corresponde solo a las recuperadas y se redondea hacia arriba a 100 ms. Hay que mirar juntos el número recuperado y el censurado.

`simulations` explora cada combinación de anchura y latencia, sin escoger una ganadora automáticamente:

- El centro es la mediana de la diferencia de medios en USD de observaciones anteriores, con como máximo una observación por segundo. Nunca usa observaciones futuras. Exige la duración de calentamiento y al menos un 80 % de ese número de segundos observados. Recalcula como máximo una vez por minuto con la ventana por defecto.
- En la banda inferior compra RISEx y vende TxFlow; en la superior hace lo contrario. Cierra al llegar a la banda opuesta. No replica todas las reglas del motor: es un escenario de investigación de ida y vuelta.
- La ejecución ocurre en el primer evento capturado después de la latencia. La señal debe persistir, la horquilla total no debe superar 10 pb y ninguno de los dos precios ejecutables debe empeorar más de 3 pb respecto al momento de la señal.
- Barre los niveles guardados con la misma cantidad base en ambas patas. Mantiene esa cantidad hasta el cierre y calcula las cuatro comisiones sobre los nocionales efectivamente simulados. No rellena precios entre eventos ni extrapola niveles que falten.
- Los huecos mayores de dos segundos, los marcadores de corte y los cambios de generación cancelan las órdenes simuladas pendientes y censuran las posiciones abiertas. Al acabar tampoco fuerza un cierre inventado.
- `netClosedUsd` incluye solo ciclos cerrados. `censoredCycles` y `entryFeesOnCensoredUsd` muestran por separado los ciclos sin salida y sus comisiones de entrada. No se debe presentar ese PnL cerrado como rentabilidad total: faltan el valor y el coste de salida de la exposición censurada.

Las dos patas se modelan simultáneas tras una latencia común. El modelo no simula la exposición entre patas, rechazos independientes, coberturas de emergencia ni el ciclo completo de una orden maker. Sirve para descartar candidatos y contrastar sensibilidad a costes/latencia; no basta para escoger el orden de las patas ni justificar operar un par. El informe marca menos de 48 horas como `short_sample`.

## Separación cronológica

`validationAfterMs` fija la separación a 24 horas desde la primera observación válida global (configurable con `--validation-hours`). El tramo anterior explora las combinaciones; el posterior las evalúa sin cambiar esa frontera. `trainingSimulations` queda congelado al empezar la validación y `validationSimulations` contiene únicamente lo posterior. Las posiciones abiertas y órdenes pendientes del tramo de exploración se censuran allí y se eliminan antes del primer evento de validación. El centro puede usar historia anterior porque es información pasada disponible en ese momento.

`frozenSelection` escoge solo dentro de exploración: exige al menos cinco ciclos cerrados, PnL neto cerrado positivo, cero ciclos censurados y ninguna orden pendiente. Ordena por mayor `netClosedUsd`; desempata por banda más estrecha y menor latencia. Es una regla conservadora predefinida para estudiar la validación, no una recomendación de operativa. Si no hay candidato, devuelve `null`. `selectedValidation` muestra el resultado posterior de esa única selección, sin sustituirla por una combinación que haya salido mejor en validación.

La cuadrícula de validación también se expone como diagnóstico; elegir otra combinación mirándola contaminaría la validación y requeriría nuevos datos. Por compatibilidad, `simulations` corresponde al tramo actual, indicado en `simulationPhase`; no suma los dos periodos. Censuras en fronteras de rotación pueden impedir una selección incluso si algunos ciclos cerrados son rentables.

## Validación realizada

El 2026-11-09 se capturaron públicamente XAU, SOL, BNB, ZEC, HYPE, SPY, QQQ, MU, BTC y ETH durante 20 segundos: 807 observaciones v2, 22 intervalos marcados sin ambos libros, cero descartes de escritura y cero errores de checksum. El analizador aceptó la calidad y mantuvo `centerReadyObservations=0` para todos los pares: no inventó un calentamiento ni operaciones sobre veinte segundos de datos.

Pruebas controladas verifican PnL y comisiones de largos/cortos cubiertos, latencia, desaparición de señales, precios adversos, profundidad insuficiente, reconexiones, excursiones censuradas, secuencias incompletas y ausencia de datos futuros. También verifican que alterar los resultados de validación no cambia la selección congelada y que ningún ciclo cruza la separación cronológica.

Pruebas públicas del supervisor: sesión de 36 segundos con tres segmentos completos analizados conjuntamente; sesión con presupuesto de unos 100 KiB que se detuvo por `disk_budget`, cerró el resumen y produjo un informe válido. La sesión larga está en curso; obtener los datos y evaluar el tramo posterior siguen pendientes.
