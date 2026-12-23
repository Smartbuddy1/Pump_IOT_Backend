"""Exercise the normal HTTP and MQTT flows against a disposable local stack."""
import argparse
import getpass
import json
import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener, ProxyHandler

ROOT = Path(__file__).resolve().parents[1]
HTTP = build_opener(ProxyHandler({}))
FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def binary(name, directory=None):
    path = shutil.which(name, path=directory) if directory else shutil.which(name)
    if not path:
        raise RuntimeError(f"Missing {name}. Set PG_BIN or MOSQUITTO_BIN to its binary directory.")
    return path


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_for(check, message):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        try:
            if check():
                return
        except (URLError, ConnectionError):
            pass
        time.sleep(0.1)
    raise AssertionError(message)


def run_test(tmp, stack, local_review=False):
    pg_bin = os.getenv("PG_BIN")
    broker_bin = os.getenv("MOSQUITTO_BIN")
    pgctl = binary("pg_ctl", pg_bin)
    pg, broker, api = free_port(), free_port(), free_port()
    if local_review:
        api = 5000  # SmartBuddy_Mobile/app/run-local.ps1 forwards this port.
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", api))
        # Keep the simulated broker port offline and reserved. No real machines.
        reserved = stack.enter_context(socket.socket())
        reserved.bind(("127.0.0.1", 0))
        broker = reserved.getsockname()[1]
    data = tmp / "pg"
    app = tmp / "app"
    app.mkdir()
    for folder in ["config","controllers","middlewares","routes","services","utils","validators"]:
        shutil.copytree(ROOT / folder, app / folder)
    for file in ["init_db.js","server.js"]:
        shutil.copy2(ROOT / file, app / file)
    (app / "tools").mkdir()
    review_tool = app / "tools" / "prepare_play_review.js"
    shutil.copy2(ROOT / "tools" / review_tool.name, review_tool)
    password = secrets.token_urlsafe(24)
    serial = "TESTOMC001"
    pushes = tmp / "pushes.jsonl"
    pushes.touch()
    env = dict(os.environ, NODE_PATH=str(ROOT / "node_modules"), NODE_ENV="test",
               FCM_ENABLED="true", TEST_PUSH_FILE=str(pushes), GOOGLE_CLOUD_PROJECT="demo-omc",
               HOST="127.0.0.1", PORT=str(api), DB_HOST="127.0.0.1", DB_PORT=str(pg),
               DB_NAME="postgres", DB_USER="omc_test", DB_PASSWORD=password, DATABASE_URL="",
               PGPASSWORD=password, DB_SSL="false", JWT_SECRET=secrets.token_hex(32),
               JWT_REFRESH_SECRET=secrets.token_hex(32), MQTT_USERNAME="omc-service",
               MQTT_PASSWORD=password, MQTT_BROKER=f"mqtt://127.0.0.1:{broker}",
               BOOTSTRAP_ADMIN_USERNAME="9000000001", BOOTSTRAP_ADMIN_PASSWORD=password)

    def command(args, **options):
        return subprocess.run(args, env=env, cwd=tmp, check=True, timeout=60,
                              creationflags=FLAGS, **options)

    def provision(*args, value=""):
        output = command([binary("node"), review_tool, *args], input=value, text=True, stdout=subprocess.PIPE).stdout
        assert not value or value not in output
        return json.loads(output.splitlines()[-1])

    def start(args, cwd):
        log = stack.enter_context((tmp / (Path(args[0]).stem + ".log")).open("w"))
        process = subprocess.Popen(args, cwd=cwd, env=env, stdout=log, stderr=log, creationflags=FLAGS)
        def stop():
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
        stack.callback(stop)
        return process

    pwfile = tmp / "init-password"
    pwfile.write_text(password)
    command([binary("initdb", pg_bin), "-D", data, "-U", "omc_test", "--auth=scram-sha-256",
             "--pwfile", pwfile, "--no-sync", "-E", "UTF8", "--locale=C"], stdout=subprocess.DEVNULL)
    pwfile.unlink()
    command([pgctl, "-D", data, "-l", tmp / "postgres.log", "-w", "-o",
             f"-h 127.0.0.1 -p {pg} -c timezone=UTC", "start"], stdout=subprocess.DEVNULL)
    stack.callback(command, [pgctl, "-D", data, "-w", "-m", "fast", "stop"], stdout=subprocess.DEVNULL)
    if local_review:
        env["FCM_ENABLED"] = "false"
        command([binary("node"), app / "init_db.js"], stdout=subprocess.DEVNULL)
        secret = getpass.getpass("Choose a temporary local password (16-72 printable ASCII characters, no spaces): ")
        created = provision("--create", env["DB_NAME"], value=secret)
        server = start([binary("node"), "server.js"], app)

        def ready_to_review():
            if server.poll() is not None:
                raise RuntimeError("Local server stopped. Check port 5000 and installed dependencies.")
            try:
                HTTP.open(f"http://127.0.0.1:{api}/api/health", timeout=2).close()
            except HTTPError as response:
                with response:
                    return response.code == 503 and json.load(response).get("database") == "ready"
            return False

        wait_for(ready_to_review, "Local review database did not start")
        print(f"Local review only on 127.0.0.1:{api}. MQTT and push are off.")
        print(f"Username {created['username']}  |  Machine ID for Scan {created['prefix']}002")
        input("Keep this window open during testing. Press Enter to stop and discard the test data. ")
        return
    passwords = tmp / "passwords"
    for user in ["omc-service", serial]:
        command([binary("mosquitto_passwd", broker_bin), "-H", "sha512-pbkdf2", *([] if passwords.exists() else ["-c"]),
                 "-b", passwords, user, password], stdout=subprocess.DEVNULL)
    conf = tmp / "broker.conf"
    conf.write_text(f"listener {broker} 127.0.0.1\nallow_anonymous false\npassword_file {passwords.as_posix()}\n"
                    f"acl_file {(ROOT / 'mosquitto/acl').as_posix()}\n")
    broker_args = [binary("mosquitto", broker_bin), "-c", conf]
    broker_process = start(broker_args, tmp)
    start([binary("node"), "--require", ROOT / "test/capturePush.cjs", "server.js"], app)

    def request(path, body=None, token=None, method=None, status=200, cookie=None):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        if cookie:
            headers["Cookie"] = cookie
        req = Request(f"http://127.0.0.1:{api}" + path,
                      data=json.dumps(body).encode() if body is not None else None,
                      headers=headers, method=method)
        try:
            res = HTTP.open(req, timeout=4)
        except HTTPError as err:
            res = err
        with res:
            payload = json.loads(res.read() or b"{}")
            assert res.status == status, (path, res.status, payload.get("data") if res.status == 422 else payload.get("message"))
            return payload, res.headers.get("Set-Cookie", "").split(";")[0]

    def call(path, **kwargs):
        return request("/api/v1" + path, **kwargs)[0].get("data")

    def ready():
        try:
            return request("/api/health")[0]["success"]
        except AssertionError:
            return False

    wait_for(ready, "Database initialization or authenticated MQTT subscription failed")
    admin = call("/auth/login", body={"username":"9000000001","password":password})["token"]
    omc = call("/omc", body=dict(name="Test OMC",location="Test",contact="9000000002",
                                  contact_password=password), token=admin,status=201)
    ro = call("/ro", body=dict(name="Test RO",omc_id=omc["id"],location="Test",contact="9000000003",
                                contact_password=password), token=admin,status=201)
    login, cookie = request("/api/v1/auth/login", {"username":"9000000003","password":password})
    manager = login["data"]["token"]
    qr = call("/manuals", body={"machineId":serial}, token=admin,status=201)["qr_token"]
    call("/manuals/verify?token=" + qr, token=manager)
    call("/machines",body=dict(name="MISMATCH",ro_id=ro["id"],qrToken=qr),token=manager,status=400)
    machine = call("/machines",body=dict(name=serial,ro_id=ro["id"],status="Active",qrToken=qr,
                                         temp_limit_danger="30"),token=manager,status=201)
    call("/feedback/public", body={"machineId":serial,"rating":5},status=201)
    assert len(call("/feedback", token=manager)) == 1
    assert call("/feedback?machineId=OTHER_SERIAL", token=manager) == []
    assert len(call("/feedback?machineId=" + serial.lower() + "&rating=5", token=manager)) == 1
    assert len(call("/feedback?machineId=" + str(machine["id"]), token=manager)) == 1
    call("/feedback/machine/UNKNOWN",status=404)

    def publish(message, topic="telemetry"):
        command([binary("mosquitto_pub",broker_bin), "-h","127.0.0.1","-p",str(broker),
                 "-u",serial,"-P",password,"-t",f"petroleum/iot/{topic}/{serial}","-m",message])
    publish(serial+",PERSON_IN")
    publish(json.dumps({"machine_id":serial,"temperature":31}))
    wait_for(lambda: len(call("/analytics/readings",token=manager)) == 1, "Telemetry missing")
    reading = call("/analytics/readings",token=manager)[0]
    assert reading["humidity"] is None and reading["water"] is None
    assert call("/machines",token=manager)[0]["visits"] == 1
    assert any("Temperature" in row["message"] for row in call("/alerts",token=manager))
    assert call("/analytics/dashboard-stats",token=manager)["todayUsers"] == 1
    assert len(call("/analytics/footfall-readings?roId="+str(ro["id"]),token=admin)) == 1
    assert len(call("/analytics/history?omcId="+str(omc["id"]),token=admin)) == 7
    assert len(call("/analytics/sensor-reports",token=manager)) == 1
    assert len(call("/analytics/footfall-reports",token=manager)) == 1
    call("/auth/register",body=dict(username="testoperator",password=password,role="Operator",
                                    ro_id=ro["id"]),token=admin,status=201)
    operator = call("/auth/login",body=dict(username="testoperator",password=password))["token"]
    assert call("/machines",token=operator)[0]["id"] == machine["id"]
    other = call("/omc", body=dict(name="Other OMC",location="Test",contact="9000000004",
                                   contact_password=password),token=admin,status=201)
    other_ro = call("/ro",body=dict(name="Other RO",omc_id=other["id"],location="Test",
                                    contact="9000000005",contact_password=password),token=admin,status=201)
    other_manager = call("/auth/login",body=dict(username="9000000005",password=password))["token"]
    assert call("/machines",token=other_manager) == []
    assert call("/feedback?machineId=" + serial, token=other_manager) == []
    assert call("/analytics/dashboard-stats",token=other_manager)["todayUsers"] == 0
    assert call("/alerts",token=other_manager) == []
    own_admin = call("/auth/login",body=dict(username="9000000002",password=password))["token"]
    call("/machines/"+str(machine["id"]),method="PUT",token=own_admin,status=403,
         body=dict(name=serial,ro_id=other_ro["id"],status="Active"))
    publish("OFFLINE", "status")
    wait_for(lambda: call("/machines", token=manager)[0]["status"] == "Inactive", "Missing offline event")
    assert call("/analytics/dashboard-stats", token=manager)["todayUsers"] == 1
    for endpoint in ("readings", "footfall-readings", "footfall-reports", "sensor-reports"):
        assert len(call("/analytics/" + endpoint, token=manager)) == 1, endpoint

    broker_process.terminate()
    broker_process.wait(timeout=5)
    wait_for(lambda: not ready(), "Health did not detect the lost MQTT connection")
    assert request("/api/health", status=503)[0]["mqtt"] == "disconnected"
    start(broker_args, tmp)
    wait_for(ready, "MQTT subscription did not recover")
    publish(serial + ",LIVE_DATA,26,55%,17,2,3,0")
    wait_for(lambda: len(call("/analytics/readings", token=manager)) == 2, "No telemetry after reconnect")
    row = call("/analytics/readings", token=manager)[0]
    assert [float(row[key]) for key in ("temp","humidity","vocGas","nh3","h2s","water")] == [26,55,17,2,3,10]
    assert call("/machines", token=manager)[0]["status"] == "Active"
    print("Passed feedback filtering, offline history, MQTT reconnect and CSV telemetry.")

    if os.getenv("OMC_BROWSER_TEST") == "1":
        frontend = ROOT.parent / "Pump_IOT_Frontend"
        browser_env = dict(env, OMC_TEST_API=f"http://127.0.0.1:{api}", OMC_TEST_PASSWORD=password,
                           OMC_TEST_MQTT_PORT=str(broker), OMC_TEST_PUBLISHER=binary("mosquitto_pub",broker_bin))
        browser = subprocess.run([binary("node"),"test/dashboard.mjs"],cwd=frontend,env=browser_env,
                       timeout=90,creationflags=FLAGS,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
                       text=True)
        print(browser.stdout, flush=True)
        browser.check_returncode()
        login, cookie = request("/api/v1/auth/login", {"username":"9000000003","password":password})
        manager = login["data"]["token"]
    # Work through both smoke boundaries, including repeat readings and a
    # downgrade. A single machine must never show two current smoke levels.
    from datetime import datetime
    def captured():
        return [json.loads(line) for line in pushes.read_text().splitlines()]

    device = {"fid": "f" + "A" * 21, "urgentOnly": True}
    call("/alerts/device", body=device, token=operator, status=403)
    call("/alerts/device", body=dict(device, fid="invalid"), token=manager, status=400)
    call("/alerts/device", body=device, token=manager)
    call("/alerts/device", body=dict(device, fid="f" + "B" * 21), token=other_manager)
    for smoke, expected in [(150, ["Low"]), (355, ["Danger"]), (355, ["Danger"]),
                            (150, ["Low"]), (0, [])]:
        previous = call("/analytics/readings", token=manager)[0]["id"]
        publish(json.dumps({"machine_id": serial, "smoke": smoke}))
        wait_for(lambda: call("/analytics/readings", token=manager)[0]["id"] != previous,
                 "Smoke sample missing")
        wait_for(lambda: [a["severity"] for a in call("/alerts", token=manager)
                          if "Smoke" in a["message"] and a["status"] != "Resolved"] == expected,
                 f"Unexpected smoke level after {smoke}")
        seen = datetime.fromisoformat(call("/machines", token=manager)[0]["last_seen"].replace("Z", "+00:00"))
        timestamp = datetime.fromisoformat(call("/analytics/readings", token=manager)[0]["timestamp"])
        assert abs((seen - timestamp).total_seconds()) < 10, (seen, timestamp)
    print("Passed smoke transitions, duplicate suppression and machine/readings time consistency.")
    wait_for(lambda: len(captured()) >= 1, "No push for urgent smoke alert")
    call("/alerts/device", body=dict(device, urgentOnly=False), token=manager)
    sample = dict(machine_id=machine["id"], severity="Low", message="Maintenance requested")
    call("/alerts", body=sample, token=manager, status=201)
    wait_for(lambda: len(captured()) >= 2, "No push for low priority alert after opt-in")
    call("/alerts/device", body={"fid": None}, token=manager)
    call("/alerts", body=dict(sample, severity="Danger"), token=manager, status=201)
    # Exercise updates using the normal dashboards' roles and required fields.
    call("/machines/"+str(machine["id"]),method="PUT",token=admin,
         body=dict(name=serial, ro_id=ro["id"], status="Active", temp_limit_danger="40"))
    call("/ro/"+str(ro["id"]),method="PUT",token=admin,
         body=dict(name="Renamed RO",omc_id=omc["id"],location="Test",contact="9000000003",status="Active"))
    call("/omc/"+str(omc["id"]),method="PUT",token=admin,
         body=dict(name="Renamed OMC",location="Test",contact="9000000002",status="Active"))
    assert call("/machines",token=operator)[0]["ro_name"] == "Renamed RO"
    assert len(call("/machines",token=manager)) == 1
    request("/api/v1/auth/logout",{},cookie=cookie)
    request("/api/v1/machines",token=manager,status=401)
    call("/omc/"+str(omc["id"]),method="PUT",token=admin,
         body=dict(name="Renamed OMC",location="Test",contact="9000000002",status="Inactive"))
    request("/api/v1/machines",token=operator,status=401)
    call("/machines/"+str(machine["id"]),method="DELETE",token=admin)
    call("/ro/"+str(ro["id"]),method="DELETE",token=admin)
    call("/omc/"+str(omc["id"]),method="DELETE",token=admin)
    assert call("/omc",token=admin)[0]["id"] == other["id"]
    sent = captured()
    assert [m["android"]["priority"] for m in sent] == ["high", "normal"], sent
    assert all(m["fid"] == device["fid"] and m["data"] == {"kind": "outlet-alert"} for m in sent)
    print("Passed simulated push delivery, outlet isolation, urgency, duplicate filtering and opt-out.")
    print("Passed startup, login, registration, assignment, feedback, authenticated telemetry, alerts, reports, logout and deletion.")

    # The same app and auth routes must work with a separate training outlet.
    reporting_paths = [
        "/machines", "/alerts", "/feedback", "/analytics/dashboard-stats", "/analytics/history",
        "/analytics/readings", "/analytics/sensor-reports", "/analytics/footfall-reports",
        "/analytics/footfall-readings",
    ]
    baseline = {path: call(path, token=admin) for path in reporting_paths}
    secret = secrets.token_urlsafe(24)
    assert provision("--check")["status"] == "NOT CREATED"
    created = provision("--create", env["DB_NAME"], value=secret)
    assert created["status"] == "CREATED"
    assert provision("--create", env["DB_NAME"], value=secrets.token_urlsafe(24))["status"] == "EXISTS"
    prefix = created["prefix"]
    assert provision("--check")["prefix"] == prefix
    credentials = dict(username=created["username"], password=secret)
    def registrations():
        query = ("SELECT count(*) FROM outlet_push_devices d JOIN users u ON d.user_id=u.id "
                 "WHERE u.username='hw_play_review'")
        return int(command([binary("psql", pg_bin), "-X", "-h", "127.0.0.1", "-p", str(pg),
                            "-U", env["DB_USER"], "-d", env["DB_NAME"], "-Atc", query],
                           text=True, stdout=subprocess.PIPE).stdout.strip())

    first_login, old_cookie = request("/api/v1/auth/login", body=credentials)
    first = first_login["data"]
    assert first["user"]["role"] == "RO Manager"
    review_device = {"fid": "c" + "Q" * 21, "urgentOnly": False}
    call("/alerts/device", token=first["token"], body=review_device)
    assert registrations() == 1
    next_login, review_cookie = request("/api/v1/auth/login", body=credentials)
    review = next_login["data"]["token"]
    assert registrations() == 0
    call("/alerts/device", token=review, body=review_device)
    request("/api/v1/auth/logout", {}, cookie=old_cookie)
    request("/api/v1/auth/logout", {}, token=first["token"], status=204)
    assert registrations() == 1
    call("/machines", token=first["token"], status=401)
    outlets = call("/ro", token=review)
    assert len(outlets) == 1 and outlets[0]["name"] == "Training Outlet"
    assert len(call("/omc", token=review)) == 1
    assert [m["name"] for m in call("/machines", token=review)] == [prefix + "001"]
    assert len(call("/feedback", token=review)) == 1
    assert len(call("/alerts", token=review)) == 1
    assert len(call("/analytics/readings", token=review)) == 7
    assert call("/analytics/sensor-reports", token=review)
    assert call("/analytics/footfall-reports", token=review)
    call("/feedback/machine/" + prefix + "001", status=404)
    call("/feedback/public", body=dict(machineId=prefix + "001", rating=5), status=404)
    call("/manuals/verify?machineId=OTHER_SERIAL", token=review, status=403)
    call("/manuals/verify?token=" + qr, token=review, status=403)
    call("/machines", body=dict(name="OTHER_SERIAL"), token=review, status=403)
    call("/ro/" + str(outlets[0]["id"]), method="PUT", token=review, body=dict(name="Changed"), status=403)
    target = prefix + "002"
    assert call("/manuals/verify?machineId=" + target, token=review)["valid"]
    assignment = dict(name=target, fromQrScan=True, type="Dispenser", status="Inactive",
                      ro_id=other_ro["id"], wifiName="", wifiPassword="")
    call("/machines", body=dict(assignment, wifiName="training", wifiPassword="unused"), token=review, status=403)
    linked = call("/machines", body=assignment, token=review, status=201)
    assert linked["ro_id"] == outlets[0]["id"]
    call("/machines/" + str(linked["id"]), token=admin, method="PUT",
         body=dict(name=target, ro_id=other_ro["id"], status="Active"), status=403)
    call("/alerts", body=dict(machine_id=linked["id"], severity="Low", message="Training alert"),
         token=review, status=404)
    for path, expected in baseline.items():
        assert call(path, token=admin) == expected, "Training changed business reporting at " + path
    print("Passed unchanged business totals across nine endpoints and blocked public feedback for training.")
    call("/manuals/verify?machineId=" + target, token=review, status=409)
    assert call("/manuals/verify?machineId=" + prefix + "003", token=review)["valid"]
    assert not any(m["name"].startswith(prefix) for m in call("/machines", token=other_manager))
    request("/api/v1/auth/logout", {}, cookie=review_cookie)
    assert registrations() == 0
    final_login = call("/auth/login", body=credentials)["token"]
    call("/alerts/device", token=final_login, body=review_device)
    request("/api/v1/auth/logout", {}, token=final_login, status=204)
    assert registrations() == 0
    call("/machines", token=final_login, status=401)
    print("Passed device cleanup on re-login, cookie and bearer logout, and protection against late logout.")
    print("Passed training provisioning, repeated login, outlet isolation, reports, serial and Wi-Fi restrictions.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--review-local", action="store_true", help="Run a temporary local outlet for the Android debug app")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="omc-test-") as temp, ExitStack() as stack:
        run_test(Path(temp), stack, local_review=args.review_local)
