/**
 * Express application setup.
 *
 * Note: CORS is registered FIRST, ahead of helmet/security. If any
 * later middleware throws (e.g. a bug in the sanitizer), Express's
 * error handler still responds through a request that already has
 * Access-Control-Allow-Origin attached — otherwise the browser reports
 * a misleading "No Access-Control-Allow-Origin header" CORS error that
 * has nothing to do with CORS config itself, it's just masking a crash
 * upstream of where CORS used to be mounted.
 */
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const compression = require('compression');
const path = require('path');

const requestId = require('./middleware/requestId');
const { applySecurity, applyBodySanitizers } = require('./middleware/security');
const { generalLimiter } = require('./middleware/rateLimiter');
const { setupHttpLogger } = require('./utils/logger');
const notFound = require('./middleware/notFound');
const errorHandler = require('./middleware/errorHandler');
const routes = require('./routes');

const app = express();

// ─── Request ID (first, so every log line can be traced) ─────
app.use(requestId);

// ─── CORS ────────────────────────────────────────────────────
const corsOptions = {
  origin: process.env.CLIENT_URL,
  credentials: true, // Allow cookies
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};
app.use(cors(corsOptions));
// Note: app.use(cors(...)) already short-circuits OPTIONS preflight
// requests for every route on its own — no separate app.options()
// handler is needed (and a bare '*' path errors under Express 5's
// path-to-regexp v8, which dropped that wildcard syntax).

// ─── Security Headers ────────────────────────────────────────
applySecurity(app);

// ─── Request Logging ─────────────────────────────────────────
setupHttpLogger(app);

app.use(compression());

// ─── Body and Cookie Parsers ─────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
applyBodySanitizers(app);
app.use(cookieParser());

// ─── Static Files (uploaded profile pictures) ────────────────
// The frontend runs on another origin, which helmet's default policy blocks
// from embedding these images.
app.use(
  '/uploads',
  helmet.crossOriginResourcePolicy({ policy: 'cross-origin' }),
  express.static(path.resolve(process.env.UPLOAD_DIR || 'uploads'))
);

app.use(generalLimiter);

// ─── Health Check ────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'HealthSync API is running',
    environment: process.env.NODE_ENV,
    timestamp: new Date().toISOString(),
  });
});

// ─── API Routes ──────────────────────────────────────────
app.use('/api', routes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
