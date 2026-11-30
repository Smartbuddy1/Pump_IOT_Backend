const mqtt = require('mqtt');
const pool = require('../config/db');
const logger = require('../utils/logger');

// Mosquitto Broker Configuration via Environment Variables
const MQTT_BROKER = process.env.MQTT_BROKER || 'mqtt://localhost:1883';
// Primary topic is now the simplified 'petroleum'
const MQTT_TOPIC = process.env.MQTT_TOPIC || 'petroleum';
const MQTT_STATUS_TOPIC = process.env.MQTT_STATUS_TOPIC || 'petroleum/iot/status/+';
const MQTT_ALERTS_TOPIC = process.env.MQTT_ALERTS_TOPIC || 'petroleum/iot/alerts/+';
const MQTT_COMMANDS_TOPIC = process.env.MQTT_COMMANDS_TOPIC || 'petroleum/iot/commands/+';

const mqttOptions = {
  clientId: process.env.MQTT_CLIENT_ID || `backend_iot_${Math.random().toString(16).substring(2, 8)}`,
  clean: true,
  connectTimeout: 30000,
  reconnectPeriod: 5000,
  keepalive: 60,
};

if (process.env.MQTT_USERNAME) {
  mqttOptions.username = process.env.MQTT_USERNAME;
  mqttOptions.password = process.env.MQTT_PASSWORD || '';
}

let mqttClient = null;
const { tenantRooms } = require('../utils/tenantEvents');
const { measurement, waterReading } = require('../utils/readings');

async function findMachine(name) {
  const result = await pool.query(
    `SELECT m.id,m.name,m.ro_id,r.omc_id,m.temp_limit_low,m.temp_limit_danger,m.temp_limit_medium,
      m.humidity_limit_low,m.humidity_limit_danger,m.humidity_limit_medium,m.odour_limit_danger,m.odour_limit_medium,
      m.nh3_limit_danger,m.nh3_limit_low,m.h2s_limit_danger,m.h2s_limit_low,
      m.smoke_limit_danger,m.smoke_limit_low,m.water_level_trigger
     FROM machines m JOIN ro r ON m.ro_id=r.id JOIN omc o ON o.id=r.omc_id
     WHERE LOWER(m.name)=LOWER($1) AND r.status='Active' AND o.status='Active'`, [name]);
  return result.rows[0];
}

async function ensureOpenAlert(io, rooms, machineId, canonicalId, matchPattern, severity, alertMessage) {
  const existing = await pool.query(
    `SELECT id FROM alerts WHERE machine_id = $1 AND message LIKE $2 AND status != 'Resolved'`,
    [machineId, matchPattern]
  );
  if (existing.rows.length > 0) return;
  await pool.query(
    `INSERT INTO alerts (machine_id, severity, message, status) VALUES ($1, $2, $3, 'Open')`,
    [machineId, severity, alertMessage]
  );
  if (io) {
    io.to(rooms).emit('new_alert', {
      machineId: canonicalId,
      alertMessage,
      severity,
      timestamp: new Date().toISOString()
    });
  }
  logger.info(`[MQTT Alert] ${canonicalId}: ${alertMessage} (${severity})`);
}

async function resolveAlertByPattern(io, rooms, machineId, canonicalId, matchPattern, resolvedMessage) {
  const resolveRes = await pool.query(
    `UPDATE alerts SET status = 'Resolved' WHERE machine_id = $1 AND message LIKE $2 AND status != 'Resolved' RETURNING id`,
    [machineId, matchPattern]
  );
  if (resolveRes.rowCount > 0 && io && resolvedMessage) {
    io.to(rooms).emit('alert_resolved', {
      machineId: canonicalId,
      alertMessage: resolvedMessage,
      status: 'Resolved',
      timestamp: new Date().toISOString()
    });
  }
}

const numLimit = (val, fallback) =>
  val !== undefined && val !== null && String(val).trim() !== '' && Number.isFinite(Number(val))
    ? Number(val)
    : fallback;

const initMqtt = (io) => {
  let brokerHost = MQTT_BROKER;
  try { brokerHost = new URL(MQTT_BROKER).host; } catch {}
  logger.info(`[MQTT] Connecting to Mosquitto Broker at ${brokerHost} (Client: ${mqttOptions.clientId})`);

  mqttClient = mqtt.connect(MQTT_BROKER, mqttOptions);

  mqttClient.on('close', () => { mqttClient.subscriptionsReady = false; });
  mqttClient.on('connect', () => {
    mqttClient.options.reconnectPeriod = 5000;
    console.log('📡 Connected to Mosquitto MQTT Broker successfully!');
    logger.info('Connected to Mosquitto MQTT Broker successfully! 📡');
    
    // Subscribe to:
    // 1. 'petroleum' (Primary single topic for all hardware telemetry/alerts/status)
    // 2. Legacy topics for complete backward compatibility
    const topicsToSubscribe = [
      'petroleum',
      'petroleum/iot/telemetry/+',
      'petroleum/iot/status/+',
      'petroleum/iot/alerts/+',
      // NOTE: 'petroleum/iot/commands/+' intentionally excluded — backend
      // publishes to this topic; subscribing would cause it to receive its
      // own SET_WIFI commands, triggering spurious machine-not-found errors.
      'petroleum/iot/footfall/+',
      'petroleum/footfall/+'
    ];
    if (MQTT_TOPIC && !topicsToSubscribe.includes(MQTT_TOPIC)) {
      topicsToSubscribe.push(MQTT_TOPIC);
    }

    mqttClient.subscribe(topicsToSubscribe, { qos: 1 }, (err, granted) => {
      mqttClient.subscriptionsReady = !err && granted?.length === topicsToSubscribe.length && granted.every(item => item.qos < 128);
      if (!mqttClient.subscriptionsReady) {
        logger.error('[MQTT] Subscription failed: ' + (err?.message || 'broker rejected topic'));
      } else {
        logger.info(`[MQTT] Subscribed to topics: ${granted.map(g => g.topic).join(', ')}`);
      }
    });
  });

  mqttClient.on('reconnect', () => {
    mqttClient.options.reconnectPeriod = Math.min(60000, mqttClient.options.reconnectPeriod * 2);
    logger.warn('[MQTT] Reconnecting to Mosquitto Broker...');
  });

  mqttClient.on('offline', () => {
    logger.warn('[MQTT] Mosquitto client is offline');
  });

  mqttClient.on('error', (err) => {
    logger.error(`[MQTT Client Error]: ${err.message}`);
  });

  mqttClient.on('message', async (topic, message) => {
    try {
      const payload = message.toString().trim();

      // ── Step 1: Extract Machine ID and Command from Payload & Topic ────────
      let machineIdStr = '';
      const topicParts = topic.split('/');
      const lastTopicPart = topicParts[topicParts.length - 1];

      // If topic has subtopic beyond 'petroleum' (e.g. petroleum/iot/telemetry/SBP2T101)
      const ignoredTopicWords = ['petroleum', 'iot', 'telemetry', 'status', 'alerts', 'commands', 'footfall', '+', '#'];
      if (lastTopicPart && !ignoredTopicWords.includes(lastTopicPart.toLowerCase())) {
        machineIdStr = lastTopicPart.trim();
      }

      // Check if payload is JSON
      let parsedJson = null;
      if ((payload.startsWith('{') && payload.endsWith('}')) || (payload.startsWith('[') && payload.endsWith(']'))) {
        try {
          parsedJson = JSON.parse(payload);
        } catch (e) {}
      }

      const parts = payload.split(',').map(p => p.trim());
      const firstPartUpper = String(parts[0] || '').trim().toUpperCase();
      const secondPartUpper = String(parts[1] || '').trim().toUpperCase();
      const knownKeywords = ['LIVE_DATA', 'ALERT', 'STATUS', 'OFFLINE', 'ONLINE', 'RUNNING', 'ACTIVE', 'INACTIVE', 'SET_WIFI', 'WIFI', 'PERSON_IN', 'PERSON-IN'];

      if (parsedJson && typeof parsedJson === 'object') {
        const jsonId = parsedJson.machine_id || parsedJson.machineId || parsedJson.id || parsedJson.name || parsedJson.machine || parsedJson.device_id || parsedJson.deviceId;
        if (jsonId) machineIdStr = String(jsonId).trim();
      } else if (parts.length >= 2 && (secondPartUpper === 'PERSON_IN' || secondPartUpper === 'PERSON-IN')) {
        // Direct format: serial number,PERSON_IN (e.g. SBP2T101,PERSON_IN)
        machineIdStr = parts[0].trim();
      } else if ((firstPartUpper === 'PERSON_IN' || firstPartUpper === 'PERSON-IN') && parts.length >= 2 && !topicParts[3]) {
        machineIdStr = parts[1].trim();
      } else if (parts.length >= 2 && !knownKeywords.includes(firstPartUpper) && !firstPartUpper.startsWith('SET_WIFI') && !firstPartUpper.startsWith('WIFI:')) {
        machineIdStr = parts[0].trim();
      }

      // A serial-scoped topic is authoritative for device identity.
      if (topicParts.length > 1 && machineIdStr.toLowerCase() !== lastTopicPart.toLowerCase()) return;
      if (!machineIdStr || machineIdStr.toLowerCase() === 'petroleum') {
        logger.warn(`[MQTT] Discarding message: Machine ID could not be identified from topic '${topic}' `);
        return;
      }

      // Resolve current ownership before routing each event.
      const machineInfo = await findMachine(machineIdStr);
      if (!machineInfo) return; // Only assigned devices from active outlets contribute readings.
      const rooms = tenantRooms(machineInfo.ro_id, machineInfo.omc_id);

      // ── Step 1.5: Handle FOOTFALL (PERSON_IN) Messages ─────────────────────
      // Supports:
      // - Payload format: serial number,PERSON_IN (e.g. SBP2T101,PERSON_IN)
      // - Topic format: petroleum/iot/telemetry/SBP2T101 with payload 'PERSON_IN'
      // - JSON: { "machine_id": "SBP2T101", "event": "PERSON_IN" } or { "command": "PERSON_IN" }
      const isFootfallCsv = (parts.length >= 2 && (secondPartUpper === 'PERSON_IN' || secondPartUpper === 'PERSON-IN')) ||
                            firstPartUpper === 'PERSON_IN' ||
                            firstPartUpper === 'PERSON-IN';
      const isFootfallJson = parsedJson && (
        String(parsedJson.event || '').toUpperCase() === 'PERSON_IN' ||
        String(parsedJson.command || '').toUpperCase() === 'PERSON_IN' ||
        String(parsedJson.action || '').toUpperCase() === 'PERSON_IN' ||
        parsedJson.footfall === 1 || parsedJson.person_in === true
      );

      if (isFootfallCsv || isFootfallJson) {
        const mId = machineInfo.id;
        const canonicalId = machineInfo.name;
        const updatedMachineVisits = await pool.transaction(async client => {
          const result = await client.query(
            "UPDATE machines SET visits=COALESCE(visits,0)+1,status='Active',last_seen=CURRENT_TIMESTAMP WHERE id=$1 RETURNING visits",
            [mId]);
          await client.query('INSERT INTO footfall_history (machine_name,machine_id) VALUES ($1,$2)', [canonicalId,mId]);
          return result.rows[0].visits;
        });

        // 5. Emit real-time WebSocket notifications
        const footfallPayload = {
          machineId: canonicalId,
          machineName: canonicalId,
          machineIdNum: mId,
          roId: machineInfo.ro_id,
          omcId: machineInfo.omc_id,
          visits: updatedMachineVisits,
          timestamp: new Date().toISOString()
        };

        if (io) {
          io.to(rooms).emit('footfall_update', footfallPayload);
        }

        console.log(`🚶 Footfall Event: [${canonicalId}] -> Machine Total Visits: ${updatedMachineVisits}`);
        logger.info(`[MQTT Footfall] PERSON_IN event processed for ${canonicalId} (Visits: ${updatedMachineVisits})`);
        return;
      }

      // ── Step 2: Handle LWT / Machine Status Messages ───────────────────────
      // Supports:
      // - Topic: petroleum/iot/status/SBP2T101 with payload 'Running' / 'OFFLINE'
      // - Topic: petroleum with payload 'SBP2T101,Running' or 'SBP2T101,OFFLINE' or 'SBP2T101,STATUS,Active'
      // - JSON: { "machine_id": "SBP2T101", "status": "Running" }
      const isLiveJson = parsedJson && ['temperature','temp','live_temp','water','water_level','live_water','humidity','hum','live_humidity','voc','voc_gas','odour','odor','live_odour','nh3','live_nh3','h2s','live_h2s','smoke','smoke_level','live_smoke','mq2'].some(key => key in parsedJson);
      const isStatusTopic = topic.startsWith('petroleum/iot/status/') || topic.endsWith('/status');
      const isStatusCsv = (parts.length === 2 && ['ONLINE', 'OFFLINE', 'RUNNING', 'ACTIVE', 'INACTIVE'].includes(String(parts[1] || '').trim().toUpperCase())) ||
                          (parts.length >= 3 && String(parts[1] || '').trim().toUpperCase() === 'STATUS');
      const isStatusJson = parsedJson && parsedJson.status !== undefined && !isLiveJson;

      if (isStatusTopic || isStatusCsv || isStatusJson) {
        let rawStatus = '';
        if (isStatusJson) {
          rawStatus = String(parsedJson.status);
        } else if (isStatusCsv) {
          rawStatus = parts.length >= 3 ? parts[2] : parts[1];
        } else {
          rawStatus = payload;
        }

        const canonicalId = machineInfo.name;
        const isOffline = rawStatus.toUpperCase() === 'OFFLINE' || rawStatus.toUpperCase() === 'INACTIVE';
        const status = isOffline ? 'Inactive' : 'Active';
        await pool.query('UPDATE machines SET status = $1, last_seen = CURRENT_TIMESTAMP WHERE id = $2', [status, machineInfo.id]);

        const statusPayload = { machineId: canonicalId, status };
        if (io) {
          io.to(rooms).emit('machine_status_update', statusPayload);
        }
        console.log(`📡 Machine Status: [${canonicalId}] -> ${status}`);
        logger.info(`[MQTT Status] Machine ${canonicalId} is now ${status}`);
        return;
      }

      // ── Step 3: Parse Telemetry Payload (LIVE_DATA) ────────────────────────
      // Format 1 (CSV with ID): SBP2T101,LIVE_DATA,28,45,55,30,12,8
      // Format 2 (CSV without ID): LIVE_DATA,28,45,55,30,12,8 (machineId from topic)
      // Format 3 (JSON): { "machine_id": "SBP2T101", "temperature": 28, "water": 45, "humidity": 55, "odour": 30, "nh3": 12, "h2s": 8 }
      const isLiveCsv = parts.length >= 2 && (firstPartUpper === 'LIVE_DATA' || secondPartUpper === 'LIVE_DATA');

      if (isLiveCsv || isLiveJson) {
        let rawTemp, rawWater, rawHum, rawOdour, rawNh3, rawH2s, rawSmoke;

        if (isLiveJson) {
          rawTemp = parsedJson.temperature ?? parsedJson.temp ?? parsedJson.live_temp;
          rawHum = parsedJson.humidity ?? parsedJson.hum ?? parsedJson.live_humidity;
          rawOdour = parsedJson.voc ?? parsedJson.voc_gas ?? parsedJson.odour ?? parsedJson.odor ?? parsedJson.live_odour;
          rawNh3 = parsedJson.nh3 ?? parsedJson.live_nh3;
          rawH2s = parsedJson.h2s ?? parsedJson.live_h2s;
          rawSmoke = parsedJson.smoke ?? parsedJson.smoke_level ?? parsedJson.live_smoke ?? parsedJson.mq2;

          const jWater = parsedJson.water ?? parsedJson.water_level ?? parsedJson.live_water;
          if (jWater === 0 || jWater === '0' || String(jWater).toLowerCase() === 'low') {
            rawWater = 'Low';
          } else if (jWater === 1 || jWater === '1' || String(jWater).toLowerCase() === 'normal') {
            rawWater = 'Normal';
          } else {
            rawWater = jWater;
          }
        } else {
          // If parts[1] is LIVE_DATA, data starts at index 2. If parts[0] is LIVE_DATA, data starts at index 1.
          const offset = (secondPartUpper === 'LIVE_DATA') ? 2 : 1;
          const dataParts = parts.slice(offset).map(p => p.trim());

          // Check if water level is added at the end per Rahul Sir's specification:
          // "Water level will be added as 1 or 0 in existing string at the end"
          // "1 is normal"
          // "0 is low level"
          const lastDataPart = String(dataParts[dataParts.length - 1] || '').trim();
          const isWaterVal = (v) => {
            const s = String(v || '').trim().toLowerCase();
            return s === '0' || s === '1' || s === 'normal' || s === 'low' || s === 'empty';
          };
          const hasExplicitWaterMarker = (v) => {
            const s = String(v || '').trim().toLowerCase();
            return s.includes('%') || s === 'normal' || s === 'low' || s === 'empty';
          };
          const isWaterAtEnd = (dataParts.length >= 6) && isWaterVal(lastDataPart);

          if (dataParts.length >= 7) {
            // Supports both:
            // Format A: temp,hum,voc,nh3,h2s,smoke,water_level
            // Format B: temp,hum,voc,nh3,h2s,water_level,smoke
            rawTemp = dataParts[0];
            rawHum = dataParts[1];
            rawOdour = dataParts[2];
            rawNh3 = dataParts[3];
            rawH2s = dataParts[4];
            if (hasExplicitWaterMarker(dataParts[1])) {
              rawWater = dataParts[1];
              rawHum = dataParts[2];
              rawOdour = dataParts[3];
              rawNh3 = dataParts[4];
              rawH2s = dataParts[5];
              rawSmoke = dataParts[6];
            } else if (isWaterVal(dataParts[6])) {
              rawSmoke = dataParts[5];
              rawWater = (lastDataPart === '1' || lastDataPart.toLowerCase() === 'normal') ? 'Normal' : 'Low';
            } else if (isWaterVal(dataParts[5])) {
              rawWater = (String(dataParts[5]).trim() === '1' || String(dataParts[5]).toLowerCase() === 'normal') ? 'Normal' : 'Low';
              rawSmoke = dataParts[6];
            } else {
              rawWater = dataParts[1];
              rawHum = dataParts[2];
              rawOdour = dataParts[3];
              rawNh3 = dataParts[4];
              rawH2s = dataParts[5];
              rawSmoke = dataParts[6];
            }
          } else if (dataParts.length === 6 && isWaterAtEnd && !hasExplicitWaterMarker(dataParts[1])) {
            // New Hardware format: MachineID,LIVE_DATA,temp,hum,voc,nh3,h2s,water_level
            rawTemp = dataParts[0];
            rawHum = dataParts[1];
            rawOdour = dataParts[2];
            rawNh3 = dataParts[3];
            rawH2s = dataParts[4];
            rawWater = (lastDataPart === '1' || lastDataPart.toLowerCase() === 'normal') ? 'Normal' : 'Low';
            rawSmoke = null;
          } else if (dataParts.length === 5) {
            // Hardware format from petroleum topic without water: MachineID,LIVE_DATA,temp,hum,voc,nh3,h2s
            rawTemp = dataParts[0];
            rawHum = dataParts[1];
            rawOdour = dataParts[2];
            rawNh3 = dataParts[3];
            rawH2s = dataParts[4];
            rawWater = null;
            rawSmoke = null;
          } else if (dataParts.length === 6) {
            // Legacy / Simulator format with water at index 1: MachineID,LIVE_DATA,temp,water,hum,odour,nh3,h2s
            rawTemp = dataParts[0];
            rawWater = dataParts[1];
            rawHum = dataParts[2];
            rawOdour = dataParts[3];
            rawNh3 = dataParts[4];
            rawH2s = dataParts[5];
            rawSmoke = null;
          } else if (dataParts.length === 4) {
            // E.g.: SBP2T101,LIVE_DATA,27,80,45,15
            rawTemp = dataParts[0];
            rawWater = dataParts[1];
            rawHum = dataParts[2];
            rawOdour = dataParts[3];
            rawNh3 = null;
            rawH2s = null;
            rawSmoke = null;
          } else {
            rawTemp = dataParts[0] ?? null;
            rawHum = dataParts[1] ?? null;
            rawOdour = dataParts[2] ?? null;
            rawWater = null;
            rawNh3 = null;
            rawH2s = null;
            rawSmoke = null;
          }
        }

        const tempVal = measurement(rawTemp, -40, 100);
        const humVal = measurement(rawHum, 0, 100);
        const odourVal = measurement(rawOdour, 0, 100000);
        const nh3Val = measurement(rawNh3, 0, 100000);
        const h2sVal = measurement(rawH2s, 0, 100000);
        const smokeDangerLimit = (machineInfo.smoke_limit_danger !== undefined && machineInfo.smoke_limit_danger !== null && String(machineInfo.smoke_limit_danger).trim() !== '' && Number.isFinite(Number(machineInfo.smoke_limit_danger)))
          ? Number(machineInfo.smoke_limit_danger)
          : 300;
        const smokeLowLimit = (machineInfo.smoke_limit_low !== undefined && machineInfo.smoke_limit_low !== null && String(machineInfo.smoke_limit_low).trim() !== '' && Number.isFinite(Number(machineInfo.smoke_limit_low)))
          ? Number(machineInfo.smoke_limit_low)
          : 100;
        const smokeVal = /^(detected|high|smoke|danger|true)$/i.test(String(rawSmoke))
          ? smokeDangerLimit : measurement(rawSmoke, 0, 100000);
        const { status: waterStatus, numeric: waterNumeric } = waterReading(rawWater);
        if ([tempVal, humVal, odourVal, nh3Val, h2sVal, smokeVal, waterNumeric].every(v => v === null)) return;
        const temp = tempVal === null ? null : tempVal + '°C';
        const humidity = humVal === null ? null : humVal + '%';
        const odour = odourVal === null ? null : odourVal + ' PPM';

        // Update live machine readings in database
        const updateRes = await pool.query(
          `UPDATE machines 
           SET live_temp = $1, 
               live_water = $2, 
               live_humidity = $3, 
               live_odour = $4,
               live_nh3 = $5,
               live_h2s = $6,
               live_smoke = $7,
               status = 'Active',
               last_seen = CURRENT_TIMESTAMP
           WHERE id = $8`,
          [temp, waterStatus, humidity, odour, nh3Val, h2sVal, smokeVal, machineInfo.id]
        );
        if (!updateRes.rowCount) return;

        const canonicalId = machineInfo?.name || machineIdStr;
        const targetMachineId = machineInfo?.id;

        // ── Automated Sensor & Water Alert Lifecycle ──
        if (targetMachineId) {
          try {
            // 1. Water Level Alert
            if (waterStatus === 'Low' && machineInfo.water_level_trigger !== 'Disabled') {
              await ensureOpenAlert(io, rooms, targetMachineId, canonicalId, '%Water Level Low%', 'Low', 'Water Level Low - Refill required');
            } else if (waterStatus === 'Normal' || machineInfo.water_level_trigger === 'Disabled') {
              await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%Water Level Low%', 'Water Level Low - Refill required');
            }

            // 2. Odour / VOC Alert
            const odourDanger = numLimit(machineInfo.odour_limit_danger, 71);
            const odourMed = numLimit(machineInfo.odour_limit_medium, 60);
            if (odourVal !== null && odourVal >= odourDanger) {
              await ensureOpenAlert(io, rooms, targetMachineId, canonicalId, '%Dangerous Odour%', 'Danger', `Dangerous Odour level detected (${odourVal} PPM >= ${odourDanger} limit)`);
            } else if (odourVal !== null && odourVal < Math.min(odourDanger, odourMed)) {
              await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%Dangerous Odour%', 'Odour level normalized');
            }

            // 3. Ammonia (NH3) Alert
            const nh3Danger = numLimit(machineInfo.nh3_limit_danger, 50);
            const nh3Low = numLimit(machineInfo.nh3_limit_low, 25);
            if (nh3Val !== null && nh3Val >= nh3Danger) {
              await ensureOpenAlert(io, rooms, targetMachineId, canonicalId, '%Ammonia%', 'Danger', `Dangerous Ammonia (NH3) level detected (${nh3Val} PPM >= ${nh3Danger} limit)`);
            } else if (nh3Val !== null && nh3Val < Math.min(nh3Danger, nh3Low)) {
              await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%Ammonia%', 'Ammonia (NH3) level normalized');
            }

            // 4. Hydrogen Sulfide (H2S) Alert
            const h2sDanger = numLimit(machineInfo.h2s_limit_danger, 20);
            const h2sLow = numLimit(machineInfo.h2s_limit_low, 10);
            if (h2sVal !== null && h2sVal >= h2sDanger) {
              await ensureOpenAlert(io, rooms, targetMachineId, canonicalId, '%Hydrogen Sulfide%', 'Danger', `Dangerous Hydrogen Sulfide (H2S) level detected (${h2sVal} PPM >= ${h2sDanger} limit)`);
            } else if (h2sVal !== null && h2sVal < Math.min(h2sDanger, h2sLow)) {
              await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%Hydrogen Sulfide%', 'Hydrogen Sulfide (H2S) level normalized');
            }

            // 5. Temperature Alert (High Danger >= temp_limit_danger, Low Warning <= temp_limit_low)
            const tempDanger = numLimit(machineInfo.temp_limit_danger, 41);
            const tempMed = numLimit(machineInfo.temp_limit_medium, 38);
            const tempLow = numLimit(machineInfo.temp_limit_low, 20);
            if (tempVal !== null) {
              if (tempVal >= tempDanger) {
                await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%Low Temperature%', 'Low temperature cleared');
                await ensureOpenAlert(io, rooms, targetMachineId, canonicalId, '%High Temperature%', 'Danger', `High Temperature alert (${tempVal}°C >= ${tempDanger}°C limit)`);
              } else if (tempVal <= tempLow) {
                await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%High Temperature%', 'High temperature cleared');
                await ensureOpenAlert(io, rooms, targetMachineId, canonicalId, '%Low Temperature%', 'Low', `Low Temperature alert (${tempVal}°C <= ${tempLow}°C limit)`);
              } else {
                await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%Low Temperature%', 'Temperature normalized');
                if (tempVal < Math.min(tempDanger, tempMed)) {
                  await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%High Temperature%', 'Temperature normalized');
                }
              }
            }

            // 6. Humidity Alert (High Danger >= humidity_limit_danger, Low Warning <= humidity_limit_low)
            const humDanger = numLimit(machineInfo.humidity_limit_danger, 76);
            const humMed = numLimit(machineInfo.humidity_limit_medium, 70);
            const humLow = numLimit(machineInfo.humidity_limit_low, 35);
            if (humVal !== null) {
              if (humVal >= humDanger) {
                await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%Low Humidity%', 'Low humidity cleared');
                await ensureOpenAlert(io, rooms, targetMachineId, canonicalId, '%High Humidity%', 'Danger', `High Humidity alert (${humVal}% >= ${humDanger}% limit)`);
              } else if (humVal <= humLow) {
                await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%High Humidity%', 'High humidity cleared');
                await ensureOpenAlert(io, rooms, targetMachineId, canonicalId, '%Low Humidity%', 'Low', `Low Humidity alert (${humVal}% <= ${humLow}% limit)`);
              } else {
                await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%Low Humidity%', 'Humidity normalized');
                if (humVal < Math.min(humDanger, humMed)) {
                  await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%High Humidity%', 'Humidity normalized');
                }
              }
            }

            // 7. Smoke Sensor Alert Lifecycle (Danger >= smokeDangerLimit, Warning >= smokeLowLimit, Resolve < smokeLowLimit)
            if (smokeVal !== null) {
              if (smokeVal >= smokeDangerLimit) {
                await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%Elevated Smoke%', 'Smoke warning escalated to Danger');
                await ensureOpenAlert(io, rooms, targetMachineId, canonicalId, '%Dangerous Smoke%', 'Danger', `Dangerous Smoke detected (${smokeVal} PPM >= ${smokeDangerLimit} PPM limit)`);
              } else if (smokeVal >= smokeLowLimit) {
                await ensureOpenAlert(io, rooms, targetMachineId, canonicalId, '%Elevated Smoke%', 'Low', `Elevated Smoke alert (${smokeVal} PPM >= ${smokeLowLimit} PPM limit)`);
              } else {
                await resolveAlertByPattern(io, rooms, targetMachineId, canonicalId, '%Smoke%', 'Smoke cleared');
              }
            }
          } catch (wAlertErr) {
            logger.error(`[Alert Lifecycle Error]: ${wAlertErr.message}`);
          }
        }

        await pool.query(
          `INSERT INTO telemetry_history (machine_name,temperature,water,humidity,odour,nh3,h2s,smoke)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [canonicalId,tempVal,waterNumeric,humVal,odourVal,nh3Val,h2sVal,smokeVal]);

        // Real-time WebSocket broadcast strictly routed to tenant rooms
        const telemetryBroadcast = {
          machineId: canonicalId,
          rawMachineId: machineIdStr,
          temperature: temp,
          water: waterStatus,
          waterLevel: waterStatus === null ? null : Number(waterStatus === 'Normal'),
          humidity: humidity,
          odour: odour,
          nh3: nh3Val,
          h2s: h2sVal,
          smoke: smokeVal,
          timestamp: new Date().toISOString()
        };

        if (io) {
          io.to(rooms).emit('live_data_update', telemetryBroadcast);

          const statusPayload = { machineId: canonicalId, status: 'Active' };
          io.to(rooms).emit('machine_status_update', statusPayload);
        }

        console.log(`✅ Telemetry saved for ${canonicalId}: Temp=${temp}, Hum=${humidity}, VOC=${odour}, NH3=${nh3Val}, H2S=${h2sVal}, Smoke=${smokeVal}, Water=${waterStatus} (${waterStatus === 'Normal' ? '1-Normal' : '0-Low'})`);
        logger.info(`[MQTT Processed] Telemetry updated for ${machineIdStr} (Topic: ${topic})`);
        return;
      }

      const isExplicitAlert = (firstPartUpper === 'ALERT' && parts.length >= 2) ||
                              (parts.length >= 3 && secondPartUpper === 'ALERT') ||
                              (parsedJson && (parsedJson.alert || parsedJson.alertMessage));

      // ── Step 4: Handle SET_WIFI / Remote WiFi Configuration ────────────────
      if (!isExplicitAlert && (payload.includes('SET_WIFI') || payload.includes('WIFI:') || (parsedJson && (parsedJson.wifi_name || parsedJson.ssid)))) {
        let ssid = '';

        if (parsedJson) {
          ssid = parsedJson.wifi_name || parsedJson.ssid || '';
        } else if (payload.includes('SET_WIFI:')) {
          const afterColon = payload.split('SET_WIFI:')[1] || '';
          const commaIdx = afterColon.indexOf(',');
          ssid = (commaIdx !== -1 ? afterColon.substring(0, commaIdx) : afterColon).trim();
        } else if (payload.includes('SET_WIFI,')) {
          const sub = payload.split('SET_WIFI,')[1].split(',');
          ssid = sub[0]?.trim() || '';
        } else if (payload.includes('WIFI:')) {
          const afterWifi = payload.split('WIFI:')[1] || '';
          ssid = afterWifi.split(',')[0]?.trim() || '';
        }

        if (ssid) {
          await pool.query(
            'UPDATE machines SET wifi_name = $1 WHERE id = $2',
            [ssid, machineInfo.id]
          );
          logger.info(`[MQTT WiFi] Updated WiFi credentials for ${machineIdStr}: SSID="${ssid}"`);

          const canonicalId = machineInfo.name;
          if (io) {
            const wifiPayload = { machineId: canonicalId, wifiName: ssid };
            io.to(rooms).emit('machine_wifi_update', wifiPayload);
          }
        }
        return;
      }

      // ── Step 5: Handle ALERT Messages ─────────────────────────────────────
      // Format 1: SBP2T101,ALERT,Water Level Low
      // Format 2: ALERT,Water Level Low (with machineId from topic)
      // Format 3: JSON: { "machine_id": "SBP2T101", "alert": "High Temperature Detected" }
      const isAlert = isExplicitAlert || (topic.startsWith('petroleum/iot/alerts/') && payload.length > 0 && !parsedJson);

      if (isAlert) {
        let alertMsg = '';
        if (parsedJson) {
          alertMsg = parsedJson.alert || parsedJson.alertMessage || parsedJson.message || 'Alert Triggered';
        } else if (secondPartUpper === 'ALERT') {
          alertMsg = parts.slice(2).join(',').trim();
        } else if (firstPartUpper === 'ALERT') {
          alertMsg = parts.slice(1).join(',').trim();
        } else {
          alertMsg = payload;
        }

        const mId = machineInfo.id;
        const canonicalId = machineInfo.name;

        // Prevent duplicate active alerts for this machine
        const existing = await pool.query(
          `SELECT id FROM alerts WHERE machine_id = $1 AND message = $2 AND status != 'Resolved'`,
          [mId, alertMsg]
        );

        if (existing.rows.length === 0) {
          const isLow = alertMsg.toLowerCase().includes('low') || alertMsg.toLowerCase().includes('moderate');
          const severity = isLow ? 'Low' : 'Danger';

          await pool.query(
            `INSERT INTO alerts (machine_id, severity, message, status) VALUES ($1, $2, $3, 'Open')`,
            [mId, severity, alertMsg]
          );

          const alertPayload = {
            machineId: canonicalId,
            alertMessage: alertMsg,
            severity: severity,
            timestamp: new Date().toISOString()
          };

          if (io) {
            io.to(rooms).emit('new_alert', alertPayload);
          }

          console.log(`⚠️ Alert Created: [${canonicalId}] -> ${alertMsg} (${severity})`);
          logger.info(`[MQTT Alert Created] ${canonicalId}: ${alertMsg} (${severity})`);
        }
      }
    } catch (err) {
      logger.error(`[MQTT Process Error]: ${err.message}`);
    }
  });

  return mqttClient;
};

const getMqttClient = () => mqttClient;

const publishMachineCommand = (machineName, commandStr) => {
  if (!mqttClient || !mqttClient.connected) {
    logger.warn(`[MQTT] Cannot publish command to ${machineName}: MQTT client not connected`);
    return false;
  }
  try {
    const payload = commandStr.startsWith(machineName) ? commandStr : `${machineName},${commandStr}`;
    mqttClient.publish('petroleum/iot/commands/' + machineName, payload, { qos: 1 }, (err) => {
      if (err) {
        logger.error(`[MQTT Publish Error] ${machineName}: ${err.message}`);
      } else {
        logger.info('[MQTT] Command published to ' + machineName);
      }
    });
    return true;
  } catch (err) {
    logger.error(`[MQTT Publish Error]: ${err.message}`);
    return false;
  }
};

module.exports = initMqtt;
module.exports.getMqttClient = getMqttClient;
module.exports.publishMachineCommand = publishMachineCommand;
