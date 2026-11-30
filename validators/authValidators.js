const { body } = require('express-validator');

const MAX_PG_INT = 2147483647;

exports.registerValidation = [
  body('username')
    .trim()
    .notEmpty().withMessage('Username is required')
    .isLength({ min: 3, max: 50 }).withMessage('Username must be between 3 and 50 characters')
    .matches(/^[a-zA-Z0-9_]+$/).withMessage('Username can only contain letters, numbers, and underscores'),
  body('password')
    .notEmpty().withMessage('Password is required')
    .isLength({ min: 6, max: 72 }).withMessage('Password must be between 6 and 72 characters long'),
  body('role')
    .notEmpty().withMessage('Role is required')
    .isIn(['Super Admin', 'OMC Admin', 'RO Manager', 'Operator']).withMessage('Invalid role provided'),
  body(['omc_id', 'omcId', 'ro_id', 'roId'])
    .optional({ values: 'null' })
    .isInt({ min: 1, max: MAX_PG_INT }).withMessage('Assigned tenant ID must be a valid integer')
];

exports.loginValidation = [
  body('username')
    .trim()
    .notEmpty().withMessage('Username is required')
    .isLength({ max: 100 }).withMessage('Username too long'),
  body('password')
    .notEmpty().withMessage('Password is required')
    .isLength({ max: 128 }).withMessage('Password too long')
];
