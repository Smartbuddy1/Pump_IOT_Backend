require('dotenv').config();
const { Client } = require('pg');
const client = new Client({ connectionString: process.env.DATABASE_URL });

async function test() {
  await client.connect();
  const res = await client.query('SELECT id,name,status FROM omc');
  console.log(JSON.stringify(res.rows, null, 2));
  await client.end();
}

test();
