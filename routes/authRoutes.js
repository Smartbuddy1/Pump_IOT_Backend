const express = require('express');
const rateLimit = require('express-rate-limit');
const { register, login, refreshToken, logout } = require('../controllers/authController');
const { protect, authorize } = require('../middlewares/authMiddleware');
const { validate } = require('../middlewares/validationMiddleware');
const { registerValidation, loginValidation } = require('../validators/authValidators');
const { scalarQueryGuard } = require('../validators/paramValidators');

const router = express.Router();

// Brute-force protection for login — max 10 attempts per 15 minutes per IP
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many login attempts, please try again later' }
});

const tokenSessionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many session requests, please try again later' }
});

router.post('/login', loginValidation, validate, loginLimiter, login);
router.get('/refresh', tokenSessionLimiter, scalarQueryGuard(['expectedUserId']), validate, refreshToken);
router.post('/logout', tokenSessionLimiter, logout);

// Only Super Admin can register new users in an Enterprise setup
router.post('/register', protect, authorize('Super Admin'), registerValidation, validate, register);

module.exports = router;
