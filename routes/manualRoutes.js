const express = require('express');
const {
  getManuals,
  createManual,
  verifyManualQr,
  deleteManual
} = require('../controllers/manualController');
const { protect, authorize } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(protect);

router.get('/verify', authorize('Super Admin', 'OMC Admin', 'RO Manager'), verifyManualQr);

router.route('/')
  .get(authorize('Super Admin'), getManuals)
  .post(authorize('Super Admin'), createManual);

router.delete('/:id', authorize('Super Admin'), deleteManual);

module.exports = router;
