'use strict';

// Manual provisioning only. Never invoked by init_db, server startup or a login.
// No default password, elevated account, hardware credentials or outbound messages.
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const bcrypt = require('bcrypt');
const db = require('../config/db');

const username = 'hw_play_review';
const organisation = 'Happy Washroom Training';
const outlet = 'Training Outlet';

async function prepare(client, database, password) {
  if (database) {
    const actual = (await client.query('SELECT current_database() AS name')).rows[0].name;
    if (database !== actual) throw new Error('Database name does not match. No changes made.');
    await client.query('SELECT pg_advisory_xact_lock(738148)');
  } else {
    await client.query('SET TRANSACTION READ ONLY');
  }
  const existing = await client.query(
    `SELECT u.username, u.role, u.omc_id, r.omc_id AS parent, r.name, r.training_prefix,
            o.name AS organisation, r.status AS site_status, o.status AS org_status
       FROM users u LEFT JOIN ro r ON r.id=u.ro_id LEFT JOIN omc o ON o.id=r.omc_id
      WHERE lower(u.username)=lower($1)`, [username]);
  if (existing.rowCount) {
    const row = existing.rows[0];
    if (existing.rowCount !== 1 || row.username !== username || row.role !== 'RO Manager' ||
        row.omc_id !== row.parent || row.name !== outlet || row.organisation !== organisation ||
        !/^HWT[0-9A-F]{8}-$/.test(row.training_prefix) ||
        row.site_status !== 'Active' || row.org_status !== 'Active') {
      throw new Error('Conflicting or inactive account. No account was changed.');
    }
    return { status: 'EXISTS', username, prefix: row.training_prefix };
  }
  const names = await client.query(
    'SELECT 1 FROM omc WHERE lower(name)=lower($1) UNION ALL SELECT 1 FROM ro WHERE lower(name)=lower($2)',
    [organisation, outlet]);
  if (names.rowCount) throw new Error('A training name is in use. Existing records were left alone.');
  if (!database) return { status: 'NOT CREATED' };

  const prefix = 'HWT' + randomBytes(4).toString('hex').toUpperCase() + '-';
  const collision = await client.query(
    `SELECT 1 FROM machines WHERE upper(name) LIKE $1
     UNION ALL SELECT 1 FROM telemetry_history WHERE upper(machine_name) LIKE $1
     UNION ALL SELECT 1 FROM feedbacks WHERE upper(machine_name) LIKE $1
     UNION ALL SELECT 1 FROM footfall_history WHERE upper(machine_name) LIKE $1`, [prefix + '%']);
  if (collision.rowCount) throw new Error('Training serial range already in use.');
  // machine_manuals is lazily created by the regular QR flow.
  if ((await client.query("SELECT to_regclass('machine_manuals') AS name")).rows[0].name) {
    if ((await client.query('SELECT 1 FROM machine_manuals WHERE upper(machine_id) LIKE $1', [prefix + '%'])).rowCount) {
      throw new Error('Training serial range already provisioned.');
    }
  }
  const omc = (await client.query(
    "INSERT INTO omc(name,location) VALUES ($1,'Virtual site') RETURNING id", [organisation])).rows[0].id;
  const ro = (await client.query(
    "INSERT INTO ro(name,omc_id,location,training_prefix) VALUES ($1,$2,'Virtual site',$3) RETURNING id",
    [outlet, omc, prefix])).rows[0].id;
  await client.query(
    "INSERT INTO users(username,password,role,omc_id,ro_id) VALUES ($1,$2,'RO Manager',$3,$4)",
    [username, await bcrypt.hash(password, 12), omc, ro]);
  const serial = prefix + '001';
  const machine = (await client.query(
    `INSERT INTO machines(name,ro_id,type,status,live_temp,live_water,live_humidity,live_odour,
       live_nh3,live_h2s,live_smoke,visits,install_date,last_seen)
     VALUES ($1,$2,'Dispenser','Inactive','26','72','55','18','2','1','5',14,
             (CURRENT_DATE - 6)::text,NOW()-interval '30 minutes') RETURNING id`, [serial, ro])).rows[0].id;
  await client.query(
    `INSERT INTO telemetry_history(machine_name,temperature,water,humidity,odour,nh3,h2s,smoke,created_at)
     SELECT $1,26+n%4,72-n*3,55+n,18+n,2,1,5,NOW()-interval '30 minutes'-n*interval '1 day'
     FROM generate_series(6,0,-1) AS n`, [serial]);
  await client.query(
    `INSERT INTO footfall_history(machine_name,machine_id,created_at)
     SELECT $1,$2,NOW()-interval '30 minutes'-n*interval '12 hours' FROM generate_series(13,0,-1) AS n`,
    [serial, machine]);
  await client.query(
    `INSERT INTO feedbacks(machine_id,machine_name,ro_id,omc_id,rating,comment)
     VALUES ($1,$2,$3,$4,5,'Training feedback - clean and well stocked.')`, [machine, serial, ro, omc]);
  await client.query(
    `INSERT INTO alerts(machine_id,severity,message,status,timestamp)
     VALUES ($1,'Low','Training alert - water refilled','Resolved',NOW()-interval '1 hour')`, [machine]);
  return { status: 'CREATED', username, prefix };
}

async function main() {
  const args = process.argv.slice(2);
  const create = args.length === 2 && args[0] === '--create' && args[1].trim();
  if (!create && !(args.length === 1 && args[0] === '--check')) {
    throw new Error('Use --check or --create DATABASE_NAME with a unique password on standard input.');
  }
  if (create && process.stdin.isTTY) throw new Error('Use a hidden password prompt piped to standard input.');
  const password = create ? fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '') : '';
  if (create && !/^[!-~]{16,72}$/.test(password)) {
    throw new Error('Use a unique 16 to 72 character password without spaces.');
  }
  const result = await db.transaction(client => prepare(client, create || null, password));
  console.log(JSON.stringify(result));
}

if (require.main === module) {
  main().catch(error => {
    // Never print SQL, credential values or connection strings.
    console.error(error.code ? 'Provisioning failed (' + error.code + '). Check the schema and connection.' : error.message);
    process.exitCode = 1;
  }).finally(() => db.pool.end());
}
