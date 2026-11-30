const mqtt = require('mqtt');
require('dotenv').config();
const serial = process.env.SIMULATOR_MACHINE || process.env.MQTT_USERNAME;
if (!serial || serial !== process.env.MQTT_USERNAME || serial === 'omc-service') {
  throw new Error('Run the simulator with credentials for one registered device');
}
const client = mqtt.connect(process.env.MQTT_BROKER || 'mqtt://127.0.0.1:1883', {
  username: serial, password: process.env.MQTT_PASSWORD
});
const topic = 'petroleum/iot/telemetry/' + serial;
let timer;
client.on('connect', () => {
  let samples = 0;
  client.publish('petroleum/iot/status/' + serial, 'Running');
  clearInterval(timer);
  timer = setInterval(() => {
    const temperature = (24 + Math.random() * 11).toFixed(1);
    const humidity = (40 + Math.random() * 20).toFixed(1);
    client.publish(topic, [serial,'LIVE_DATA',temperature,humidity,25,2,1,20,1].join(','));
    if (++samples % 2 === 0) client.publish(topic, serial + ',PERSON_IN');
  }, 4000);
});
client.on('close', () => clearInterval(timer));
client.on('error', error => console.error(error.message));
