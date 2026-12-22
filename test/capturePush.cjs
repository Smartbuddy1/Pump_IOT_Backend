// Preloaded only into the disposable integration server. No network sends.
const fs = require('node:fs');
const { Messaging } = require('firebase-admin/messaging');

if (process.env.NODE_ENV !== 'test' || !process.env.TEST_PUSH_FILE) {
  throw new Error('Push capture requires the isolated test stack');
}
Messaging.prototype.send = async function (message) {
  fs.appendFileSync(process.env.TEST_PUSH_FILE, JSON.stringify(message) + '\n');
  return 'projects/demo-omc/messages/local';
};
