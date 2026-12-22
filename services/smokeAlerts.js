const db = require('../config/db');
const { measurement } = require('../utils/readings');
const { tenantRooms } = require('../utils/tenantEvents');
const { notifyOutlet } = require('./outletPush');

function smokeState(machine) {
  const value = measurement(machine.live_smoke, 0, 100000);
  if (value === null) return null; // A missing sample cannot clear an alarm.
  const danger = measurement(machine.smoke_limit_danger, 0, 100000) ?? 300;
  const low = measurement(machine.smoke_limit_low, 0, 100000) ?? 100;
  if (value >= danger) return {
    severity: 'Danger', prefix: 'Dangerous Smoke',
    message: `Dangerous Smoke detected (${value} PPM >= ${danger} PPM limit)`,
  };
  if (value >= low) return {
    severity: 'Low', prefix: 'Elevated Smoke',
    message: `Elevated Smoke alert (${value} PPM >= ${low} PPM limit)`,
  };
  return { severity: null };
}

async function syncSmoke(machineId, io) {
  // Read the latest stored value under the same lock for MQTT and edits to
  // machine limits. Repeated samples keep the same open event and timestamp.
  const change = await db.transaction(async client => {
    const { rows: [machine] } = await client.query(
      `SELECT m.name,m.ro_id,r.omc_id,m.live_smoke,m.smoke_limit_danger,m.smoke_limit_low
       FROM machines m JOIN ro r ON r.id=m.ro_id WHERE m.id=$1 FOR UPDATE OF m`, [machineId]);
    const state = machine && smokeState(machine);
    if (!state) return;
    const { rows } = await client.query(
      `SELECT id,message FROM alerts WHERE machine_id=$1 AND status!='Resolved'
        AND (message LIKE 'Dangerous Smoke%' OR message LIKE 'Elevated Smoke%')
        ORDER BY id DESC FOR UPDATE`, [machineId]);
    const keep = state.prefix && rows.find(row => row.message.startsWith(state.prefix));
    const closed = rows.filter(row => row !== keep).map(row => row.id);
    if (closed.length) {
      await client.query("UPDATE alerts SET status='Resolved' WHERE id=ANY($1::int[])", [closed]);
    }
    const opened = state.severity && !keep;
    if (opened) {
      await client.query(
        "INSERT INTO alerts(machine_id,severity,message,status) VALUES ($1,$2,$3,'Open')",
        [machineId, state.severity, state.message]);
    }
    return { machine, state, opened, closed };
  });
  if (!change) return;
  const { machine, state, opened, closed } = change;
  const rooms = tenantRooms(machine.ro_id, machine.omc_id);
  const event = { machineId: machine.name, timestamp: new Date().toISOString() };
  if (closed.length) io?.to(rooms).emit('alert_resolved', {
    ...event, status: 'Resolved', alertMessage: state.severity ? 'Smoke severity changed' : 'Smoke cleared',
  });
  if (opened) {
    io?.to(rooms).emit('new_alert', { ...event, severity: state.severity, alertMessage: state.message });
    notifyOutlet(machineId, state.severity);
  }
}

module.exports = { smokeState, syncSmoke };
