/**
 * Rate limiting middleware.
 * Different limits for different route groups (see config/jwt.config.js).
 */
const rateLimit = require('express-rate-limit');
const { rateLimits } = require('../config/jwt.config');
const MESSAGES = require('../constants/messages');

/** Per-IP limiter for one entry of `rateLimits`, skipped in development and tests. */
const createLimiter = ({ windowMs, max }) =>
  rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => ['test', 'development'].includes(process.env.NODE_ENV),
    message: { success: false, message: MESSAGES.TOO_MANY_REQUESTS },
  });

const generalLimiter = createLimiter(rateLimits.general);
const authLimiter = createLimiter(rateLimits.auth);
const registerLimiter = createLimiter(rateLimits.register);
const forgotPasswordLimiter = createLimiter(rateLimits.forgotPassword);
const emailVerificationLimiter = createLimiter(rateLimits.emailVerification);

/**
 * Report scan limiter — 20 requests per 15 minutes, keyed PER USER.
 *
 * The default IP key is wrong for this endpoint: hospital staff share an
 * outbound IP, so one busy clinic would rate-limit its own colleagues. Keying
 * on the authenticated principal also means the limit actually binds an
 * attacker, who can rotate IPs far more easily than accounts.
 *
 * Unlike the others this is NOT bypassed in development — the whole point is
 * to bound an expensive parse, and a local machine is exactly where an
 * accidental upload loop will be discovered.
 */
const reportScanLimiter = rateLimit({
  windowMs: rateLimits.reportScan.windowMs,
  max: rateLimits.reportScan.max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: {
    success: false,
    message: 'Too many report scans. Please wait a few minutes and try again.',
  },
});

module.exports = {
  generalLimiter,
  authLimiter,
  registerLimiter,
  forgotPasswordLimiter,
  emailVerificationLimiter,
  reportScanLimiter,
};
