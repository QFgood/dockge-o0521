import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { accessHostname, isLocalAddress, object, parseInspectedContainers, runDocker } from "../mobile-stacks";
import type { Config } from "../util-server";
import type { NotificationsStore } from "./store";

const topics = [ "dockdesk", "mediary-scout", "system" ];
const testTitle = "DockDesk 通知通道已就绪";
const ntfyName = /(^|[^a-z0-9])ntfy($|[^a-z0-9])/i;
type Service = { project: string; hostPort: number; adminUrl: string; callback: string; secure: boolean };
type Tokens = { subscriber: string; scout: string; test: string };
type Provisioned = Service & Tokens;

export class ChannelError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

async function optionalFile(file: string) {
    try {
        return await readFile(file, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
        return "";
    }
}

async function savePrivate(file: string, value: string) {
    const temp = `${file}.${randomBytes(8).toString("hex")}`;
    try {
        await writeFile(temp, value, { mode: 0o600,
            flag: "wx" });
        await rename(temp, file);
    } finally {
        await unlink(temp).catch(() => {});
    }
}

function httpUrl(host: string, port: number, secure = false) {
    return new URL(`${secure ? "https" : "http"}://${accessHostname(host)}:${port}`);
}

function override(name: string) {
    const configured = process.env[name]?.trim();
    if (!configured) {
        return undefined;
    }
    try {
        const url = new URL(configured);
        if ([ "http:", "https:" ].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) {
            return url;
        }
    } catch {
        // Return a configuration error without disclosing credentials.
    }
    throw new ChannelError(503, `Invalid ${name}`);
}

function networks(container: unknown) {
    return object(object(object(container).NetworkSettings).Networks);
}

async function discover(config: Config, docker: typeof runDocker): Promise<Service> {
    const ids = (await docker([ "ps", "-q", "--filter", "label=com.docker.compose.project" ]))
        .split(/\s+/).filter((id) => /^[a-f0-9]{12,64}$/.test(id));
    const inspected: unknown = ids.length
        ? JSON.parse(await docker([ "inspect", "--type", "container", ...ids ])) : [];
    const containers = Array.isArray(inspected) ? inspected.map(object) : [];
    const labels = (item: Record<string, unknown>) => object(object(item.Config).Labels);
    const name = hostname();
    const instance: Record<string, unknown> = containers.find((item) => {
        return object(item.Config).Hostname === name ||
            (typeof item.Id === "string" && name.length >= 12 && item.Id.startsWith(name));
    }) ?? await docker([ "inspect", "--type", "container", hostname() ])
        .then((result) => object(JSON.parse(result)[0])).catch(() => ({}));

    const candidates = containers.flatMap((item) => {
        const { Image } = object(item.Config);
        const project = labels(item)["com.docker.compose.project"];
        const [ container ] = parseInspectedContainers(JSON.stringify([ item ]));
        if (typeof project !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(project) ||
            container?.state !== "running" ||
            ![ project, container.service, Image ].some((name) => typeof name === "string" && ntfyName.test(name))) {
            return [];
        }
        const bindings = object(object(item.NetworkSettings).Ports);
        const published = container.ports.filter((port) => {
            const entries = bindings[`${port.containerPort}/tcp`];
            return port.protocol === "tcp" && Array.isArray(entries) && entries.some((entry) => {
                const binding = object(entry);
                return Number(binding.HostPort) === port.hostPort &&
                    ![ "localhost", "127.0.0.1", "::1" ].includes(String(binding.HostIp ?? ""));
            });
        });
        const port = published.find((port) => port.containerPort === 80 || port.containerPort === 443) ?? published[0];
        return port ? [{ item,
            project,
            port }] : [];
    });
    const found = candidates.sort((a, b) => Number(ntfyName.test(b.port.service)) - Number(ntfyName.test(a.port.service)))[0];
    if (!found) {
        throw new ChannelError(503, "未发现运行中且已发布端口的 ntfy Stack");
    }

    const ownNetworks = networks(instance);
    const ntfyNetworks = networks(found.item);
    const shared = Object.keys(ownNetworks).find((name) =>
        isIP(String(object(ownNetworks[name]).IPAddress)) && isIP(String(object(ntfyNetworks[name]).IPAddress)));
    const gateway = (entries: Record<string, unknown>) =>
        Object.values(entries).map((entry) => String(object(entry).Gateway ?? "")).find((ip) => isIP(ip));
    const port = config.port ?? 5001;
    const secure = Boolean(config.sslCert && config.sslKey);
    const ownBindings = object(object(instance.NetworkSettings).Ports)[`${port}/tcp`];
    const ownPublished = Array.isArray(ownBindings)
        ? ownBindings.map(object).filter((binding) => ![ "127.0.0.1", "::1" ].includes(String(binding.HostIp)))
            .map((binding) => Number(binding.HostPort)).find((value) => Number.isInteger(value) && value > 0 && value <= 65535)
        : undefined;
    const ownHostNetwork = object(instance.HostConfig).NetworkMode === "host";
    const adminHost = shared ? String(object(ntfyNetworks[shared]).IPAddress) : gateway(ownNetworks) ?? "127.0.0.1";
    const admin = override("DOCKGE_NTFY_INTERNAL_URL") ??
        httpUrl(adminHost, shared ? found.port.containerPort : found.port.hostPort, found.port.containerPort === 443);
    const callbackHost = shared ? String(object(ownNetworks[shared]).IPAddress) : gateway(ntfyNetworks) ??
        (object(found.item.HostConfig).NetworkMode === "host" ? gateway(ownNetworks) ?? "127.0.0.1" : undefined);
    const callbackPort = shared || ownHostNetwork || !Object.keys(instance).length ? port : ownPublished;
    const callback = override("DOCKGE_NTFY_CALLBACK_URL") ??
        (callbackHost && callbackPort ? new URL("/api/notifications/push", httpUrl(callbackHost, callbackPort, secure)) : undefined);
    if (!callback) {
        throw new ChannelError(503, "无法找到 ntfy 可访问的 Dockge 回调地址");
    }
    return {
        project: found.project,
        hostPort: found.port.hostPort,
        adminUrl: admin.toString(),
        callback: callback.toString(),
        secure: found.port.containerPort === 443,
    };
}

export class NotificationChannel {
    private pending?: Promise<Provisioned>;
    private creatingSecret?: Promise<string>;

    constructor(private readonly config: Config, private readonly docker = runDocker, private readonly request = fetch) {}

    private async notifySecret(create: boolean): Promise<string> {
        const configured = process.env.DOCKGE_NOTIFY_TOKEN?.trim();
        if (configured) {
            return configured;
        }
        const file = path.join(this.config.dataDir, "notify-token");
        if (!create) {
            return (await optionalFile(file)).trim();
        }
        this.creatingSecret ??= (async () => {
            const previous = (await optionalFile(file)).trim();
            if (previous) {
                return previous;
            }
            const token = randomBytes(32).toString("hex");
            await savePrivate(file, token + "\n");
            return token;
        })().finally(() => {
            this.creatingSecret = undefined;
        });
        return this.creatingSecret;
    }

    async accepts(token?: string) {
        if (!token) {
            return false;
        }
        const secret = await this.notifySecret(false);
        const digest = (value: string) => createHash("sha256").update(value).digest();
        return Boolean(secret) && timingSafeEqual(digest(token), digest(secret));
    }

    private async json(base: string, route: string, auth: string, method = "GET", body?: unknown, allowConflict = false) {
        let res: Response;
        try {
            const url = new URL(base);
            url.pathname = url.pathname.replace(/\/$/, "") + route.split("?")[0];
            url.search = route.includes("?") ? route.slice(route.indexOf("?")) : "";
            res = await this.request(url, {
                method,
                headers: { Authorization: auth,
                    "Content-Type": "application/json" },
                body: body === undefined ? undefined : JSON.stringify(body),
                redirect: "error",
                signal: AbortSignal.timeout(6000),
            });
        } catch {
            throw new ChannelError(502, "Dockge 无法连接 ntfy");
        }
        if (!res.ok && !(allowConflict && res.status === 409)) {
            await res.body?.cancel();
            throw new ChannelError(502, `ntfy 请求失败（HTTP ${res.status}）`);
        }
        return res.json().catch(() => null) as Promise<unknown>;
    }

    private async provision(): Promise<Provisioned> {
        const service = await discover(this.config, this.docker);
        const username = process.env.DOCKGE_NTFY_ADMIN_USER?.trim() || "admin";
        const password = process.env.DOCKGE_NTFY_ADMIN_PASS ||
            (await optionalFile(path.join(this.config.stacksDir, service.project, ".admin-password"))).replace(/\r?\n$/, "");
        if (!password || username.includes(":")) {
            throw new ChannelError(503, "Dockge 缺少 ntfy 管理员凭证");
        }
        const admin = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
        const notify = await this.notifySecret(true);
        const namespace = createHash("sha256").update(notify).digest("hex").slice(0, 16);
        const tokenFile = path.join(this.config.dataDir, "ntfy-client-token.json");
        let cached: Record<string, unknown> = {};
        try {
            cached = object(JSON.parse(await optionalFile(tokenFile) || "{}"));
        } catch (error) {
            if (!(error instanceof SyntaxError)) {
                throw error;
            }
        }

        const tokens = {} as Tokens;
        const access = {
            subscriber: topics.map((topic) => [ topic, "ro" ]),
            scout: [[ "mediary-scout", "wo" ]],
            test: [[ "dockdesk", "wo" ]],
        } as const;
        const users = await this.json(service.adminUrl, "/v1/users", admin);
        if (!Array.isArray(users)) {
            throw new ChannelError(502, "ntfy 用户响应无效");
        }
        for (const kind of [ "subscriber", "scout", "test" ] as const) {
            const user = `dockdesk-${kind}-${namespace}`;
            const existing = users.map(object).find((entry) => entry.username === user);
            if (existing?.role === "admin") {
                throw new ChannelError(502, "ntfy 专用账号权限不正确");
            }
            if (!existing) {
                await this.json(service.adminUrl, "/v1/users", admin, "POST", {
                    username: user,
                    password: randomBytes(24).toString("hex"),
                }, true);
            }
            await this.json(service.adminUrl, "/v1/users/access", admin, "PUT", {
                username: user,
                topic: "*",
                permission: "deny",
            });
            for (const [ topic, permission ] of access[kind]) {
                await this.json(service.adminUrl, "/v1/users/access", admin, "PUT", { username: user,
                    topic,
                    permission });
            }
            const label = "Dockge managed";
            // The native admin token endpoint issues a token for the scoped user.
            // /v1/account/token under the administrator's identity would produce an admin token.
            const list = await this.json(service.adminUrl, `/v1/users/tokens?username=${user}`, admin);
            if (!Array.isArray(list)) {
                throw new ChannelError(502, "ntfy Token 响应无效");
            }
            const registered = list.map(object).filter((entry) => entry.label === label && entry.expires === 0);
            const token = registered.find((entry) => entry.token === cached[kind])?.token ?? registered[0]?.token ??
                object(await this.json(service.adminUrl, "/v1/users/tokens", admin, "POST", {
                    username: user,
                    label,
                    expires: 0,
                })).token;
            if (typeof token !== "string" || !token) {
                throw new ChannelError(502, "ntfy 未签发 Token");
            }
            tokens[kind] = token;
        }

        await savePrivate(tokenFile, JSON.stringify(tokens) + "\n");
        await this.json(service.adminUrl, "/v1/dockge/config", admin, "PUT", {
            forwardUrl: service.callback,
            forwardToken: notify,
            forwardTopics: [],
        });
        return { ...service,
            ...tokens };
    }

    private channel() {
        this.pending ??= this.provision().finally(() => {
            this.pending = undefined;
        });
        return this.pending;
    }

    async register(host: string) {
        const result = await this.channel();
        const base = httpUrl(host, result.hostPort, result.secure);
        if (base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
            throw new ChannelError(400, "无效的请求主机");
        }
        const ws = new URL(`/${topics.join(",")}/ws`, base);
        ws.protocol = result.secure ? "wss:" : "ws:";
        const publish = override("DOCKGE_NTFY_PUBLISH_URL") ??
            (isLocalAddress(host) ? new URL(result.adminUrl) : base);
        return {
            ok: true,
            enabled: true,
            ntfyUrl: base.origin,
            wsUrl: ws.toString(),
            topics,
            token: result.subscriber,
            forwardConfigured: true,
            publishUrl: publish.toString(),
            publishToken: result.scout,
        };
    }

    async test(notifications: NotificationsStore) {
        const result = await this.channel();
        const message = "来自 Dockge 的全链路测试 · " + randomBytes(8).toString("hex");
        const sent = object(await this.json(result.adminUrl, "/", "Bearer " + result.test, "POST", {
            topic: "dockdesk",
            title: testTitle,
            message,
            priority: 3,
        }));
        if (typeof sent.id !== "string") {
            throw new ChannelError(502, "ntfy 未确认发送");
        }
        const deadline = Date.now() + 6000;
        do {
            const { items } = await notifications.list(50);
            const item = items.find((entry) => entry.sourceId === "dockdesk" && entry.title === testTitle && entry.body === message);
            if (item) {
                return { ok: true,
                    published: true,
                    historyStored: true,
                    messageId: sent.id };
            }
            await delay(200);
        } while (Date.now() < deadline);
        throw new ChannelError(502, "ntfy 已发送测试通知，但 Dockge 尚未收到回调");
    }
}
