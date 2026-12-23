const db = require('../config/db');
const ApiResponse = require('../utils/apiResponse');

// @desc    Get machine details for public feedback screen
// @route   GET /api/v1/feedback/machine/:machineId
// @access  Public
exports.getPublicMachineDetails = async (req, res, next) => {
  try {
    const { machineId } = req.params;
    const cleanId = String(machineId || '').trim();

    const query = `
      SELECT 
        m.id, 
        m.name, 
        m.type, 
        m.status, 
        m.ro_id, 
        r.name as ro_name, 
        r.location as ro_location, 
        r.status as ro_status,
        o.id as omc_id, 
        o.name as omc_name,
        o.status as omc_status
      FROM machines m
      LEFT JOIN ro r ON m.ro_id = r.id
      LEFT JOIN omc o ON r.omc_id = o.id
      WHERE r.training_prefix IS NULL AND (LOWER(m.name) = LOWER($1) OR CAST(m.id AS TEXT) = $1)
      LIMIT 1
    `;
    const result = await db.query(query, [cleanId]);

    if (result.rows.length === 0) {
      return res.status(404).json(new ApiResponse(404,null,"Machine not found"));
    }

    const machine = result.rows[0];
    if (
      !machine.ro_id ||
      !machine.omc_id ||
      String(machine.ro_status || '').toLowerCase() === 'inactive' ||
      String(machine.omc_status || '').toLowerCase() === 'inactive'
    ) {
      return res.status(404).json(new ApiResponse(404, null, 'Machine is not assigned to an active outlet'));
    }

    res.status(200).json(new ApiResponse(200, machine, 'Machine details retrieved'));
  } catch (error) {
    next(error);
  }
};

// @desc    Submit public feedback
// @route   POST /api/v1/feedback/public
// @access  Public
exports.submitFeedback = async (req, res, next) => {
  try {
    const { 
      machineId, 
      machineName, 
      rating, 
      reasons, 
      comment, 
      userPhone, 
      userName 
    } = req.body;

    const numRating = parseInt(rating, 10);
    if (!numRating || numRating < 1 || numRating > 5) {
      return res.status(400).json(new ApiResponse(400, null, 'Valid rating between 1 and 5 stars is required'));
    }

    let cleanPhone = null;
    if (userPhone && String(userPhone).trim()) {
      const p = String(userPhone).replace(/\D/g, '');
      if (p.length === 10 && /^[6-9]\d{9}$/.test(p)) {
        cleanPhone = p;
      } else {
        return res.status(400).json(new ApiResponse(400, null, 'Please provide a valid 10-digit Indian mobile number'));
      }
    }

    const cleanMachineName = String(machineId || machineName || '').trim();
    let canonicalName = cleanMachineName;
    let resolvedMachineId = null;
    let resolvedRoId = null;
    let resolvedOmcId = null;
    let resolvedRoName = null;
    let resolvedRoLocation = null;
    let resolvedOmcName = null;

    let roInactive = false;
    let omcInactive = false;

    if (typeof comment === 'object' && comment !== null) {
      return res.status(400).json(new ApiResponse(400, null, 'Invalid comment format'));
    }
    if (typeof userName === 'object' && userName !== null) {
      return res.status(400).json(new ApiResponse(400, null, 'Invalid name format'));
    }
    if (userName !== undefined && userName !== null && String(userName).trim().length > 100) {
      return res.status(400).json(new ApiResponse(400, null, 'Name must not exceed 100 characters'));
    }
    if (comment !== undefined && comment !== null && String(comment).length > 2000) {
      return res.status(400).json(new ApiResponse(400, null, 'Comment must not exceed 2000 characters'));
    }

    if (cleanMachineName) {
      const mRes = await db.query(`
        SELECT m.id, m.name, m.ro_id, r.omc_id, r.name AS ro_name, r.location AS ro_location, r.status AS ro_status, o.name AS omc_name, o.status AS omc_status
        FROM machines m
        LEFT JOIN ro r ON m.ro_id = r.id
        LEFT JOIN omc o ON r.omc_id = o.id
        WHERE r.training_prefix IS NULL AND (LOWER(m.name) = LOWER($1) OR CAST(m.id AS TEXT) = $1)
        LIMIT 1
      `, [cleanMachineName]);

      if (mRes.rows.length > 0) {
        canonicalName = mRes.rows[0].name;
        resolvedMachineId = mRes.rows[0].id;
        resolvedRoId = mRes.rows[0].ro_id;
        resolvedOmcId = mRes.rows[0].omc_id;
        resolvedRoName = mRes.rows[0].ro_name;
        resolvedRoLocation = mRes.rows[0].ro_location;
        resolvedOmcName = mRes.rows[0].omc_name;
        roInactive = String(mRes.rows[0].ro_status || '').toLowerCase() === 'inactive';
        omcInactive = String(mRes.rows[0].omc_status || '').toLowerCase() === 'inactive';
      }
    }

    if (!resolvedMachineId || !resolvedRoId || !resolvedOmcId || roInactive || omcInactive) {
      return res.status(404).json(new ApiResponse(404, null, 'Machine is not assigned to an active outlet'));
    }
    const reasonsString = Array.isArray(reasons)
      ? reasons.map(r => String(r ?? '').trim()).filter(Boolean).join(', ')
      : (reasons !== undefined && reasons !== null ? String(reasons).trim() : '');
    if (reasonsString.length > 500) {
      return res.status(400).json(new ApiResponse(400, null, 'Selected reasons exceed allowed length'));
    }
    const safeUserName = userName !== undefined && userName !== null && String(userName).trim()
      ? String(userName).trim()
      : null;
    const safeComment = comment !== undefined && comment !== null ? String(comment) : '';

    const insertQuery = `
      INSERT INTO feedbacks (
        machine_id, 
        machine_name, 
        ro_id, 
        omc_id, 
        rating, 
        reasons, 
        comment, 
        user_phone, 
        user_name
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) 
      RETURNING *
    `;

    const result = await db.query(insertQuery, [
      resolvedMachineId,
      canonicalName,
      resolvedRoId,
      resolvedOmcId,
      numRating,
      reasonsString,
      safeComment,
      cleanPhone || null,
      safeUserName
    ]);

    const createdFeedback = result.rows[0];

    // Broadcast live feedback event via Socket.IO strictly to authorized tenant rooms
    const io = req.app.get('io');
    if (io) {
      const feedbackPayload = {
        ...createdFeedback,
        machineName: canonicalName,
        display_machine_name: canonicalName,
        ro_name: resolvedRoName,
        ro_location: resolvedRoLocation,
        omc_name: resolvedOmcName
      };
      if (resolvedOmcId) io.to(`omc_${resolvedOmcId}`).emit('new_feedback', feedbackPayload);
      if (resolvedRoId) io.to(`ro_${resolvedRoId}`).emit('new_feedback', feedbackPayload);
      io.to('super_admin').emit('new_feedback', feedbackPayload);
    }

    res.status(201).json(new ApiResponse(201, createdFeedback, 'Feedback submitted successfully! Thank you.'));
  } catch (error) {
    next(error);
  }
};

// @desc    Get all feedbacks (with role-based access)
// @route   GET /api/v1/feedback
// @access  Private (Super Admin, OMC Admin, RO Manager)
exports.getFeedbacks = async (req, res, next) => {
  try {
    const role = req.user?.role;
    const omcId = req.user?.omcId;
    const roId = req.user?.roId;

    let query = `
      SELECT 
        f.*, 
        COALESCE(m.name, f.machine_name) as display_machine_name,
        r.name as ro_name, 
        r.location as ro_location,
        o.name as omc_name
      FROM feedbacks f
      LEFT JOIN machines m ON f.machine_id = m.id
      LEFT JOIN ro r ON COALESCE(f.ro_id, m.ro_id) = r.id
      LEFT JOIN omc o ON COALESCE(f.omc_id, r.omc_id) = o.id
    `;
    const params = [];
    const conditions = [];

    if (['RO Manager', 'Operator'].includes(role)) {
      if (!roId) return res.status(200).json(new ApiResponse(200, [], 'Feedbacks retrieved successfully'));
      params.push(roId);
      conditions.push(`COALESCE(f.ro_id, m.ro_id) = $${params.length}`);
    } else if (role === 'OMC Admin') {
      if (!omcId) return res.status(200).json(new ApiResponse(200, [], 'Feedbacks retrieved successfully'));
      params.push(omcId);
      conditions.push(`COALESCE(f.omc_id, r.omc_id) = $${params.length}`);
    } else if (role === 'Super Admin') {
      conditions.push('r.training_prefix IS NULL');
    } else {
      return res.status(200).json(new ApiResponse(200, [], 'Feedbacks retrieved successfully'));
    }

    const machineId = String(req.query.machineId || '').trim();
    if (machineId && machineId.toLowerCase() !== 'all') {
      params.push(machineId);
      const ref = '$' + params.length;
      conditions.push(`(LOWER(COALESCE(m.name, f.machine_name)) = LOWER(${ref}::text) OR f.machine_id::text = ${ref})`);
    }

    const term = String(req.query.search || '').trim();
    if (term.length > 200) return res.status(400).json(new ApiResponse(400, null, 'Search is too long'));
    if (term) {
      params.push(term);
      conditions.push(`strpos(lower(concat_ws(' ', COALESCE(m.name,f.machine_name), f.comment, f.reasons, to_char(f.created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD'))), lower($${params.length}::text)) > 0`);
    }
    if (req.query.rating === 'Complaints') conditions.push('f.rating IN (1,2)');
    else if(req.query.rating) {
      if (!/^[1-5]$/.test(req.query.rating)) return res.status(400).json(new ApiResponse(400,null,'Invalid rating'));
      params.push(Number(req.query.rating)); conditions.push('f.rating = $' + params.length);
    }
    if (req.query.beforeId !== undefined && req.query.beforeId !== '') {
      const rawBefore = String(req.query.beforeId).trim();
      const parsedBefore = Number(rawBefore);
      if (!/^\d+$/.test(rawBefore) || !Number.isSafeInteger(parsedBefore) || parsedBefore < 1 || parsedBefore > 2147483647) {
        return res.status(400).json(new ApiResponse(400, null, 'Invalid beforeId query parameter'));
      }
      params.push(parsedBefore);
      conditions.push(`f.id < $${params.length}`);
    }
    if (conditions.length > 0) {
      query += ` WHERE ${conditions.join(' AND ')}`;
    }
    params.push(Math.min(1000, Math.max(1, Number.parseInt(req.query.limit, 10) || 200)));
    query += ' ORDER BY f.id DESC LIMIT $' + params.length;

    const result = await db.query(query, params);
    res.status(200).json(new ApiResponse(200, result.rows, 'Feedbacks retrieved successfully'));
  } catch (error) {
    next(error);
  }
};
