const { param, query } = require('express-validator');

const MAX_PG_INT = 2147483647;

exports.intIdParam = (paramName = 'id') => [
  param(paramName)
    .trim()
    .isInt({ min: 1, max: MAX_PG_INT })
    .withMessage(`Invalid ${paramName}: must be a positive integer`)
];

exports.scalarQueryGuard = (fields = []) =>
  fields.map((field) =>
    query(field)
      .optional()
      .custom((val) => {
        if (Array.isArray(val)) {
          throw new Error(`Query parameter "${field}" must not be repeated`);
        }
        return true;
      })
  );
