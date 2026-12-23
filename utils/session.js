const { createHash } = require('node:crypto');
const jwt = require('jsonwebtoken');
const db = require('../config/db');

const sessionId = token => createHash('sha256').update(token).digest('hex');

async function activeUser(column, value) {
  const { rows } = await db.query(
    `SELECT u.*, r.training_prefix, COALESCE(r.omc_id, u.omc_id) AS tenant_omc
     FROM users u LEFT JOIN ro r ON r.id=u.ro_id
     LEFT JOIN omc o ON o.id=COALESCE(r.omc_id,u.omc_id)
     WHERE u.${column}=$1 AND (
       u.role='Super Admin' OR
       (u.role='OMC Admin' AND LOWER(o.status)='active') OR
       (u.role IN ('Operator','RO Manager') AND LOWER(r.status)='active' AND LOWER(o.status)='active')
     )`, [value]);
  return rows[0];
}

async function authenticate(token) {
  const claims = jwt.verify(token, process.env.JWT_SECRET);
  const user = await activeUser('id', claims.id);
  if (!user?.refresh_token || sessionId(user.refresh_token) !== claims.sid) throw new Error('Session expired');
  return { id: user.id, username: user.username, role: user.role, roId: user.ro_id, omcId: user.tenant_omc,
    trainingPrefix: user.training_prefix, exp: claims.exp, sid: claims.sid };
}
module.exports = { activeUser, authenticate, sessionId };
