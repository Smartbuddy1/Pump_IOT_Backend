const ApiResponse = require('../utils/apiResponse');
const logger = require('../utils/logger');
const pool = require('../config/db');

const MAX_PG_INT = 2147483647;
const isNumericId = (val) => {
  if (val === undefined || val === null) return false;
  const s = String(val).trim();
  if (!/^\d+$/.test(s)) return false;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_PG_INT;
};

function buildRoMatch(expr, val, params) {
  if (isNumericId(val)) {
    params.push(Number(val));
    return `${expr} = $${params.length}`;
  }
  if (/^\d+$/.test(String(val || '').trim())) {
    throw Object.assign(new Error('Invalid roId query parameter'), { statusCode: 400 });
  }
  params.push(String(val));
  return `${expr} IN (SELECT id FROM ro WHERE LOWER(name) = LOWER($${params.length}))`;
}

function buildOmcMatch(expr, val, params) {
  if (isNumericId(val)) {
    params.push(Number(val));
    return `${expr} = $${params.length}`;
  }
  if (/^\d+$/.test(String(val || '').trim())) {
    throw Object.assign(new Error('Invalid omcId query parameter'), { statusCode: 400 });
  }
  params.push(String(val));
  return `${expr} IN (SELECT id FROM omc WHERE LOWER(name) = LOWER($${params.length}))`;
}

function addJoinedTenantScope(req, params, roExpr = 'm.ro_id', omcExpr = 'r.omc_id') {
  const role = req.user?.role;
  const qOmcId = req.query?.omcId;
  const qRoId = req.query?.roId;

  if (['RO Manager', 'Operator'].includes(role)) {
    if (!req.user?.roId) return ' AND 1=0';
    return ' AND ' + buildRoMatch(roExpr, req.user.roId, params);
  }
  if (role === 'OMC Admin') {
    if (!req.user?.omcId) return ' AND 1=0';
    let sql = ' AND ' + buildOmcMatch(omcExpr, req.user.omcId, params);
    if (qRoId && qRoId !== 'All') {
      sql += ' AND ' + buildRoMatch(roExpr, qRoId, params);
    }
    return sql;
  }
  if (role === 'Super Admin') {
    let sql = '';
    if (qOmcId && qOmcId !== 'All') {
      sql += ' AND ' + buildOmcMatch(omcExpr, qOmcId, params);
    }
    if (qRoId && qRoId !== 'All') {
      sql += ' AND ' + buildRoMatch(roExpr, qRoId, params);
    }
    return sql;
  }
  return ' AND 1=0';
}

// Historical days (< today IST) always remain visible even if a machine is Inactive today;
// today's (= today IST) telemetry/usage is hidden whenever the machine, parent RO, or parent OMC is Inactive.
const ACTIVE_OR_PAST_DAY = (alias) =>
  `(DATE(${alias}.created_at + INTERVAL '5 hours 30 minutes') < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE OR (LOWER(COALESCE(m.status, 'Inactive')) NOT IN ('inactive', 'offline') AND LOWER(COALESCE(r.status, 'Active')) != 'inactive' AND LOWER(COALESCE(o.status, 'Active')) != 'inactive'))`;

function parseDateParam(val, fieldName) {
  if (val === undefined || val === null || val === '') return null;
  const str = String(val).trim();
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw Object.assign(new Error(`Invalid ${fieldName} format. Expected YYYY-MM-DD`), { statusCode: 400 });
  }
  const [, y, m, d] = match.map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw Object.assign(new Error(`Invalid calendar date for ${fieldName}`), { statusCode: 400 });
  }
  return str;
}

function parseDaysParam(val) {
  const s = String(val ?? '').trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < 1 || n > 3650) {
    throw Object.assign(new Error('Invalid days query parameter (must be between 1 and 3650)'), { statusCode: 400 });
  }
  return n;
}

function pageStream(req, alias, params) {
  let sql = '';
  if (req.query.beforeId !== undefined && req.query.beforeId !== '') {
    const rawBefore = String(req.query.beforeId).trim();
    const numBefore = Number(rawBefore);
    if (!/^\d+$/.test(rawBefore) || !Number.isSafeInteger(numBefore) || numBefore < 1 || numBefore > MAX_PG_INT) {
      throw Object.assign(new Error('Invalid beforeId query parameter'), { statusCode: 400 });
    }
    params.push(numBefore);
    sql += ' AND ' + alias + '.id < $' + params.length;
  }
  const size = Math.min(2000, Math.max(1, Number.parseInt(req.query.limit, 10) || 500));
  params.push(size);
  return sql + ' ORDER BY ' + alias + '.id DESC LIMIT $' + params.length;
}

exports.getTelemetryHistory = async (req, res, next) => {
  try {
    const { machineId, startDate, endDate } = req.query;
    const validStart = parseDateParam(startDate, 'startDate');
    const validEnd = parseDateParam(endDate, 'endDate');
    if (validStart && validEnd && validStart > validEnd) {
      return res.status(400).json(new ApiResponse(400, null, 'startDate cannot be after endDate'));
    }
    const istTodayYmd = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const effectiveEndMs = validEnd ? Date.parse(`${validEnd}T00:00:00Z`) : Date.parse(`${istTodayYmd}T00:00:00Z`);
    const effectiveStartMs = validStart
      ? Date.parse(`${validStart}T00:00:00Z`)
      : effectiveEndMs - 6 * 86400000;
    const spanDays = Math.floor((effectiveEndMs - effectiveStartMs) / 86400000);
    if (spanDays < 0 || spanDays > 400) {
      return res.status(400).json(new ApiResponse(400, null, 'Date range cannot exceed 400 days'));
    }

    const params = [];
    const tenantScope = addJoinedTenantScope(req, params);
    let thWhere = '1=1' + tenantScope;
    let fhWhere = '1=1' + tenantScope;

    if (machineId && machineId !== 'All') {
      params.push(machineId);
      const pIdx = params.length;
      thWhere += ` AND (LOWER(th.machine_name) = LOWER($${pIdx}))`;
      fhWhere += ` AND (LOWER(fh.machine_name) = LOWER($${pIdx}))`;
    }

    let startParamIdx = null;
    let endParamIdx = null;

    if (validStart) {
      params.push(validStart);
      startParamIdx = params.length;
    }

    if (validEnd) {
      params.push(validEnd);
      endParamIdx = params.length;
    }

    const startExpr = startParamIdx ? `$${startParamIdx}::DATE` : `(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE - INTERVAL '6 days'`;
    const endExpr = endParamIdx ? `$${endParamIdx}::DATE` : `(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE`;

    thWhere += ` AND DATE(th.created_at + INTERVAL '5 hours 30 minutes') >= ${startExpr} AND DATE(th.created_at + INTERVAL '5 hours 30 minutes') <= ${endExpr}`;
    fhWhere += ` AND DATE(fh.created_at + INTERVAL '5 hours 30 minutes') >= ${startExpr} AND DATE(fh.created_at + INTERVAL '5 hours 30 minutes') <= ${endExpr}`;

    const query = `
      WITH date_range AS (
        SELECT generate_series(
          ${startExpr},
          ${endExpr},
          '1 day'::interval
        )::DATE as day
      ),
      d_th AS (
        SELECT 
          DATE(th.created_at + INTERVAL '5 hours 30 minutes') as day,
          ROUND(AVG(th.temperature), 1) as avg_temp,
          ROUND(AVG(th.humidity), 1) as avg_humidity,
          ROUND(AVG(th.odour), 1) as avg_odour,
          ROUND(AVG(th.nh3), 1) as avg_nh3,
          ROUND(AVG(th.h2s), 1) as avg_h2s,
          ROUND(AVG(th.smoke), 1) as avg_smoke,
          ROUND(AVG(th.water), 1) as avg_water,
          COUNT(CASE WHEN th.water <= 20 THEN 1 END) as total_water_alerts
        FROM telemetry_history th
        LEFT JOIN machines m ON (
          LOWER(m.name) = LOWER(th.machine_name)
        )
        LEFT JOIN ro r ON m.ro_id = r.id
        LEFT JOIN omc o ON r.omc_id = o.id
        WHERE ${thWhere}
          AND ${ACTIVE_OR_PAST_DAY('th')}
        GROUP BY DATE(th.created_at + INTERVAL '5 hours 30 minutes')
      ),
      d_fh AS (
        SELECT 
          DATE(fh.created_at + INTERVAL '5 hours 30 minutes') as day,
          COUNT(*) as visits
        FROM footfall_history fh
        LEFT JOIN machines m ON (
          LOWER(m.name) = LOWER(fh.machine_name)
        )
        LEFT JOIN ro r ON m.ro_id = r.id
        LEFT JOIN omc o ON r.omc_id = o.id
        WHERE ${fhWhere}
          AND ${ACTIVE_OR_PAST_DAY('fh')}
        GROUP BY DATE(fh.created_at + INTERVAL '5 hours 30 minutes')
      )
      SELECT 
        TO_CHAR(dr.day, 'DD Mon') as date,
        TO_CHAR(dr.day, 'YYYY-MM-DD') as date_ymd,
        d_th.avg_temp,
        d_th.avg_humidity,
        d_th.avg_odour,
        d_th.avg_nh3,
        d_th.avg_h2s,
        d_th.avg_smoke,
        d_th.avg_water,
        COALESCE(d_th.total_water_alerts, 0) as total_water_alerts,
        COALESCE(d_fh.visits, 0) as total_visits
      FROM date_range dr
      LEFT JOIN d_th ON dr.day = d_th.day
      LEFT JOIN d_fh ON dr.day = d_fh.day
      ORDER BY dr.day ASC

    `;

    const result = await pool.query(query, params);
    res.status(200).json({ success: true, data: result.rows });
  } catch (error) {
    next(error);
  }
};

exports.getDashboardStats = async (req, res, next) => {
  try {
    const machineParams = [];
    const machineFilter = addJoinedTenantScope(req, machineParams);

    const fbParams = [];
    const fbFilter = addJoinedTenantScope(req, fbParams, 'COALESCE(f.ro_id, m.ro_id)', 'COALESCE(f.omc_id, r.omc_id)');

    // 1. Fetch today's footfall strictly from active machines in footfall_history (PERSON_IN events only)
    const ffTodayRes = await pool.query(`
      SELECT COUNT(*) as today_users 
      FROM footfall_history th
      LEFT JOIN machines m ON (
        LOWER(m.name) = LOWER(th.machine_name)
      )
      LEFT JOIN ro r ON m.ro_id = r.id
      LEFT JOIN omc o ON r.omc_id = o.id
      WHERE (th.created_at + INTERVAL '5 hours 30 minutes') >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE 
        AND (th.created_at + INTERVAL '5 hours 30 minutes') < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE + INTERVAL '1 day' 
        AND LOWER(COALESCE(m.status, 'Inactive')) NOT IN ('inactive', 'offline')
        AND LOWER(COALESCE(r.status, 'Active')) != 'inactive'
        AND LOWER(COALESCE(o.status, 'Active')) != 'inactive'
        ${machineFilter}
    `, machineParams);
    const todayUsers = parseInt(ffTodayRes.rows[0]?.today_users || 0, 10);

    // 2. Fetch today's feedback count with exact role/tenant scoping (no 200-row cap)
    const fbTodayRes = await pool.query(`
      SELECT COUNT(*)::int as today_feedbacks
      FROM feedbacks f
      LEFT JOIN machines m ON f.machine_id = m.id
      LEFT JOIN ro r ON COALESCE(f.ro_id, m.ro_id) = r.id
      WHERE (f.created_at + INTERVAL '5 hours 30 minutes') >= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE
        AND (f.created_at + INTERVAL '5 hours 30 minutes') < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE + INTERVAL '1 day'
        ${fbFilter}
    `, fbParams);
    const todayFeedbacks = parseInt(fbTodayRes.rows[0]?.today_feedbacks || 0, 10);

    // 3. Fetch daily footfall (last 7 days), hiding today's footfall for currently Inactive machines
    const ffHistRes = await pool.query(`
      SELECT 
        TO_CHAR(d.day, 'Mon DD') as day,
        TO_CHAR(d.day, 'Mon DD (Dy)') as full_day,
        COALESCE(COUNT(CASE WHEN ${ACTIVE_OR_PAST_DAY('th')} AND (TRUE ${machineFilter}) THEN th.id END), 0) as users
      FROM generate_series((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE - INTERVAL '6 days', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::DATE, '1 day'::interval) d(day)
      LEFT JOIN footfall_history th ON (th.created_at + INTERVAL '5 hours 30 minutes') >= d.day 
        AND (th.created_at + INTERVAL '5 hours 30 minutes') < d.day + INTERVAL '1 day' 
      LEFT JOIN machines m ON (
        LOWER(m.name) = LOWER(th.machine_name)
      )
      LEFT JOIN ro r ON m.ro_id = r.id
      LEFT JOIN omc o ON r.omc_id = o.id
      GROUP BY d.day
      ORDER BY d.day ASC
    `, machineParams);
    const historyRows = ffHistRes.rows || [];

    // Ensure today's count is reflected on the last bar if all bars were 0
    if (historyRows.length > 0 && todayUsers > 0 && historyRows.every(r => parseInt(r.users, 10) === 0)) {
      historyRows[historyRows.length - 1].users = todayUsers;
    }

    res.status(200).json({
      success: true,
      data: {
        todayUsers,
        todayFeedbacks,
        dailyFootfall: historyRows.map(r => ({
          day: r.day,
          fullDay: r.full_day,
          users: parseInt(r.users, 10)
        }))
      }
    });
  } catch (error) {
    next(error);
  }
};


// @desc    Get raw PCB telemetry readings for demo/monitoring table
// @route   GET /api/v1/analytics/readings
// @access  Private
exports.getLiveReadings = async (req, res, next) => {
  try {
    const { machineId, days } = req.query;

    let query = `
      SELECT 
        th.id,
        th.machine_name as "machineId",
        th.temperature as "temp",
        th.humidity as "humidity",
        th.odour as "vocGas",
        th.nh3 as "nh3",
        th.h2s as "h2s",
        th.smoke as "smoke",
        th.water as "water",
        TO_CHAR(th.created_at + INTERVAL '5 hours 30 minutes', 'YYYY-MM-DD"T"HH24:MI:SS.MS+05:30') as "timestamp"
      FROM telemetry_history th
      LEFT JOIN machines m ON (
        LOWER(m.name) = LOWER(th.machine_name)
      )
      LEFT JOIN ro r ON m.ro_id = r.id
      LEFT JOIN omc o ON r.omc_id = o.id
      WHERE 1=1
        AND ${ACTIVE_OR_PAST_DAY('th')}
    `;
    const params = [];

    // Optional days filter (if 'all' or omitted, returns all telemetry)
    if (days && days !== 'all' && days !== 'unlimited') {
      params.push(parseDaysParam(days));
      query += ` AND th.created_at >= NOW() - (INTERVAL '1 day' * $${params.length})`;
    }

    query += addJoinedTenantScope(req, params);

    if (machineId && machineId !== 'All') {
      params.push(machineId);
      query += ` AND (LOWER(th.machine_name) = LOWER($${params.length}))`;
    }

    query += pageStream(req, 'th', params);

    const result = await pool.query(query, params);
    res.status(200).json({ success: true, count: result.rows.length, data: result.rows });
  } catch (error) {
    next(error);
  }
};

// @desc    Get aggregated day-wise sensor statistics for all machines
// @route   GET /api/v1/analytics/sensor-reports
// @access  Private
exports.getDailySensorReports = async (req, res, next) => {
  try {
    const { machineId, startDate, endDate } = req.query;
    const validStart = parseDateParam(startDate, 'startDate');
    const validEnd = parseDateParam(endDate, 'endDate');
    if (validStart && validEnd && validStart > validEnd) {
      return res.status(400).json(new ApiResponse(400, null, 'startDate cannot be after endDate'));
    }

    let query = `
      SELECT 
        DATE(th.created_at + INTERVAL '5 hours 30 minutes') as raw_date,
        TO_CHAR(DATE(th.created_at + INTERVAL '5 hours 30 minutes'), 'YYYY-MM-DD') as date_ymd,
        TO_CHAR(DATE(th.created_at + INTERVAL '5 hours 30 minutes'), 'DD Mon YYYY') as date,
        th.machine_name as "machineId",
        m.id as "machineDbId",
        COALESCE(r.name, 'RO Location') as "roName",
        COALESCE(o.name, 'Unassigned') as "omcName",
        
        COUNT(th.temperature) AS "tempSamples", COUNT(th.humidity) AS "humiditySamples", COUNT(th.odour) AS "vocSamples",
        -- Temp (Min, Avg, Max)
        ROUND(MIN(th.temperature), 1) as "tempMin",
        ROUND(AVG(th.temperature), 1) as "tempAvg",
        ROUND(MAX(th.temperature), 1) as "tempMax",

        -- Humidity (Min, Avg, Max)
        ROUND(MIN(th.humidity), 1) as "humidityMin",
        ROUND(AVG(th.humidity), 1) as "humidityAvg",
        ROUND(MAX(th.humidity), 1) as "humidityMax",

        -- VOC Gas (Min, Avg, Max)
        ROUND(MIN(th.odour), 1) as "vocMin",
        ROUND(AVG(th.odour), 1) as "vocAvg",
        ROUND(MAX(th.odour), 1) as "vocMax",

        -- NH3 (Min, Avg, Max)
        ROUND(MIN(th.nh3), 1) as "nh3Min",
        ROUND(AVG(th.nh3), 1) as "nh3Avg",
        ROUND(MAX(th.nh3), 1) as "nh3Max",

        -- H2S (Min, Avg, Max)
        ROUND(MIN(th.h2s), 1) as "h2sMin",
        ROUND(AVG(th.h2s), 1) as "h2sAvg",
        ROUND(MAX(th.h2s), 1) as "h2sMax",

        -- Smoke (Min, Avg, Max)
        ROUND(MIN(th.smoke), 1) as "smokeMin",
        ROUND(AVG(th.smoke), 1) as "smokeAvg",
        ROUND(MAX(th.smoke), 1) as "smokeMax",

        -- Water
        ROUND(AVG(th.water), 1) as "waterAvg",
        COUNT(CASE WHEN th.water <= 20 THEN 1 END) as "waterAlerts",

        -- Total daily transactions / packets / cycles
        COUNT(*) as "transactions"
      FROM telemetry_history th
      LEFT JOIN machines m ON (
        LOWER(m.name) = LOWER(th.machine_name)
      )
      LEFT JOIN ro r ON m.ro_id = r.id
      LEFT JOIN omc o ON r.omc_id = o.id
      WHERE 1=1
        AND ${ACTIVE_OR_PAST_DAY('th')}
    `;
    const params = [];

    // Role-based tenant isolation (fail-closed)
    query += addJoinedTenantScope(req, params);

    if (machineId && machineId !== 'All') {
      params.push(machineId);
      query += ` AND (LOWER(th.machine_name) = LOWER($${params.length}))`;
    }

    if (validStart) {
      params.push(validStart);
      query += ` AND DATE(th.created_at + INTERVAL '5 hours 30 minutes') >= $${params.length}::DATE`;
    }

    if (validEnd) {
      params.push(validEnd);
      query += ` AND DATE(th.created_at + INTERVAL '5 hours 30 minutes') <= $${params.length}::DATE`;
    }

    query += `
      GROUP BY DATE(th.created_at + INTERVAL '5 hours 30 minutes'), th.machine_name, m.id, r.name, o.name
      ORDER BY DATE(th.created_at + INTERVAL '5 hours 30 minutes') DESC, th.machine_name ASC
      LIMIT 10000
    `;

    const result = await pool.query(query, params);
    res.status(200).json({ success: true, count: result.rows.length, data: result.rows });
  } catch (error) {
    next(error);
  }
};

exports.getFootfallReports = async (req, res, next) => {
  try {
    const { machineId, startDate, endDate } = req.query;
    const validStart = parseDateParam(startDate, 'startDate');
    const validEnd = parseDateParam(endDate, 'endDate');
    if (validStart && validEnd && validStart > validEnd) {
      return res.status(400).json(new ApiResponse(400, null, 'startDate cannot be after endDate'));
    }

    let query = `
      SELECT 
        COALESCE(m.name, fh.machine_name) as "machineId",
        m.id as "machine_db_id",
        m.ro_id as "ro_id",
        COALESCE(r.name, 'RO Location') as "roName",
        o.id as "omc_id",
        COALESCE(o.name, 'OMC') as "omcName",
        TO_CHAR(DATE(fh.created_at + INTERVAL '5 hours 30 minutes'), 'YYYY-MM-DD') as "date",
        TO_CHAR(DATE(fh.created_at + INTERVAL '5 hours 30 minutes'), 'DD Mon YYYY') as "dateFormatted",
        COUNT(fh.id)::int as "visits"
      FROM footfall_history fh
      LEFT JOIN machines m ON (
        LOWER(m.name) = LOWER(fh.machine_name)
      )
      LEFT JOIN ro r ON m.ro_id = r.id
      LEFT JOIN omc o ON r.omc_id = o.id
      WHERE 1=1
        AND ${ACTIVE_OR_PAST_DAY('fh')}
    `;
    const params = [];

    // Role-based tenant isolation (fail-closed)
    query += addJoinedTenantScope(req, params);

    if (machineId && machineId !== 'All') {
      params.push(machineId);
      query += ` AND (LOWER(fh.machine_name) = LOWER($${params.length}))`;
    }

    if (validStart) {
      params.push(validStart);
      query += ` AND DATE(fh.created_at + INTERVAL '5 hours 30 minutes') >= $${params.length}::DATE`;
    }

    if (validEnd) {
      params.push(validEnd);
      query += ` AND DATE(fh.created_at + INTERVAL '5 hours 30 minutes') <= $${params.length}::DATE`;
    }

    query += `
      GROUP BY COALESCE(m.name, fh.machine_name), m.id, m.ro_id, r.name, o.id, o.name, DATE(fh.created_at + INTERVAL '5 hours 30 minutes')
      ORDER BY DATE(fh.created_at + INTERVAL '5 hours 30 minutes') DESC, "machineId" ASC
      LIMIT 10000
    `;

    const result = await pool.query(query, params);
    res.status(200).json({ success: true, count: result.rows.length, data: result.rows });
  } catch (error) {
    next(error);
  }
};

// @desc    Get raw footfall readings/events for timeline & hourly charts
// @route   GET /api/v1/analytics/footfall-readings
// @access  Private
exports.getFootfallReadings = async (req, res, next) => {
  try {
    const { machineId, days } = req.query;

    let query = `
      SELECT 
        fh.id,
        fh.machine_name as "machineId",
        TO_CHAR(fh.created_at + INTERVAL '5 hours 30 minutes', 'YYYY-MM-DD"T"HH24:MI:SS.MS+05:30') as "timestamp"
      FROM footfall_history fh
      LEFT JOIN machines m ON (
        LOWER(m.name) = LOWER(fh.machine_name)
      )
      LEFT JOIN ro r ON m.ro_id = r.id
      LEFT JOIN omc o ON r.omc_id = o.id
      WHERE 1=1
        AND ${ACTIVE_OR_PAST_DAY('fh')}
    `;
    const params = [];

    if (days && days !== 'all' && days !== 'unlimited') {
      params.push(parseDaysParam(days));
      query += ` AND fh.created_at >= NOW() - (INTERVAL '1 day' * $${params.length})`;
    }

    query += addJoinedTenantScope(req, params);

    if (machineId && machineId !== 'All') {
      params.push(machineId);
      query += ` AND (LOWER(fh.machine_name) = LOWER($${params.length}))`;
    }

    query += pageStream(req, 'fh', params);

    const result = await pool.query(query, params);
    res.status(200).json({ success: true, count: result.rows.length, data: result.rows });
  } catch (error) {
    next(error);
  }
};
