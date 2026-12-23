// An outlet used for training may register only its own numbered, virtual machines.
// The prefix comes from the authenticated outlet, never a client-provided claim.
function acceptsTrainingSerial(prefix, serial, token) {
  if (prefix == null) return true;
  return !token && /^HWT[0-9A-F]{8}-$/.test(prefix) &&
    serial.startsWith(prefix) && /^[0-9]{3}$/.test(serial.slice(prefix.length));
}

module.exports = { acceptsTrainingSerial };
