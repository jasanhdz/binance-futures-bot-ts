# 0008 — Ejecución real de trend-ensemble, solo en testnet hasta decisión del dueño

## Contexto

`ens-1d-LS` está en la etapa 6 del [protocolo](../research/PROTOCOL.md) (shadow en mainnet
≥ 6 meses). La etapa 7 (piloto con dinero) exige antes un diseño escrito de la ejecución
real y su validación en testnet (criterio S6 de
[trend-ensemble.md](../strategies/trend-ensemble.md)). La ejecución de micro-burst
(journals de entrada/stop/cierre, una posición con stop) no sirve: trend-ensemble es una
cartera de 12 símbolos que se rebalancea una vez al día hacia pesos objetivo, sin stops por
operación.

## Decisión

1. **Camino de órdenes propio** (`TrendLiveExecutor`), detrás de un puerto estrecho
   (`PortfolioTradingPort` en `src/exchange/Exchange.ts`): posiciones netas con signo,
   reglas MARKET_LOT_SIZE/MIN_NOTIONAL, órdenes de un solo intento con `clientOrderId`
   elegido por el bot, consulta exacta (-2013 = desconocida) y stops algo reduce-only.
   El planificador (`TrendRebalancePlanner`) es dominio puro y reutiliza la banda congelada.
2. **Journal propio** (`<data_dir>/trend-ensemble/live/orders.jsonl`): cada orden se
   escribe (fsync) **antes** de enviarse con un id determinista
   `te-<ciclo>-<SÍMBOLO>-<pata><nº>`; todo intento sin resultado se reconcilia por id antes
   de enviar nada más. Un ciclo (día de decisión) se marca ejecutado solo si terminó. No se
   reutilizan los journals de micro-burst: su protocolo es de una posición con stop.
3. **Tamaño sobre capital asignado explícito** (`live_capital_usdt`), sin interés
   compuesto, nunca "toda la cartera". El PnL del libro es la variación de la equity de la
   cuenta desde el arranque del libro, por lo que **la cuenta debe ser exclusiva del libro**.
4. **Margen ISOLATED, apalancamiento 2× por símbolo** (fijado una vez). Con el tope bruto
   congelado de 2×, el margen total es ≤ capital asignado: la pérdida máxima del libro por
   liquidaciones queda acotada a su capital aunque la cartera tenga más saldo, y una
   liquidación de un símbolo no arrastra a los demás ni a otras estrategias. CROSS sería más
   tolerante con un movimiento extremo de un solo símbolo (no liquida la posición), pero
   expone toda la cartera; con stops de emergencia a 4 volatilidades diarias (12–20 %) muy
   por dentro del ~50 % de liquidación a 2×, ISOLATED es la opción segura.
5. **Stop de emergencia por posición**: STOP_MARKET reduce-only sobre el precio de marca a
   `emergency_stop_vol_multiple` (4 por defecto) volatilidades diarias (60 días, la misma
   ventana que el tamaño), renovado tras cada rebalanceo (primero el nuevo, luego se cancela
   el viejo). No es una regla de la estrategia (que no usa stops): es un seguro contra
   desplomes y caídas del bot; se puede apagar con `0`.
6. **Riesgo de cartera** (`risk.portfolio`): kill switch por drawdown desde el pico
   (aplana todo y latchea `halt.json` hasta `risk:reset -- --trend`), stop de pérdida
   diaria (sin aumentos hasta el día siguiente), comprobación de margen disponible,
   tope bruto y por símbolo, y alerta de distancia a liquidación.
7. **Órdenes de mercado por defecto**, troceadas a `max_order_notional_usdt` con una pausa;
   opción `limit_ioc` con tope en bps desde el mid.
8. **Shadow en paralelo**: la cartera de papel sigue corriendo y es la fuente de los
   objetivos; cada ciclo registra `trend_ensemble_live_tracking` (live frente a papel).
9. **Puerta de seguridad**: `mode: live` solo se acepta con `bot.environment: testnet`
   (esquema; la vista de config y la composición lo repiten, y el ejecutor no se construye
   fuera de testnet). En mainnet el error dice que requiere decisión del dueño tras el
   shadow (etapa 7). Levantarlo será un cambio explícito y revisado de estas cuatro
   comprobaciones y sus tests.

## Consecuencias

- El piloto queda listo para validarse en testnet (`config/testnet-trend-live.yaml`,
  [TESTNET_VALIDATION.md](../TESTNET_VALIDATION.md#sesiones-trend-ensemble-live)) sin tocar
  la candidata congelada ni el shadow de mainnet.
- Los símbolos del libro live no pueden estar en `universe.symbols` (el runtime de
  micro-burst adoptaría y protegería esas posiciones).
- El PnL por variación de equity exige una cuenta (o subcuenta) dedicada; transferencias o
  posiciones manuales en esa cuenta distorsionan el kill switch.
- El funding real entra en la equity de la cuenta, no en el seguimiento por símbolo.
- Nuevos ficheros persistentes en `<data_dir>/trend-ensemble/live/` (`state.json`,
  `orders.jsonl`, `tracking.jsonl`, `halt.json`).
