# 0003 — Tamaño basado en riesgo en lugar de 90 % del margen a 20–30x

## Contexto

Micro-burst dimensionaba con el 90 % del margen disponible (`margin_fraction 0.9`) y
apalancamiento de 20x o 30x según la "confirmación" de la señal. La pérdida en el stop
dependía del saldo libre y de la distancia al stop, no de una decisión explícita, y una
señal "más confirmada" significaba más riesgo sin evidencia de que lo mereciera.

## Decisión

- El tamaño se decide por **riesgo por operación**: `nocional = equity × per_trade_pct /
  (distancia al stop + reserva de comisiones + estrés del stop)` (`src/risk/PositionSizing.ts`).
- El apalancamiento es solo la herramienta para que ese nocional quepa: el **menor
  entero** que cabe en el saldo disponible, con techo `risk.max_leverage` (5 por defecto)
  y el del exchange; si no cabe, se reduce el tamaño.
- La confirmación de la señal decide si se opera, **nunca** sube el apalancamiento.
- Nuevas claves `risk.*` (`per_trade_pct`, `max_leverage`, `max_open_positions`,
  `max_consecutive_losses`, `fee_reserve_bps`, `stop_stress_bps`); la política queda
  congelada en el digest de cada operación.
- Comprobaciones adicionales: cantidad al step, mínimos del exchange, profundidad visible
  del libro, comisión real ≤ reserva, stop estresado lejos de la liquidación.

## Consecuencias

- La pérdida esperada en el stop es ≈ `per_trade_pct` del equity (0,5 % por defecto),
  sea cual sea la distancia al stop.
- Posiciones mucho más pequeñas que antes en la mayoría de los casos; con stops muy
  ajustados el nocional crece, limitado por `max_leverage`.
- El digest de la política cambió: actualizar con posiciones abiertas de código anterior
  no es seguro (actualizar estando plano).
