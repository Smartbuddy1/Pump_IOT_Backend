const { authenticate } = require('../utils/session');
const ApiResponse = require('../utils/apiResponse');

exports.protect = async (req, res, next) => {
  let token;

  const authHeader = req.headers.authorization || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (bearerMatch) {
    token = bearerMatch[1];
  }

  if (!token) {
    return res.status(401).json(new ApiResponse(401, null, 'Not authorized to access this route'));
  }

  try {
    req.user = await authenticate(token);
    next();
  } catch (err) {
    if (!['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(err.name) && err.message !== 'Session expired') return next(err);
    return res.status(401).json(new ApiResponse(401, null, 'Not authorized to access this route'));
  }
};

exports.authorize = (...roles) => {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json(new ApiResponse(403, null, `User role ${req.user.role} is not authorized to access this route`));
    }
    next();
  };
};
