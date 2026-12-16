# 0002 — Secretos en `.env`, decisiones en YAML validado

## Contexto

La configuración estaba repartida entre decenas de variables de entorno (`PHANTOM_*`,
`MICRO_BURST_*`, `IS_TESTNET`, `TRADING_MODE`, `LOG_*`...), un `regime_config.live.yaml`
de cientos de líneas, un singleton global y una recarga en caliente cada 30 s. Era difícil
saber con qué valores corría el bot, un error tipográfico se ignoraba en silencio, y un
cambio podía aplicarse a mitad de una operación.

## Decisión

- `.env` contiene **solo secretos** e identidades (claves Binance, Telegram). Única
  variable no secreta: `BOT_CONFIG` (ruta del YAML).
- Todas las decisiones viven en un YAML (`config/bot.yaml`, `config/bot.mainnet.yaml`)
  validado con **zod** (`src/config/schema.ts`): defaults junto a cada campo, objetos
  `strict` (clave desconocida = error con ruta), comprobaciones cruzadas.
- `src/config/secrets.ts` es el único lector de `process.env`.
- El config se carga **una vez** al arrancar, se congela y se pasa explícitamente desde la
  raíz de composición. **Sin recarga en caliente**: para aplicar un cambio se reinicia.
- `npm run config:check` muestra la config efectiva, su sha256 y qué secretos están
  presentes (sin valores).

## Consecuencias

- Lo que se lee en el YAML es exactamente lo que usa el código; el hash identifica la
  config efectiva en logs y operaciones.
- Los YAML antiguos y las variables de entorno antiguas dejan de funcionar (cambio
  incompatible, ver CHANGELOG).
- Cambiar un parámetro exige reinicio; es intencionado (nada cambia a mitad de una
  operación).
- Añadir un parámetro exige tocar esquema, YAML y documentación (ver CONTRIBUTING).
