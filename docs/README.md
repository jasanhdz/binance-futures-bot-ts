# Documentación

Empieza por el [README del repositorio](../README.md). Toda la documentación vigente
describe el código de la rama actual (tras el refactor `refactor/micro-core`).

## Vigente

| Documento | Para qué |
| --------- | -------- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Flujo de datos y decisiones, carpetas de `src/`, ciclo de una operación, concurrencia, persistencia, manejo de fallos. |
| [CONFIGURATION.md](CONFIGURATION.md) | `.env` frente a YAML, selección de config, cada clave con su default. |
| [strategies/micro-burst.md](strategies/micro-burst.md) | Cómo decide entradas y salidas la estrategia, qué registra, y la evidencia (sin ventaja neta demostrada). |
| [strategies/trend-ensemble.md](strategies/trend-ensemble.md) | Tendencia diaria congelada `ens-1d-LS` en shadow (cartera de papel): reglas, tamaño, por qué no se toca, evidencia y plan/criterios de shadow. |
| [strategies/funding-xs.md](strategies/funding-xs.md) | Carry de funding transversal congelado `xs-7d-r1d` en shadow (cartera de papel) y la combinación pre-registrada H6 con trend-ensemble. |
| [RISK_POLICY.md](RISK_POLICY.md) | Fórmula de tamaño con ejemplo, todos los límites, ledger y halt, cómo resetear. |
| [RUNBOOK.md](RUNBOOK.md) | pm2/Docker, pre-flight, validación en testnet, parada de emergencia, actualización, rollback, troubleshooting. |
| [TESTNET_VALIDATION.md](TESTNET_VALIDATION.md) | Kit de validación del camino de ejecución en testnet: config live de testnet, inyección de fallos, entrada forzada, informe y ocho sesiones con su lista. |
| [RESEARCH.md](RESEARCH.md) | Flujo record → replay → analyze → audit, criterios para pasar a real, ideas sin validar. |
| [research/PROTOCOL.md](research/PROTOCOL.md) | Protocolo obligatorio de una idea a real: etapas, reglas, dónde encaja el ML, plantilla de informe. |
| [research/HYPOTHESES.md](research/HYPOTHESES.md) | Backlog de hipótesis de estrategia y su estado. |
| [research/MONITORING.md](research/MONITORING.md) | Monitor mensual de las candidatas congeladas: qué mide, cómo se ejecuta y cómo leer el informe. |
| [decisions/](decisions/README.md) | ADR: por qué el código es como es. |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | Normas, cómo añadir una clave o una estrategia, checklist de PR. |
| [../CHANGELOG.md](../CHANGELOG.md) | Cambios del refactor e incompatibilidades. |
| [../research/README.md](../research/README.md) | Comandos de investigación. |
| [../AGENTS.md](../AGENTS.md) | Instrucciones para agentes de IA (inglés). |

## Histórico

[history/](history/README.md): documentación anterior al refactor (auditorías,
experimentos, informes M0–M3, arquitectura antigua). Puede citar rutas, clases o
comandos que ya no existen.
