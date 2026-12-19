# Protocolo de investigación

Cómo pasa una idea de "creo que esto gana dinero" a "esto opera con dinero real". Todos los
pasos son obligatorios y van en orden. **Si una idea falla un paso, se descarta.** No se
vuelve a ajustar hasta que pase, porque eso es sobreajuste. Los criterios mínimos para
operar real están en [RESEARCH.md](../RESEARCH.md#criterios-mínimos-para-pasar-a-real). El
backlog de ideas está en [HYPOTHESES.md](HYPOTHESES.md).

## Por qué este protocolo

El historial del proyecto (modelos Consejo de Sabios, Wraith, PPO, Aegis y la estrategia
micro-burst) muestra que el problema nunca fue la falta de modelos o de código, sino cómo se
validaba:

- Se optimizaba la precisión o el win rate en lugar de la ganancia neta.
- Los umbrales se elegían con los mismos datos con los que se validaba.
- Se probaban decenas de versiones sobre los mismos datos, y alguna siempre salía bien por
  azar.
- Había diferencias entre las features de entrenamiento y las de producción.
- El objetivo del modelo no coincidía con cómo se operaba.
- Se pasaba a real el mismo día o la misma semana en que se creaba una versión.

El estudio [micro-burst edge v1](reports/2026-12-micro-burst-edge-v1.md) mostró además que
puede no haber ventaja **ni siquiera antes de comisiones**. Ningún ajuste ni modelo
arregla eso.

## Las etapas

| # | Etapa | Entregable | Pasa si… |
|---|-------|------------|----------|
| 0 | **Hipótesis** | Ficha en [HYPOTHESES.md](HYPOTHESES.md) | Tiene lógica económica: quién pierde del otro lado y por qué la ventaja persistiría. |
| 1 | **Pre-registro** | Sección "Pre-registro" del informe, en un **commit separado anterior a cualquier resultado** | Reglas, parámetros, rejilla pequeña, costes, periodos, controles y criterios de decisión fijados por escrito. |
| 2 | **Backtest bruto** | Resultados en el periodo de ajuste (in-sample) | La señal le gana a los controles **antes de costes**. Si no, se descarta: no hay nada que capturar. |
| 3 | **Backtest neto** | Con comisiones, deslizamiento y funding | La ganancia neta es positiva y los costes se comen menos del ~30% de la bruta. |
| 4 | **Fuera de muestra** | Resultados en el periodo reservado | Cumple los criterios pre-registrados en datos que no se usaron para diseñarla. Se reportan **todas** las celdas de la rejilla, no solo la mejor. |
| 5 | **Robustez** | Sensibilidad | Aguanta comisiones ×2, otros subconjuntos de símbolos (p. ej. solo BTC+ETH), cada año por separado y pequeñas variaciones de parámetros sin cambiar de signo. |
| 6 | **Shadow en mainnet** | Implementación en el bot como estrategia nueva, `mode: shadow` | El resultado en shadow, de semanas o meses según el ritmo de la estrategia, es coherente con el backtest. Un número mínimo de episodios independientes (≥ 200, o el que defina el pre-registro para estrategias lentas). |
| 7 | **Piloto real** | `mode: live` con capital pequeño y riesgo por operación bajo (p. ej. 0,25%) | Real ≈ shadow, después de costes reales. Se mide el desfase de ejecución. |
| 8 | **Escalado** | Aumento gradual de capital o riesgo | Solo tras el piloto, y con los límites de [RISK_POLICY.md](../RISK_POLICY.md). |

## Reglas que no se negocian

1. **Métrica principal:** ganancia neta por operación o por periodo, con intervalo de
   confianza (bootstrap por bloques de días o meses). Nunca precisión ni win rate solos.
2. **Controles siempre:** señales al azar con la misma exposición y rotación, la estrategia
   invertida, comprar y mantener, y efectivo. Los desplazamientos de tiempo, solo hacia
   delante.
3. **Sin mirar el futuro:** decisión con la vela cerrada y ejecución en la siguiente. Las
   features solo usan datos disponibles en el momento de decidir.
4. **Rejilla pequeña y declarada.** Se informa cuántas celdas se probaron. Con muchas
   celdas, hay que aplicar una corrección por pruebas múltiples o, como mínimo, exigir que
   la celda mediana también funcione.
5. **Costes realistas:** taker 5 bps por lado salvo que la ejecución maker esté demostrada,
   deslizamiento de 2 a 5 bps o más, y funding real cada 8 h.
6. **Reproducible:** cada número del informe sale de un comando que figura en el informe.
7. **Apalancamiento bajo:** el apalancamiento no crea ventaja, solo la amplifica junto con
   el riesgo de ruina. Por defecto 2x, máximo 3x en investigación.
8. **Una idea descartada queda descartada.** Una variante nueva es una hipótesis nueva, con
   su propio pre-registro. Así se ve cuántas cosas se probaron en total.

## Dónde encaja el machine learning

No como punto de partida para buscar ventaja: con datos ruidosos y pocos ejemplos
independientes, un modelo encuentra patrones que no existen. Sí como complemento de una
estrategia que **ya pasó la etapa 4**:

- **Meta-labeling:** la estrategia base propone las operaciones y un modelo decide cuáles
  tomar o con qué tamaño.
- **Filtro de régimen:** desactivar la estrategia en las condiciones en que no funciona.

Reglas específicas para ML:

- El objetivo es la ganancia neta de la operación de la estrategia base, con su horizonte y
  sus salidas reales.
- Validación avanzando en el tiempo, con purga y embargo entre entrenamiento y prueba.
- Modelos simples primero (regresión logística, gradient boosting poco profundo) y pocas
  features con sentido económico.
- Se compara contra la estrategia base **sin** modelo y contra un modelo con etiquetas
  barajadas.
- Las features de entrenamiento y de producción se calculan con el mismo código.

Las piezas ya implementadas siguen estas reglas: regresión logística L2 y gradient boosting
de tocones deterministas, walk-forward purgado con embargo y controles de etiquetas barajadas
y multiplicadores al azar. Están en `research/metalabel/` y se ejecutan con
`research:backtest:metalabel-study`. Se usaron por primera vez en el
[estudio H5 v1](reports/2026-12-metalabeling-h5-v1.md).

## Plantilla de informe

Cada estudio vive en `docs/research/reports/AAAA-MM-<nombre>-vN.md` con estas secciones:

1. **Pre-registro** (commit propio, antes de los resultados): hipótesis, reglas, rejilla,
   costes, datos y periodos, controles, criterios de decisión.
2. **Datos:** fuentes, rango, símbolos, huecos y sesgos (por ejemplo, de supervivencia).
3. **Método:** motor, ejecución, costes, estadística.
4. **Resultados:** todas las celdas, controles, tablas por año, drawdowns y sensibilidad.
5. **Veredicto** frente a los criterios pre-registrados y **recomendación**: seguir a la
   siguiente etapa, descartar o cuál es la próxima hipótesis.
6. **Limitaciones.**
7. **Cómo reproducir:** comandos exactos.

Al terminar, se actualiza el estado de la hipótesis en [HYPOTHESES.md](HYPOTHESES.md).
