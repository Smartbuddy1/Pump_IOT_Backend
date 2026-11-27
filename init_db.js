const db = require('./config/db');
const bcrypt = require('bcrypt');

const initDatabase = async () => {
  try {
    console.log('Connecting and creating tables...');

    // 1. OMC table
    await db.query(`
      CREATE TABLE IF NOT EXISTS omc (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        location VARCHAR(255),
        contact VARCHAR(50),
        contact_password VARCHAR(255),
        status VARCHAR(50) DEFAULT 'Active',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 2. RO table
    await db.query(`
      CREATE TABLE IF NOT EXISTS ro (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        omc_id INTEGER REFERENCES omc(id) ON DELETE CASCADE,
        location VARCHAR(255),
        contact VARCHAR(50),
        contact_password VARCHAR(255),
        status VARCHAR(50) DEFAULT 'Active',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 3. Users table
    await db.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(100) UNIQUE NOT NULL,
        password VARCHAR(255) NOT NULL,
        role VARCHAR(50) NOT NULL,
        omc_id INTEGER REFERENCES omc(id) ON DELETE SET NULL,
        ro_id INTEGER REFERENCES ro(id) ON DELETE SET NULL,
        refresh_token TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 4. Machines table
    await db.query(`
      CREATE TABLE IF NOT EXISTS machines (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        ro_id INTEGER REFERENCES ro(id) ON DELETE CASCADE,
        type VARCHAR(100),
        status VARCHAR(50) DEFAULT 'Inactive',
        health_score INTEGER DEFAULT 100,
        live_temp VARCHAR(50) DEFAULT '0',
        live_water VARCHAR(50) DEFAULT '0',
        live_humidity VARCHAR(50) DEFAULT '0',
        live_odour VARCHAR(50) DEFAULT '0',
        live_nh3 VARCHAR(50) DEFAULT '0',
        live_h2s VARCHAR(50) DEFAULT '0',
        live_smoke VARCHAR(50) DEFAULT '0',
        wifi_name VARCHAR(255),
        wifi_password VARCHAR(255),
        install_date VARCHAR(50),
        temp_limit_low VARCHAR(50) DEFAULT '20',
        temp_limit_medium VARCHAR(50) DEFAULT '30',
        temp_limit_danger VARCHAR(50) DEFAULT '41',
        humidity_limit_low VARCHAR(50) DEFAULT '35',
        humidity_limit_medium VARCHAR(50) DEFAULT '70',
        humidity_limit_danger VARCHAR(50) DEFAULT '76',
        odour_limit_low VARCHAR(50) DEFAULT '40',
        odour_limit_medium VARCHAR(50) DEFAULT '60',
        odour_limit_danger VARCHAR(50) DEFAULT '71',
        nh3_limit_low VARCHAR(50) DEFAULT '25',
        nh3_limit_danger VARCHAR(50) DEFAULT '50',
        h2s_limit_low VARCHAR(50) DEFAULT '10',
        h2s_limit_danger VARCHAR(50) DEFAULT '20',
        smoke_limit_low VARCHAR(50) DEFAULT '100',
        smoke_limit_danger VARCHAR(50) DEFAULT '300',
        water_level_trigger VARCHAR(50) DEFAULT 'Low',
        visits INTEGER DEFAULT 0,
        last_maintenance DATE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      ALTER TABLE machines
        ADD COLUMN IF NOT EXISTS live_nh3 VARCHAR(50) DEFAULT '0',
        ADD COLUMN IF NOT EXISTS live_h2s VARCHAR(50) DEFAULT '0',
        ADD COLUMN IF NOT EXISTS live_smoke VARCHAR(50) DEFAULT '0',
        ADD COLUMN IF NOT EXISTS wifi_name VARCHAR(255),
        ADD COLUMN IF NOT EXISTS wifi_password VARCHAR(255),
        ADD COLUMN IF NOT EXISTS install_date VARCHAR(50),
        ADD COLUMN IF NOT EXISTS visits INTEGER DEFAULT 0,
        ADD COLUMN IF NOT EXISTS temp_limit_low VARCHAR(50) DEFAULT '20',
        ADD COLUMN IF NOT EXISTS temp_limit_medium VARCHAR(50) DEFAULT '30',
        ADD COLUMN IF NOT EXISTS temp_limit_danger VARCHAR(50) DEFAULT '41',
        ADD COLUMN IF NOT EXISTS humidity_limit_low VARCHAR(50) DEFAULT '35',
        ADD COLUMN IF NOT EXISTS humidity_limit_medium VARCHAR(50) DEFAULT '70',
        ADD COLUMN IF NOT EXISTS humidity_limit_danger VARCHAR(50) DEFAULT '76',
        ADD COLUMN IF NOT EXISTS odour_limit_low VARCHAR(50) DEFAULT '40',
        ADD COLUMN IF NOT EXISTS odour_limit_medium VARCHAR(50) DEFAULT '60',
        ADD COLUMN IF NOT EXISTS odour_limit_danger VARCHAR(50) DEFAULT '71',
        ADD COLUMN IF NOT EXISTS nh3_limit_low VARCHAR(50) DEFAULT '25',
        ADD COLUMN IF NOT EXISTS nh3_limit_danger VARCHAR(50) DEFAULT '50',
        ADD COLUMN IF NOT EXISTS h2s_limit_low VARCHAR(50) DEFAULT '10',
        ADD COLUMN IF NOT EXISTS h2s_limit_danger VARCHAR(50) DEFAULT '20',
        ADD COLUMN IF NOT EXISTS smoke_limit_low VARCHAR(50) DEFAULT '100',
        ADD COLUMN IF NOT EXISTS smoke_limit_danger VARCHAR(50) DEFAULT '300',
        ADD COLUMN IF NOT EXISTS water_level_trigger VARCHAR(50) DEFAULT 'Low',
        ADD COLUMN IF NOT EXISTS last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
    `);

    // 5. Alerts table
    await db.query(`
      CREATE TABLE IF NOT EXISTS alerts (
        id SERIAL PRIMARY KEY,
        machine_id INTEGER REFERENCES machines(id) ON DELETE CASCADE,
        severity VARCHAR(50) NOT NULL,
        message TEXT NOT NULL,
        status VARCHAR(50) DEFAULT 'Open',
        timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 6. Telemetry History table
    await db.query(`
      CREATE TABLE IF NOT EXISTS telemetry_history (
        id SERIAL PRIMARY KEY,
        machine_name VARCHAR(50) NOT NULL,
        temperature NUMERIC,
        water NUMERIC,
        humidity NUMERIC,
        odour NUMERIC,
        nh3 NUMERIC,
        h2s NUMERIC,
        smoke NUMERIC,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      ALTER TABLE telemetry_history ADD COLUMN IF NOT EXISTS smoke NUMERIC;
    `);

    // 6.5. Dedicated Footfall History table (PERSON_IN events)
    await db.query(`
      CREATE TABLE IF NOT EXISTS footfall_history (
        id SERIAL PRIMARY KEY,
        machine_name VARCHAR(100) NOT NULL,
        machine_id INTEGER REFERENCES machines(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_footfall_history_machine_date ON footfall_history (machine_name, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_footfall_history_created_at ON footfall_history (created_at DESC);
    `);

    // 7. Feedbacks table
    await db.query(`
      CREATE TABLE IF NOT EXISTS feedbacks (
        id SERIAL PRIMARY KEY,
        machine_id INTEGER REFERENCES machines(id) ON DELETE SET NULL,
        machine_name VARCHAR(50),
        ro_id INTEGER REFERENCES ro(id) ON DELETE SET NULL,
        omc_id INTEGER REFERENCES omc(id) ON DELETE SET NULL,
        rating INTEGER NOT NULL,
        reasons TEXT,
        comment TEXT,
        user_phone VARCHAR(20),
        user_name VARCHAR(100),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 8. Performance Indexes
    await db.query(`
      CREATE INDEX IF NOT EXISTS idx_telemetry_machine_date ON telemetry_history (machine_name, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_telemetry_created_at ON telemetry_history (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_machines_ro_id ON machines (ro_id);
      CREATE INDEX IF NOT EXISTS idx_machines_name ON machines (name);
      CREATE INDEX IF NOT EXISTS idx_ro_omc_id ON ro (omc_id);
      CREATE INDEX IF NOT EXISTS idx_alerts_machine_status ON alerts (machine_id, status);
      CREATE INDEX IF NOT EXISTS idx_alerts_timestamp ON alerts (timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_feedbacks_machine_id ON feedbacks (machine_id);
      CREATE INDEX IF NOT EXISTS idx_feedbacks_ro_omc ON feedbacks (ro_id, omc_id);
    `);

    console.log('All tables and indexes verified/created successfully! 🚀');

    // Seed default Super Admin user if not exists
    const adminCheck = await db.query("SELECT * FROM users WHERE username = '9284188705'");
    if (adminCheck.rows.length === 0) {
      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash('Akshay@123', salt);
      await db.query(
        "INSERT INTO users (username, password, role) VALUES ($1, $2, 'Super Admin')",
        ['9284188705', hashedPassword]
      );
      console.log('Default Super Admin account seeded (9284188705 / Akshay@123).');
    }

    // Seed initial OMC & RO & Machine if empty
    const omcCheck = await db.query('SELECT COUNT(*) FROM omc');
    if (parseInt(omcCheck.rows[0].count) === 0) {
      // Hash passwords before storing (security fix)
      const saltSeed = await bcrypt.genSalt(10);
      const hashedNilam = await bcrypt.hash('Nilam@123', saltSeed);
      const hashedShital = await bcrypt.hash('Shital@123', saltSeed);

      const omcRes = await db.query(
        "INSERT INTO omc (name, location, contact, contact_password, status) VALUES ($1, $2, $3, $4, $5) RETURNING id",
        ['IOCL', 'Mumbai', '8767955438', hashedNilam, 'Active']
      );
      const omcId = omcRes.rows[0].id;

      // Also create OMC Admin user
      await db.query(
        "INSERT INTO users (username, password, role, omc_id) VALUES ($1, $2, 'OMC Admin', $3) ON CONFLICT (username) DO NOTHING",
        ['8767955438', hashedNilam, omcId]
      );

      const roRes = await db.query(
        "INSERT INTO ro (name, omc_id, location, contact, contact_password, status) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
        ['Mumbai Central RO', omcId, 'Mumbai South', '8010209983', hashedShital, 'Active']
      );
      const roId = roRes.rows[0].id;

      await db.query(
        "INSERT INTO machines (name, ro_id, type, status, health_score, live_temp, live_water, live_humidity, live_odour) VALUES ('SBP2T101', $1, 'Dispenser', 'Online', 100, '25', '0.2', '45', '0.01')",
        [roId]
      );
      console.log('Sample OMC, RO and Machine seeded! ⛽');
    }

    console.log('Database initialization completed successfully! 🎉');
    process.exit(0);
  } catch (error) {
    console.error('Error initializing database:', error);
    process.exit(1);
  }
};

initDatabase();
