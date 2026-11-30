function tenantRooms(roId, omcId) {
  const rooms = ['super_admin'];
  if (roId) rooms.push('ro_' + roId);
  if (omcId) rooms.push('omc_' + omcId);
  return rooms;
}

function publicMachine({ wifi_password, ...machine }) {
  return machine;
}

module.exports = { tenantRooms, publicMachine };
