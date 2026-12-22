const express = require('express');
const { getAlerts, createAlert, updateAlert, deleteAlert, setDevice } = require('../controllers/alertController');
const { protect, authorize } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(protect); // All alert routes require authentication
router.post('/device', authorize('RO Manager'), setDevice);

const { validate } = require('../middlewares/validationMiddleware');
const { alertValidation } = require('../validators/alertValidators');
const { intIdParam } = require('../validators/paramValidators');

router.route('/')
  .get(getAlerts)
  .post(authorize('Super Admin', 'OMC Admin', 'RO Manager'), alertValidation, validate, createAlert);

router.route('/:id')
  .put(authorize('Super Admin', 'OMC Admin', 'RO Manager'), updateAlert)
  .delete(authorize('Super Admin'), intIdParam('id'), validate, deleteAlert);

module.exports = router;
