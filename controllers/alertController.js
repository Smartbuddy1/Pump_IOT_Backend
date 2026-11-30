const db = require('../config/db');
const ApiResponse = require('../utils/apiResponse');

// @desc    Get all alerts
// @route   GET /api/v1/alerts
// @access  Private
exports.getAlerts = async (req, res, next) => {
  try {
    const role = req.user?.role;
    const omcId = req.user?.omcId;
    const roId = req.user?.roId;
    let result;
    if (['RO Manager', 'Operator'].includes(role)) {
      if (!roId) return res.status(200).json(new ApiResponse(200, [], 'Alerts retrieved successfully'));
      result = await db.query(
        `SELECT 
          a.*,
          m.name AS machine_name,
          m.name AS "machineName",
          r.name AS ro_name,
          r.name AS "roName"
        FROM alerts a 
        JOIN machines m ON a.machine_id = m.id 
        LEFT JOIN ro r ON m.ro_id = r.id 
        WHERE m.ro_id = $1 
          AND a.message NOT LIKE 'Customer Cleanliness Complaint%'
          AND a.message NOT LIKE 'Customer Complaint%'
        ORDER BY a.timestamp DESC`,
        [roId]
      );
    } else if (role === 'OMC Admin') {
      if (!omcId) return res.status(200).json(new ApiResponse(200, [], 'Alerts retrieved successfully'));
      result = await db.query(
        `SELECT 
          a.*,
          m.name AS machine_name,
          m.name AS "machineName",
          r.name AS ro_name,
          r.name AS "roName"
        FROM alerts a 
        JOIN machines m ON a.machine_id = m.id 
        JOIN ro r ON m.ro_id = r.id 
        WHERE r.omc_id = $1 
          AND a.message NOT LIKE 'Customer Cleanliness Complaint%'
          AND a.message NOT LIKE 'Customer Complaint%'
        ORDER BY a.timestamp DESC`,
        [omcId]
      );
    } else if (role === 'Super Admin') {
      result = await db.query(
        `SELECT 
          a.*,
          m.name AS machine_name,
          m.name AS "machineName",
          r.name AS ro_name,
          r.name AS "roName"
        FROM alerts a 
        LEFT JOIN machines m ON a.machine_id = m.id 
        LEFT JOIN ro r ON m.ro_id = r.id 
        WHERE a.message NOT LIKE 'Customer Cleanliness Complaint%'
          AND a.message NOT LIKE 'Customer Complaint%'
        ORDER BY a.timestamp DESC`
      );
    } else {
      return res.status(200).json(new ApiResponse(200, [], 'Alerts retrieved successfully'));
    }
    res.status(200).json(new ApiResponse(200, result.rows, 'Alerts retrieved successfully'));
  } catch (error) { next(error); }
};

// @desc    Create an alert
// @route   POST /api/v1/alerts
// @access  Private (Internal/IoT Service typically)
exports.createAlert = async (req, res, next) => {
  try {
    const { machine_id, severity, message } = req.body;
    const result = await db.query(
      `INSERT INTO alerts (machine_id,severity,message)
       SELECT m.id,$2,$3 FROM machines m JOIN ro r ON r.id=m.ro_id
       WHERE m.id=$1 AND ($4='Super Admin' OR ($4='OMC Admin' AND r.omc_id=$5)
         OR ($4 IN ('RO Manager','Operator') AND m.ro_id=$6)) RETURNING *`,
      [machine_id, severity, message, req.user.role, req.user.omcId, req.user.roId]
    );
    if (!result.rowCount) return res.status(404).json(new ApiResponse(404,null,'Machine not found'));
    res.status(201).json(new ApiResponse(201, result.rows[0], 'Alert created successfully'));
  } catch (error) { next(error); }
};

// @desc    Update an alert (e.g. resolve)
// @route   PUT /api/v1/alerts/:id
// @access  Private
exports.updateAlert = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!['Open','In Progress','Resolved'].includes(status)) return res.status(400).json(new ApiResponse(400,null,'Invalid alert status'));
    const role = req.user?.role;
    const omcId = req.user?.omcId;
    const roId = req.user?.roId;

    const MAX_PG_INT = 2147483647;
    const isNumericId = /^\d+$/.test(String(id));
    if (!isNumericId) {
      // Gracefully handle client-side live telemetry alert tags
      return res.status(200).json(new ApiResponse(200, { id, status: status || 'Resolved' }, 'Alert updated successfully'));
    }

    const numericId = Number(id);
    if (!Number.isSafeInteger(numericId) || numericId < 1 || numericId > MAX_PG_INT) {
      return res.status(400).json(new ApiResponse(400, null, 'Invalid alert ID'));
    }

    // Fetch alert with machine's tenant info to verify authorization
    const alertCheck = await db.query(
      `SELECT a.id, a.machine_id, m.ro_id, r.omc_id
       FROM alerts a
       LEFT JOIN machines m ON a.machine_id = m.id
       LEFT JOIN ro r ON m.ro_id = r.id
       WHERE a.id = $1`,
      [numericId]
    );
    if (alertCheck.rows.length === 0) {
      return res.status(404).json(new ApiResponse(404, null, 'Alert not found'));
    }
    const alert = alertCheck.rows[0];

    // Tenant isolation check
    if (['RO Manager', 'Operator'].includes(role)) {
      if (!roId || alert.ro_id !== roId) {
        return res.status(403).json(new ApiResponse(403, null, 'Not authorized to update alerts from another RO'));
      }
    } else if (role === 'OMC Admin') {
      if (!omcId || alert.omc_id !== omcId) {
        return res.status(403).json(new ApiResponse(403, null, 'Not authorized to update alerts from another OMC'));
      }
    } else if (role !== 'Super Admin') {
      return res.status(403).json(new ApiResponse(403, null, 'Not authorized to update alerts'));
    }

    const result = await db.query(
      'UPDATE alerts SET status = $1 WHERE id = $2 RETURNING *',
      [status, numericId]
    );
    if (result.rows.length === 0) return res.status(404).json(new ApiResponse(404, null, 'Alert not found'));
    res.status(200).json(new ApiResponse(200, result.rows[0], 'Alert updated successfully'));
  } catch (error) { next(error); }
};

// @desc    Delete an alert
// @route   DELETE /api/v1/alerts/:id
// @access  Private (Super Admin)
exports.deleteAlert = async (req, res, next) => {
  try {
    const { id } = req.params;
    const MAX_PG_INT = 2147483647;
    if (!/^\d+$/.test(String(id))) {
      return res.status(400).json(new ApiResponse(400, null, 'Invalid alert ID'));
    }
    const numericId = Number(id);
    if (!Number.isSafeInteger(numericId) || numericId < 1 || numericId > MAX_PG_INT) {
      return res.status(400).json(new ApiResponse(400, null, 'Invalid alert ID'));
    }
    const result = await db.query('DELETE FROM alerts WHERE id = $1 RETURNING id', [numericId]);
    if (result.rows.length === 0) return res.status(404).json(new ApiResponse(404, null, 'Alert not found'));
    res.status(200).json(new ApiResponse(200, null, 'Alert deleted successfully'));
  } catch (error) { next(error); }
};
