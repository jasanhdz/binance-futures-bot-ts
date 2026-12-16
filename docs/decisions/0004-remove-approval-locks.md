# 0004 — Quitar los bloqueos de aprobación, mantener las protecciones reales

## Contexto

Operar en live exigía que el commit y el sha256 de la config coincidieran con valores
aprobados (`MICRO_BURST_APPROVED_COMMIT`, `APPROVED_CONFIG_SHA256`, `GIT_COMMIT_SHA`, un
fichero de "freeze"), y liberar el halt del ledger de pérdidas exigía comandos firmados
con una clave Ed25519 del operador. En la práctica eran fricción (cualquier cambio
invalidaba la aprobación) sin proteger el capital: no limitaban tamaño ni pérdidas.

## Decisión

- `live` está permitido si y solo si `bot.mode: live` (y hay claves del entorno).
- El commit y el hash de config se siguen calculando y grabando en el banner, identidades,
  operaciones y logs, **solo como trazabilidad**.
- El ledger de pérdidas netas se inicializa solo y su halt se libera con
  `npm run risk:reset -- --reason ...` o `/reset_risk` (usuarios autorizados en
  `TELEGRAM_ALLOWED_USER_IDS`); cada reset queda registrado con motivo y actor.
- Se mantienen todas las protecciones reales: journals durables, stop obligatorio,
  ledger y halt por pérdidas consecutivas (que ahora **no** se libera a medianoche),
  límites de riesgo, stop de pérdida diaria, bloqueo de símbolo.

## Consecuencias

- Menos pasos para operar; la responsabilidad de no poner `live` sin evidencia es del
  operador (ver RESEARCH.md y RUNBOOK.md).
- Los ledgers existentes siguen siendo legibles (la columna de firma guarda `UNSIGNED`).
- Se eliminan `MicroNetLossOperator`, `MicroBurstContextualPreflight` y las variables de
  aprobación.
