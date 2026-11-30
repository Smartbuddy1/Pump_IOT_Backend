const logger = require('../utils/logger');
const db = require('../config/db');
const ApiResponse = require('../utils/apiResponse');
const { ensureManualsTable } = require('./manualController');

const { tenantRooms, publicMachine } = require('../utils/tenantEvents');

const pickDefined = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '');

const extractMachinePayload = (body, existing = null) => {
  const hasWifiName = Object.prototype.hasOwnProperty.call(body, 'wifi_name') || Object.prototype.hasOwnProperty.call(body, 'wifiName');
  const hasMaint = Object.prototype.hasOwnProperty.call(body, 'last_maintenance') || Object.prototype.hasOwnProperty.call(body, 'lastMaintenance');
  return {
    liveTemp: body.live_temp ?? body.liveTemp ?? null,
    liveWater: body.live_water ?? body.liveWater ?? null,
    liveHumidity: body.live_humidity ?? body.liveHumidity ?? null,
    liveOdour: body.live_odour ?? body.liveOdour ?? null,
    liveNh3: body.live_nh3 ?? body.liveNh3 ?? null,
    liveH2s: body.live_h2s ?? body.liveH2s ?? null,
    liveSmoke: body.live_smoke ?? body.liveSmoke ?? null,
    wifiName: hasWifiName ? (body.wifi_name || body.wifiName || null) : (existing?.wifi_name ?? null),
    wifiPassword: body.wifi_password || body.wifiPassword || null,
    tempLimitLow: String(pickDefined(body.temp_limit_low, body.tempLimitLow, existing?.temp_limit_low, '20')),
    tempLimitMedium: String(pickDefined(body.temp_limit_medium, body.tempLimitMedium, existing?.temp_limit_medium, '30')),
    tempLimitDanger: String(pickDefined(body.temp_limit_danger, body.tempLimitDanger, existing?.temp_limit_danger, '41')),
    humidityLimitLow: String(pickDefined(body.humidity_limit_low, body.humidityLimitLow, existing?.humidity_limit_low, '35')),
    humidityLimitMedium: String(pickDefined(body.humidity_limit_medium, body.humidityLimitMedium, existing?.humidity_limit_medium, '70')),
    humidityLimitDanger: String(pickDefined(body.humidity_limit_danger, body.humidityLimitDanger, existing?.humidity_limit_danger, '76')),
    odourLimitLow: String(pickDefined(body.odour_limit_low, body.odourLimitLow, existing?.odour_limit_low, '40')),
    odourLimitMedium: String(pickDefined(body.odour_limit_medium, body.odourLimitMedium, existing?.odour_limit_medium, '60')),
    odourLimitDanger: String(pickDefined(body.odour_limit_danger, body.odourLimitDanger, existing?.odour_limit_danger, '71')),
    nh3LimitLow: String(pickDefined(body.nh3_limit_low, body.nh3LimitLow, existing?.nh3_limit_low, '25')),
    nh3LimitDanger: String(pickDefined(body.nh3_limit_danger, body.nh3LimitDanger, existing?.nh3_limit_danger, '50')),
    h2sLimitLow: String(pickDefined(body.h2s_limit_low, body.h2sLimitLow, existing?.h2s_limit_low, '10')),
    h2sLimitDanger: String(pickDefined(body.h2s_limit_danger, body.h2sLimitDanger, existing?.h2s_limit_danger, '20')),
    smokeLimitLow: String(pickDefined(body.smoke_limit_low, body.smokeLimitLow, existing?.smoke_limit_low, '100')),
    smokeLimitDanger: String(pickDefined(body.smoke_limit_danger, body.smokeLimitDanger, existing?.smoke_limit_danger, '300')),
    waterLevelTrigger: String(pickDefined(body.water_level_trigger, body.waterLevelTrigger, existing?.water_level_trigger, 'Low')),
    healthScore: pickDefined(body.health_score, existing?.health_score, 100),
    lastMaintenance: hasMaint ? (body.last_maintenance || body.lastMaintenance || null) : (existing?.last_maintenance ?? null),
    status: pickDefined(body.status, existing?.status, 'Inactive'),
  };
};

const MACHINE_SELECT_SQL = `
  SELECT m.*, r.status AS ro_status, r.name AS ro_name, o.status AS omc_status, o.name AS omc_name,
    CASE
      WHEN LOWER(COALESCE(r.status, '')) = 'inactive' OR LOWER(COALESCE(o.status, '')) = 'inactive' THEN 'Inactive'
      ELSE COALESCE(m.status, 'Inactive')
    END AS status
  FROM machines m
  LEFT JOIN ro r ON m.ro_id = r.id
  LEFT JOIN omc o ON r.omc_id = o.id
`;

const syncSmokeAlertForMachine = async (machineRow, io, omcId) => {
  if (!machineRow || !machineRow.id) return;
  try {
    const smokeVal = parseFloat(String(machineRow.live_smoke ?? '0').replace(/[^0-9.-]/g, '')) || 0;
    const rawDanger = machineRow.smoke_limit_danger;
    const rawLow = machineRow.smoke_limit_low;
    const dangerLimit = rawDanger !== null && rawDanger !== undefined && String(rawDanger).trim() !== '' && !isNaN(Number(rawDanger))
      ? Number(rawDanger)
      : 300;
    const lowLimit = rawLow !== null && rawLow !== undefined && String(rawLow).trim() !== '' && !isNaN(Number(rawLow))
      ? Number(rawLow)
      : 100;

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
          io.to(tenantRooms(machineRow.ro_id, omcId)).emit('new_alert', { machineId: machineRow.name, alertMessage: msg, severity: 'Danger', timestamp: new Date().toISOString() });
        }
      }
    } else if (smokeVal >= lowLimit) {
      const existing = await db.query(
        `SELECT id FROM alerts WHERE machine_id = $1 AND message LIKE '%Elevated Smoke%' AND status != 'Resolved'`,
        [machineRow.id]
      );
      if (existing.rows.length === 0) {
        const msg = `Elevated Smoke alert (${smokeVal} PPM >= ${lowLimit} PPM limit)`;
        await db.query(
          `INSERT INTO alerts (machine_id, severity, message, status) VALUES ($1, 'Low', $2, 'Open')`,
          [machineRow.id, msg]
        );
        if (io) {
          io.to(tenantRooms(machineRow.ro_id, omcId)).emit('new_alert', { machineId: machineRow.name, alertMessage: msg, severity: 'Low', timestamp: new Date().toISOString() });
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
    if (['RO Manager', 'Operator'].includes(role)) {
      if (!roId) return res.status(200).json(new ApiResponse(200, [], 'Machines retrieved successfully'));
      result = await db.query(`${MACHINE_SELECT_SQL} WHERE m.ro_id = $1 ORDER BY m.created_at DESC`, [roId]);
    } else if (role === 'OMC Admin') {
      if (!omcId) return res.status(200).json(new ApiResponse(200, [], 'Machines retrieved successfully'));
      result = await db.query(`${MACHINE_SELECT_SQL} WHERE r.omc_id = $1 ORDER BY m.created_at DESC`, [omcId]);
    } else if (role === 'Super Admin') {
      result = await db.query(`${MACHINE_SELECT_SQL} ORDER BY m.created_at DESC`);
    } else {
      return res.status(200).json(new ApiResponse(200, [], 'Machines retrieved successfully'));
    }
    // logger.info([getMachines]);
    res.status(200).json(new ApiResponse(200, result.rows.map(publicMachine), 'Machines retrieved successfully'));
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

    let targetRo;
    await ensureManualsTable();
    const rawQrToken = String(qrToken || qr_token || '').trim() || null;
    const isScanFlow = Boolean(rawQrToken || fromQrScan);

    const dateVal = install_date || created_at || new Date();
    const installDateStr = String(install_date || created_at || new Date().toISOString().split('T')[0]).split('T')[0];
    const {
      liveTemp: tempVal, liveWater: waterVal, liveHumidity: humVal, liveOdour: odourVal,
      liveNh3: nh3Val, liveH2s: h2sVal, liveSmoke: smokeVal,
      wifiName: wifiN, wifiPassword: wifiP,
      tempLimitLow: tLow, tempLimitMedium: tMed, tempLimitDanger: tDang,
      humidityLimitLow: hLow, humidityLimitMedium: hMed, humidityLimitDanger: hDang,
      odourLimitLow: oLow, odourLimitMedium: oMed, odourLimitDanger: oDang,
      nh3LimitLow: nLow, nh3LimitDanger: nDang,
      h2sLimitLow: sLow, h2sLimitDanger: sDang,
      smokeLimitLow: smLow, smokeLimitDanger: smDang,
      waterLevelTrigger: wTrig,
      healthScore: healthVal, lastMaintenance: maintVal, status: statusVal
    } = extractMachinePayload(req.body);
    let typeVal = type || 'Dispenser';

    const client = await db.pool.connect();
    let createdRow = null;
    try {
      await client.query('BEGIN');

      const roCheck = await client.query(
        `SELECT r.name, r.status, r.omc_id, o.status AS omc_status
         FROM ro r LEFT JOIN omc o ON r.omc_id = o.id
         WHERE r.id = $1 FOR SHARE OF r`,
        [targetRoId]
      );
      targetRo = roCheck.rows[0];
      if (!targetRo) throw Object.assign(new Error('Selected RO not found'), {statusCode: 400});
      if (req.user.role === 'OMC Admin' && targetRo.omc_id !== req.user.omcId) {
        throw Object.assign(new Error('Invalid destination RO'), {statusCode: 403});
      }
      if (String(targetRo.status || '').toLowerCase() === 'inactive' || String(targetRo.omc_status || '').toLowerCase() === 'inactive') {
        throw Object.assign(new Error('Cannot create a machine for an inactive RO or OMC'), {statusCode: 400});
      }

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
        if (matchedManual.machine_id.toLowerCase() !== cleanName.toLowerCase()) {
          throw Object.assign(new Error('QR code belongs to a different machine'), {statusCode: 400});
        }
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
              wifiN, null, tLow, tMed, tDang, hLow, hMed, hDang,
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
              wifiN, null, tLow, tMed, tDang,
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

    if (wifiN && wifiP) {
      try {
        const { publishMachineCommand } = require('../services/mqttService');
        publishMachineCommand(cleanName, `SET_WIFI:${wifiN},${wifiP || ''}`);
      } catch (mErr) {
        logger.warn(`[createMachine] Failed to publish MQTT WiFi command: ${mErr.message}`);
      }
    }
    const io = req.app?.get('io');
    await syncSmokeAlertForMachine(createdRow, io, targetRo.omc_id);
    if (io) {
      io.to(tenantRooms(targetRoId, targetRo.omc_id)).emit('machine_assigned', {
        ...publicMachine(createdRow),
        ro_name: targetRo.name,
        omc_id: targetRo.omc_id
      });
    }
    res.status(201).json(new ApiResponse(201, {
      ...publicMachine(createdRow),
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

    const isNum = /^\d+$/.test(String(id)) && Number(id) >= 1 && Number(id) <= 2147483647;
    const targetDbId = isNum ? Number(id) : null;
    const lookupName = String(id || '').trim();

    // 1. Verify machine exists and check tenant permissions
    const existingMachineRes = isNum
      ? await db.query('SELECT m.*, r.omc_id FROM machines m LEFT JOIN ro r ON m.ro_id = r.id WHERE m.id = $1', [targetDbId])
      : await db.query('SELECT m.*, r.omc_id FROM machines m LEFT JOIN ro r ON m.ro_id = r.id WHERE LOWER(m.name) = LOWER($1)', [lookupName]);

    if (existingMachineRes.rows.length === 0) {
      return res.status(404).json(new ApiResponse(404, null, 'Machine not found'));
    }
    const existingMachine = existingMachineRes.rows[0];
    const targetName = String(pickDefined(name, existingMachine.name)).trim();
    const effectiveRoId = pickDefined(ro_id, req.body.roId, existingMachine.ro_id);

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

    let destinationOmcId;
    let destinationRoName;
    const dateVal = install_date || created_at || null;
    const {
      liveTemp: tempVal, liveWater: waterVal, liveHumidity: humVal, liveOdour: odourVal,
      liveNh3: nh3Val, liveH2s: h2sVal, liveSmoke: smokeVal,
      wifiName: wifiN, wifiPassword: wifiP,
      tempLimitLow: tLow, tempLimitMedium: tMed, tempLimitDanger: tDang,
      humidityLimitLow: hLow, humidityLimitMedium: hMed, humidityLimitDanger: hDang,
      odourLimitLow: oLow, odourLimitMedium: oMed, odourLimitDanger: oDang,
      nh3LimitLow: nLow, nh3LimitDanger: nDang,
      h2sLimitLow: sLow, h2sLimitDanger: sDang,
      smokeLimitLow: smLow, smokeLimitDanger: smDang,
      waterLevelTrigger: wTrig,
      healthScore: healthVal, lastMaintenance: maintVal, status: statusVal
    } = extractMachinePayload(req.body, existingMachine);
    const typeVal = String(pickDefined(type, existingMachine.type, 'Dispenser')).trim() || 'Dispenser';

    const fields = [
      'name = $1', 'ro_id = $2', 'type = $3', 'status = $4', 'health_score = $5',
      'last_maintenance = $6', 'live_temp = COALESCE($7, live_temp)', 'live_water = COALESCE($8, live_water)', 'live_humidity = COALESCE($9, live_humidity)',
      'live_odour = COALESCE($10, live_odour)', 'live_nh3 = COALESCE($11, live_nh3)', 'live_h2s = COALESCE($12, live_h2s)', 'live_smoke = COALESCE($13, live_smoke)', 'wifi_name = $14',
      'wifi_password = COALESCE($15,wifi_password)', 'temp_limit_low = $16', 'temp_limit_medium = $17',
      'temp_limit_danger = $18', 'humidity_limit_low = $19', 'humidity_limit_medium = $20',
      'humidity_limit_danger = $21', 'odour_limit_low = $22', 'odour_limit_medium = $23',
      'odour_limit_danger = $24', 'nh3_limit_low = $25', 'nh3_limit_danger = $26',
      'h2s_limit_low = $27', 'h2s_limit_danger = $28', 'smoke_limit_low = $29',
      'smoke_limit_danger = $30', 'water_level_trigger = $31'
    ];
    let params = [
      targetName, effectiveRoId, typeVal, statusVal, healthVal, maintVal,
      tempVal, waterVal, humVal, odourVal, nh3Val, h2sVal, smokeVal,
      wifiN, null, tLow, tMed, tDang, hLow, hMed, hDang,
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

    params.push(existingMachine.id);
    const whereClause = 'WHERE id = $' + params.length;

    const query = `UPDATE machines SET ${fields.join(', ')} ${whereClause} RETURNING *`;
    const result = await db.transaction(async client => {
      const destination = await client.query(
        `SELECT r.omc_id, r.name, r.status, o.status AS omc_status
         FROM ro r LEFT JOIN omc o ON r.omc_id = o.id
         WHERE r.id = $1 FOR SHARE OF r`,
        [effectiveRoId]
      );
      if (!destination.rowCount) {
        throw Object.assign(new Error('Selected destination RO not found'), {statusCode: 400});
      }
      if (req.user.role === 'OMC Admin' && destination.rows[0].omc_id !== req.user.omcId) {
        throw Object.assign(new Error('Invalid destination RO'), {statusCode: 403});
      }
      if (String(destination.rows[0].status || '').toLowerCase() === 'inactive' || String(destination.rows[0].omc_status || '').toLowerCase() === 'inactive') {
        throw Object.assign(new Error('Cannot assign a machine to an inactive RO or OMC'), {statusCode: 400});
      }
      destinationOmcId = destination.rows[0].omc_id;
      destinationRoName = destination.rows[0].name;
      const locked = await client.query(
        `SELECT m.name, r.omc_id FROM machines m LEFT JOIN ro r ON r.id = m.ro_id
         WHERE m.id = $1 FOR UPDATE OF m`, [existingMachine.id]);
      if (!locked.rowCount || (req.user.role === 'OMC Admin' && locked.rows[0].omc_id !== req.user.omcId)) {
        throw Object.assign(new Error('Machine no longer available'), {statusCode: 404});
      }
      const updated = await client.query(query, params);
      if (locked.rows[0].name !== targetName) {
        await client.query('UPDATE telemetry_history SET machine_name=$2 WHERE LOWER(machine_name)=LOWER($1)', [locked.rows[0].name, targetName]);
        await client.query('UPDATE footfall_history SET machine_name=$2 WHERE machine_id=$1 OR LOWER(machine_name)=LOWER($3)', [existingMachine.id, targetName, locked.rows[0].name]);
        await client.query('UPDATE feedbacks SET machine_name=$2 WHERE machine_id=$1 OR LOWER(machine_name)=LOWER($3)', [existingMachine.id, targetName, locked.rows[0].name]);
        const targetManualConflict = await client.query(
          'SELECT id FROM machine_manuals WHERE LOWER(machine_id) = LOWER($1) AND assigned_machine_db_id IS DISTINCT FROM $2',
          [targetName, existingMachine.id]
        );
        if (targetManualConflict.rowCount === 0) {
          await client.query('UPDATE machine_manuals SET machine_id=$2 WHERE assigned_machine_db_id=$1 OR LOWER(machine_id)=LOWER($3)', [existingMachine.id, targetName, locked.rows[0].name]);
        }
      }
      return updated;
    });
    if (result.rows.length === 0) return res.status(404).json(new ApiResponse(404, null, 'Machine not found'));

    if (wifiN && wifiP) {
      try {
        const { publishMachineCommand } = require('../services/mqttService');
        publishMachineCommand(targetName, `SET_WIFI:${wifiN},${wifiP || ''}`);
      } catch (mErr) {
        logger.warn(`[updateMachine] Failed to publish MQTT WiFi command: ${mErr.message}`);
      }
    }

    const io = req.app?.get('io');
    await syncSmokeAlertForMachine(result.rows[0], io, destinationOmcId);
    if (io) {
      const targetRoomsList = tenantRooms(result.rows[0].ro_id, destinationOmcId);
      const oldRoomsList = tenantRooms(existingMachine.ro_id, existingMachine.omc_id);
      const allRooms = Array.from(new Set([...targetRoomsList, ...oldRoomsList]));
      io.to(allRooms).emit('machine_status_update', {
        machineId: result.rows[0].name,
        oldMachineId: existingMachine.name,
        status: result.rows[0].status,
        roId: result.rows[0].ro_id,
        roName: destinationRoName,
        omcId: destinationOmcId,
      });
    }
    res.status(200).json(new ApiResponse(200, publicMachine(result.rows[0]), 'Machine updated successfully'));
  } catch (error) { next(error); }
};

// @desc    Delete a machine
// @route   DELETE /api/v1/machines/:id
// @access  Private (Super Admin, OMC Admin, RO Manager)
exports.deleteMachine = async (req, res, next) => {
  try {
    const { id } = req.params;
    const isNum = /^\d+$/.test(String(id)) && Number(id) >= 1 && Number(id) <= 2147483647;
    
    // 1. Verify machine exists and fetch tenant relationship
    const machineCheck = isNum
      ? await db.query('SELECT m.id, m.name, m.ro_id, r.omc_id FROM machines m LEFT JOIN ro r ON m.ro_id = r.id WHERE m.id = $1', [Number(id)])
      : await db.query('SELECT m.id, m.name, m.ro_id, r.omc_id FROM machines m LEFT JOIN ro r ON m.ro_id = r.id WHERE LOWER(m.name) = LOWER($1)', [String(id).trim()]);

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

    // 3. Cascading delete related records & reset consumed QR manual
    await db.transaction(async client => {
      const locked = await client.query('SELECT m.name,r.omc_id FROM machines m LEFT JOIN ro r ON r.id=m.ro_id WHERE m.id=$1 FOR UPDATE OF m',[machine.id]);
      if (!locked.rowCount || (req.user.role === 'OMC Admin' && locked.rows[0].omc_id !== req.user.omcId)) {
        throw Object.assign(new Error('Machine no longer available'), {statusCode:404});
      }
      machine.name = locked.rows[0].name;
      await client.query('DELETE FROM alerts WHERE machine_id = $1', [machine.id]);
      await client.query('DELETE FROM footfall_history WHERE machine_id = $1 OR LOWER(machine_name) = LOWER($2)', [machine.id, machine.name]);
      await client.query('DELETE FROM telemetry_history WHERE LOWER(machine_name) = LOWER($1)', [machine.name]);
      await client.query('DELETE FROM feedbacks WHERE machine_id = $1 OR LOWER(machine_name) = LOWER($2)', [machine.id, machine.name]);
      await client.query(
        `UPDATE machine_manuals
         SET is_used = FALSE,
             used_by_user_id = NULL,
             assigned_ro_id = NULL,
             assigned_machine_db_id = NULL,
             used_at = NULL
         WHERE assigned_machine_db_id = $1 OR LOWER(machine_id) = LOWER($2)`,
        [machine.id, machine.name]
      );

      // 4. Delete the machine
      await client.query('DELETE FROM machines WHERE id = $1', [machine.id]);
    });

    req.app?.get('io')?.to(tenantRooms(machine.ro_id, machine.omc_id)).emit('machine_deleted', {
      id: machine.id,
      machineId: machine.name,
      roId: machine.ro_id,
      omcId: machine.omc_id,
    });
    res.status(200).json(new ApiResponse(200, { id: machine.id, name: machine.name }, 'Machine deleted successfully'));
  } catch (error) { next(error); }
};
