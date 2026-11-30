const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '.env') });
const errorHandler = require('./middlewares/errorHandler');
const morgan = require('morgan');
const logger = require('./utils/logger');
// Database connection is managed via config/db.js

// Route Files
const authRoutes = require('./routes/authRoutes');
const omcRoutes = require('./routes/omcRoutes');
const roRoutes = require('./routes/roRoutes');
const machineRoutes = require('./routes/machineRoutes');
const alertRoutes = require('./routes/alertRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');
const feedbackRoutes = require('./routes/feedbackRoutes');
const manualRoutes = require('./routes/manualRoutes');
const { ensureManualsTable } = require('./controllers/manualController');
const initMqtt = require('./services/mqttService');

const app = express();
const initDatabase = require('./init_db');
const db = require('./config/db');

// Enable trusting reverse proxy (Nginx) for express-rate-limit and client IP tracking
app.set('trust proxy', 1);
const server = http.createServer(app);

const ALLOWED_ORIGINS = [
  'https://aaryainnovtech.com',
  'http://13.232.110.133',
  'https://13.232.110.133',
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:5175',
  'http://localhost:5000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:5174',
  'http://127.0.0.1:5175',
  'http://127.0.0.1:5000',
];
if (process.env.CLIENT_URL) {
  process.env.CLIENT_URL.split(',')
    .map(origin => origin.trim())
    .filter(Boolean)
    .forEach(origin => {
      if (!ALLOWED_ORIGINS.includes(origin)) {
        ALLOWED_ORIGINS.push(origin);
      }
    });
}

const corsOriginChecker = (origin, callback) => {
  // Allow requests with no origin (e.g. mobile apps, curl, Postman, internal services)
  if (!origin) return callback(null, true);
  if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
  try {
    const url = new URL(origin);
    if (process.env.NODE_ENV === 'production') return callback(new Error('Origin is not configured'));
    if (
      url.hostname === 'aaryainnovtech.com' || 
      url.hostname === '13.232.110.133' || 
      url.hostname.endsWith('.aaryainnovtech.com') ||
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname.startsWith('192.168.') ||
      url.hostname.startsWith('10.') ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(url.hostname)
    ) {
      return callback(null, true);
    }
  } catch (e) {}
  return callback(new Error(`CORS blocked: Origin ${origin} not allowed`));
};

const io = new Server(server, {
  cors: {
    origin: corsOriginChecker,
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    credentials: true
  }
});
const port = process.env.PORT || 5000;

// Expose io to routes if needed
app.set('io', io);

// ── Socket.IO JWT Authentication Middleware ───────────────────────
const { authenticate } = require('./utils/session');
io.use(async (socket, next) => {
  try {
    socket.user = await authenticate(socket.handshake.auth?.token);
    next();
  } catch {
    next(new Error('Session expired'));
  }
});

io.on('connection', socket => {
  const { id, role, omcId, roId, exp } = socket.user;
  socket.join('user_' + id);
  if (omcId) socket.join('access_omc_' + omcId);
  if (role === 'Super Admin') socket.join('super_admin');
  else if (role === 'OMC Admin') socket.join('omc_' + omcId);
  else socket.join('ro_' + roId);
  const expiry = setTimeout(() => {
    socket.emit('token_expired');
    socket.disconnect(true);
  }, Math.max(0, exp * 1000 - Date.now()));
  socket.once('disconnect', () => clearTimeout(expiry));
});

// Middleware
app.use(helmet()); // Enterprise Level Security Headers
app.use(cors({
  origin: corsOriginChecker,
  credentials: true
}));
app.use(express.json());
app.use(cookieParser());

// Morgan Middleware for HTTP logging
const morganMiddleware = morgan(
  (tokens, req, res) => [tokens.method(req,res), req.path, tokens.status(req,res), tokens['response-time'](req,res) + 'ms'].join(' '),
  {
    stream: {
      write: (message) => logger.http(message.trim()),
    },
  }
);
app.use(morganMiddleware);

// Rate Limiting - 500 per 15 min per IP is enough for dashboard polling
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5000, // relaxed for multi-user office NAT and dashboard polling
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { success: false, message: 'Too many requests, please try again later' }
});
app.use('/api', limiter);

// API Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/omc', omcRoutes);
app.use('/api/v1/ro', roRoutes);
app.use('/api/v1/machines', machineRoutes);
app.use('/api/v1/machine', machineRoutes);
app.use('/api/v1/alerts', alertRoutes);
app.use('/api/v1/analytics', analyticsRoutes);
app.use('/api/v1/feedback', feedbackRoutes);
app.use('/api/v1/manuals', manualRoutes);

// Root & Health Check Routes
app.get('/', (req, res) => {
  res.status(200).json({ success: true, message: 'Petroleum IoT Backend API is running smoothly! 🚀' });
});

let mqttClient;
app.get('/api/health', async (req, res) => {
  try {
    await db.query('SELECT id FROM machines LIMIT 1');
    const ready = Boolean(mqttClient?.connected && mqttClient.subscriptionsReady);
    res.status(ready ? 200 : 503).json({ success: ready, database: 'ready', mqtt: ready ? 'connected' : 'disconnected' });
  } catch {
    res.status(503).json({ success: false, database: 'unavailable' });
  }
});

// Handle undefined routes (404)
app.use((req, res, next) => {
  const error = new Error(`Not Found - ${req.originalUrl}`);
  error.statusCode = 404;
  next(error);
});

// Global Error Handler Middleware
app.use(errorHandler);

// Start Server
const runningServer = server;
async function start() {
  if (!process.env.JWT_SECRET || !process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET === process.env.JWT_REFRESH_SECRET) throw new Error("Configure distinct JWT secrets");
  if (process.env.NODE_ENV === 'production' && [process.env.JWT_SECRET,process.env.JWT_REFRESH_SECRET].some(key => key.length < 32)) throw new Error('JWT signing secrets must be at least 32 characters');
  await initDatabase();
  await ensureManualsTable();
  server.listen(port, process.env.HOST || '0.0.0.0', () => {
    logger.info(`Server is running on http://localhost:${port} 🚀`);

    // Initialize MQTT Client to listen for hardware data
    mqttClient = initMqtt(io);

    // Automated Telemetry Retention Pruning (runs 1 min after startup, then every 24 hours)
    const pruneTelemetry = async () => {
      try {
        const daysStr = String(process.env.TELEMETRY_RETENTION_DAYS || '').toLowerCase();
        if (daysStr === 'unlimited' || daysStr === '0' || daysStr === 'never' || !daysStr) {
          logger.info('[Retention] Telemetry retention set to unlimited. Records are permanently stored.');
          return;
        }
        const days = parseInt(daysStr, 10);
        if (!days || days <= 0) return;
        const pruneRes = await db.query(
          "DELETE FROM telemetry_history WHERE created_at < NOW() - (INTERVAL '1 day' * $1)",
          [days]
        );
        if (pruneRes.rowCount > 0) {
          logger.info(`[Retention] Pruned ${pruneRes.rowCount} telemetry records older than ${days} days.`);
        }
      } catch (e) {
        logger.error(`[Retention] Failed to prune telemetry: ${e.message}`);
      }
    };
    setTimeout(pruneTelemetry, 60 * 1000);
    setInterval(pruneTelemetry, 24 * 60 * 60 * 1000);
  });
}
start().catch(async error => { logger.error(error.message); await db.pool.end(); process.exitCode = 1; });

// ── Graceful Shutdown & Process Monitoring ────────────────────────


const shutdown = async (signal) => {
  logger.info(`Received ${signal}. Gracefully shutting down...`);
  mqttClient?.end(true);
  io.disconnectSockets(true);
  runningServer.close(async () => {
    logger.info('HTTP server closed.');
    try {
      if (db.pool) {
        await db.pool.end();
        logger.info('PostgreSQL pool drained.');
      }
    } catch (e) {
      logger.error(`Error during DB pool drain: ${e.message}`);
    }
    process.exit(0);
  });

  setTimeout(() => {
    logger.error('Forcefully shutting down due to timeout.');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason, promise) => {
  logger.error(`Unhandled Rejection at: ${promise}, reason: ${reason}`);
});

process.on('uncaughtException', (err) => {
  logger.error(`Uncaught Exception: ${err.message}`, { stack: err.stack });
});

