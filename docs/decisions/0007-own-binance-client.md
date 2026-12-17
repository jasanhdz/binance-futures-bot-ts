# 0007 — Cliente REST USD-M propio en lugar de `binance-api-node`

## Contexto

El bot usaba `binance-api-node` 0.12.9 para las llamadas REST de futuros USD-M. La
librería está prácticamente sin mantenimiento, trae `isomorphic-fetch` (`node-fetch` v2),
`json-bigint`, `https-proxy-agent` y otra copia de `ws`, y cubre mal lo que el bot
necesita: las órdenes algo y la comisión ya se pedían con `fetch` a mano, y la parte de
WebSocket no se usaba (los streams de mercado son de `CombinedMarketDataHub` y la cuenta
de `UserDataStream`). La lógica delicada (prioridad de órdenes, presupuesto de peso
compartido, enfriamiento 418/429, reloj del servidor, `recvWindow`, -1021) ya era nuestra.

## Decisión

- Cliente propio en `src/exchange/binance/`, sin dependencias:
  - `RestClient`: transporte sobre el `fetch` global con tres niveles de seguridad
    (público, API key, firmado). Firma HMAC-SHA256 de la cadena exacta enviada,
    `timestamp` al final y tomado en cada envío del `ServerClock`; POST en cuerpo
    `x-www-form-urlencoded`; `undefined` se omite; ids > 2^53 se conservan como cadena.
  - `BinanceApiError`: estado HTTP, código, `msg`, `Retry-After`; mantiene `code`,
    `response.data.code` y `status`, que es lo que leen `isTimestampError`,
    `parseRateLimitError`, `invalidationFor` y los clasificadores de rechazo de entrada y
    stop. El mensaje incluye el cuerpo de Binance (las comprobaciones por texto siguen
    funcionando) y nunca la query firmada.
  - `BinanceUsdmClient`: solo los 26 endpoints que usa el adaptador
    (`USDM_ENDPOINTS`), con los nombres de método y formas de resultado de
    `binance-api-node`, para no tocar el adaptador ni los dobles de test que inyectan
    `cli` (execution/, positions/).
- El transporte no encola, no espacia y no reintenta. `BinanceExchange.enqueue` (carriles
  de `RequestQueue`, limitador compartido, enfriamiento), `SignedClient`
  (`recvWindow`, -1021 con reintento salvo en colocación de órdenes) y `ServerClock`
  siguen siendo los únicos dueños de esa política.
- El puerto `Exchange` no cambia.

## Consecuencias

- Una dependencia de producción menos y su árbol (`npm ls` limpio); todo el tráfico REST
  pasa por un único transporte probado (vectores HMAC, codificación, timestamps, errores,
  rate limit, cada endpoint con fixtures en formato de la documentación de Binance).
- Cambios observables, todos intencionados: cualquier 429/418 en cualquier endpoint arma
  el enfriamiento con `Retry-After` (antes solo las llamadas "raw" o un mensaje
  "banned until"); parámetros `undefined` omitidos; POST firmados con los parámetros en
  el cuerpo en lugar de en la query.
- Pendiente de validar en testnet (ver [TESTNET_VALIDATION.md](../TESTNET_VALIDATION.md)): una sesión live
  completa (entrada, stop algo, cierre, cancelaciones, listenKey) con el nuevo transporte,
  en particular los POST firmados en cuerpo (`order`, `leverage`, `marginType`,
  `positionSide/dual`).
- Si Binance añade o cambia un endpoint que usemos, hay que tocarlo aquí: no hay librería
  que lo haga por nosotros.
