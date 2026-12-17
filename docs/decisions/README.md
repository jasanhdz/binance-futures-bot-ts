# Decisiones de arquitectura (ADR)

Formato corto: Contexto / Decisión / Consecuencias. Una decisión nueva = un fichero
numerado nuevo; si se revierte una, se añade otra que la sustituya (no se reescribe la
historia).

| ADR | Decisión | Estado |
| --- | -------- | ------ |
| [0001](0001-remove-aegis-and-momentum.md) | Eliminar Aegis y Momentum; solo micro-burst | Aceptada (dic 2026) |
| [0002](0002-secrets-in-env-decisions-in-yaml.md) | Secretos en `.env`, decisiones en YAML validado (zod), sin recarga en caliente | Aceptada (dic 2026) |
| [0003](0003-risk-based-sizing.md) | Tamaño basado en riesgo en lugar de 90 % del margen a 20–30x | Aceptada (dic 2026) |
| [0004](0004-remove-approval-locks.md) | Quitar los bloqueos de aprobación (commit/hash, Ed25519), mantener las protecciones reales | Aceptada (dic 2026) |
| [0005](0005-folder-per-responsibility.md) | Una carpeta por responsabilidad en `src/` | Aceptada (dic 2026) |
| [0006](0006-user-data-stream-with-rest-reconciliation.md) | User-data stream para el camino caliente, REST como fuente de verdad | Aceptada (dic 2026) |
| [0007](0007-own-binance-client.md) | Cliente REST USD-M propio en lugar de `binance-api-node` | Aceptada (dic 2026) |
| [0008](0008-trend-live-execution.md) | Ejecución real de trend-ensemble (ISOLATED 2×, journal propio, stops de emergencia), solo en testnet hasta decisión del dueño | Aceptada (dic 2026) |
