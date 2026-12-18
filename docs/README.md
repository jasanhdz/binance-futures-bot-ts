# Documentación

Empieza por el [README del repositorio](../README.md). Toda la documentación vigente
describe el código de la rama actual: solo estrategias de cartera (micro-burst se archivó,
[ADR 0009](decisions/0009-archive-micro-burst.md)).

## Vigente

| Documento | Para qué |
| --------- | -------- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Flujo de datos y decisiones, carpetas de `src/`, carteras diarias y libro live, concurrencia, persistencia y migraciones, salud, manejo de fallos. |
| [CONFIGURATION.md](CONFIGURATION.md) | `.env` frente a YAML, selección de config, cada clave con su default. |
| [strategies/trend-ensemble.md](strategies/trend-ensemble.md) | Tendencia diaria congelada `ens-1d-LS` en shadow (cartera de papel): reglas, tamaño, por qué no se toca, evidencia y plan/criterios de shadow. |
| [strategies/funding-xs.md](strategies/funding-xs.md) | Carry de funding transversal congelado `xs-7d-r1d` en shadow (cartera de papel) y la combinación pre-registrada H6 con trend-ensemble. |
| [RISK_POLICY.md](RISK_POLICY.md) | Límites del libro live de trend-ensemble (capital asignado, kill switch, pérdida diaria, stops de emergencia), posiciones externas, cómo resetear. |
| [RUNBOOK.md](RUNBOOK.md) | Procesos pm2 del servidor y Docker, pre-flight, Telegram (canales y comandos), salud y alertas, shadow, monitor del servidor, respaldo, parada de emergencia, actualización, rollback, troubleshooting. |
| [TESTNET_VALIDATION.md](TESTNET_VALIDATION.md) | Validación del libro live de trend-ensemble en testnet: config, sesiones T1–T7 y qué hacer si algo falla. |
| [RESEARCH.md](RESEARCH.md) | Cómo se investiga (datos públicos, edge, backtests, monitor), criterios para pasar a real. |
| [research/PROTOCOL.md](research/PROTOCOL.md) | Protocolo obligatorio de una idea a real: etapas, reglas, dónde encaja el ML, plantilla de informe. |
| [research/HYPOTHESES.md](research/HYPOTHESES.md) | Backlog de hipótesis de estrategia y su estado. |
| [research/MONITORING.md](research/MONITORING.md) | Monitor mensual de las candidatas congeladas: qué mide, cómo se ejecuta y cómo leer el informe. |
| [decisions/](decisions/README.md) | ADR: por qué el código es como es. |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | Normas, cómo añadir una clave o una estrategia, checklist de PR. |
| [../CHANGELOG.md](../CHANGELOG.md) | Cambios e incompatibilidades. |
| [../research/README.md](../research/README.md) | Comandos de investigación. |
| [../AGENTS.md](../AGENTS.md) | Instrucciones para agentes de IA (inglés). |

## Histórico

[history/](history/README.md): documentación anterior al refactor (auditorías,
experimentos, informes M0–M3, arquitectura antigua) y la de micro-burst archivada
([micro-burst.md](history/micro-burst.md), resultados de su kit de testnet). Puede citar
rutas, clases o comandos que ya no existen.
