const logger = require('../utils/logger');
const db = require('../config/db');
const ApiResponse = require('../utils/apiResponse');
const { ensureManualsTable } = require('./manualController');

const syncSmokeAlertForMachine = async (machineRow, io) => {
  if (!machineRow || !machineRow.id) return;
  try {
    const smokeVal = parseFloat(String(machineRow.live_smoke ?? '0').replace(/[^0-9.-]/g, '')) || 0;
    const dangerLimit = parseFloat(machineRow.smoke_limit_danger) || 300;
    const lowLimit = parseFloat(machineRow.smoke_limit_low) || 100;

    if (smokeVal >= dangerLimit) {
      const existing = await db.query(
        `SELECT id FROM alerts WHERE machine_id = $1 AND message LIKE '%Dangerous Smoke%' AND status != 'Resolved'`,
        [machineRow.id]
      );
      if (existing.rows.length === 0) {
        const msg = `Dangerous Smoke detected (${smokeVal} PPM >= ${dangerLimit} PPM limit)`;
        await db.query(
          `INSERT INTO alerts (machine_id, severity, message, status) VALUES ($1, 'Danger', $2, 'Open')`,
          [machineRow.id, msg]
        );
        if (io) {
          io.emit('new_alert', { machineId: machineRow.name, alertMessage: msg, severity: 'Danger', timestamp: new Date().toISOString() });
        }
      }
    } else if (smokeVal >= lowLimit) {
      const existing = await db.query(
        `SELECT id FROM alerts WHERE machine_id = $1 AND message LIKE '%Smoke%' AND status != 'Resolved'`,
        [machineRow.id]
      );
      if (existing.rows.length === 0) {
        const msg = `Elevated Smoke alert (${smokeVal} PPM >= ${lowLimit} PPM limit)`;
        await db.query(
          `INSERT INTO alerts (machine_id, severity, message, status) VALUES ($1, 'Low', $2, 'Open')`,
          [machineRow.id, msg]
        );
        if (io) {
          io.emit('new_alert', { machineId: machineRow.name, alertMessage: msg, severity: 'Low', timestamp: new Date().toISOString() });
        }
      }
    }
  } catch (err) {
    logger.warn(`[syncSmokeAlertForMachine] ${err.message}`);
  }
};

// @desc    Get all machines
// @route   GET /api/v1/machines
// @access  Private
exports.getMachines = async (req, res, next) => {
  try {
    const role = req.user?.role;
    const omcId = req.user?.omcId;
    const roId = req.user?.roId;
    let result;
    if (role === 'RO Manager' && roId) {
      // RO Manager sees only their own RO's machines
      result = await db.query(
        `SELECT m.*, r.status AS ro_status, r.name AS ro_name,
           CASE WHEN LOWER(COALESCE(r.status, '')) = 'inactive' THEN 'Inactive' ELSE COALESCE(m.status, 'Inactive') END AS status
         FROM machines m
         LEFT JOIN ro r ON m.ro_id = r.id
         WHERE m.ro_id = $1
         ORDER BY m.created_at DESC`,
        [roId]
      );
    } else if (role === 'OMC Admin' && omcId) {
      // OMC Admin sees all machines under their OMC's ROs
      result = await db.query(
        `SELECT m.*, r.status AS ro_status, r.name AS ro_name,
           CASE WHEN LOWER(COALESCE(r.status, '')) = 'inactive' THEN 'Inactive' ELSE COALESCE(m.status, 'Inactive') END AS status
         FROM machines m
         JOIN ro r ON m.ro_id = r.id
         WHERE r.omc_id = $1
         ORDER BY m.created_at DESC`,
        [omcId]
      );
    } else {
      // Super Admin sees all
      result = await db.query(
        `SELECT m.*, r.status AS ro_status, r.name AS ro_name,
           CASE WHEN LOWER(COALESCE(r.status, '')) = 'inactive' THEN 'Inactive' ELSE COALESCE(m.status, 'Inactive') END AS status
         FROM machines m
         LEFT JOIN ro r ON m.ro_id = r.id
         ORDER BY m.created_at DESC`
      );
    }
    // logger.info([getMachines]);
    res.status(200).json(new ApiResponse(200, result.rows, 'Machines retrieved successfully'));
  } catch (error) { next(error); }
};

// @desc    Create a machine
// @route   POST /api/v1/machines
// @access  Private (Super Admin, OMC Admin, RO Manager)
exports.createMachine = async (req, res, next) => {
  try {
    const { 
      name, 
      ro_id, 
      type, 
      status, 
      health_score, 
      last_maintenance, 
      install_date, 
      created_at,
      live_temp,
      liveTemp,
      live_water,
      liveWater,
      live_humidity,
      liveHumidity,
      live_odour,
      liveOdour,
      live_nh3,
      liveNh3,
      live_h2s,
      liveH2s,
      live_smoke,
      liveSmoke,
      wifiName,
      wifi_name,
      wifiPassword,
      wifi_password,
      tempLimitLow,
      temp_limit_low,
      tempLimitMedium,
      temp_limit_medium,
      tempLimitDanger,
      temp_limit_danger,
      humidityLimitLow,
      humidity_limit_low,
      humidityLimitMedium,
      humidity_limit_medium,
      humidityLimitDanger,
      humidity_limit_danger,
      odourLimitLow,
      odour_limit_low,
      odourLimitMedium,
      odour_limit_medium,
      odourLimitDanger,
      odour_limit_danger,
      nh3LimitLow,
      nh3_limit_low,
      nh3LimitDanger,
      nh3_limit_danger,
      h2sLimitLow,
      h2s_limit_low,
      h2sLimitDanger,
      h2s_limit_danger,
      smokeLimitLow,
      smoke_limit_low,
      smokeLimitDanger,
      smoke_limit_danger,
      waterLevelTrigger,
      water_level_trigger,
      qrToken,
      qr_token,
      fromQrScan
    } = req.body;

    const cleanName = String(name || '').trim();
    if (!cleanName) {
      return res.status(400).json(new ApiResponse(400, null, 'Machine Name is required'));
    }

    // Resolve target RO with strict role-based tenant validation
    let targetRoId = ro_id;
    if (req.user?.role === 'RO Manager') {
      if (!req.user.roId) {
        return res.status(403).json(new ApiResponse(403, null, 'Your RO account is not linked to any Retail Outlet'));
      }
      targetRoId = req.user.roId;
    }

    if (!targetRoId) {
      return res.status(400).json(new ApiResponse(400, null, 'Please assign an RO'));
    }

    // Check if the assigned RO exists and belongs to caller's OMC if OMC Admin
    const roCheck = await db.query('SELECT id, name, status, omc_id FROM ro WHERE id = $1', [targetRoId]);
    if (roCheck.rows.length === 0) {
      return res.status(400).json(new ApiResponse(400, null, 'Selected RO not found'));
    }
    const targetRo = roCheck.rows[0];
    if (req.user?.role === 'OMC Admin' && targetRo.omc_id !== req.user.omcId) {
      return res.status(403).json(new ApiResponse(403, null, 'Not authorized to create machine for an RO belonging to another OMC'));
    }

    const roStatus = String(targetRo.status || '').trim().toLowerCase();
    if (roStatus === 'inactive') {
      return res.status(400).json(new ApiResponse(400, null, `Cannot create machine for Inactive RO "${targetRo.name}". Please activate the RO first.`));
    }

    await ensureManualsTable();
    const rawQrToken = String(qrToken || qr_token || '').trim() || null;
    const isScanFlow = Boolean(rawQrToken || fromQrScan);

    const dateVal = install_date || created_at || new Date();
    const installDateStr = String(install_date || created_at || new Date().toISOString().split('T')[0]).split('T')[0];
    const tempVal = String(live_temp || liveTemp || '28').replace(/[^0-9.-]/g, '') || '28';
    const waterVal = String(live_water || liveWater || 'Normal').trim();
    const humVal = String(live_humidity || liveHumidity || '50').replace(/[^0-9.-]/g, '') || '50';
    const odourVal = String(live_odour || liveOdour || '40').replace(/[^0-9.-]/g, '') || '40';
    const nh3Val = String(live_nh3 || liveNh3 || '0').replace(/[^0-9.-]/g, '') || '0';
    const h2sVal = String(live_h2s || liveH2s || '0').replace(/[^0-9.-]/g, '') || '0';
    const smokeVal = String(live_smoke || liveSmoke || '0').replace(/[^0-9.-]/g, '') || '0';
    const wifiN = wifi_name || wifiName || null;
    const wifiP = wifi_password || wifiPassword || null;
    const tLow = String(temp_limit_low || tempLimitLow || '20');
    const tMed = String(temp_limit_medium || tempLimitMedium || '30');
    const tDang = String(temp_limit_danger || tempLimitDanger || '41');
    const hLow = String(humidity_limit_low || humidityLimitLow || '35');
    const hMed = String(humidity_limit_medium || humidityLimitMedium || '70');
    const hDang = String(humidity_limit_danger || humidityLimitDanger || '76');
    const oLow = String(odour_limit_low || odourLimitLow || '40');
    const oMed = String(odour_limit_medium || odourLimitMedium || '60');
    const oDang = String(odour_limit_danger || odourLimitDanger || '71');
    const nLow = String(nh3_limit_low || nh3LimitLow || '25');
    const nDang = String(nh3_limit_danger || nh3LimitDanger || '50');
    const sLow = String(h2s_limit_low || h2sLimitLow || '10');
    const sDang = String(h2s_limit_danger || h2sLimitDanger || '20');
    const smLow = String(smoke_limit_low || smokeLimitLow || '100');
    const smDang = String(smoke_limit_danger || smokeLimitDanger || '300');
    const wTrig = String(water_level_trigger || waterLevelTrigger || 'Low');
    const healthVal = health_score !== undefined && health_score !== null ? health_score : 100;
    const maintVal = last_maintenance || null;
    const statusVal = status || 'Inactive';
    let typeVal = type || 'Dispenser';

    const client = await db.pool.connect();
    let createdRow = null;
    try {
      await client.query('BEGIN');

      // 1. If scanned with a unique QR token or manual exists, lock & verify one-time scan
      let matchedManual = null;
      if (rawQrToken) {
        const manualRes = await client.query(
          `SELECT mm.*, r.name AS assigned_ro_name
           FROM machine_manuals mm
           LEFT JOIN ro r ON mm.assigned_ro_id = r.id
           WHERE mm.qr_token = $1
           FOR UPDATE OF mm`,
          [rawQrToken]
        );
        if (manualRes.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json(new ApiResponse(404, null, 'Invalid or unrecognized Machine QR code'));
        }
        matchedManual = manualRes.rows[0];
        if (matchedManual.is_used) {
          await client.query('ROLLBACK');
          return res.status(409).json(
            new ApiResponse(409, { code: 'EXISTING_QR', alreadyUsed: true, assignedRoName: matchedManual.assigned_ro_name || null }, 'Existing QR')
          );
        }
        if (matchedManual.machine_type && !type) {
          typeVal = matchedManual.machine_type;
        }
      } else {
        const byIdRes = await client.query(
          `SELECT mm.*, r.name AS assigned_ro_name
           FROM machine_manuals mm
           LEFT JOIN ro r ON mm.assigned_ro_id = r.id
           WHERE LOWER(mm.machine_id) = LOWER($1)
           FOR UPDATE OF mm`,
          [cleanName]
        );
        if (byIdRes.rows.length > 0) {
          matchedManual = byIdRes.rows[0];
          if (matchedManual.is_used && isScanFlow) {
            await client.query('ROLLBACK');
            return res.status(409).json(
              new ApiResponse(409, { code: 'EXISTING_QR', alreadyUsed: true, assignedRoName: matchedManual.assigned_ro_name || null }, 'Existing QR')
            );
          }
        }
      }

      // 2. Prevent duplicate machine names/IDs already assigned to an RO
      const dupCheck = await client.query(
        `SELECT m.id, m.name, m.ro_id, r.name AS ro_name
         FROM machines m
         LEFT JOIN ro r ON m.ro_id = r.id
         WHERE LOWER(m.name) = LOWER($1)
         FOR UPDATE OF m`,
        [cleanName]
      );
      const existingUnassigned = dupCheck.rows.find(row => !row.ro_id);
      if (dupCheck.rows.length > 0 && !existingUnassigned) {
        await client.query('ROLLBACK');
        if (isScanFlow) {
          return res.status(409).json(
            new ApiResponse(409, { code: 'EXISTING_QR', alreadyUsed: true, assignedRoName: dupCheck.rows[0].ro_name || null }, 'Existing QR')
          );
        }
        const assignedLabel = dupCheck.rows[0].ro_name ? ` (assigned to RO "${dupCheck.rows[0].ro_name}")` : '';
        return res.status(400).json(
          new ApiResponse(400, null, `Machine with name "${cleanName}" already exists${assignedLabel}. Duplicate machine names are strictly prohibited.`)
        );
      }

      const result = existingUnassigned
        ? await client.query(
            `UPDATE machines SET
              ro_id = $1, type = $2, status = $3, health_score = $4, last_maintenance = $5,
              created_at = $6, install_date = $7, live_temp = $8, live_water = $9, live_humidity = $10,
              live_odour = $11, live_nh3 = $12, live_h2s = $13, live_smoke = $14,
              wifi_name = $15, wifi_password = $16, temp_limit_low = $17, temp_limit_medium = $18,
              temp_limit_danger = $19, humidity_limit_low = $20, humidity_limit_medium = $21,
              humidity_limit_danger = $22, odour_limit_low = $23, odour_limit_medium = $24,
              odour_limit_danger = $25, nh3_limit_low = $26, nh3_limit_danger = $27,
              h2s_limit_low = $28, h2s_limit_danger = $29, smoke_limit_low = $30,
              smoke_limit_danger = $31, water_level_trigger = $32
             WHERE id = $33 RETURNING *`,
            [
              targetRoId, typeVal, statusVal, healthVal, maintVal, dateVal, installDateStr,
              tempVal, waterVal, humVal, odourVal, nh3Val, h2sVal, smokeVal,
              wifiN, wifiP, tLow, tMed, tDang, hLow, hMed, hDang,
              oLow, oMed, oDang, nLow, nDang, sLow, sDang, smLow, smDang, wTrig,
              existingUnassigned.id
            ]
          )
        : await client.query(
            `INSERT INTO machines (
              name, ro_id, type, status, health_score, last_maintenance, created_at, install_date,
              live_temp, live_water, live_humidity, live_odour, live_nh3, live_h2s, live_smoke,
              wifi_name, wifi_password, temp_limit_low, temp_limit_medium, temp_limit_danger,
              humidity_limit_low, humidity_limit_medium, humidity_limit_danger,
              odour_limit_low, odour_limit_medium, odour_limit_danger,
              nh3_limit_low, nh3_limit_danger, h2s_limit_low, h2s_limit_danger,
              smoke_limit_low, smoke_limit_danger, water_level_trigger
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33) RETURNING *`,
            [
              cleanName, targetRoId, typeVal, statusVal, healthVal, maintVal, dateVal, installDateStr,
              tempVal, waterVal, humVal, odourVal, nh3Val, h2sVal, smokeVal,
              wifiN, wifiP, tLow, tMed, tDang,
              hLow, hMed, hDang,
              oLow, oMed, oDang,
              nLow, nDang, sLow, sDang, smLow, smDang, wTrig
            ]
          );

      createdRow = result.rows[0];

      // 3. Mark manual QR as consumed (one-time scan enforced)
      if (matchedManual && !matchedManual.is_used) {
        await client.query(
          `UPDATE machine_manuals
           SET is_used = TRUE,
               used_by_user_id = $1,
               assigned_ro_id = $2,
               assigned_machine_db_id = $3,
               used_at = NOW()
           WHERE id = $4`,
          [req.user?.id || null, targetRoId, createdRow.id, matchedManual.id]
        );
      }

      await client.query('COMMIT');
    } catch (txError) {
      await client.query('ROLLBACK').catch(() => {});
      throw txError;
    } finally {
      client.release();
    }

    if (wifiN) {
      try {
        const { publishMachineCommand } = require('../services/mqttService');
        publishMachineCommand(cleanName, `SET_WIFI:${wifiN},${wifiP || ''}`);
      } catch (mErr) {
        logger.warn(`[createMachine] Failed to publish MQTT WiFi command: ${mErr.message}`);
      }
    }
    const io = req.app?.get('io');
    await syncSmokeAlertForMachine(createdRow, io);
    if (io) {
      io.emit('machine_assigned', {
        ...createdRow,
        ro_name: targetRo.name,
        omc_id: targetRo.omc_id
      });
    }
    res.status(201).json(new ApiResponse(201, {
      ...createdRow,
      ro_name: targetRo.name,
      omc_id: targetRo.omc_id
    }, 'Machine created successfully'));
  } catch (error) { next(error); }
};

// @desc    Update a machine
// @route   PUT /api/v1/machines/:id
// @access  Private
exports.updateMachine = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { 
      name, 
      ro_id, 
      type, 
      status, 
      health_score, 
      last_maintenance, 
      install_date, 
      created_at,
      live_temp,
      liveTemp,
      live_water,
      liveWater,
      live_humidity,
      liveHumidity,
      live_odour,
      liveOdour,
      live_nh3,
      liveNh3,
      live_h2s,
      liveH2s,
      live_smoke,
      liveSmoke,
      wifiName,
      wifi_name,
      wifiPassword,
      wifi_password,
      tempLimitLow,
      temp_limit_low,
      tempLimitMedium,
      temp_limit_medium,
      tempLimitDanger,
      temp_limit_danger,
      humidityLimitLow,
      humidity_limit_low,
      humidityLimitMedium,
      humidity_limit_medium,
      humidityLimitDanger,
      humidity_limit_danger,
      odourLimitLow,
      odour_limit_low,
      odourLimitMedium,
      odour_limit_medium,
      odourLimitDanger,
      odour_limit_danger,
      nh3LimitLow,
      nh3_limit_low,
      nh3LimitDanger,
      nh3_limit_danger,
      h2sLimitLow,
      h2s_limit_low,
      h2sLimitDanger,
      h2s_limit_danger,
      smokeLimitLow,
      smoke_limit_low,
      smokeLimitDanger,
      smoke_limit_danger,
      waterLevelTrigger,
      water_level_trigger
    } = req.body;

    const isNum = !isNaN(parseInt(id, 10)) && /^\d+$/.test(String(id));
    const targetDbId = isNum ? parseInt(id, 10) : null;
    const targetName = String(name || id || '').trim();

    // 1. Verify machine exists and check tenant permissions
    const existingMachineRes = isNum
      ? await db.query('SELECT m.id, m.name, m.ro_id, r.omc_id FROM machines m LEFT JOIN ro r ON m.ro_id = r.id WHERE m.id = $1 OR m.name = $2', [targetDbId, targetName])
      : await db.query('SELECT m.id, m.name, m.ro_id, r.omc_id FROM machines m LEFT JOIN ro r ON m.ro_id = r.id WHERE m.name = $1', [targetName]);

    if (existingMachineRes.rows.length === 0) {
      return res.status(404).json(new ApiResponse(404, null, 'Machine not found'));
    }
    const existingMachine = existingMachineRes.rows[0];

    if (req.user?.role === 'RO Manager') {
      return res.status(403).json(new ApiResponse(403, null, 'RO Managers have Read-Only access and cannot update machines'));
    }
    if (req.user?.role === 'OMC Admin' && existingMachine.omc_id !== req.user.omcId) {
      return res.status(403).json(new ApiResponse(403, null, 'Not authorized to update machine belonging to another OMC'));
    }

    if (targetName) {
      const dupCheck = await db.query('SELECT id FROM machines WHERE LOWER(name) = LOWER($1) AND id != $2', [targetName, existingMachine.id]);
      if (dupCheck.rows.length > 0) {
        return res.status(400).json(new ApiResponse(400, null, `Machine with name "${targetName}" already exists for another machine. Duplicate machine names are strictly prohibited.`));
      }
    }

    const dateVal = install_date || created_at || null;
    const tempVal = String(live_temp || liveTemp || '28').replace(/[^0-9.-]/g, '') || '28';
    const waterVal = String(live_water || liveWater || 'Normal').trim();
    const humVal = String(live_humidity || liveHumidity || '50').replace(/[^0-9.-]/g, '') || '50';
    const odourVal = String(live_odour || liveOdour || '40').replace(/[^0-9.-]/g, '') || '40';
    const nh3Val = String(live_nh3 || liveNh3 || '0').replace(/[^0-9.-]/g, '') || '0';
    const h2sVal = String(live_h2s || liveH2s || '0').replace(/[^0-9.-]/g, '') || '0';
    const smokeVal = String(live_smoke || liveSmoke || '0').replace(/[^0-9.-]/g, '') || '0';
    const wifiN = wifi_name || wifiName || null;
    const wifiP = wifi_password || wifiPassword || null;
    const tLow = String(temp_limit_low || tempLimitLow || '20');
    const tMed = String(temp_limit_medium || tempLimitMedium || '30');
    const tDang = String(temp_limit_danger || tempLimitDanger || '41');
    const hLow = String(humidity_limit_low || humidityLimitLow || '35');
    const hMed = String(humidity_limit_medium || humidityLimitMedium || '70');
    const hDang = String(humidity_limit_danger || humidityLimitDanger || '76');
    const oLow = String(odour_limit_low || odourLimitLow || '40');
    const oMed = String(odour_limit_medium || odourLimitMedium || '60');
    const oDang = String(odour_limit_danger || odourLimitDanger || '71');
    const nLow = String(nh3_limit_low || nh3LimitLow || '25');
    const nDang = String(nh3_limit_danger || nh3LimitDanger || '50');
    const sLow = String(h2s_limit_low || h2sLimitLow || '10');
    const sDang = String(h2s_limit_danger || h2sLimitDanger || '20');
    const smLow = String(smoke_limit_low || smokeLimitLow || '100');
    const smDang = String(smoke_limit_danger || smokeLimitDanger || '300');
    const wTrig = String(water_level_trigger || waterLevelTrigger || 'Low');
    const healthVal = health_score !== undefined && health_score !== null ? health_score : 100;
    const maintVal = last_maintenance || null;
    const statusVal = status || 'Inactive';
    const typeVal = type || 'Dispenser';

    const fields = [
      'name = $1', 'ro_id = $2', 'type = $3', 'status = $4', 'health_score = $5',
      'last_maintenance = $6', 'live_temp = $7', 'live_water = $8', 'live_humidity = $9',
      'live_odour = $10', 'live_nh3 = $11', 'live_h2s = $12', 'live_smoke = $13', 'wifi_name = $14',
      'wifi_password = $15', 'temp_limit_low = $16', 'temp_limit_medium = $17',
      'temp_limit_danger = $18', 'humidity_limit_low = $19', 'humidity_limit_medium = $20',
      'humidity_limit_danger = $21', 'odour_limit_low = $22', 'odour_limit_medium = $23',
      'odour_limit_danger = $24', 'nh3_limit_low = $25', 'nh3_limit_danger = $26',
      'h2s_limit_low = $27', 'h2s_limit_danger = $28', 'smoke_limit_low = $29',
      'smoke_limit_danger = $30', 'water_level_trigger = $31'
    ];
    let params = [
      targetName, ro_id, typeVal, statusVal, healthVal, maintVal,
      tempVal, waterVal, humVal, odourVal, nh3Val, h2sVal, smokeVal,
      wifiN, wifiP, tLow, tMed, tDang, hLow, hMed, hDang,
      oLow, oMed, oDang, nLow, nDang, sLow, sDang, smLow, smDang, wTrig
    ];

    if (dateVal) {
      const installDateStr = String(install_date || created_at || '').split('T')[0] || null;
      fields.push(`created_at = $${params.length + 1}`);
      params.push(dateVal);
      if (installDateStr) {
        fields.push(`install_date = $${params.length + 1}`);
        params.push(installDateStr);
      }
    }

    let whereClause = '';
    if (targetDbId) {
      whereClause = `WHERE id = $${params.length + 1} OR name = $${params.length + 2}`;
      params.push(targetDbId, targetName);
    } else {
      whereClause = `WHERE name = $${params.length + 1}`;
      params.push(targetName);
    }

    const query = `UPDATE machines SET ${fields.join(', ')} ${whereClause} RETURNING *`;
    const result = await db.query(query, params);
    if (result.rows.length === 0) return res.status(404).json(new ApiResponse(404, null, 'Machine not found'));
    
    if (wifiN) {
      try {
        const { publishMachineCommand } = require('../services/mqttService');
        publishMachineCommand(targetName, `SET_WIFI:${wifiN},${wifiP || ''}`);
      } catch (mErr) {
        logger.warn(`[updateMachine] Failed to publish MQTT WiFi command: ${mErr.message}`);
      }
    }
    try {
      const { invalidateMachineCache } = require('../services/mqttService');
      invalidateMachineCache(existingMachine.name);
      invalidateMachineCache(targetName);
    } catch (_) {}
    await syncSmokeAlertForMachine(result.rows[0], req.app?.get('io'));
    res.status(200).json(new ApiResponse(200, result.rows[0], 'Machine updated successfully'));
  } catch (error) { next(error); }
};

// @desc    Delete a machine
// @route   DELETE /api/v1/machines/:id
// @access  Private (Super Admin, OMC Admin, RO Manager)
exports.deleteMachine = async (req, res, next) => {
  try {
    const { id } = req.params;
    const isNum = !isNaN(parseInt(id, 10)) && /^\d+$/.test(String(id));
    
    // 1. Verify machine exists and fetch tenant relationship
    const machineCheck = isNum
      ? await db.query('SELECT m.id, m.name, m.ro_id, r.omc_id FROM machines m LEFT JOIN ro r ON m.ro_id = r.id WHERE m.id = $1 OR m.name = $2', [parseInt(id, 10), String(id)])
      : await db.query('SELECT m.id, m.name, m.ro_id, r.omc_id FROM machines m LEFT JOIN ro r ON m.ro_id = r.id WHERE m.name = $1', [String(id)]);

    if (machineCheck.rows.length === 0) {
      return res.status(404).json(new ApiResponse(404, null, 'Machine not found'));
    }
    const machine = machineCheck.rows[0];

    // 2. Tenant isolation check
    if (req.user?.role === 'RO Manager') {
      return res.status(403).json(new ApiResponse(403, null, 'RO Managers have Read-Only access and cannot delete machines'));
    }
    if (req.user?.role === 'OMC Admin' && machine.omc_id !== req.user.omcId) {
      return res.status(403).json(new ApiResponse(403, null, 'Not authorized to delete machine belonging to another OMC'));
    }

    // 3. Cascading delete related records
    await db.query('DELETE FROM alerts WHERE machine_id = $1', [machine.id]);
    await db.query('DELETE FROM telemetry_history WHERE machine_name = $1', [machine.name]);
    await db.query('DELETE FROM feedbacks WHERE machine_id = $1 OR machine_name = $2', [machine.id, machine.name]);
    
    // 4. Delete the machine
    await db.query('DELETE FROM machines WHERE id = $1', [machine.id]);
    
    res.status(200).json(new ApiResponse(200, { id: machine.id, name: machine.name }, 'Machine deleted successfully'));
  } catch (error) { next(error); }
};
