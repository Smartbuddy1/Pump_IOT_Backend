const db = require('./config/db');

async function seedSecondOutlet() {
  try {
    await db.transaction(async (client) => {
      const omcRes = await client.query(
        "INSERT INTO omc (name, location, status) VALUES ('IOCL', 'Mumbai', 'Active') RETURNING id"
      );
      const omcId = omcRes.rows[0].id;

      const roRes = await client.query(
        "INSERT INTO ro (name, omc_id, location, status) VALUES ('Mumbai RO', $1, 'Mumbai South', 'Active') RETURNING id",
        [omcId]
      );
      const roId = roRes.rows[0].id;

      await client.query(
        `INSERT INTO machines (name, ro_id, type, status, health_score)
         VALUES ('SBP2T101', $1, 'Dispenser', 'Active', 100)
         ON CONFLICT (LOWER(name)) DO NOTHING`,
        [roId]
      );
    });
    console.log('Seed data inserted');
  } catch (err) {
    console.error('Seed error:', err.message);
    process.exitCode = 1;
  } finally {
    await db.pool.end();
  }
}

seedSecondOutlet();
