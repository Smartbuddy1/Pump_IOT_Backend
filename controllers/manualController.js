const crypto = require('crypto');
const db = require('../config/db');
const ApiResponse = require('../utils/apiResponse');
const logger = require('../utils/logger');
const { acceptsTrainingSerial } = require('../utils/trainingOutlet');

let tableEnsured = false;

/**
 * Ensures the `machine_manuals` table and unique index exist idempotently.
 */
exports.ensureManualsTable = async () => {
  if (tableEnsured) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS machine_manuals (
      id SERIAL PRIMARY KEY,
      machine_id VARCHAR(255) NOT NULL,
      qr_token VARCHAR(128) NOT NULL UNIQUE,
      machine_type VARCHAR(100) DEFAULT 'Dispenser',
      description TEXT,
      is_used BOOLEAN NOT NULL DEFAULT FALSE,
      used_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      assigned_ro_id INTEGER REFERENCES ro(id) ON DELETE SET NULL,
      assigned_machine_db_id INTEGER REFERENCES machines(id) ON DELETE SET NULL,
      used_at TIMESTAMPTZ,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
        AND table_name='machine_manuals' AND column_name='machine_id' AND character_maximum_length < 255) THEN
        ALTER TABLE machine_manuals ALTER COLUMN machine_id TYPE VARCHAR(255);
      END IF;
    END $$;
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_machine_manuals_machine_id_lower
    ON machine_manuals (LOWER(machine_id))
  `);
  tableEnsured = true;
};

/**
 * Parses a raw QR string, URL, or JSON payload into { machineId, token }.
 */
const parseQrPayload = (raw = '', queryMachineId = '', queryToken = '') => {
  let machineId = String(queryMachineId || '').trim();
  let token = String(queryToken || '').trim();
  const trimmed = String(raw || '').trim();

  if (trimmed) {
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed);
        if (!machineId && (obj.machineId || obj.machine_id || obj.id)) {
          machineId = String(obj.machineId || obj.machine_id || obj.id).trim();
        }
        if (!token && (obj.token || obj.qrToken || obj.qr_token)) {
          token = String(obj.token || obj.qrToken || obj.qr_token).trim();
        }
      } catch (_) {}
    } else if (/^https?:\/\//i.test(trimmed) || trimmed.includes('?') || trimmed.includes('/')) {
      try {
        const urlObj = trimmed.startsWith('http')
          ? new URL(trimmed)
          : new URL(`https://local.host${trimmed.startsWith('/') ? '' : '/'}${trimmed}`);
        if (!machineId) {
          machineId = String(
            urlObj.searchParams.get('machineId') ||
            urlObj.searchParams.get('machine_id') ||
            urlObj.searchParams.get('id') ||
            urlObj.searchParams.get('mac') ||
            ''
          ).trim();
        }
        if (!token) {
          token = String(
            urlObj.searchParams.get('token') ||
            urlObj.searchParams.get('qrToken') ||
            urlObj.searchParams.get('qr_token') ||
            ''
          ).trim();
        }
      } catch (_) {}
    } else if (!machineId) {
      machineId = trimmed.replace(/^#/, '').trim();
    }
  }

  return { machineId, token };
};

// @desc    Get all generated machine manuals (Super Admin)
// @route   GET /api/v1/manuals
// @access  Private (Super Admin)
exports.getManuals = async (req, res, next) => {
  try {
    await exports.ensureManualsTable();
    const result = await db.query(`
      SELECT
        mm.*,
        r.name AS assigned_ro_name,
        o.id AS assigned_omc_id,
        o.name AS assigned_omc_name,
        m.status AS machine_status,
        m.install_date AS machine_install_date,
        u.username AS used_by_username
      FROM machine_manuals mm
      LEFT JOIN machines m ON (mm.assigned_machine_db_id = m.id OR LOWER(mm.machine_id) = LOWER(m.name))
      LEFT JOIN ro r ON COALESCE(mm.assigned_ro_id, m.ro_id) = r.id
      LEFT JOIN omc o ON r.omc_id = o.id
      LEFT JOIN users u ON mm.used_by_user_id = u.id
      ORDER BY mm.created_at DESC, mm.id DESC
    `);
    res.status(200).json(new ApiResponse(200, result.rows, 'Machine manuals retrieved successfully'));
  } catch (error) {
    next(error);
  }
};

// @desc    Generate a unique machine manual and 1-time QR token
// @route   POST /api/v1/manuals
// @access  Private (Super Admin)
exports.createManual = async (req, res, next) => {
  try {
    await exports.ensureManualsTable();
    const rawId = req.body.machineId || req.body.machine_id || req.body.name || '';
    const cleanId = String(rawId).trim();
    if (!cleanId) {
      return res.status(400).json(new ApiResponse(400, null, 'Machine ID is required'));
    }

    const machineType = String(req.body.machineType || req.body.machine_type || req.body.type || 'Dispenser').trim() || 'Dispenser';
    const description = req.body.description ? String(req.body.description).trim() : null;

    // Prevent generating duplicate manuals or colliding with already registered machines
    const existingMachine = await db.query('SELECT id, name, ro_id FROM machines WHERE LOWER(name) = LOWER($1)', [cleanId]);
    if (existingMachine.rows.length > 0 && existingMachine.rows[0].ro_id) {
      return res.status(409).json(
        new ApiResponse(409, null, `Machine ID "${cleanId}" is already registered and assigned. Duplicate Machine IDs are not allowed.`)
      );
    }

    const existingManual = await db.query('SELECT id, machine_id, qr_token, is_used FROM machine_manuals WHERE LOWER(machine_id) = LOWER($1)', [cleanId]);
    if (existingManual.rows.length > 0) {
      return res.status(409).json(
        new ApiResponse(409, existingManual.rows[0], `Manual for Machine ID "${cleanId}" already exists. Each machine has one unique QR code.`)
      );
    }

    const safePrefix = cleanId.replace(/[^A-Za-z0-9_-]/g, '').toUpperCase() || 'SB';
    const randomPart = crypto.randomBytes(6).toString('hex').toUpperCase();
    const qrToken = `SBQR-${safePrefix}-${randomPart}`;

    const insertRes = await db.query(
      `INSERT INTO machine_manuals (machine_id, qr_token, machine_type, description, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [cleanId, qrToken, machineType, description, req.user?.id || null]
    );

    logger.info(`[Manual] Super Admin ${req.user?.username} generated manual for ${cleanId}`);
    res.status(201).json(new ApiResponse(201, insertRes.rows[0], 'Machine manual & unique QR generated successfully'));
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json(new ApiResponse(409, null, 'Manual for this Machine ID already exists.'));
    }
    next(error);
  }
};

// @desc    Verify a scanned QR / Machine ID is unused (one-time scan check)
// @route   GET /api/v1/manuals/verify
// @access  Private (RO Manager, OMC Admin, Super Admin)
exports.verifyManualQr = async (req, res, next) => {
  try {
    await exports.ensureManualsTable();
    const { machineId, token } = parseQrPayload(
      req.query.qr,
      req.query.machineId || req.query.machine_id,
      req.query.token || req.query.qrToken
    );

    if (!machineId && !token) {
      return res.status(400).json(new ApiResponse(400, null, 'QR payload or Machine ID is required'));
    }

    if (!acceptsTrainingSerial(req.user?.trainingPrefix, machineId, token)) {
      return res.status(403).json(new ApiResponse(403, null, 'Enter a machine ID for this training outlet.'));
    }

    // 1. Lookup manual by qr_token first (if token provided), otherwise by machine_id
    let manualRow = null;
    if (token) {
      const tokenRes = await db.query(
        `SELECT mm.*, r.name AS assigned_ro_name, o.name AS assigned_omc_name
         FROM machine_manuals mm
         LEFT JOIN ro r ON mm.assigned_ro_id = r.id
         LEFT JOIN omc o ON r.omc_id = o.id
         WHERE mm.qr_token = $1`,
        [token]
      );
      manualRow = tokenRes.rows[0] || null;
      if (!manualRow) {
        return res.status(404).json(new ApiResponse(404, { valid: false }, 'Invalid or unrecognized Machine QR code'));
      }
      if (machineId && manualRow.machine_id.toLowerCase() !== machineId.toLowerCase()) {
        return res.status(400).json(new ApiResponse(400, { valid: false }, 'QR token does not match the specified Machine ID'));
      }
    } else if (machineId) {
      const mIdRes = await db.query(
        `SELECT mm.*, r.name AS assigned_ro_name, o.name AS assigned_omc_name
         FROM machine_manuals mm
         LEFT JOIN ro r ON mm.assigned_ro_id = r.id
         LEFT JOIN omc o ON r.omc_id = o.id
         WHERE LOWER(mm.machine_id) = LOWER($1)`,
        [machineId]
      );
      manualRow = mIdRes.rows[0] || null;
    }

    const effectiveMachineId = manualRow?.machine_id || machineId;
    if (req.user?.trainingPrefix != null && manualRow) {
      return res.status(403).json(new ApiResponse(403, null, 'Use an unprovisioned training ID.'));
    }

    // 2. Enforce 1-time scan: if manual is already used OR machine already assigned in machines table -> Existing QR
    if (manualRow && manualRow.is_used) {
      return res.status(409).json(
        new ApiResponse(
          409,
          {
            valid: false,
            alreadyUsed: true,
            code: 'EXISTING_QR',
            machineId: effectiveMachineId,
            assignedRoName: manualRow.assigned_ro_name || null,
            assignedOmcName: manualRow.assigned_omc_name || null,
            usedAt: manualRow.used_at
          },
          'Existing QR'
        )
      );
    }

    const existingMachineRes = await db.query(
      `SELECT m.id, m.name, m.ro_id, r.name AS ro_name, o.name AS omc_name
       FROM machines m
       LEFT JOIN ro r ON m.ro_id = r.id
       LEFT JOIN omc o ON r.omc_id = o.id
       WHERE LOWER(m.name) = LOWER($1)`,
      [effectiveMachineId]
    );

    if (existingMachineRes.rows.length > 0 && existingMachineRes.rows[0].ro_id) {
      const em = existingMachineRes.rows[0];
      if (req.user?.trainingPrefix != null && em.ro_id !== req.user.roId) {
        return res.status(403).json(new ApiResponse(403, null, 'This training ID is unavailable.'));
      }
      return res.status(409).json(
        new ApiResponse(
          409,
          {
            valid: false,
            alreadyUsed: true,
            code: 'EXISTING_QR',
            machineId: em.name,
            assignedRoName: em.ro_name || null,
            assignedOmcName: em.omc_name || null
          },
          'Existing QR'
        )
      );
    }

    res.status(200).json(
      new ApiResponse(
        200,
        {
          valid: true,
          alreadyUsed: false,
          machineId: effectiveMachineId,
          qrToken: (token && manualRow?.qr_token === token) ? manualRow.qr_token : null,
          machineType: manualRow?.machine_type || 'Dispenser',
          description: manualRow?.description || null
        },
        'QR code verified and ready for registration'
      )
    );
  } catch (error) {
    next(error);
  }
};

// @desc    Delete an unused machine manual (Super Admin cleanup)
// @route   DELETE /api/v1/manuals/:id
// @access  Private (Super Admin)
exports.deleteManual = async (req, res, next) => {
  try {
    await exports.ensureManualsTable();
    const { id } = req.params;
    const found = await db.query('SELECT * FROM machine_manuals WHERE id = $1', [id]);
    if (found.rows.length === 0) {
      return res.status(404).json(new ApiResponse(404, null, 'Manual not found'));
    }
    if (found.rows[0].is_used) {
      return res.status(400).json(new ApiResponse(400, null, 'Cannot delete an already scanned & assigned manual QR'));
    }
    await db.query('DELETE FROM machine_manuals WHERE id = $1', [id]);
    res.status(200).json(new ApiResponse(200, { id: found.rows[0].id }, 'Manual deleted successfully'));
  } catch (error) {
    next(error);
  }
};
