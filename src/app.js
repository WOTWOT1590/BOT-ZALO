const path = require('node:path');
const express = require('express');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');

const config = require('./config/env');
const { pool, query } = require('./db/pool');
const authRoutes = require('./routes/auth');
const webhookRoutes = require('./routes/webhook');
const adminRoutes = require('./routes/admin');

function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'https://img.vietqr.io'],
        },
      },
    })
  );

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  // Healthcheck endpoint for Render (no auth required)
  app.get('/health', async (_req, res) => {
    try {
      await query('SELECT 1');
      res.json({ ok: true, db: 'connected', env: config.nodeEnv });
    } catch (err) {
      res.status(503).json({ ok: false, db: 'disconnected', error: err.message });
    }
  });

  // Webhook routes (stateless, no session middleware needed)
  app.use(webhookRoutes);

  // Session middleware for SSR admin UI
  app.use(
    session({
      store: new pgSession({
        pool,
        tableName: 'session',
        createTableIfMissing: true,
      }),
      name: 'zbm.sid',
      secret: config.sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.isProd,
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      },
    })
  );

  app.use((req, res, next) => {
    res.locals.currentUser = req.session?.username || null;
    res.locals.currentPath = req.path;
    next();
  });

  app.use(authRoutes);
  app.use(adminRoutes);

  // Error handler
  app.use((err, _req, res, _next) => {
    console.error('[Express Error]', err);
    res.status(500).send('Internal Server Error: ' + (config.isProd ? 'Unexpected error' : err.message));
  });

  return app;
}

module.exports = { createApp };
