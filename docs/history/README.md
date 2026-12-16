# Documentación histórica (anterior al refactor micro-core)

Todo lo que hay en esta carpeta describe el código **anterior** al refactor
`refactor/micro-core` (diciembre 2026). Se conserva como evidencia y contexto, no como
referencia vigente:

- Las rutas (`src/core/...`, `src/app/...`, `src/infra/...`, `src/tooling/...`,
  `scripts/...`), nombres de clases, variables de entorno (`MICRO_BURST_*`, `PHANTOM_*`,
  `IS_TESTNET`, ...), ficheros de configuración (`regime_config.live.yaml`) y comandos
  npm citados aquí pueden no existir ya.
- Los enlaces internos entre documentos de esta carpeta siguen funcionando; los enlaces
  a código fuente casi siempre están rotos.
- El árbol completo de aquella época está en la etiqueta git
  `archive/pre-micro-core-20261216` (`git checkout archive/pre-micro-core-20261216`).
- Ningún documento de aquí demuestra rentabilidad. El resumen honesto de la evidencia
  está en [../strategies/micro-burst.md](../strategies/micro-burst.md#evidencia-y-estado).

La documentación vigente empieza en [../README.md](../README.md).

## Índice por grupos

| Grupo | Qué era |
| ----- | ------- |
| [DOCS_INDEX_PRE_REFACTOR.md](DOCS_INDEX_PRE_REFACTOR.md) | Antiguo índice `docs/README.md` ("Documentation Authority Index"). |
| [architecture/](architecture/) | Arquitectura de la época: runtime de estrategias V2, contratos de estrategia, plano de datos de mercado compartido, estado de migración y limpieza de la fase 1. Sustituido por [../ARCHITECTURE.md](../ARCHITECTURE.md). |
| [audits/](audits/) | Auditorías fechadas (sep-oct 2026): trades concretos (ADA), protocolo de stop, journals durables de entrada/stop/cierre/cancelación, hallazgos pre-soak M3.2.6.x, reconciliación del ledger, propuestas de propiedad de posiciones. |
| [experiments/](experiments/) | Experimentos offline de salidas de micro-burst (intelligent exit v0.7.0, expected continuation, no-time-close). Incluye el PF 0,84 sobre 61 trades shadow. |
| [micro-burst/](micro-burst/) | Contrato económico, máquina de estados de salida, validación offline fase 3 y protocolo de captura prospectiva. |
| [strategies/micro-burst/](strategies/micro-burst/) | Informes de hitos M0–M3 (hardening, plano de datos, soak, archivo durable, continuidad de aggTrades) y la antigua referencia de la estrategia. |
| [operations/micro-burst/](operations/micro-burst/) | Herramientas de auditoría y migración histórica externa (scripts ya borrados). |
| [research/](research/) | Black box de decisiones V2 (modelo y almacenamiento) y la evidencia de replay `micro-observer-v7/` (JSON originales). |
| [evidence/](evidence/) | Evidencia conservada: [resultados live y shadow de 2026](evidence/live-and-shadow-results-2026.md) (cifras verificadas) y forense de huecos de aggTrade M3.2.6.5. |
| `micro-*.md`, `MICRO_MOMENTUM_RUNTIME_FIXES.md` | Informes sueltos de micro-burst: revisión de pérdidas (29-09-2026), latencia de entrada, observabilidad de inputs, forense offline, experimento de patrones, captura shadow, preparación del colector, replay pareado, reconciliaciones históricas, pullback-continuation v1. |
| [AEGIS_TS_INTEGRATION_PLAN.md](AEGIS_TS_INTEGRATION_PLAN.md), [CODEX_PHASE1_MIGRATION_HANDOFF.es.md](CODEX_PHASE1_MIGRATION_HANDOFF.es.md) | Plan de integración de Aegis (estrategia eliminada) y traspaso de la fase 1 del runtime V2. |
