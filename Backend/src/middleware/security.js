const helmet = require('helmet');
const hpp = require('hpp');
const { xss } = require('express-xss-sanitizer');
const PROHIBITED_KEY = /^\$|\./;

const sanitizeValue = (value) => {
  if (Array.isArray(value)) {
    value.forEach(sanitizeValue);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (PROHIBITED_KEY.test(key)) {
        delete value[key];
      } else {
        sanitizeValue(value[key]);
      }
    }
  }
};

const sanitizeInPlace = (req, res, next) => {
  sanitizeValue(req.body);
  next();
};

/** Security headers. xss() cleans the query and headers; bodies are not parsed yet. */
const applySecurity = (app) => {
  app.use(helmet());
  app.use(xss());
};

/** Must be registered after the body parsers: drops $operators and dotted keys. */
const applyBodySanitizers = (app) => {
  app.use(sanitizeInPlace);
  app.use(hpp());
};

module.exports = { applySecurity, applyBodySanitizers };
