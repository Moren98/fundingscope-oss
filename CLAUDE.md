# FundingScope

## Lectura de archivos
- Nunca leas `server/engine/strategies/spread-arb.js` entero. Búscalo con Grep
  o lee solo las líneas que necesites (Read con `offset` y `limit`).

## Subagentes
- Lanza los subagentes siempre con modelo explícito `sonnet`. No heredes el
  modelo de la sesión principal.
- Pasa estas mismas reglas de lectura en el encargo de cada subagente.
