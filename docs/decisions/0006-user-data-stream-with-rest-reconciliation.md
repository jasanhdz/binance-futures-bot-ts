# 0006 — User-data stream para el camino caliente, REST como fuente de verdad

## Contexto

Cada entrada leía saldo, posiciones y apalancamiento por REST, lo que añadía latencia y
peso de rate limit, y el cierre de una posición por su stop solo se veía en el siguiente
tick de supervisión.

## Decisión

- `exchange/UserDataStream`: listenKey creado en cada (re)conexión, keepalive cada
  `user_data_stream.keepalive_interval_ms`, recreado si caduca, reconexión con backoff con
  jitter y rotación antes de las 24 h.
- `exchange/AccountState` aplica `ACCOUNT_UPDATE`, `ORDER_TRADE_UPDATE` y
  `ACCOUNT_CONFIG_UPDATE`. Se **siembra por REST** al iniciar sesión, tras cada
  reconexión y periódicamente: REST sigue siendo la fuente de verdad.
- Las lecturas de saldo/posición del camino caliente usan el estado del stream solo si
  está fresco (`execution.account_state_max_age_ms`) y el símbolo no está "sucio" tras una
  orden propia; si no, van a REST. `readFreshActivePosition` siempre va a REST.
- Un fill de protección o una posición cerrada en el stream dispara la supervisión de ese
  símbolo de inmediato.
- Solo en live (shadow nunca abre el stream); se puede desactivar con
  `user_data_stream.enabled: false`.

## Consecuencias

- Menos REST en el camino de entrada y reacción inmediata a stops ejecutados.
- Dos fuentes de estado de cuenta: hay que respetar la regla de frescura y no confiar en
  el stream para decisiones de seguridad que exigen lectura fresca.
- Requiere validar en testnet que los eventos llegan (ver RUNBOOK, validación en testnet).
