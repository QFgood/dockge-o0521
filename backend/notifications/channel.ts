import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { Notice, NoticeInput, NotificationsStore } from "./store";

const defaultTopics = [ "dockdesk", "mediary-scout", "system" ];
const topicPattern = /^[-_a-zA-Z0-9]{1,64}$/;
const testTitle = "DockDesk 通知通道已就绪";
const maxTopics = 50;
const replayLimit = 200;

export class ChannelError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

interface Message {
    event: "message";
    id: string;
    time: number;
    topic: string;
    title: string;
    message: string;
    priority: number;
    tags?: string[];
}

interface Subscription {
    topics: Set<string>;
    send: (value: unknown) => void;
    close: () => void;
    replayQueue?: Message[];
}

async function optionalFile(file: string) {
    try {
        return (await readFile(file, "utf8")).trim();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
        return "";
    }
}

export function bearer(value?: string) {
    return /^Bearer ([^\s]+)$/i.exec(value ?? "")?.[1];
}

function queryToken(value: string | null) {
    if (!value) {
        return undefined;
    }
    // Accept a bare JWT and the base64url Authorization value used by ntfy clients.
    return value.includes(".") ? value : bearer(Buffer.from(value, "base64url").toString("utf8"));
}

function parseTopics(raw: string) {
    const topics = raw.split(",");
    return topics.length <= maxTopics && topics.every((topic) => topicPattern.test(topic)) ? new Set(topics) : null;
}

function requestToken(req: IncomingMessage, url: URL) {
    return req.headers.authorization === undefined ? queryToken(url.searchParams.get("auth")) : bearer(req.headers.authorization);
}

function frame(item: Notice): Message {
    return {
        event: "message",
        id: item.id,
        time: Math.floor(Date.parse(item.createdAt) / 1000),
        topic: item.sourceId,
        title: item.title,
        message: item.body,
        priority: item.priority ?? (item.level === "error" ? 5 : item.level === "warning" ? 4 : 3),
        ...(item.tags?.length ? { tags: item.tags } : {}),
    };
}

function headerTitle(title: string) {
    // RFC 2047 encoded-words allow real Unicode titles in byte-oriented HTTP headers.
    return title.replace(/(\?=)[ \t]+(?==\?)/g, "$1")
        .replace(/=\?UTF-8\?([BQ])\?([^?]+)\?=/gi, (_word, method: string, value: string) => {
            if (method.toUpperCase() === "B") {
                return Buffer.from(value, "base64").toString("utf8");
            }
            const bytes = value.replace(/_/g, " ").replace(/=([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
            return Buffer.from(bytes, "latin1").toString("utf8");
        });
}

export function ntfyInput(topic: string, body: unknown, headers: {
    title?: string;
    priority?: string;
    tags?: string;
}): NoticeInput {
    if (!topicPattern.test(topic)) {
        throw new ChannelError(400, "Invalid notification topic");
    }
    const payload = (body && typeof body === "object" && !Array.isArray(body)) ? body as Record<string, unknown> : {};
    const title = payload.title ?? (headers.title ? headerTitle(headers.title) : topic);
    const message = typeof body === "string" ? body : payload.message ?? payload.body;
    if (typeof title !== "string" || !title.trim() || title.length > 200 ||
        typeof message !== "string" || !message.trim() || message.length > 5000) {
        throw new ChannelError(400, "Invalid notification title or message");
    }
    const rawPriority = payload.priority ?? headers.priority ?? 3;
    const aliases: Record<string, number> = {
        min: 1,
        low: 2,
        default: 3,
        high: 4,
        max: 5,
        urgent: 5,
    };
    const priority = typeof rawPriority === "string" ? aliases[rawPriority.toLowerCase()] ?? Number(rawPriority) : rawPriority;
    if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 1 || priority > 5) {
        throw new ChannelError(400, "Invalid notification priority");
    }
    const rawTags = payload.tags ?? headers.tags ?? [];
    const tags = typeof rawTags === "string" ? rawTags.split(",") : rawTags;
    if (!Array.isArray(tags) || tags.length > 30 || tags.some((tag) => typeof tag !== "string" || tag.length > 64)) {
        throw new ChannelError(400, "Invalid notification tags");
    }
    const scout = /(?:mediary|scout)/i.test(topic);
    return {
        sourceId: topic,
        sourceName: scout ? "巡影 Scout" : topic === "system" ? "Linux 主机" : topic === "dockdesk" ? "DockDesk" : topic,
        title: title.trim(),
        body: message,
        level: priority === 5 ? "error" : priority === 4 ? "warning" : "info",
        targetModuleId: scout ? "mediary_scout" : undefined,
        priority,
        tags: tags.map((tag) => tag.trim()).filter(Boolean),
    };
}

export class NotificationChannel {
    private creatingSecret?: Promise<string>;
    private readonly sockets = new WebSocketServer({
        noServer: true,
        maxPayload: 4096,
    });

    private readonly subscriptions = new Set<Subscription>();
    private readonly websocketPeers = new Map<WebSocket, boolean>();

    constructor(private readonly dataDir: string, private readonly store: NotificationsStore) {}

    private notifySecret() {
        const configured = process.env.DOCKGE_NOTIFY_TOKEN?.trim();
        if (configured) {
            return Promise.resolve(configured);
        }
        const filename = path.join(this.dataDir, "notify-token");
        this.creatingSecret ??= (async () => {
            const previous = await optionalFile(filename);
            if (previous) {
                return previous;
            }
            await mkdir(this.dataDir, { recursive: true });
            const token = randomBytes(32).toString("hex");
            const temp = `${filename}.${randomBytes(8).toString("hex")}.tmp`;
            try {
                await writeFile(temp, token + "\n", {
                    mode: 0o600,
                    flag: "wx",
                });
                await link(temp, filename);
                return token;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EEXIST") {
                    const persisted = await optionalFile(filename);
                    if (persisted) {
                        return persisted;
                    }
                }
                throw error;
            } finally {
                await rm(temp, { force: true });
            }
        })().catch((error) => {
            this.creatingSecret = undefined;
            throw error;
        });
        return this.creatingSecret;
    }

    async accepts(token?: string) {
        if (!token) {
            return false;
        }
        const secret = await this.notifySecret();
        const digest = (value: string) => createHash("sha256").update(value).digest();
        return timingSafeEqual(digest(token), digest(secret));
    }

    async register(origin: URL, token: string) {
        const base = new URL("/ntfy", origin);
        const ws = new URL(`/ntfy/${defaultTopics.join(",")}/ws`, origin);
        const sse = new URL(`/ntfy/${defaultTopics.join(",")}/sse`, origin);
        ws.protocol = base.protocol === "https:" ? "wss:" : "ws:";
        return {
            ok: true,
            enabled: true,
            builtIn: true,
            ntfyUrl: base.toString(),
            wsUrl: ws.toString(),
            sseUrl: sse.toString(),
            topics: defaultTopics,
            token,
            publishUrl: base.toString(),
            publishToken: await this.notifySecret(),
            forwardConfigured: true,
        };
    }

    async publish(input: NoticeInput) {
        const item = await this.store.push(input);
        const message = frame(item);
        for (const subscription of this.subscriptions) {
            if (!subscription.topics.has(message.topic)) {
                continue;
            }
            if (subscription.replayQueue) {
                if (subscription.replayQueue.length >= replayLimit) {
                    subscription.close();
                } else {
                    subscription.replayQueue.push(message);
                }
            } else {
                subscription.send(message);
            }
        }
        return { item,
            message };
    }

    async test() {
        const { message } = await this.publish(ntfyInput("dockdesk", {
            title: testTitle,
            message: "来自 Dockge 内置推送通道的测试通知",
        }, {}));
        return {
            ok: true,
            published: true,
            historyStored: true,
            messageId: message.id,
        };
    }

    attach(server: Server, authenticate: (token?: string) => Promise<boolean>) {
        const heartbeat = setInterval(() => {
            for (const [ socket, alive ] of this.websocketPeers) {
                if (!alive || socket.bufferedAmount > 256 * 1024) {
                    socket.terminate();
                    continue;
                }
                this.websocketPeers.set(socket, false);
                socket.ping();
                this.send(socket, {
                    event: "keepalive",
                    time: Math.floor(Date.now() / 1000),
                });
            }
        }, 30000);
        heartbeat.unref();
        server.once("close", () => {
            clearInterval(heartbeat);
            for (const entry of this.subscriptions) {
                entry.close();
            }
            this.sockets.close();
        });
        server.on("upgrade", (req, socket, head) => {
            let url: URL;
            try {
                url = new URL(req.url ?? "/", "http://localhost");
            } catch {
                return;
            }
            const match = /^\/ntfy\/([^/]+)\/ws\/?$/.exec(url.pathname);
            if (!match) {
                return;
            }
            const timeout = setTimeout(() => socket.destroy(), 5000);
            const swallowError = () => socket.destroy();
            socket.once("error", swallowError);
            void this.upgrade(req, socket, head, url, match[1], authenticate).catch(() => socket.destroy()).finally(() => {
                clearTimeout(timeout);
                socket.removeListener("error", swallowError);
            });
        });
    }

    private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, rawTopics: string, verify: (token?: string) => Promise<boolean>) {
        const topics = parseTopics(rawTopics);
        if (!topics) {
            return socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        }
        const token = requestToken(req, url);
        if (!token || !await verify(token)) {
            return socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        }
        if (socket.destroyed) {
            return;
        }
        this.sockets.handleUpgrade(req, socket, head, (ws) => {
            const entry: Subscription = {
                topics,
                send: (value) => this.send(ws, value),
                close: () => ws.terminate(),
            };
            this.websocketPeers.set(ws, true);
            ws.on("error", entry.close);
            ws.on("close", () => {
                this.subscriptions.delete(entry);
                this.websocketPeers.delete(ws);
            });
            ws.on("pong", () => this.websocketPeers.set(ws, true));
            this.subscribe(entry, url.searchParams.get("since"));
        });
    }

    async stream(req: IncomingMessage, res: ServerResponse, rawTopics: string, verify: (token?: string) => Promise<boolean>) {
        const topics = parseTopics(rawTopics);
        if (!topics) {
            throw new ChannelError(400, "Invalid notification topic");
        }
        const url = new URL(req.url ?? "/", "http://localhost");
        const token = requestToken(req, url);
        if (!token || !await verify(token)) {
            throw new ChannelError(401, "authInvalidToken");
        }
        if (res.destroyed) {
            return;
        }
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders();
        const write = (data: string) => {
            if (res.destroyed || res.writableEnded) {
                return;
            }
            if (res.writableLength > 256 * 1024) {
                res.destroy();
                return;
            }
            res.write(data);
        };
        const entry: Subscription = {
            topics,
            send: (value) => write(`data: ${JSON.stringify(value)}\n\n`),
            close: () => res.destroy(),
        };
        const heartbeat = setInterval(() => write(": keepalive\n\n"), 25000);
        heartbeat.unref();
        res.once("close", () => {
            clearInterval(heartbeat);
            this.subscriptions.delete(entry);
        });
        this.subscribe(entry, url.searchParams.get("since"));
    }

    private subscribe(entry: Subscription, since: string | null) {
        if (since) {
            entry.replayQueue = [];
        }
        this.subscriptions.add(entry);
        entry.send({
            event: "open",
            time: Math.floor(Date.now() / 1000),
        });
        if (since) {
            void this.replay(entry, since).catch(entry.close);
        }
    }

    private async replay(entry: Subscription, since: string) {
        const { items } = await this.store.list(replayLimit);
        const offset = since === "all" ? items.length : items.findIndex((item) => item.id === since);
        const replayed = new Set<string>();
        for (const item of items.slice(0, Math.max(offset, 0)).reverse()) {
            if (entry.topics.has(item.sourceId)) {
                replayed.add(item.id);
                entry.send(frame(item));
            }
        }
        for (const message of entry.replayQueue ?? []) {
            if (!replayed.has(message.id)) {
                entry.send(message);
            }
        }
        entry.replayQueue = undefined;
    }

    private send(socket: WebSocket, value: unknown) {
        if (socket.readyState !== WebSocket.OPEN) {
            return;
        }
        if (socket.bufferedAmount > 256 * 1024) {
            socket.terminate();
            return;
        }
        socket.send(JSON.stringify(value));
    }
}
