const express = require('express');
const { body } = require('express-validator');
const {
  getManuals,
  createManual,
  verifyManualQr,
  deleteManual
} = require('../controllers/manualController');
const { protect, authorize } = require('../middlewares/authMiddleware');
const { validate } = require('../middlewares/validationMiddleware');
const { intIdParam, scalarQueryGuard } = require('../validators/paramValidators');

const router = express.Router();

router.use(protect);

const createManualValidation = [
  body(['machineId', 'machine_id', 'name'])
    .optional()
    .trim()
    .isLength({ max: 100 }).withMessage('Machine ID must not exceed 100 characters'),
  body().custom((_, { req }) => {
    const raw = String(req.body.machineId || req.body.machine_id || req.body.name || '').trim();
    if (!raw) throw new Error('Machine ID is required');
    if (raw.length > 100) throw new Error('Machine ID must not exceed 100 characters');
    if (!/^[^/+#\s\x00-\x1f]+$/.test(raw)) {
      throw new Error('Use a single device serial without topic separators or whitespace');
    }
    return true;
  }),
  body(['machineType', 'machine_type', 'type'])
    .optional({ values: 'falsy' })
    .trim()
    .isLength({ max: 100 }).withMessage('Machine type must not exceed 100 characters'),
  body('description')
    .optional({ values: 'falsy' })
    .isString().withMessage('Description must be text')
    .isLength({ max: 1000 }).withMessage('Description must not exceed 1000 characters')
];

router.get(
  '/verify',
  authorize('Super Admin', 'OMC Admin', 'RO Manager'),
  scalarQueryGuard(['qr', 'machineId', 'machine_id', 'token', 'qrToken']),
  validate,
  verifyManualQr
);

router.route('/')
  .get(authorize('Super Admin'), getManuals)
  .post(authorize('Super Admin'), createManualValidation, validate, createManual);

router.delete('/:id', authorize('Super Admin'), intIdParam('id'), validate, deleteManual);

module.exports = router;
