const bcrypt = require('bcrypt');
const { Client } = require('pg');
require('dotenv').config();
const client = new Client({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: process.env.DB_PORT,
});
async function run() {
  await client.connect();
  const salt = await bcrypt.genSalt(10);
  if (!process.env.RESET_USERNAME || !process.env.RESET_PASSWORD || process.env.RESET_PASSWORD.length < 12) throw new Error('Set RESET_USERNAME and RESET_PASSWORD');
  const hash = await bcrypt.hash(process.env.RESET_PASSWORD, salt);
  await client.query('UPDATE users SET password = $1, refresh_token=NULL WHERE username = $2', [hash, process.env.RESET_USERNAME]);
  console.log('Password updated.');
  await client.end();
}
run();
