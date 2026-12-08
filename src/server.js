const config = require('./config/env');
const { migrate } = require('./db/migrate');
const { seedIfEmpty } = require('./db/seed');
const { createApp } = require('./app');

async function start() {
  try {
    await migrate();
    await seedIfEmpty();

    const app = createApp();
    app.listen(config.port, () => {
      console.log(`🚀 Zalo Bot Manager listening on port ${config.port} (${config.nodeEnv})`);
    });
  } catch (err) {
    console.error('❌ Failed to start server:', err);
    process.exit(1);
  }
}

start();
