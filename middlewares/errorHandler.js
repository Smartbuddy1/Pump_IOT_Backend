const logger = require('../utils/logger');

const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }
  const statusCode = err.statusCode || err.status || 500;
  const message = err.message || 'Internal Server Error';

  // Only log stack traces for actual server errors (500+), ignore routine 404 bot scanner probes
  if (statusCode >= 500) {
    logger.error(`[SERVER ERROR] ${req.method} ${req.originalUrl}: ${message}`, { stack: err.stack });
  } else if (statusCode !== 404) {
    logger.warn(`[WARN ${statusCode}] ${req.method} ${req.originalUrl}: ${message}`);
  }

  res.status(statusCode).json({
    success: false,
    status: statusCode,
    message: statusCode >= 500 && process.env.NODE_ENV === 'production' ? 'Internal server error' : message,
    stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
  });
};

module.exports = errorHandler;
