const express = require('express');
const { getROs, createRO, updateRO, deleteRO, setReportLogo } = require('../controllers/roController');
const { protect, authorize } = require('../middlewares/authMiddleware');
const { validate } = require('../middlewares/validationMiddleware');
const { roValidation, roUpdateValidation } = require('../validators/roValidators');
const { intIdParam } = require('../validators/paramValidators');

const router = express.Router();

router.use(protect);

router.route('/')
  .get(getROs)
  .post(authorize('Super Admin', 'OMC Admin'), roValidation, validate, createRO);

router.put('/:id/report-logo', authorize('Super Admin', 'OMC Admin'), intIdParam('id'), validate, setReportLogo);

router.route('/:id')
  .put(authorize('Super Admin', 'OMC Admin', 'RO Manager'), intIdParam('id'), roUpdateValidation, validate, updateRO)
  .delete(authorize('Super Admin', 'OMC Admin'), intIdParam('id'), validate, deleteRO);

module.exports = router;
