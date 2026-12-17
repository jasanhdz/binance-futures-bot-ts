// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/',
      'coverage/',
      'node_modules/',
      'data/',
      'logs/',
      'reports/',
      'docs/',
      '.claude/',
      'research/data/cache/',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      // Strictness that catches real bugs in an async trading bot.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { fixStyle: 'inline-type-imports', disallowTypeAnnotations: false },
      ],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      // Composition roots declare late-bound collaborators that closures read first.
      'prefer-const': ['error', { ignoreReadBeforeAssign: true }],
      // Best-effort cleanup (log pruning, test teardown) deliberately ignores failures.
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Identity/journal sanitizers strip control characters on purpose.
      'no-control-regex': 'off',
      // Exchange payloads and test doubles are loosely typed by nature; typing every
      // Binance response is a separate effort, so `any` is visible but not blocking.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'none',
          ignoreRestSiblings: true,
        },
      ],
    },
  },
  {
    // Runtime code logs through observability/Logger.
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.test.ts', 'src/**/*.test-support.ts', 'src/testing/**'],
    rules: { 'no-console': 'error' },
  },
  {
    files: [
      // CLI entry points print to the terminal by design.
      'src/main.ts',
      'src/config/configCheck.ts',
      'src/risk/RiskResetCli.ts',
      'src/ops/*Cli.ts',
      // The logger itself.
      'src/observability/FsLogger.ts',
      // Fallbacks used before/without an injected Logger (state store load/save
      // failures, Telegram transport errors, history logger without a logger).
      // Kept until those classes receive a Logger at construction.
      'src/persistence/FsStateStore.ts',
      'src/notifications/TelegramAdapter.ts',
      'src/observability/StrategyHistoryLogger.ts',
    ],
    rules: { 'no-console': 'off' },
  },
  {
    // Plain JS/config files are not part of a TypeScript project.
    files: ['**/*.js', '**/*.cjs', '**/*.mjs', 'vitest.config.ts'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    files: ['**/*.js', '**/*.cjs'],
    languageOptions: { sourceType: 'commonjs' },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  prettier,
);
