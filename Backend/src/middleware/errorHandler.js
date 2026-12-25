const ApiError = require('../utils/ApiError');
const logger = require('../utils/logger');

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, next) => {
  let error = { ...err };
  error.message = err.message;
  error.stack = err.stack;

  // ─── Mongoose: Bad ObjectId ──────────────────────
  if (err.name === 'CastError') {
    error = ApiError.badRequest(`Invalid ${err.path}: ${err.value}`);
  }

  // ─── Mongoose: Duplicate Key ─────────────────────
  if (err.code === 11000) {
    const field = Object.keys(err.keyValue).join(', ');
    error = ApiError.conflict(`Duplicate value for: ${field}. Please use another value.`);
  }

  // ─── Mongoose: Validation Error ──────────────────
  if (err.name === 'ValidationError') {
    const messages = Object.values(err.errors).map((val) => val.message);
    error = ApiError.badRequest('Validation failed', messages);
  }

  // ─── JWT: Invalid Token ──────────────────────────
  if (err.name === 'JsonWebTokenError') {
    error = ApiError.unauthorized('Invalid token. Please log in again.');
  }

  // ─── JWT: Expired Token ──────────────────────────
  if (err.name === 'TokenExpiredError') {
    error = ApiError.unauthorized('Token has expired. Please log in again.');
  }

  // ─── Multer: Upload Limits ───────────────────────
  if (err.name === 'MulterError') {
    error = ApiError.badRequest(`Upload failed: ${err.message}.`);
  }

  // ─── Default Response ────────────────────────────
  const statusCode = error.statusCode || 500;
  let message = error.message || 'Internal server error';

  if (statusCode >= 500) {
    logger.error(err.message, { reqId: req.id, stack: err.stack });
    // Unexpected errors can carry internal details (paths, queries, hosts).
    if (process.env.NODE_ENV === 'production' && !err.isOperational) {
      message = 'Internal server error';
    }
  }

  res.status(statusCode).json({
    success: false,
    message,
    errors: error.errors || [],
    ...(process.env.NODE_ENV === 'development' && { stack: error.stack }),
  });
};

module.exports = errorHandler;
