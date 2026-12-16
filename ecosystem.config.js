// pm2 process file for the production bot. Not started automatically:
//   npm ci && npm run build && pm2 start ecosystem.config.js
// Secrets are read from .env (see .env.example); everything else from the YAML config.
module.exports = {
  apps: [
    {
      name: 'micro-burst-bot',
      script: 'dist/main.js',
      args: '--config config/bot.mainnet.yaml',
      cwd: __dirname,
      exec_mode: 'fork',
      instances: 1,
      // Give the bot time to cancel/close and flush journals on SIGTERM/SIGINT.
      kill_timeout: 30000,
      // No restart storms: a crash loop stops after 10 fast restarts, and the delay
      // between restarts grows exponentially (100 ms, 150 ms, ... capped at 15 s).
      autorestart: true,
      max_restarts: 10,
      min_uptime: '60s',
      exp_backoff_restart_delay: 100,
      // Restart on file changes is never wanted for a trading process.
      watch: false,
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
