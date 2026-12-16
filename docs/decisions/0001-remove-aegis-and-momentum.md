# 0001 — Eliminar Aegis y Momentum; ejecutar solo micro-burst

## Contexto

El bot tenía tres estrategias: Aegis (puente a modelos ML en Python, perfiles "turbo"),
Momentum Ride y micro-burst, con su propio código, configuración, scripts, workflows y
documentación. Ninguna había demostrado una ventaja neta positiva después de costes, y
mantener tres caminos multiplicaba la superficie de errores en un sistema que mueve
dinero. Gran parte del código (p. ej. el camino de ejecución genérico) ya no era alcanzable.

## Decisión

Eliminar Aegis y Momentum (código, tooling, scripts, workflows, npm scripts, variables de
entorno y docs) y dejar micro-burst como única estrategia. El árbol anterior se conserva
en la etiqueta git `archive/pre-micro-core-20261216`.

Se mantienen a propósito algunos identificadores heredados para leer estado persistido:
`state_PROD_AEGIS_STATE_JSON_*`, `logs/aegis/turbo_*`, ids retirados `AEGIS_TURBO` /
`MOMENTUM_RIDE` y propietario `AEGIS` (tratados como posiciones externas protegidas).

## Consecuencias

- Mucho menos código y una sola ruta de decisión y ejecución que entender y probar.
- Micro-burst **tampoco** tiene ventaja demostrada
  ([evidencia](../strategies/micro-burst.md#evidencia-y-estado)): esta decisión simplifica,
  no hace rentable el bot.
- Recuperar algo de lo eliminado = sacarlo de la etiqueta de archivo y adaptarlo a la
  arquitectura actual (ver CONTRIBUTING, "Añadir una estrategia nueva").
- Los nombres heredados en disco seguirán siendo confusos hasta una migración explícita.
