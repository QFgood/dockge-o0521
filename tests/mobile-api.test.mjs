import { createServer, get as httpGet } from "node:http";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Readable } from "node:stream";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import express from "express";
import jwt from "jsonwebtoken";
import { R } from "redbean-node";
import { io } from "socket.io-client";
import { WebSocket } from "ws";
import { AppUpdateService } from "../backend/app-update.ts";
import { outboundHttpsAgent, outboundProxyURL } from "../backend/outbound-proxy.ts";
import { MobileApiRouter } from "../backend/routers/mobile-api-router.ts";
import { Database } from "../backend/database.ts";
import { DashboardConfigStore } from "../backend/dashboard/config.ts";
import { DockgeServer } from "../backend/dockge-server.ts";
import { verifyLoginTotp } from "../backend/login-totp.ts";
import { declaredPorts, MobileStackReader, parseInspectedContainers } from "../backend/mobile-stacks.ts";
import { NotificationChannel } from "../backend/notifications/channel.ts";
import { NotificationsStore } from "../backend/notifications/store.ts";
import { generatePasswordHash } from "../backend/password-hash.ts";
import { Settings } from "../backend/settings.ts";
import { cpuUsage, parseMeminfo } from "../backend/system-stats.ts";

const exec = promisify(execFile);
const login = { username: "cloudtest", password: "CloudTest1234!" };

function currentTotp(secret, now = Date.now()) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(now / 30000)));
    const hash = createHmac("sha1", secret).update(counter).digest();
    const offset = hash.at(-1) & 0xf;
    return String((hash.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, "0");
}

test("outbound proxy priority and remote SOCKS DNS", () => {
    const http = outboundProxyURL({ HTTP_PROXY: "http://router:7890" });
    assert.equal(http.protocol, "http:");
    assert.equal(outboundHttpsAgent(http).constructor.name, "HttpsProxyAgent");
    for (const scheme of ["socks5", "socks5h"]) {
        const url = outboundProxyURL({
            DOCKGE_OUTBOUND_PROXY: `${scheme}://user:p%40ss@nas:7891`,
            ALL_PROXY: "http://ignored:7890",
            HTTPS_PROXY: "https://ignored:7890",
        });
        assert.equal(url.protocol, "socks5h:");
        assert.equal(url.username, "user");
        assert.equal(decodeURIComponent(url.password), "p@ss");
        assert.equal(outboundHttpsAgent(url).shouldLookup, false);
    }
    assert.equal(outboundProxyURL({ ALL_PROXY: "socks5h://nas:7891", HTTPS_PROXY: "http://ignored" }).hostname, "nas");
    assert.equal(outboundProxyURL({ HTTPS_PROXY: "https://nas", HTTP_PROXY: "http://ignored" }).protocol, "https:");
    assert.equal(outboundProxyURL({}), undefined);
    assert.throws(() => outboundProxyURL({ HTTP_PROXY: "ftp://bad.invalid" }), /Invalid Dockge outbound proxy/);
});

test("CPU deltas, Linux available memory, and the legacy TOTP secret format", () => {
    const cpu = (user, idle) => ({ model: "fixture", speed: 1, times: { user, idle, nice: 0, sys: 0, irq: 0 } });
    assert.equal(cpuUsage([cpu(1000, 1000)], [cpu(1001, 1002)]), 33.3);
    assert.equal(cpuUsage([cpu(1000, 1000)], [cpu(1000, 1000)]), 0);
    assert.equal(cpuUsage([cpu(1000, 1000)], []), 0);
    assert.deepEqual(parseMeminfo("MemTotal: 2000 kB\nMemFree: 10 kB\nMemAvailable: 1200 kB\n"),
        { total: 2048000, available: 1228800 });
    assert.equal(parseMeminfo("MemTotal: 2000 kB\nMemFree: 10 kB\n"), null);
    assert.equal(verifyLoginTotp("287082", "12345678901234567890", 59000), true);
    assert.equal(verifyLoginTotp("287082", "12345678901234567890", 120000), false);
    assert.equal(verifyLoginTotp("x", "12345678901234567890", 59000), false);
});

test("Docker inspect reads service labels and structured port bindings", () => {
    const parsed = parseInspectedContainers(JSON.stringify([{
        Name: "/scout-web-1", Config: { Labels: { "com.docker.compose.service": "web" } },
        State: { Status: "running" },
        NetworkSettings: { Ports: {
            "3000/tcp": [{ HostIp: "0.0.0.0", HostPort: "3004" }, { HostPort: "0" }],
            "80/tcp": null, "53/udp": [{ HostPort: "1053" }],
        } },
    }]));
    assert.deepEqual(parsed[0].ports, [
        { service: "web", hostPort: 3004, containerPort: 3000, protocol: "tcp" },
        { service: "web", hostPort: 1053, containerPort: 53, protocol: "udp" },
    ]);
    assert.throws(() => parseInspectedContainers("{}"));
});

test("Compose declarations include explicit publishes and port ranges", () => {
    assert.deepEqual(declaredPorts({ services: { web: { ports: [
        "[::1]:8080:80", "8081-8082:81-82", "80", "0:80", { published: 9000, target: 53, protocol: "udp" },
    ] } } }, "nas.test"), [
        { service: "web", hostPort: 8080, containerPort: 80, protocol: "tcp" },
        { service: "web", hostPort: 8081, containerPort: 81, protocol: "tcp" },
        { service: "web", hostPort: 8082, containerPort: 82, protocol: "tcp" },
        { service: "web", hostPort: 9000, containerPort: 53, protocol: "udp" },
    ]);
});

test("notification writes serialize, survive reopen, retain 200 and preserve corrupt files", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "dockge-notices-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new NotificationsStore(dir);
    const pushed = await Promise.all(Array.from({ length: 205 }, (_, index) => store.push({
        title: String(index), body: "", sourceId: "system", level: "info",
    })));
    assert.equal(new Set(pushed.map((item) => item.id)).size, 205);
    const reopened = new NotificationsStore(dir);
    const { items, unreadCount } = await reopened.list(205);
    assert.equal(unreadCount, 200);
    assert.equal(items.length, 200);
    assert.equal(items[0].title, "204");
    assert.equal(items.at(-1).title, "5");
    assert.equal(await reopened.read([items[0].id], false), 199);
    assert.equal(await reopened.delete(items[0].id), true);
    assert.deepEqual(await readdir(dir), ["notifications.json"]);
    const file = path.join(dir, "notifications.json");
    await writeFile(file, "{broken");
    await assert.rejects(reopened.push({ title: "fail", body: "", sourceId: "system", level: "info" }));
    assert.equal(await readFile(file, "utf8"), "{broken");
});

test("the built-in publisher keeps the same generated token across instances", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "dockge-channel-test-"));
    const old = process.env.DOCKGE_NOTIFY_TOKEN;
    delete process.env.DOCKGE_NOTIFY_TOKEN;
    t.after(async () => {
        if (old === undefined) delete process.env.DOCKGE_NOTIFY_TOKEN; else process.env.DOCKGE_NOTIFY_TOKEN = old;
        await rm(dir, { recursive: true, force: true });
    });
    const store = new NotificationsStore(dir);
    const origin = new URL("https://nas.local:8443");
    const channel = new NotificationChannel(dir, store);
    const [first, second] = await Promise.all([channel.register(origin, "jwt"), channel.register(origin, "jwt")]);
    assert.deepEqual(first, second);
    assert.equal(first.ntfyUrl, "https://nas.local:8443/ntfy");
    assert.equal(first.token, "jwt");
    assert.equal(first.wsUrl, "wss://nas.local:8443/ntfy/dockdesk,mediary-scout,system/ws");
    assert.equal(first.publishToken.length, 64);
    assert.equal((await stat(path.join(dir, "notify-token"))).mode & 0o777, 0o600);
    const reopened = new NotificationChannel(dir, store);
    assert.equal(await reopened.accepts(first.publishToken), true);
    assert.equal(await reopened.accepts("unrecognized"), false);
});

test("Mobile API over HTTP with the original Web and Socket.IO routes", { timeout: 60000 }, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "dockge-mobile-test-"));
    const dataDir = path.join(dir, "data");
    const stacksDir = path.join(dir, "stacks");
    const bin = path.join(dir, "bin");
    const externalDir = path.join(dir, "external-config");
    const dockerLog = path.join(dir, "docker.log");
    const notifyToken = "fixture-notify-token";
    const original = {};
    const vars = {
        NODE_ENV: "development",
        DOCKGE_DATA_DIR: dataDir,
        DOCKGE_STACKS_DIR: stacksDir,
        DOCKGE_NOTIFY_TOKEN: notifyToken,
        DOCKGE_SSL_KEY: "",
        DOCKGE_SSL_CERT: "",
        DOCKGE_TEST_DOCKER_LOG: dockerLog,
        DOCKGE_TEST_EXTERNAL_COMPOSE: path.join(externalDir, "compose.yaml"),
        DOCKGE_TEST_NODE: process.execPath,
        DOCKGE_TEST_DOCKER_FIXTURE: fileURLToPath(new URL("./fixtures/mobile-docker.mjs", import.meta.url)),
        PATH: bin + path.delimiter + process.env.PATH,
    };
    for (const [key, value] of Object.entries(vars)) {
        original[key] = process.env[key];
        process.env[key] = value;
    }
    let server;
    const processEvents = ["uncaughtException", "unhandledRejection"];
    const processListeners = new Map(processEvents.map((event) => [event, process.listeners(event)]));
    t.after(async () => {
        if (server) {
            await new Promise((resolve) => server.io.close(resolve));
            Settings.stopCacheCleaner();
            await Database.close();
        }
        for (const [event, originalListeners] of processListeners) {
            for (const listener of process.listeners(event)) {
                if (!originalListeners.includes(listener)) process.removeListener(event, listener);
            }
        }
        for (const [key, value] of Object.entries(original)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        await rm(dir, { recursive: true, force: true });
    });

    await mkdir(path.join(stacksDir, "dashboard-demo"), { recursive: true });
    await mkdir(path.join(stacksDir, "stopped"), { recursive: true });
    await mkdir(bin);
    await mkdir(externalDir);
    await writeFile(path.join(externalDir, "compose.yaml"),
        'services:\n  web:\n    image: nginx\n    ports:\n      - "${WEB_PORT}:80"\n');
    await writeFile(path.join(externalDir, ".env"), "WEB_PORT=18500\n");
    await copyFile(new URL("./fixtures/dashboard-demo/compose.yaml", import.meta.url),
        path.join(stacksDir, "dashboard-demo/compose.yaml"));
    await writeFile(path.join(stacksDir, "stopped", "compose.yaml"),
        'services:\n  web:\n    image: nginx\n    ports:\n      - "${HOST_PORT}:8080"\n      - target: 53\n        published: 1053\n        protocol: udp\n');
    await writeFile(path.join(stacksDir, "stopped", ".env"), "HOST_PORT=18100\n");
    await writeFile(path.join(bin, "docker"),
        '#!/bin/sh\nexec "$DOCKGE_TEST_NODE" "$DOCKGE_TEST_DOCKER_FIXTURE" "$@"\n', { mode: 0o700 });

    server = new DockgeServer();
    server.indexHTML = "<!doctype html><title>Dockge Web fixture</title>";
    server.initDataDir();
    await Database.init(server);
    server.jwtSecret = (await server.initJWTSecret()).value;
    server.needSetup = true;
    server.httpServer.listen(0, "127.0.0.1");
    await once(server.httpServer, "listening");
    const address = server.httpServer.address();
    const base = "http://127.0.0.1:" + address.port;

    const request = async (route, { method = "GET", body, token, headers = {} } = {}) => {
        const response = await fetch(base + "/api" + route, {
            method,
            headers: {
                ...(token ? { Authorization: "Bearer " + token } : {}),
                ...(body === undefined ? {} : { "Content-Type": "application/json" }),
                ...headers,
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const json = response.status === 204 ? null : await response.json();
        return { status: response.status, json, headers: response.headers };
    };

    await t.test("public discovery exposes only the Dockge identity and listening port", async () => {
        const discovered = await request("/discover");
        assert.equal(discovered.status, 200);
        assert.deepEqual(discovered.json, {
            ok: true,
            service: "dockge-o0521",
            name: hostname(),
            port: address.port,
        });
    });

    await t.test("existing Web SPA and dashboard Socket.IO smoke test", async () => {
        assert.equal(await (await fetch(base + "/")).text(), server.indexHTML);
        assert.equal(await (await fetch(base + "/compose/dashboard-demo")).text(), server.indexHTML);
        const result = await exec(process.execPath, ["tests/cloud-smoke.mjs"], {
            env: { ...process.env, DOCKGE_TEST_URL: base },
            timeout: 15000,
        });
        assert.match(result.stdout, /Cloud smoke test passed/);
    });

    let token;
    let userId;
    await t.test("JSON CORS preflight, auth and no SPA catch-all for API routes", async () => {
        const preflight = await request("/notifications/push", {
            method: "OPTIONS", headers: { Origin: "https://dockdesk.example" },
        });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
        assert.match(preflight.headers.get("access-control-allow-headers"), /Authorization/);
        for (const [route, method] of [
            ["/auth/me", "GET"], ["/stacks", "GET"], ["/system/stats", "GET"], ["/dashboard", "GET"],
            ["/notifications", "GET"], ["/notifications/read", "POST"],
            ["/notifications/push", "POST"], ["/notifications/unknown", "DELETE"],
            ["/notifications/channel/register", "POST"], ["/notifications/channel/test", "POST"],
        ]) {
            const blocked = await request(route, { method });
            assert.equal(blocked.status, 401, route);
            assert.deepEqual(blocked.json, { ok: false, msg: "authInvalidToken" });
        }
        assert.equal((await request("/does-not-exist")).status, 404);
        assert.equal((await request("/auth/login", { method: "POST", body: {} })).status, 400);
        assert.equal((await request("/auth/login", { method: "POST", body: { ...login, password: "wrong" } })).status, 401);
        const auth = await request("/auth/login", { method: "POST", body: login });
        assert.equal(auth.status, 200);
        assert.equal(auth.json.ok, true);
        assert.equal(auth.json.tokenRequired, false);
        token = auth.json.token;
        userId = auth.json.user.id;
        assert.deepEqual(auth.json.user, { id: userId, username: login.username });
        const identity = await request("/auth/me", { token });
        assert.deepEqual(identity.json, {
            ok: true, version: server.packageJSON.version, primaryHostname: "127.0.0.1",
            user: { id: userId, username: login.username },
        });
        const incorrectHash = jwt.sign({ username: login.username, h: "stale" }, server.jwtSecret);
        const bad = [ "bad-token", incorrectHash, jwt.sign({ username: "ghost", h: "abc" }, server.jwtSecret) ];
        for (const jwt of bad) {
            assert.deepEqual((await request("/auth/me", { token: jwt })).json, { ok: false, msg: "authInvalidToken" });
        }
        const large = await request("/auth/login", { method: "POST", body: { ...login, password: "x".repeat(1024 * 1024) } });
        assert.equal(large.status, 413);
        const badJson = await fetch(base + "/api/auth/login", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: "{bad",
        });
        assert.equal(badJson.status, 400);
        assert.equal((await badJson.json()).ok, false);
    });

    await t.test("LAN login issues the standard JWT and rejects public peers and forwarded clients", async (context) => {
        const app = express();
        const listener = createServer(app);
        const previousSwitch = process.env.DOCKGE_LAN_AUTO_LOGIN;
        let peer = "::ffff:192.168.9.4";
        // Set the peer only in this fixture, at the same socket property used in production.
        app.use((req, _res, next) => {
            Object.defineProperty(req.socket, "remoteAddress", { configurable: true, value: peer });
            next();
        });
        app.use(new MobileApiRouter().create(app, {
            config: server.config, httpServer: listener, jwtSecret: server.jwtSecret,
        }));
        listener.listen(0, "127.0.0.1");
        await once(listener, "listening");
        context.after(async () => {
            if (previousSwitch === undefined) delete process.env.DOCKGE_LAN_AUTO_LOGIN;
            else process.env.DOCKGE_LAN_AUTO_LOGIN = previousSwitch;
            await new Promise((resolve) => listener.close(resolve));
        });
        const lanUrl = `http://127.0.0.1:${listener.address().port}/api/auth/lan-login`;
        const signIn = (headers) => fetch(lanUrl, { method: "POST", headers });
        delete process.env.DOCKGE_LAN_AUTO_LOGIN;
        for (const localPeer of ["::ffff:192.168.9.4", "::ffff:c0a8:904", "192.168.9.4", "fd00::4", "fe80::4", "::1"]) {
            peer = localPeer;
            const result = await signIn({ "X-Forwarded-For": "192.168.9.5, 10.0.0.2", "X-Real-IP": "192.168.9.5" });
            assert.equal(result.status, 200);
            const session = await result.json();
            assert.equal(session.ok, true);
            assert.equal(session.authMode, "lan");
            assert.equal(session.username, login.username);
            assert.equal(jwt.verify(session.token, server.jwtSecret).username, login.username);
            assert.equal((await request("/auth/me", { token: session.token })).json.user.id, userId);
            assert.equal((await request("/notifications/channel/register", { token: session.token, method: "POST" })).status, 200);
        }
        for (const publicPeer of ["8.8.8.8", "::ffff:8.8.8.8", "2001:4860::1", "100.64.0.1"]) {
            peer = publicPeer;
            assert.equal((await signIn({ "X-Forwarded-For": "192.168.9.5" })).status, 403);
        }
        peer = "::ffff:192.168.9.4";
        for (const headers of [
            { "X-Forwarded-For": "192.168.9.5, 8.8.8.8" },
            { "X-Real-IP": "2001:4860::1" },
            { "X-Forwarded-For": "unknown" },
            { Forwarded: "for=8.8.8.8" },
            { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "remote.example" },
            { Origin: "https://remote.example", "Sec-Fetch-Site": "cross-site" },
        ]) {
            assert.equal((await signIn(headers)).status, 403);
        }
        process.env.DOCKGE_LAN_AUTO_LOGIN = "false";
        assert.equal((await signIn()).status, 403);
    });

    await t.test("authenticated APK relay streams redirects and retains two completed releases", async () => {
        const app = express();
        const listener = createServer(app);
        const fixture = { config: server.config, httpServer: listener, jwtSecret: server.jwtSecret };
        const apk = Buffer.from("PK fixture APK payload");
        let latest = "v0.1.11";
        const requests = [];
        const response = (statusCode, headers = {}, chunks = []) =>
            Object.assign(Readable.from(chunks), { statusCode, headers });
        const upstream = async (url, signal) => {
            requests.push(url.href);
            if (url.hostname === "api.github.com") {
                const tag = url.pathname.endsWith("/latest") ? latest : url.pathname.split("/").at(-1);
                const assets = ["arm64-v8a", "universal"].map((suffix) => {
                    const name = `DockDesk-${tag}-${suffix}.apk`;
                    return { name, size: apk.length,
                        browser_download_url: `https://github.com/QFgood/dead/releases/download/${tag}/${name}` };
                });
                return response(200, {}, [Buffer.from(JSON.stringify({
                    tag_name: tag, body: "Update notes", published_at: "2026-12-04T00:00:00Z",
                    assets: [...assets, { name: "SHA256SUMS.txt" }],
                }))]);
            }
            if (url.hostname === "github.com") {
                const tag = url.pathname.split("/").at(-2);
                return response(302, { location: `https://release-assets.githubusercontent.com/${tag}` });
            }
            async function* body() {
                yield apk.subarray(0, 4);
                if (url.pathname.endsWith("/v0.1.14")) {
                    await new Promise((resolve) => {
                        if (signal.aborted) return resolve();
                        signal.addEventListener("abort", resolve, { once: true });
                    });
                    return;
                }
                await setTimeout(10);
                yield apk.subarray(4);
            }
            return response(200, { "content-length": String(apk.length) }, body());
        };
        app.use(new MobileApiRouter((dir) => new AppUpdateService(dir, upstream, "QFgood/dead", "fixture-github-token")).create(app, fixture));
        listener.listen(0, "127.0.0.1");
        await once(listener, "listening");
        const origin = "http://127.0.0.1:" + listener.address().port;
        const auth = { Authorization: "Bearer " + token };
        const latestURL = origin + "/api/app-update/latest";
        try {
            assert.equal((await fetch(latestURL)).status, 401);
            assert.equal((await fetch(origin + "/api/app-update/download?tag=v0.1.11")).status, 401);
            assert.equal((await fetch(origin + "/api/app-update/download?tag=../secret", { headers: auth })).status, 400);
            const release = await (await fetch(latestURL, { headers: auth })).json();
            assert.deepEqual({
                ok: release.ok, tagName: release.tagName, version: release.version,
                releaseNotes: release.releaseNotes, publishedAt: release.publishedAt,
                assetName: release.assetName, assetSize: release.assetSize,
                downloadPath: release.downloadPath, directDownloadUrl: release.directDownloadUrl,
                cached: release.cached, proxyEnabled: release.proxyEnabled,
            }, {
                ok: true, tagName: latest, version: "0.1.11", releaseNotes: "Update notes",
                publishedAt: "2026-12-04T00:00:00Z", assetName: "DockDesk-v0.1.11-universal.apk",
                assetSize: apk.length, downloadPath: "/api/app-update/download?tag=v0.1.11",
                directDownloadUrl: "https://github.com/QFgood/dead/releases/download/v0.1.11/DockDesk-v0.1.11-universal.apk",
                cached: false, proxyEnabled: false,
            });
            assert.equal(release.assets.length, 2);
            assert.equal((await (await fetch(latestURL, { headers: auth })).json()).cached, false);
            assert.equal(requests.length, 1);

            const first = await fetch(origin + release.downloadPath, { headers: auth });
            assert.equal(first.status, 200);
            assert.equal(first.headers.get("content-type"), "application/vnd.android.package-archive");
            assert.equal(Number(first.headers.get("content-length")), apk.length);
            assert.equal(first.headers.get("x-dockdesk-apk-cache"), "MISS");
            assert.deepEqual(Buffer.from(await first.arrayBuffer()), apk);
            const hit = await fetch(origin + release.downloadPath + "&token=" + encodeURIComponent(token));
            assert.equal(hit.headers.get("x-dockdesk-apk-cache"), "HIT");
            assert.deepEqual(Buffer.from(await hit.arrayBuffer()), apk);
            assert.equal(requests.length, 3);

            for (const newer of ["v0.1.12", "v0.1.13"]) {
                latest = newer;
                const data = await (await fetch(latestURL + "?force=1", { headers: auth })).json();
                assert.equal(data.tagName, newer);
                const fresh = await fetch(origin + data.downloadPath, { headers: auth });
                assert.deepEqual(Buffer.from(await fresh.arrayBuffer()), apk);
            }
            const cachePath = path.join(dataDir, "apk-cache");
            let tags;
            for (let attempt = 0; attempt < 30; attempt++) {
                tags = (await readdir(cachePath)).sort();
                if (tags.length === 2 && tags[0] === "v0.1.12") break;
                await setTimeout(10);
            }
            assert.deepEqual(tags, ["v0.1.12", "v0.1.13"]);

            latest = "v0.1.14";
            const interrupted = await (await fetch(latestURL + "?force=1", { headers: auth })).json();
            const cancel = new AbortController();
            try {
                const partial = await fetch(origin + interrupted.downloadPath, { headers: auth, signal: cancel.signal });
                const reader = partial.body.getReader();
                assert.deepEqual(Buffer.from((await reader.read()).value), apk.subarray(0, 4));
            } finally {
                cancel.abort();
            }
            const incompletePath = path.join(cachePath, latest);
            let artifacts;
            for (let attempt = 0; attempt < 30; attempt++) {
                artifacts = await readdir(incompletePath);
                if (artifacts.length === 0) break;
                await setTimeout(10);
            }
            assert.deepEqual(artifacts, []);
            assert.deepEqual((await readdir(cachePath)).sort(), ["v0.1.12", "v0.1.13", "v0.1.14"]);
        } finally {
            await new Promise((resolve) => listener.close(resolve));
        }
    });

    await t.test("APK metadata falls back to GitHub web on rate limits and downloads without API quota", async (context) => {
        const repo = "QFgood/dead";
        const tag = "v0.1.16";
        const name = `DockDesk-${tag}-universal.apk`;
        const downloadPath = `/${repo}/releases/download/${tag}/${name}`;
        const apk = Buffer.from("PK web fixture APK");
        const requests = [];
        let apiStatus = 403;
        const upstream = async (url, _signal, headers) => {
            requests.push({ host: url.hostname, path: url.pathname, headers });
            const response = (statusCode, responseHeaders = {}, body = "") =>
                Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers: responseHeaders });
            if (url.hostname === "api.github.com") {
                if (apiStatus !== 200) {
                    return response(apiStatus, {}, '{"message":"API rate limit exceeded"}');
                }
                return response(200, { etag: 'W/"release"' }, JSON.stringify({
                    tag_name: tag, body: "API notes", assets: [{
                        name, size: apk.length, browser_download_url: `https://github.com${downloadPath}`,
                    }],
                }));
            }
            switch (url.pathname) {
                case `/${repo}/releases/latest`:
                    return response(302, { location: `https://github.com/${repo}/releases/tag/${tag}` });
                case `/${repo}/releases/expanded_assets/${tag}`:
                    return response(200, {}, [
                        `<a href="${downloadPath}">${name}</a>`,
                        `<a href="https://example.test${downloadPath.replace("universal", "outside")}">Outside</a>`,
                        `<a href="${downloadPath.replace(tag + "/", "v0.0.1/")}">Old</a>`,
                        `<a href="${downloadPath.replace(name, "SHA256SUMS.txt")}">SHA</a>`,
                    ].join(""));
                case `/${repo}/releases.atom`:
                    return apiStatus === 429 ? response(502) : response(200, {}, `<feed><entry>
                        <id>tag:github.com,2008:Repository/42/${tag}</id>
                        <updated>2026-12-05T00:00:00Z</updated>
                        <content type="html">&lt;p&gt;Web notes&lt;/p&gt;</content>
                    </entry></feed>`);
                case downloadPath:
                    return response(302, { location: "https://release-assets.githubusercontent.com/fixture.apk" });
                case "/fixture.apk":
                    return response(200, {}, apk);
                default:
                    assert.fail("Unexpected GitHub URL " + url.href);
            }
        };
        const app = express();
        const listener = createServer(app);
        const data = await mkdtemp(path.join(tmpdir(), "dockge-web-release-"));
        context.after(async () => {
            await new Promise((resolve) => listener.close(resolve));
            await rm(data, { recursive: true, force: true });
        });
        const fixture = { config: server.config, httpServer: listener, jwtSecret: server.jwtSecret };
        app.use(new MobileApiRouter(() => new AppUpdateService(data, upstream, repo, "fixture-token")).create(app, fixture));
        listener.listen(0, "127.0.0.1");
        await once(listener, "listening");
        const origin = `http://127.0.0.1:${listener.address().port}`;
        const headers = { Authorization: "Bearer " + token };
        const latest = (force = false) => fetch(origin + "/api/app-update/latest" + (force ? "?force=1" : ""), { headers });
        const result = await latest();
        assert.equal(result.status, 200);
        const metadata = await result.json();
        assert.equal(metadata.tagName, tag);
        assert.equal(metadata.assetName, name);
        assert.equal(metadata.downloadPath, `/api/app-update/download?tag=${tag}`);
        assert.equal(metadata.directDownloadUrl, `https://github.com${downloadPath}`);
        assert.equal(metadata.releaseNotes, "Web notes");
        assert.equal(metadata.publishedAt, "2026-12-05T00:00:00Z");
        assert.equal(metadata.assetSize, 0);
        assert.equal(metadata.assets.length, 1);
        assert.equal(requests[0].headers.Authorization, "Bearer fixture-token");
        assert.deepEqual(requests.slice(1).map((request) => request.path), [
            `/${repo}/releases/latest`, `/${repo}/releases/expanded_assets/${tag}`, `/${repo}/releases.atom`,
        ]);
        assert.equal(requests.slice(1).some((request) => request.headers?.Authorization), false);
        await (await latest()).json();
        assert.equal(requests.length, 4);

        const fresh = await fetch(origin + metadata.downloadPath, { headers });
        assert.equal(fresh.headers.get("content-length"), null);
        assert.deepEqual(Buffer.from(await fresh.arrayBuffer()), apk);
        const hit = await fetch(origin + metadata.downloadPath, { headers });
        assert.equal(hit.headers.get("x-dockdesk-apk-cache"), "HIT");
        assert.equal(hit.headers.get("content-length"), String(apk.length));
        assert.deepEqual(Buffer.from(await hit.arrayBuffer()), apk);
        assert.equal(requests.slice(4).some((request) => request.host === "api.github.com" || request.headers?.Authorization), false);

        apiStatus = 429;
        const throttled = await (await latest(true)).json();
        assert.equal(throttled.tagName, tag);
        assert.equal(throttled.releaseNotes, "");
        assert.equal(throttled.assetSize, apk.length);
        assert.equal(throttled.cached, true);

        apiStatus = 200;
        assert.equal((await (await latest(true)).json()).releaseNotes, "API notes");
        apiStatus = 304;
        assert.equal((await (await latest(true)).json()).releaseNotes, "API notes");
        assert.equal(requests.at(-1).headers["If-None-Match"], 'W/"release"');

        const count = requests.length;
        const anonymous = new AppUpdateService(data, upstream, repo, "");
        assert.equal((await anonymous.latest()).assetName, name);
        assert.equal(requests.slice(count).some((request) => request.host === "api.github.com"), false);
    });

    await t.test("runtime ports, stopped declarations, external stacks and dashboard links", async () => {
        await Settings.set("primaryHostname", "nas.example");
        const store = new DashboardConfigStore(dataDir);
        const { config } = await store.load();
        const originalUrl = "http://127.0.0.1:18080";
        const idHash = createHash("sha256").update(originalUrl).digest("hex").slice(0, 24);
        const overrideKey = "stack:local:dashboard-demo:" + idHash;
        config.stackLinkOverrides[overrideKey] = { hidden: true };
        config.manualLinks.push({
            id: "manual:mobile", name: "Alternate", stackName: "dashboard-demo", url: "https://nas.example/web", groupId: "lan",
            source: "manual", enabled: true, order: 1, openInNewTab: true,
        });
        await store.save(config);
        const reply = await request("/stacks", { token });
        assert.equal(reply.status, 200);
        assert.equal(reply.json.primaryHostname, "nas.example");
        const byName = new Map(reply.json.stacks.map((stack) => [stack.name, stack]));
        const running = byName.get("dashboard-demo");
        assert.equal(running.runningContainers, 1);
        assert.equal(running.isManagedByDockge, true);
        assert.deepEqual(running.ports, [
            { service: "web", hostPort: 3004, containerPort: 3000, protocol: "tcp", url: "http://nas.example:3004" },
            { service: "web", hostPort: 18083, containerPort: 53, protocol: "udp", url: null },
        ]);
        assert.deepEqual(running.urls, ["https://nas.example/web"]);
        assert.deepEqual(running.services.web, [{ name: "dashboard-demo-web-1", status: "healthy" }]);
        assert.equal(byName.get("stopped").runningContainers, 0);
        assert.deepEqual(byName.get("stopped").ports, [
            { service: "web", hostPort: 18100, containerPort: 8080, protocol: "tcp", url: "http://nas.example:18100" },
            { service: "web", hostPort: 1053, containerPort: 53, protocol: "udp", url: null },
        ]);
        assert.equal(byName.get("external").isManagedByDockge, false);
        assert.equal(byName.get("external").runningContainers, 1);
        assert.deepEqual(byName.get("external").ports, [{ service: "web", hostPort: 18443, containerPort: 80, protocol: "tcp", url: "http://nas.example:18443" }]);
        assert.equal(byName.get("external-stopped").runningContainers, 0);
        assert.deepEqual(byName.get("external-stopped").ports, [{ service: "web", hostPort: 18500, containerPort: 80, protocol: "tcp", url: "http://nas.example:18500" }]);
        assert.deepEqual((await request("/dashboard", { token })).json, await store.load());
        assert.equal((await request("/auth/me", { token })).json.primaryHostname, "nas.example");
        config.stackLinkOverrides[overrideKey] = { hidden: false };
        await store.save(config);
        for (const hostname of [ "", "localhost", "127.0.0.1", "0.0.0.0" ]) {
            await Settings.set("primaryHostname", hostname);
            const res = await new Promise((resolve, reject) => {
                httpGet(base + "/api/stacks", {
                    headers: { Host: "192.168.1.10:5001", Authorization: "Bearer " + token },
                }, async (response) => {
                    try {
                        assert.equal(response.statusCode, 200);
                        response.setEncoding("utf8");
                        let body = "";
                        for await (const chunk of response) body += chunk;
                        resolve(JSON.parse(body));
                    } catch (error) {
                        reject(error);
                    }
                }).on("error", reject);
            });
            const stack = res.stacks.find((stack) => stack.name === "dashboard-demo");
            assert.equal(res.primaryHostname, "192.168.1.10");
            assert.equal(stack.ports[0].url, "http://192.168.1.10:3004");
            assert.ok(stack.urls.some((url) => new URL(url).origin === "http://192.168.1.10:18080"));
        }
        const commands = (await readFile(dockerLog, "utf8")).trim().split("\n").map(JSON.parse);
        assert.ok(commands.some((args) => args[0] === "ps" &&
            args.includes("-q") && args.includes("label=com.docker.compose.project=external")));
        assert.ok(commands.some((args) => args[0] === "inspect" && args.includes("123456789abc")));
        assert.deepEqual(byName.get("external").urls, ["http://nas.example:18443"]);
        assert.ok(commands.every((args) => !args.includes("logs")));
    });

    await t.test("Stack inspections share a five-command limit across clients", async () => {
        for (let index = 0; index < 6; index++) {
            const folder = path.join(stacksDir, "limit-" + index);
            await mkdir(folder);
            await writeFile(path.join(folder, "compose.yaml"), "services: {}\n");
        }
        const { config } = await new DashboardConfigStore(dataDir).load();
        let active = 0;
        let peak = 0;
        const reader = new MobileStackReader(async () => {
            active++;
            peak = Math.max(peak, active);
            await setTimeout(20);
            active--;
            return "[]";
        });
        const lists = await Promise.all([
            reader.list(server, "nas.example", config),
            reader.list(server, "nas.example", config),
        ]);
        assert.ok(lists.every((list) => list.length === 10));
        assert.equal(peak, 5);
    });

    await t.test("Linux stats and notifications read, push and delete", async () => {
        const stats = await request("/system/stats", { token });
        assert.equal(stats.status, 200);
        for (const field of ["cpuPercent", "memoryPercent"]) {
            assert.ok(stats.json[field] >= 0 && stats.json[field] <= 100);
            assert.equal(Math.round(stats.json[field] * 10) / 10, stats.json[field]);
        }
        assert.equal(stats.json.loadAvg.length, 3);
        assert.ok(stats.json.cpuCores > 0);
        assert.ok(stats.json.memoryTotalBytes >= stats.json.memoryUsedBytes);
        assert.ok(Number.isInteger(stats.json.uptimeSeconds));
        assert.ok(Number.isFinite(Date.parse(stats.json.timestamp)));

        assert.deepEqual((await request("/notifications", { token })).json, { ok: true, unreadCount: 0, items: [] });
        assert.equal((await request("/notifications", { token: notifyToken })).status, 401);
        assert.equal((await request("/notifications/read", { method: "POST", token: notifyToken, body: { all: true } })).status, 401);
        assert.equal((await request("/notifications/push", {
            method: "POST", token: "incorrect", body: { title: "Rejected", body: "Rejected" },
        })).status, 401);
        assert.equal((await request("/notifications/push", { method: "POST", token, body: {} })).status, 400);
        const first = await request("/notifications/push", {
            method: "POST", token: notifyToken, body: {
                sourceId: "scout", sourceName: "Scout", targetModuleId: "mediary_scout",
                title: "Ready", body: "Film arrived", level: "success",
            },
        });
        assert.equal(first.status, 201);
        assert.equal(first.json.item.source, "scout");
        assert.equal(first.json.item.moduleId, "mediary_scout");
        assert.equal(first.json.item.read, false);
        assert.equal((await request("/notifications/push", {
            method: "POST", token, body: { title: "Linux", body: "CPU recovered" },
        })).status, 201);
        const small = await request("/notifications?limit=1", { token });
        assert.equal(small.json.items.length, 1);
        assert.equal(small.json.items[0].source, "system");
        assert.equal(small.json.unreadCount, 2);
        assert.equal((await request("/notifications?limit=0", { token })).status, 400);
        const id = first.json.item.id;
        assert.equal((await request("/notifications/read", { method: "POST", token, body: { ids: [id] } })).json.unreadCount, 1);
        assert.equal((await request("/notifications/read", { method: "POST", token, body: { all: true } })).json.unreadCount, 0);
        assert.equal((await request("/notifications/" + id, { method: "DELETE", token })).status, 200);
        assert.equal((await request("/notifications/" + id, { method: "DELETE", token })).status, 404);
        assert.equal((await new NotificationsStore(dataDir).list(50)).items.length, 1);
    });

    await t.test("built-in ntfy shares the HTTP port, authenticates and broadcasts persisted messages", async (testContext) => {
        const baseWs = base.replace("http:", "ws:");
        const register = await request("/notifications/channel/register", { method: "POST", token });
        assert.equal(register.status, 200);
        assert.equal(register.json.builtIn, true);
        assert.equal(register.json.token, token);
        assert.equal(register.json.ntfyUrl, base + "/ntfy");
        assert.equal(register.json.publishToken, notifyToken);
        assert.deepEqual(register.json.topics, ["dockdesk", "mediary-scout", "system"]);

        async function connect(url, headers) {
            const socket = new WebSocket(url, { headers, handshakeTimeout: 5000 });
            const messages = [];
            socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
            await once(socket, "open");
            return { socket, messages };
        }
        async function nextMessage(messages, id) {
            for (let i = 0; i < 50; i++) {
                const message = messages.find((event) => event.event === "message" && event.id === id);
                if (message) return message;
                await setTimeout(20);
            }
            assert.fail("missing message " + id);
        }
        async function rejected(token) {
            const socket = new WebSocket(baseWs + "/ntfy/dockdesk/ws", {
                headers: token ? { Authorization: "Bearer " + token } : undefined,
                handshakeTimeout: 5000,
            });
            await assert.rejects(once(socket, "open"), /401/);
        }
        await rejected();
        await rejected(notifyToken);
        await rejected("invalid-jwt");

        assert.equal(new URL(register.json.sseUrl).pathname, "/ntfy/dockdesk,mediary-scout,system/sse");
        const rejectedSse = await fetch(register.json.sseUrl, {
            headers: { Authorization: "Bearer " + notifyToken },
        });
        assert.equal(rejectedSse.status, 401);
        const abortSse = new AbortController();
        testContext.after(() => abortSse.abort());
        const sseMessages = [];
        const sse = await fetch(register.json.sseUrl + "?auth=" + encodeURIComponent(token), {
            signal: abortSse.signal,
        });
        assert.equal(sse.status, 200);
        assert.match(sse.headers.get("content-type"), /^text\/event-stream/);
        const reading = (async () => {
            let pending = "";
            for await (const chunk of sse.body.pipeThrough(new TextDecoderStream())) {
                pending += chunk;
                const events = pending.split("\n\n");
                pending = events.pop();
                for (const event of events) {
                    if (event.startsWith("data: ")) sseMessages.push(JSON.parse(event.slice(6)));
                }
            }
        })().catch((error) => {
            if (!abortSse.signal.aborted) throw error;
        });

        const socketIo = io(base, {
            transports: ["websocket"],
            reconnection: false,
        });
        testContext.after(() => socketIo.close());
        await Promise.race([
            once(socketIo, "connect"),
            once(socketIo, "connect_error").then(([error]) => { throw error; }),
            setTimeout(5000, null, { ref: false }).then(() => { throw new Error("Socket.IO timeout"); }),
        ]);

        const first = await connect(register.json.wsUrl, { Authorization: "Bearer " + token });
        const filtered = await connect(baseWs + "/ntfy/system/ws?auth=" + encodeURIComponent(token));
        try {
            assert.equal((await fetch(base + "/ntfy/mediary-scout", { method: "POST", body: "anonymous" })).status, 401);
            const published = await fetch(base + "/ntfy/mediary-scout", {
                method: "POST",
                headers: {
                    Authorization: "Bearer " + notifyToken,
                    Title: "=?UTF-8?B?" + Buffer.from("巡影上新").toString("base64") + "?=",
                    Priority: "high",
                    Tags: "movie,up",
                },
                body: "新剧已上架",
            });
            assert.equal(published.status, 200);
            const payload = await published.json();
            assert.deepEqual(await nextMessage(first.messages, payload.id), payload);
            assert.equal(payload.title, "巡影上新");
            assert.equal(payload.priority, 4);
            assert.deepEqual(payload.tags, ["movie", "up"]);
            assert.ok(!filtered.messages.some((message) => message.id === payload.id));

            const reply = await request("/notifications/channel/test", { method: "POST", token });
            assert.equal(reply.status, 200);
            assert.equal(reply.json.historyStored, true);
            assert.equal((await nextMessage(first.messages, reply.json.messageId)).title, "DockDesk 通知通道已就绪");
            assert.deepEqual(await nextMessage(sseMessages, payload.id), payload);
            assert.equal((await nextMessage(sseMessages, reply.json.messageId)).title, "DockDesk 通知通道已就绪");
            assert.equal(socketIo.connected, true);
            const resumed = await connect(baseWs + "/ntfy/dockdesk,mediary-scout/ws?since=" + payload.id,
                { Authorization: "Bearer " + token });
            try {
                await nextMessage(resumed.messages, reply.json.messageId);
                assert.ok(!resumed.messages.some((message) => message.id === payload.id));
            } finally {
                resumed.socket.terminate();
            }

            const jsonPost = await fetch(base + "/ntfy/system", {
                method: "POST",
                headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
                body: JSON.stringify({ title: "System test", message: "JSON path", priority: 5 }),
            });
            assert.equal(jsonPost.status, 200);
            const jsonPayload = await jsonPost.json();
            assert.equal((await nextMessage(filtered.messages, jsonPayload.id)).priority, 5);
            const history = await request("/notifications", { token });
            const saved = history.json.items.find((item) => item.id === payload.id);
            assert.equal(saved.sourceName, "巡影 Scout");
            assert.equal(saved.targetModuleId, "mediary_scout");
            assert.equal(saved.level, "warning");
        } finally {
            first.socket.terminate();
            filtered.socket.terminate();
            socketIo.close();
            abortSse.abort();
            await reading;
        }
    });

    await t.test("2FA challenge, replay rejection, legacy Socket.IO tokens, disableAuth and revocation", async () => {
        const secret = "12345678901234567890";
        await R.exec("UPDATE user SET twofa_status = 1, twofa_secret = ? WHERE id = ?", [secret, userId]);
        assert.deepEqual((await request("/auth/login", { method: "POST", body: login })).json, { ok: false, tokenRequired: true });
        assert.equal((await request("/auth/login", { method: "POST", body: { ...login, token: "invalid" } })).status, 401);
        const payload = { ...login, token: currentTotp(secret) };
        const attempts = await Promise.all([
            request("/auth/login", { method: "POST", body: payload }),
            request("/auth/login", { method: "POST", body: payload }),
        ]);
        assert.deepEqual(attempts.map((result) => result.status).sort(), [200, 401]);
        const otpToken = attempts.find((result) => result.status === 200).json.token;
        const socket = io(base, { reconnection: false, timeout: 3000 });
        try {
            await once(socket, "connect");
            assert.equal((await socket.timeout(3000).emitWithAck("loginByToken", otpToken)).ok, true);
            assert.deepEqual(await socket.timeout(3000).emitWithAck("login", login), { tokenRequired: true });
            assert.equal((await socket.timeout(3000).emitWithAck("login", payload)).msg, "authInvalidToken");
            const nextCode = currentTotp(secret, Date.now() + 30000);
            const socketLogin = await socket.timeout(3000).emitWithAck("login", { ...login, token: nextCode });
            assert.equal(socketLogin.ok, true);
            assert.equal((await request("/auth/me", { token: socketLogin.token })).status, 200);
            assert.equal((await request("/auth/login", { method: "POST", body: { ...login, token: nextCode } })).status, 401);
        } finally {
            socket.close();
        }
        await R.exec("UPDATE user SET password = ? WHERE id = ?", [generatePasswordHash("NewTestPassword!"), userId]);
        assert.equal((await request("/auth/me", { token: otpToken })).status, 401);
        await Settings.set("disableAuth", true);
        assert.equal((await request("/auth/me")).json.user.username, login.username);
        assert.equal((await request("/notifications")).status, 200);
        await Settings.set("disableAuth", false);
        assert.equal((await request("/notifications")).status, 401);
    });
});
