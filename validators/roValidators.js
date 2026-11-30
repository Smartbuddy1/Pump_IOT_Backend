const { body } = require('express-validator');

const MAX_PG_INT = 2147483647;

exports.roValidation = [
  body('name')
    .trim()
    .notEmpty().withMessage('RO Name is required')
    .isLength({ max: 100 }).withMessage('RO Name must not exceed 100 characters'),
  body('omc_id')
    .notEmpty().withMessage('OMC ID is required')
    .isInt({ min: 1, max: MAX_PG_INT }).withMessage('OMC ID must be a valid integer'),
  body('location')
    .optional()
    .trim()
    .isLength({ max: 255 }).withMessage('Location must not exceed 255 characters'),
  body('status')
    .optional()
    .isIn(['Active', 'Inactive']).withMessage('Invalid status')
];

exports.roUpdateValidation = [
  body('name')
    .optional()
    .trim()
    .notEmpty().withMessage('RO Name cannot be empty')
    .isLength({ max: 100 }).withMessage('RO Name must not exceed 100 characters'),
  body('omc_id')
    .optional()
    .isInt({ min: 1, max: MAX_PG_INT }).withMessage('OMC ID must be a valid integer'),
  body('location')
    .optional()
    .trim()
    .isLength({ max: 255 }).withMessage('Location must not exceed 255 characters'),
  body('status')
    .optional()
    .isIn(['Active', 'Inactive']).withMessage('Invalid status')
];
