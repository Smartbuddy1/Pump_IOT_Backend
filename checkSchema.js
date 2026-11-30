const db = require('./config/db');

const EXPECTED_TABLES = [
  'omc',
  'ro',
  'users',
  'machines',
  'alerts',
  'telemetry_history',
  'footfall_history',
  'feedbacks',
  'machine_manuals',
];

async function checkSchema() {
  try {
    const tablesRes = await db.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
    );
    const present = new Set(tablesRes.rows.map((r) => r.table_name));
    const missingTables = EXPECTED_TABLES.filter((t) => !present.has(t));

    const fkRes = await db.query(`
      SELECT 1
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage ccu ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
        AND tc.table_name = 'footfall_history'
        AND kcu.column_name = 'machine_id'
        AND ccu.table_name = 'machines'
    `);

    const idxRes = await db.query(`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_machine_serial_unique'
    `);

    console.log('Tables present:', [...present].sort().join(', '));
    console.log('Missing tables:', missingTables.length ? missingTables.join(', ') : 'None');
    console.log('footfall_history -> machines FK:', fkRes.rowCount > 0 ? 'OK' : 'MISSING');
    console.log('idx_machine_serial_unique:', idxRes.rowCount > 0 ? 'OK' : 'MISSING');

    if (missingTables.length > 0 || fkRes.rowCount === 0 || idxRes.rowCount === 0) {
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('Schema check failed:', e.message);
    process.exitCode = 1;
  } finally {
    await db.pool.end();
  }
}

checkSchema();
