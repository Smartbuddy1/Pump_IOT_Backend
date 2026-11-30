#!/bin/sh
set -eu
cd "$(dirname "$0")"
sudo apt-get update
sudo apt-get install -y mosquitto mosquitto-clients
sudo install -m 640 -o root -g mosquitto acl /etc/mosquitto/omc-acl
sudo touch /etc/mosquitto/omc-passwords
sudo chown root:mosquitto /etc/mosquitto/omc-passwords
sudo chmod 640 /etc/mosquitto/omc-passwords
sudo mosquitto_passwd -H sha512-pbkdf2 /etc/mosquitto/omc-passwords omc-service
# The distribution's main configuration already declares logging and persistence.
sudo tee /etc/mosquitto/conf.d/petroleum-iot.conf >/dev/null <<'CONF'
listener 1883 0.0.0.0
allow_anonymous false
password_file /etc/mosquitto/omc-passwords
acl_file /etc/mosquitto/omc-acl
CONF
sudo systemctl enable mosquitto
sudo systemctl restart mosquitto
sudo systemctl is-active mosquitto
