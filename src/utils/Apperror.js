class AppError extends Error {
  constructor(statusCode, message, code = 'APP_ERROR', errors = null) {
    super(message);

    this.statusCode = statusCode;
    this.code = code;
    this.errors = errors;
    this.isOperational = true;

    Error.captureStackTrace(this, this.constructor);
  }
}

module.exports = AppError;