const db = require('./config/db');

async function ensureTelemetryHistoryTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS telemetry_history (
        id SERIAL PRIMARY KEY,
        machine_name VARCHAR(255) NOT NULL,
        temperature NUMERIC,
        water NUMERIC,
        humidity NUMERIC,
        odour NUMERIC,
        nh3 NUMERIC,
        h2s NUMERIC,
        smoke NUMERIC,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_telemetry_machine_date ON telemetry_history (machine_name, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_telemetry_created_at ON telemetry_history (created_at DESC);
    `);
    console.log('telemetry_history table and indexes verified');
  } catch (err) {
    console.error('Error creating telemetry_history:', err.message);
    process.exitCode = 1;
  } finally {
    await db.pool.end();
  }
}

ensureTelemetryHistoryTable();
