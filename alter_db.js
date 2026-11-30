const db = require('./config/db');
const initDatabase = require('./init_db');
const { ensureManualsTable } = require('./controllers/manualController');

/**
 * Synchronizes schema columns, constraints, and indexes with init_db & manuals.
 */
const alterTables = async () => {
  try {
    console.log('Synchronizing database schema, constraints, and indexes...');
    await initDatabase();
    await ensureManualsTable();
    console.log('Database schema synchronized successfully.');
  } catch (error) {
    console.error('Error altering tables:', error.message);
    process.exitCode = 1;
  } finally {
    await db.pool.end();
  }
};

alterTables();
