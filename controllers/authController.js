const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const ApiResponse = require('../utils/apiResponse');
const logger = require('../utils/logger');

const { activeUser, sessionId } = require('../utils/session');
const { randomUUID } = require('node:crypto');

// Helper to sign JWT
const signToken = (id, role, refresh) => {
  return jwt.sign({ id, role, sid: sessionId(refresh) }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRE || '8h',
  });
};

// Helper to sign Refresh JWT
const signRefreshToken = (id) => {
  return jwt.sign({ id, jti: randomUUID() }, process.env.JWT_REFRESH_SECRET, {
    expiresIn: process.env.JWT_REFRESH_EXPIRE || '7d',
  });
};

const isSecureCookie = (req) =>
  process.env.NODE_ENV === 'production' &&
  (req.secure || String(req.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase() === 'https');

// Device registration and session replacement lock the same user row. An old
// logout must never invalidate a newer login or remove its notification target.
async function endSession(userId, expectedSid) {
  return db.transaction(async client => {
    const result = await client.query('SELECT refresh_token FROM users WHERE id=$1 FOR UPDATE', [userId]);
    const current = result.rows[0]?.refresh_token;
    if (!current || sessionId(current) !== expectedSid) return false;
    await client.query('UPDATE users SET refresh_token=NULL WHERE id=$1', [userId]);
    await client.query('DELETE FROM outlet_push_devices WHERE user_id=$1 AND session_id=$2', [userId, expectedSid]);
    return true;
  });
}

// @desc    Register a user
// @route   POST /api/v1/auth/register
// @access  Private (Super Admin)
exports.register = async (req, res, next) => {
  try {
    const { username, password, role } = req.body;

    // Validate role
    const validRoles = ['Super Admin', 'OMC Admin', 'RO Manager', 'Operator'];
    if (!validRoles.includes(role)) {
      return res.status(400).json(new ApiResponse(400, null, 'Invalid role provided'));
    }

    // Check if user exists
    const existingUser = await db.query('SELECT * FROM users WHERE username = $1', [username]);
    if (existingUser.rows.length > 0) {
      return res.status(400).json(new ApiResponse(400, null, 'Username already exists'));
    }

    let omcId = null;
    let roId = null;
    const isPosPgInt = (v) => /^\d+$/.test(String(v)) && Number(v) >= 1 && Number(v) <= 2147483647;
    if (role === 'OMC Admin') {
      const rawOmc = req.body.omc_id ?? req.body.omcId;
      if (!isPosPgInt(rawOmc)) return res.status(400).json(new ApiResponse(400, null, 'Select an active OMC'));
      const omc = await db.query("SELECT id FROM omc WHERE id=$1 AND LOWER(status)='active'", [Number(rawOmc)]);
      if (!omc.rowCount) return res.status(400).json(new ApiResponse(400, null, 'Select an active OMC'));
      omcId = omc.rows[0].id;
    } else if (role !== 'Super Admin') {
      const rawRo = req.body.ro_id ?? req.body.roId;
      if (!isPosPgInt(rawRo)) return res.status(400).json(new ApiResponse(400, null, 'Select an active RO'));
      const ro = await db.query("SELECT r.id,r.omc_id FROM ro r JOIN omc o ON o.id=r.omc_id WHERE r.id=$1 AND LOWER(r.status)='active' AND LOWER(o.status)='active'", [Number(rawRo)]);
      if (!ro.rowCount) return res.status(400).json(new ApiResponse(400, null, 'Select an active RO'));
      roId = ro.rows[0].id;
      omcId = ro.rows[0].omc_id;
    }
    // Hash password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    // Insert user
    const result = await db.query(
      'INSERT INTO users (username, password, role, omc_id, ro_id) VALUES ($1, $2, $3, $4, $5) RETURNING id, username, role, created_at',
      [username, hashedPassword, role, omcId, roId]
    );

    res.status(201).json(new ApiResponse(201, result.rows[0], 'User registered successfully'));
  } catch (error) {
    next(error);
  }
};

// @desc    Login user
// @route   POST /api/v1/auth/login
// @access  Public
exports.login = async (req, res, next) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json(new ApiResponse(400, null, 'Please provide username and password'));
    }

    // 1. Fetch user from DB
    const userResult = await db.query('SELECT * FROM users WHERE username = $1', [username]);
    const user = userResult.rows[0];

    if (!user) {
      return res.status(401).json(new ApiResponse(401, null, 'Invalid credentials or user account does not exist'));
    }

    // 2. Validate password securely via bcrypt
    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return res.status(401).json(new ApiResponse(401, null, 'Invalid credentials'));
    }

    // 3. Strict Check: If user is OMC Admin, verify that their OMC still exists and is active in DB
    if (user.role === 'OMC Admin') {
      if (!user.omc_id) {
        return res.status(403).json(new ApiResponse(403, null, 'Your OMC has been deleted. Access denied.'));
      }
      const omcCheck = await db.query('SELECT id, status FROM omc WHERE id = $1', [user.omc_id]);
      if (omcCheck.rows.length === 0 || String(omcCheck.rows[0].status || '').toLowerCase() === 'inactive') {
        return res.status(403).json(new ApiResponse(403, null, 'Your OMC has been deleted. Access denied.'));
      }
    }

    // 4. Strict Check: If user is RO Manager or Operator, verify that their RO and parent OMC still exist and are active in DB
    if (user.role === 'RO Manager' || user.role === 'Operator') {
      if (!user.ro_id) {
        return res.status(403).json(new ApiResponse(403, null, 'Your RO has been deleted. Access denied.'));
      }
      const roCheck = await db.query(
        'SELECT r.id, r.status, r.omc_id, o.status as omc_status FROM ro r JOIN omc o ON r.omc_id = o.id WHERE r.id = $1',
        [user.ro_id]
      );
      if (
        roCheck.rows.length === 0 ||
        String(roCheck.rows[0].status || '').toLowerCase() === 'inactive' ||
        String(roCheck.rows[0].omc_status || '').toLowerCase() === 'inactive'
      ) {
        return res.status(403).json(new ApiResponse(403, null, 'Your RO or parent OMC has been deleted. Access denied.'));
      }
    }

    const refreshToken = signRefreshToken(user.id);
    const token = signToken(user.id, user.role, refreshToken);

    await db.transaction(async client => {
      await client.query('UPDATE users SET refresh_token = $1 WHERE id = $2', [refreshToken, user.id]);
      await client.query('DELETE FROM outlet_push_devices WHERE user_id=$1', [user.id]);
    });

    req.app.get("io")?.in("user_" + user.id).disconnectSockets(true);

    // Send refresh token in HttpOnly cookie
    res.cookie('jwt', refreshToken, {
      httpOnly: true,
      secure: isSecureCookie(req),
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    });

    res.status(200).json(new ApiResponse(200, {
      token,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        omcId: user.omc_id,
        roId: user.ro_id
      }
    }, 'Login successful'));
  } catch (error) {
    logger.error(`Login error: ${error.message}`);
    return next(error);
  }
};

// @desc    Refresh Token
// @route   GET /api/v1/auth/refresh
// @access  Public
exports.refreshToken = async (req, res, next) => {
  try {
    const cookies = req.cookies;
    if (!cookies?.jwt) return res.status(401).json(new ApiResponse(401, null, 'No refresh token provided'));
    
    const refreshToken = cookies.jwt;

    const user = await activeUser('refresh_token', refreshToken);

    if (!user) return res.status(403).json(new ApiResponse(403, null, 'Invalid refresh token'));

    const expectedUserId = req.query?.expectedUserId ?? req.headers['x-expected-user-id'];
    if (expectedUserId !== undefined && expectedUserId !== null && String(expectedUserId).trim() !== '' && String(user.id) !== String(expectedUserId).trim()) {
      return res.status(401).json(new ApiResponse(401, null, 'Session belongs to a different user'));
    }

    // Verify token
    jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET, (err, decoded) => {
      if (err || user.id !== decoded.id) return res.status(403).json(new ApiResponse(403, null, 'Token verification failed'));
      
      const accessToken = signToken(user.id, user.role, refreshToken);
      res.status(200).json(new ApiResponse(200, {
        token: accessToken,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          omcId: user.omc_id,
          roId: user.ro_id
        }
      }, 'Token refreshed successfully'));
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Logout user
// @route   POST /api/v1/auth/logout
// @access  Public
exports.logout = async (req, res, next) => {
  try {
    const cookies = req.cookies;
    if (!cookies?.jwt) {
      const authHeader = req.headers.authorization || '';
      const bearerMatch = authHeader.match(/^Bearer\s+(\S+)$/i);
      if (bearerMatch) {
        const { authenticate } = require('../utils/session');
        let sessionUser;
        try {
          sessionUser = await authenticate(bearerMatch[1]);
        } catch (err) {
          if (err.message !== 'Session expired' && !(err instanceof jwt.JsonWebTokenError)) throw err;
        }
        if (sessionUser?.id && await endSession(sessionUser.id, sessionUser.sid)) {
          req.app.get('io')?.in('user_' + sessionUser.id).disconnectSockets(true);
        }
      }
      return res.status(204).end();
    }
    
    const refreshToken = cookies.jwt;

    // Check if refresh token in DB
    const userResult = await db.query('SELECT id FROM users WHERE refresh_token = $1', [refreshToken]);
    const user = userResult.rows[0];

    if (user && await endSession(user.id, sessionId(refreshToken))) {
      req.app.get('io')?.in('user_' + user.id).disconnectSockets(true);
    }

    res.clearCookie('jwt', { httpOnly: true, sameSite: 'strict', secure: isSecureCookie(req) });
    res.status(200).json(new ApiResponse(200, null, 'Logged out successfully'));
  } catch (error) {
    next(error);
  }
};
