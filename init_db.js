const db = require('./config/db');
const bcrypt = require('bcrypt');

const initDatabase = () => db.transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(738147)");
    console.log('Connecting and creating tables...');

    // 1. OMC table
    await client.query(`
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
    await client.query(`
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

    await client.query('ALTER TABLE ro ADD COLUMN IF NOT EXISTS report_logo TEXT');
    // Set only by the operator's training outlet tool. Existing outlets stay unchanged.
    await client.query('ALTER TABLE ro ADD COLUMN IF NOT EXISTS training_prefix VARCHAR(24)');

    // 3. Users table
    await client.query(`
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

    // The API permits one active session per account. A push token must
    // never follow a user to a different outlet or survive a new login.
    await client.query(`
      CREATE TABLE IF NOT EXISTS outlet_push_devices (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        ro_id INTEGER NOT NULL REFERENCES ro(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        fid TEXT UNIQUE NOT NULL,
        urgent_only BOOLEAN NOT NULL DEFAULT FALSE
      );
    `);

    // 4. Machines table
    await client.query(`
      CREATE TABLE IF NOT EXISTS machines (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        ro_id INTEGER REFERENCES ro(id) ON DELETE CASCADE,
        type VARCHAR(100),
        status VARCHAR(50) DEFAULT 'Inactive',
        health_score INTEGER DEFAULT 100,
        live_temp VARCHAR(50),
        live_water VARCHAR(50),
        live_humidity VARCHAR(50),
        live_odour VARCHAR(50),
        live_nh3 VARCHAR(50),
        live_h2s VARCHAR(50),
        live_smoke VARCHAR(50),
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
        ADD COLUMN IF NOT EXISTS live_nh3 VARCHAR(50),
        ADD COLUMN IF NOT EXISTS live_h2s VARCHAR(50),
        ADD COLUMN IF NOT EXISTS live_smoke VARCHAR(50),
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

      ALTER TABLE machines
        ALTER COLUMN live_temp DROP DEFAULT,
        ALTER COLUMN live_water DROP DEFAULT,
        ALTER COLUMN live_humidity DROP DEFAULT,
        ALTER COLUMN live_odour DROP DEFAULT,
        ALTER COLUMN live_nh3 DROP DEFAULT,
        ALTER COLUMN live_h2s DROP DEFAULT,
        ALTER COLUMN live_smoke DROP DEFAULT;
    `);

    // 5. Alerts table
    await client.query(`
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
    await client.query(`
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
      ALTER TABLE telemetry_history
        ADD COLUMN IF NOT EXISTS nh3 NUMERIC,
        ADD COLUMN IF NOT EXISTS h2s NUMERIC,
        ADD COLUMN IF NOT EXISTS smoke NUMERIC;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
          AND table_name='telemetry_history' AND column_name='machine_name' AND character_maximum_length < 255) THEN
          ALTER TABLE telemetry_history ALTER COLUMN machine_name TYPE VARCHAR(255);
        END IF;
      END $$;
    `);

    // 6.5. Dedicated Footfall History table (PERSON_IN events)
    await client.query(`
      CREATE TABLE IF NOT EXISTS footfall_history (
        id SERIAL PRIMARY KEY,
        machine_name VARCHAR(255) NOT NULL,
        machine_id INTEGER REFERENCES machines(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
          AND table_name='footfall_history' AND column_name='machine_name' AND character_maximum_length < 255) THEN
          ALTER TABLE footfall_history ALTER COLUMN machine_name TYPE VARCHAR(255);
        END IF;
        UPDATE footfall_history
        SET machine_id = NULL
        WHERE machine_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM machines m WHERE m.id = footfall_history.machine_id);
        IF NOT EXISTS (
          SELECT 1
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
          JOIN information_schema.constraint_column_usage ccu ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
          WHERE tc.constraint_type = 'FOREIGN KEY'
            AND tc.table_schema = current_schema()
            AND tc.table_name = 'footfall_history'
            AND kcu.column_name = 'machine_id'
            AND ccu.table_name = 'machines'
        ) THEN
          ALTER TABLE footfall_history
            ADD CONSTRAINT fk_footfall_history_machine_id
            FOREIGN KEY (machine_id) REFERENCES machines(id) ON DELETE CASCADE;
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_footfall_history_machine_date ON footfall_history (machine_name, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_footfall_history_created_at ON footfall_history (created_at DESC);
    `);

    // 7. Feedbacks table
    await client.query(`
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
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_telemetry_machine_date ON telemetry_history (machine_name, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_telemetry_created_at ON telemetry_history (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_machines_ro_id ON machines (ro_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_machine_serial_unique ON machines (LOWER(name));
      CREATE INDEX IF NOT EXISTS idx_ro_omc_id ON ro (omc_id);
      CREATE INDEX IF NOT EXISTS idx_alerts_machine_status ON alerts (machine_id, status);
      CREATE INDEX IF NOT EXISTS idx_alerts_timestamp ON alerts (timestamp DESC);
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
          AND table_name='feedbacks' AND column_name='machine_name' AND character_maximum_length < 255) THEN
          ALTER TABLE feedbacks ALTER COLUMN machine_name TYPE VARCHAR(255);
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_feedbacks_machine_id ON feedbacks (machine_id);
      CREATE INDEX IF NOT EXISTS idx_feedbacks_ro_omc ON feedbacks (ro_id, omc_id);
    `);

    console.log('All tables and indexes verified/created successfully! 🚀');

    const admins = await client.query("SELECT id FROM users WHERE role = 'Super Admin' LIMIT 1");
    if (!admins.rowCount) {
      const username = process.env.BOOTSTRAP_ADMIN_USERNAME;
      const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
      if (!username || !password || password.length < 12) {
        throw new Error('First startup requires BOOTSTRAP_ADMIN_USERNAME and a BOOTSTRAP_ADMIN_PASSWORD of at least 12 characters');
      }
      await client.query("INSERT INTO users (username, password, role) VALUES ($1,$2,'Super Admin')",
        [username, await bcrypt.hash(password, 12)]);
    }
});

module.exports = initDatabase;
if (require.main === module) {
  initDatabase().catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => db.pool.end());
}
