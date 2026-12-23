const db = require('../config/db');
const logger = require('../utils/logger');
const { sessionId } = require('../utils/session');
const jwt = require('jsonwebtoken');

const enabled = () => process.env.FCM_ENABLED === 'true';
let messaging;
function sender() {
  if (!messaging) {
    const { initializeApp, applicationDefault } = require('firebase-admin/app');
    const { getMessaging } = require('firebase-admin/messaging');
    messaging = getMessaging(initializeApp({ credential: applicationDefault() }, 'outlet-alerts'));
  }
  return messaging;
}

// Only wake the app. Alert content always comes from the authenticated API.
async function sendForMachine(machineId, severity, transport = sender) {
  const urgent = ['danger', 'critical', 'high', 'severe'].includes(String(severity).toLowerCase().trim());
  const { rows } = await db.query(
    `SELECT d.fid,d.session_id,d.user_id,u.refresh_token
       FROM machines m JOIN ro r ON r.id=m.ro_id JOIN omc o ON o.id=r.omc_id
       JOIN outlet_push_devices d ON d.ro_id=m.ro_id
       JOIN users u ON u.id=d.user_id AND u.ro_id=d.ro_id
      WHERE m.id=$1 AND u.role='RO Manager' AND u.refresh_token IS NOT NULL
        AND LOWER(r.status)='active' AND LOWER(o.status)='active'
        AND ($2::boolean OR NOT d.urgent_only)`, [machineId, urgent]);
  await Promise.all(rows.map(async row => {
    if (!row.refresh_token || sessionId(row.refresh_token) !== row.session_id) return;
    try {
      const session = jwt.verify(row.refresh_token, process.env.JWT_REFRESH_SECRET);
      if (session.id !== row.user_id) return;
    } catch (error) {
      if (error.name === 'TokenExpiredError') {
        await db.query('DELETE FROM outlet_push_devices WHERE fid=$1 AND session_id=$2', [row.fid, row.session_id]);
      }
      return;
    }
    try {
      await transport().send({
        fid: row.fid,
        data: { kind: 'outlet-alert' },
        android: { priority: urgent ? 'high' : 'normal', ttl: 60 * 60 * 1000 },
      });
    } catch (error) {
      if ([
        'messaging/installation-id-not-registered',
        'messaging/registration-token-not-registered',
        'messaging/invalid-registration-token',
      ].includes(error.code)) {
        await db.query('DELETE FROM outlet_push_devices WHERE fid=$1 AND session_id=$2', [row.fid, row.session_id]);
      } else {
        logger.warn('Outlet push delivery failed. Scheduled checks will retry alert retrieval.');
      }
    }
  }));
}

function notifyOutlet(machineId, severity) {
  if (!enabled()) return;
  // Do not block ingestion or roll back a recorded alert on a transport failure.
  sendForMachine(machineId, severity).catch(() => logger.warn('Outlet push unavailable'));
}

module.exports = { enabled, notifyOutlet, sendForMachine };
