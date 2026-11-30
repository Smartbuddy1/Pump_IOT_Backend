const express = require('express');
const router = express.Router();
const { 
  getTelemetryHistory, 
  getDashboardStats, 
  getLiveReadings, 
  getDailySensorReports,
  getFootfallReports,
  getFootfallReadings
} = require('../controllers/analyticsController');
const { protect } = require('../middlewares/authMiddleware');
const { validate } = require('../middlewares/validationMiddleware');
const { scalarQueryGuard } = require('../validators/paramValidators');

router.use(protect); // Protect analytics routes
router.use(scalarQueryGuard(['machineId', 'startDate', 'endDate', 'days', 'beforeId', 'limit']), validate);

router.get('/history', getTelemetryHistory);
router.get('/dashboard-stats', getDashboardStats);
router.get('/readings', getLiveReadings);
router.get('/sensor-reports', getDailySensorReports);
router.get('/footfall-reports', getFootfallReports);
router.get('/usage-reports', getFootfallReports);
router.get('/footfall-readings', getFootfallReadings);

module.exports = router;
