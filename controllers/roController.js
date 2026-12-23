const db = require('../config/db');
const ApiResponse = require('../utils/apiResponse');
const bcrypt = require('bcrypt');
const logger = require('../utils/logger');

// @desc    Get all ROs
// @route   GET /api/v1/ro
// @access  Private
exports.getROs = async (req, res, next) => {
  try {
    const role = req.user?.role;
    const omcId = req.user?.omcId;
    const roId = req.user?.roId;
    const selectOutlets = 'SELECT id,name,omc_id,location,status,contact,created_at,report_logo FROM ro';
    let result;
    if (['RO Manager', 'Operator'].includes(role)) {
      if (!roId) return res.status(200).json(new ApiResponse(200, [], 'ROs retrieved successfully'));
      // RO Manager / Operator only sees their own RO
      result = await db.query(`${selectOutlets} WHERE id = $1`, [roId]);
    } else if (role === 'OMC Admin') {
      if (!omcId) return res.status(200).json(new ApiResponse(200, [], 'ROs retrieved successfully'));
      // OMC Admin sees all ROs under their OMC
      result = await db.query(`${selectOutlets} WHERE omc_id = $1 ORDER BY LOWER(name) ASC`, [omcId]);
    } else if (role === 'Super Admin') {
      // Super Admin sees all
      result = await db.query(`${selectOutlets} ORDER BY LOWER(name) ASC`);
    } else {
      return res.status(200).json(new ApiResponse(200, [], 'ROs retrieved successfully'));
    }
    // logger.info([getROs]);
    res.status(200).json(new ApiResponse(200, result.rows, 'ROs retrieved successfully'));
  } catch (error) { next(error); }
};

// @desc    Create an RO
// @route   POST /api/v1/ro
// @access  Private (Super Admin, OMC Admin)
exports.createRO = async (req, res, next) => {
  try {
    const { name, omc_id, location, status, contact, contact_password } = req.body;
    if (!omc_id) {
      return res.status(400).json(new ApiResponse(400, null, 'OMC selection is required'));
    }

    // Role-based tenant check: OMC Admin can only create RO for their assigned OMC
    if (req.user?.role === 'OMC Admin' && parseInt(omc_id, 10) !== parseInt(req.user.omcId, 10)) {
      return res.status(403).json(new ApiResponse(403, null, 'Not authorized to create RO for another OMC'));
    }
    if (!name || !String(name).trim()) {
      return res.status(400).json(new ApiResponse(400, null, 'RO Name is required'));
    }
    if (!location || !String(location).trim()) {
      return res.status(400).json(new ApiResponse(400, null, 'Location is required'));
    }
    if (!contact_password || String(contact_password).trim().length < 8) {
      return res.status(400).json(new ApiResponse(400, null, 'Password must be at least 8 characters long'));
    }

    const cleanContact = String(contact || '').replace(/\D/g, '').trim();
    if (!cleanContact || cleanContact.length !== 10) {
      return res.status(400).json(new ApiResponse(400, null, 'Phone number must be exactly 10 digits'));
    }

    const omcCheck = await db.query('SELECT id, status FROM omc WHERE id = $1', [omc_id]);
    if (omcCheck.rows.length === 0) {
      return res.status(404).json(new ApiResponse(404, null, 'Selected OMC not found'));
    }
    if (String(omcCheck.rows[0].status || '').toLowerCase() === 'inactive') {
      return res.status(400).json(new ApiResponse(400, null, 'Cannot create an RO under an inactive OMC'));
    }

    // Check if phone number already exists in ro, omc, or users
    const existingRo = await db.query("SELECT id, name FROM ro WHERE REGEXP_REPLACE(contact, '\\D', '', 'g') = $1", [cleanContact]);
    if (existingRo.rows.length > 0) {
      return res.status(400).json(new ApiResponse(400, null, `Phone number ${cleanContact} is already registered with RO "${existingRo.rows[0].name}". Duplicate phone number is strictly prohibited.`));
    }
    const existingOmc = await db.query("SELECT id, name FROM omc WHERE REGEXP_REPLACE(contact, '\\D', '', 'g') = $1", [cleanContact]);
    if (existingOmc.rows.length > 0) {
      return res.status(400).json(new ApiResponse(400, null, `Phone number ${cleanContact} is already registered with OMC "${existingOmc.rows[0].name}". Duplicate phone number is strictly prohibited.`));
    }
    const existingUser = await db.query("SELECT id FROM users WHERE username = $1 OR REGEXP_REPLACE(username, '\\D', '', 'g') = $1", [cleanContact]);
    if (existingUser.rows.length > 0) {
      return res.status(400).json(new ApiResponse(400, null, `Phone number ${cleanContact} is already registered to an existing account. Duplicate phone number is strictly prohibited.`));
    }
    
    const rawPassword = contact_password;
    const username = cleanContact;

    // Hash password for BOTH ro table AND users table (security fix)
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(rawPassword, salt);

    // Use a transaction so RO + user creation are atomic
    const client = await db.pool.connect();
    let newRo;
    try {
      await client.query('BEGIN');

      // 1. Create RO (store hashed password)
      const roResult = await client.query(
        'INSERT INTO ro (name, omc_id, location, status, contact, contact_password) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id,name,omc_id,location,status,contact,created_at',
        [name, omc_id, location, status || 'Active', cleanContact, hashedPassword]
      );
      newRo = roResult.rows[0];

      // 2. Create RO Manager user (hashed password)
      await client.query(
        'INSERT INTO users (username, password, role, omc_id, ro_id) VALUES ($1, $2, $3, $4, $5)',
        [username, hashedPassword, 'RO Manager', omc_id, newRo.id]
      );

      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    // 3. Return RO and plain credentials (shown once only)
    res.status(201).json(new ApiResponse(201, {
      ...newRo,
      credentials: { username, password: rawPassword }
    }, 'RO created successfully'));
  } catch (error) {
    if (error.code === '23505') {
      return res.status(400).json(new ApiResponse(400, null, 'This phone number is already registered in the system. Duplicate numbers are strictly prohibited.'));
    }
    next(error);
  }
};

// @desc    Update an RO
// @route   PUT /api/v1/ro/:id
// @access  Private (Super Admin, OMC Admin, RO Manager)
exports.updateRO = async (req, res, next) => {
  try {
    if (req.user?.trainingPrefix != null) {
      return res.status(403).json(new ApiResponse(403, null, 'Training outlet settings are managed by an administrator.'));
    }
    const { id } = req.params;
    const { name, omc_id, location, status, contact, contact_password } = req.body;

    // Tenant authorization check
    const currentRoRes = await db.query('SELECT * FROM ro WHERE id = $1', [id]);
    if (currentRoRes.rows.length === 0) {
      return res.status(404).json(new ApiResponse(404, null, 'RO not found'));
    }
    const currentRo = currentRoRes.rows[0];
    if (req.user?.role === 'OMC Admin' && currentRo.omc_id !== req.user.omcId) {
      return res.status(403).json(new ApiResponse(403, null, 'Not authorized to update an RO belonging to another OMC'));
    }
    if (['RO Manager', 'Operator'].includes(req.user?.role) && Number(id) !== Number(req.user.roId)) {
      return res.status(403).json(new ApiResponse(403, null, 'Not authorized to update another RO'));
    }
    if (req.user?.role === 'RO Manager' && status !== undefined && String(status).toLowerCase() !== String(currentRo.status || '').toLowerCase()) {
      return res.status(403).json(new ApiResponse(403, null, 'RO Managers cannot change outlet status'));
    }

    const effectiveOmcId = omc_id !== undefined && omc_id !== null && omc_id !== '' ? Number(omc_id) : currentRo.omc_id;
    if (req.user.role !== 'Super Admin' && effectiveOmcId !== currentRo.omc_id) {
      return res.status(403).json(new ApiResponse(403, null, 'Cannot transfer this RO to another OMC'));
    }
    const omcCheck = await db.query('SELECT id, status FROM omc WHERE id = $1', [effectiveOmcId]);
    if (omcCheck.rows.length === 0) {
      return res.status(400).json(new ApiResponse(400, null, 'Selected destination OMC not found'));
    }
    if (String(omcCheck.rows[0].status || '').toLowerCase() === 'inactive' && String(status || currentRo.status || '').toLowerCase() !== 'inactive') {
      return res.status(400).json(new ApiResponse(400, null, 'Cannot assign an Active RO to an inactive OMC'));
    }

    const cleanContact = String(contact || '').replace(/\D/g, '').trim();
    if (!cleanContact || cleanContact.length !== 10) {
      return res.status(400).json(new ApiResponse(400, null, 'Phone number must be exactly 10 digits'));
    }

    // Check duplicate phone number when updating
    const existingRo = await db.query("SELECT id, name FROM ro WHERE REGEXP_REPLACE(contact, '\\D', '', 'g') = $1 AND id != $2", [cleanContact, id]);
    if (existingRo.rows.length > 0) {
      return res.status(400).json(new ApiResponse(400, null, `Phone number ${cleanContact} is already registered with RO "${existingRo.rows[0].name}". Duplicate phone number is strictly prohibited.`));
    }
    const existingOmc = await db.query("SELECT id, name FROM omc WHERE REGEXP_REPLACE(contact, '\\D', '', 'g') = $1", [cleanContact]);
    if (existingOmc.rows.length > 0) {
      return res.status(400).json(new ApiResponse(400, null, `Phone number ${cleanContact} is already registered with OMC "${existingOmc.rows[0].name}". Duplicate phone number is strictly prohibited.`));
    }
    const existingUser = await db.query("SELECT id FROM users WHERE (username = $1 OR REGEXP_REPLACE(username, '\\D', '', 'g') = $1) AND (ro_id IS NULL OR ro_id != $2)", [cleanContact, id]);
    if (existingUser.rows.length > 0) {
      return res.status(400).json(new ApiResponse(400, null, `Phone number ${cleanContact} is already registered to another account. Duplicate phone number is strictly prohibited.`));
    }

    // Only hash if a new plain-text password is provided (same pattern as omcController)
    const isNewRawPassword = contact_password &&
      typeof contact_password === 'string' &&
      contact_password.trim() !== '' &&
      !contact_password.startsWith('$2a$') &&
      !contact_password.startsWith('$2b$');

    if (isNewRawPassword && contact_password.trim().length < 8) {
      return res.status(400).json(new ApiResponse(400, null, 'Password must be at least 8 characters long'));
    }

    const cleanName = name !== undefined ? String(name).trim() : null;
    const cleanLocation = location !== undefined ? String(location).trim() : null;
    let updateFields = 'name = COALESCE($1, name), omc_id = $2, location = COALESCE($3, location), status = COALESCE($4, status), contact = $5';
    let updateParams = [cleanName, effectiveOmcId, cleanLocation, status, cleanContact];

    if (isNewRawPassword) {
      const saltForUpdate = await bcrypt.genSalt(10);
      const hashedPwdForRo = await bcrypt.hash(contact_password.trim(), saltForUpdate);
      updateFields += ', contact_password = $6';
      updateParams.push(hashedPwdForRo);
    }
    updateParams.push(id);

    const result = await db.transaction(async client => {
      const locked = await client.query('SELECT contact,omc_id FROM ro WHERE id=$1 FOR UPDATE',[id]);
      if (!locked.rowCount || (req.user.role === 'OMC Admin' && locked.rows[0].omc_id !== req.user.omcId)) {
        throw Object.assign(new Error('RO no longer available'), {statusCode:404});
      }
      const previousContact = locked.rows[0].contact;
      const result = await client.query(
        `UPDATE ro SET ${updateFields} WHERE id = $${updateParams.length} RETURNING id,name,omc_id,location,status,contact,created_at`,
        updateParams
      );
      if (!result.rowCount) throw Object.assign(new Error('RO not found'), { statusCode: 404 });

      // Update the RO Manager user — only update password if new raw password given
      if (isNewRawPassword) {
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(contact_password.trim(), salt);
        if (previousContact) {
          await client.query(
            'UPDATE users SET refresh_token=NULL, password = $1, username = $2 WHERE ro_id = $3 AND role = $4 AND username=$5',
            [hashedPassword, cleanContact, id, 'RO Manager', previousContact]
          );
        } else {
          await client.query(
            'UPDATE users SET refresh_token=NULL, password = $1, username = $2 WHERE ro_id = $3 AND role = $4',
            [hashedPassword, cleanContact, id, 'RO Manager']
          );
        }
      } else if (previousContact) {
        await client.query(
          'UPDATE users SET username = $1 WHERE ro_id = $2 AND role = $3 AND username=$4',
          [cleanContact, id, 'RO Manager', previousContact]
        );
      } else {
        await client.query(
          'UPDATE users SET username = $1 WHERE ro_id = $2 AND role = $3',
          [cleanContact, id, 'RO Manager']
        );
      }

      await client.query('UPDATE users SET omc_id=$1 WHERE ro_id=$2', [effectiveOmcId, id]);

      // If RO status is set to Inactive, update all its machines to Inactive
      if (status && String(status).toLowerCase() === 'inactive') {
        await client.query('UPDATE users SET refresh_token=NULL WHERE ro_id=$1',[id]);
        await client.query('UPDATE machines SET status = $1 WHERE ro_id = $2', ['Inactive', id]);
      }
      return result;
    });

    req.app.get('io')?.in('ro_' + id).disconnectSockets(true);
    res.status(200).json(new ApiResponse(200, result.rows[0], 'RO updated successfully'));
  } catch (error) {
    if (error.code === '23505') {
      return res.status(400).json(new ApiResponse(400, null, 'This phone number is already registered in the system. Duplicate numbers are strictly prohibited.'));
    }
    next(error);
  }
};

// @desc    Delete an RO
// @route   DELETE /api/v1/ro/:id
// @access  Private (Super Admin, OMC Admin)
exports.deleteRO = async (req, res, next) => {
  try {
    const { id } = req.params;
    
    // First verify RO exists
    const roCheck = await db.query('SELECT * FROM ro WHERE id = $1', [id]);
    if (roCheck.rows.length === 0) return res.status(404).json(new ApiResponse(404, null, 'RO not found'));
    const ro = roCheck.rows[0];

    // If caller is OMC Admin, ensure RO belongs to caller's OMC
    if (req.user?.role === 'OMC Admin' && ro.omc_id !== req.user.omcId) {
      return res.status(403).json(new ApiResponse(403, null, 'Not authorized to delete RO belonging to another OMC'));
    }

    // Cascading delete
    // 1. Delete telemetry history for machines under this RO
    await db.transaction(async client => {
      const locked = await client.query('SELECT omc_id FROM ro WHERE id=$1 FOR UPDATE',[id]);
      if (!locked.rowCount || (req.user.role === 'OMC Admin' && locked.rows[0].omc_id !== req.user.omcId)) {
        throw Object.assign(new Error('RO no longer available'), {statusCode:404});
      }
      await client.query('DELETE FROM telemetry_history WHERE LOWER(machine_name) IN (SELECT LOWER(name) FROM machines WHERE ro_id = $1)', [id]);
      await client.query('DELETE FROM footfall_history WHERE machine_id IN (SELECT id FROM machines WHERE ro_id = $1) OR LOWER(machine_name) IN (SELECT LOWER(name) FROM machines WHERE ro_id = $1)', [id]);

      // 2. Delete alerts linked to machines under this RO
      await client.query('DELETE FROM alerts WHERE machine_id IN (SELECT id FROM machines WHERE ro_id = $1)', [id]);

      // 2.5 Clean up feedbacks and reset consumed QR manuals linked to deleted machines under this RO
      await client.query(
        'DELETE FROM feedbacks WHERE ro_id = $1 OR machine_id IN (SELECT id FROM machines WHERE ro_id = $1)',
        [id]
      );
      await client.query(
        `UPDATE machine_manuals
         SET is_used = FALSE,
             used_by_user_id = NULL,
             assigned_ro_id = NULL,
             assigned_machine_db_id = NULL,
             used_at = NULL
         WHERE assigned_ro_id = $1
            OR assigned_machine_db_id IN (SELECT id FROM machines WHERE ro_id = $1)`,
        [id]
      );

      // 3. Delete machines under this RO
      await client.query('DELETE FROM machines WHERE ro_id = $1', [id]);

      await client.query('DELETE FROM users WHERE ro_id = $1', [id]);

      // 5. Delete RO record
      await client.query('DELETE FROM ro WHERE id = $1', [id]);
    });

    req.app.get('io')?.in('ro_' + id).disconnectSockets(true);
    res.status(200).json(new ApiResponse(200, null, 'RO and all associated machines and user accounts deleted successfully'));
  } catch (error) { next(error); }
};

exports.setReportLogo = async (req, res, next) => {
  try {
    const logo = req.body.logo;
    if (logo !== null && (typeof logo !== 'string' || logo.length > 90000 ||
        !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(logo))) {
      return res.status(400).json(new ApiResponse(400, null, 'Select a smaller JPEG logo'));
    }
    const omc = req.user.role === 'OMC Admin';
    if (omc && !req.user.omcId) return res.sendStatus(403);
    const result = await db.query(
      'UPDATE ro SET report_logo = $1 WHERE id = $2' + (omc ? ' AND omc_id = $3' : '') + ' RETURNING id',
      omc ? [logo, req.params.id, req.user.omcId] : [logo, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json(new ApiResponse(404, null, 'Outlet unavailable'));
    res.json(new ApiResponse(200, result.rows[0], 'Outlet report logo updated'));
  } catch (error) { next(error); }
};
