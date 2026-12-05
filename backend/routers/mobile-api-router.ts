import express, { type ErrorRequestHandler, type Express, type NextFunction, type Request, type RequestHandler, type Response, type Router as ExpressRouter } from "express";
import { hostname as osHostname } from "node:os";
import jwt from "jsonwebtoken";
import { R } from "redbean-node";
import { AppUpdateError, AppUpdateService } from "../app-update";
import { DashboardConfigStore } from "../dashboard/config";
import type { DockgeServer } from "../dockge-server";
import { acceptsLanLogin } from "../lan-login";
import { consumeLoginTotp } from "../login-totp";
import { log } from "../log";
import { isLocalAddress, MobileStackReader } from "../mobile-stacks";
import { User } from "../models/user";
import { bearer, ChannelError, NotificationChannel, ntfyInput } from "../notifications/channel";
import { NotificationsStore, type Notice, type NoticeInput } from "../notifications/store";
import { shake256, SHAKE256_LENGTH, verifyPassword } from "../password-hash";
import { loginRateLimiter } from "../rate-limiter";
import { Router } from "../router";
import { Settings } from "../settings";
import { getSystemStats } from "../system-stats";

class BadRequest extends Error {}

function asyncRoute(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler {
    return (req, res, next) => {
        void handler(req, res, next).catch(next);
    };
}

function fail(res: Response, status: number, msg: string) {
    res.status(status).json({
        ok: false,
        msg,
    });
}

function publicUser(user?: User | null) {
    return user ? {
        id: user.id,
        username: user.username,
    } : null;
}

async function activeUser(username: string): Promise<User | null> {
    return await R.findOne("user", " username = ? AND active = 1 ", [ username ]) as User | null;
}

async function mobileUser(server: DockgeServer, token?: string) {
    if (!token || !server.jwtSecret) {
        return null;
    }
    let decoded;
    try {
        decoded = jwt.verify(token, server.jwtSecret, { algorithms: [ "HS256" ] });
    } catch {
        return null;
    }
    if (typeof decoded !== "object" || decoded === null || typeof decoded.username !== "string" || typeof decoded.h !== "string") {
        return null;
    }
    const user = await activeUser(decoded.username);
    return user && decoded.h === shake256(user.password, SHAKE256_LENGTH) ? user : null;
}

function authorize(server: DockgeServer, channel?: NotificationChannel, requireJwt = false): RequestHandler {
    return asyncRoute(async (req, res, next) => {
        if (!requireJwt && await Settings.get("disableAuth")) {
            return next();
        }
        const token = bearer(req.get("Authorization"));
        const user = await mobileUser(server, token);
        if (user) {
            res.locals.mobileUser = user;
            return next();
        }
        if (channel && await channel.accepts(token)) {
            return next();
        }
        fail(res, 401, "authInvalidToken");
    });
}

function requestOrigin(req: Request) {
    let origin: URL;
    try {
        origin = new URL(`${req.protocol}://${req.get("host") ?? ""}`);
    } catch {
        throw new BadRequest("Invalid request host");
    }
    if (origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
        throw new BadRequest("Invalid request host");
    }
    return origin;
}

async function primaryHostname(req: Request): Promise<string> {
    const configured = await Settings.get("primaryHostname");
    const hostname = typeof configured === "string" ? configured.trim() : "";
    return hostname && !isLocalAddress(hostname) ? hostname : req.hostname;
}

function text(value: unknown, max: number): string | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== "string" || !value.trim() || value.length > max) {
        throw new BadRequest("Invalid notification fields");
    }
    return value.trim();
}

function noticeInput(body: Request["body"]): NoticeInput {
    const title = text(body?.title, 200);
    const rawBody: unknown = body?.body;
    if (!title || typeof rawBody !== "string" || rawBody.length > 5000) {
        throw new BadRequest("A title and a notification body are required");
    }
    return {
        sourceId: text(body.sourceId, 100) ?? "system",
        sourceName: text(body.sourceName, 100),
        title,
        body: rawBody,
        level: text(body.level, 32) ?? "info",
        targetModuleId: text(body.targetModuleId ?? undefined, 100),
    };
}

function mobileNotice(item: Notice) {
    // Keep the publisher fields and expose the names consumed by DockDesk.
    return {
        ...item,
        source: item.sourceId,
        moduleId: item.targetModuleId,
    };
}

const onError: ErrorRequestHandler = (error, req, res, next) => {
    if (res.destroyed) {
        return;
    }
    if (res.headersSent) {
        return next(error);
    }
    if (error instanceof ChannelError || error instanceof AppUpdateError) {
        return fail(res, error.status, error.message);
    }
    if (error instanceof BadRequest) {
        return fail(res, 400, error.message);
    }
    if (error.type === "entity.too.large") {
        return fail(res, 413, "Request body too large");
    }
    if (error.status === 400 || error.status === 415) {
        return fail(res, error.status, "Invalid JSON request");
    }
    log.error("mobile-api", `${req.method} ${req.path} failed: ${error instanceof Error ? error.name : "Error"}`);
    fail(res, 500, "Mobile API request failed");
};

export class MobileApiRouter extends Router {
    constructor(private readonly appUpdates = (dataDir: string) => new AppUpdateService(dataDir)) {
        super();
    }

    create(_app: Express, server: DockgeServer): ExpressRouter {
        const router = express.Router();
        const api = express.Router();
        const parseJson = express.json({ limit: "1mb" });
        const protect = authorize(server);
        const dashboard = new DashboardConfigStore(server.config.dataDir);
        const notifications = new NotificationsStore(server.config.dataDir);
        const stacks = new MobileStackReader();
        const channel = new NotificationChannel(server.config.dataDir, notifications);
        const verifyChannel = async (token?: string) => Boolean(await mobileUser(server, token));
        channel.attach(server.httpServer, verifyChannel);
        router.get("/ntfy/:topics/sse", asyncRoute(async (req, res) => {
            await channel.stream(req, res, req.params.topics, verifyChannel);
        }));
        const protectChannel = authorize(server, undefined, true);

        const publish = asyncRoute(async (req, res) => {
            const token = bearer(req.get("Authorization"));
            if (!await mobileUser(server, token) && !await channel.accepts(token)) {
                return fail(res, 401, "authInvalidToken");
            }
            const { message } = await channel.publish(ntfyInput(req.params.topic, req.body, {
                title: req.get("Title") ?? req.get("X-Title"),
                priority: req.get("Priority") ?? req.get("X-Priority"),
                tags: req.get("Tags") ?? req.get("X-Tags"),
            }));
            res.json(message);
        });
        router.post("/ntfy/:topic", express.json({ limit: "32kb" }),
            express.text({ type: () => true,
                limit: "32kb" }), publish);

        router.use("/api", api);
        api.use((req, res, next) => {
            res.set({
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
                "Access-Control-Allow-Headers": "Authorization, Content-Type",
                "Cache-Control": "no-store",
            });
            if (req.method === "OPTIONS") {
                res.sendStatus(204);
                return;
            }
            next();
        });

        const updates = this.appUpdates(server.config.dataDir);
        api.get("/app-update/latest", protectChannel, asyncRoute(async (req, res) => {
            res.json(await updates.latest(req.query.force === "1"));
        }));

        api.get("/app-update/download", asyncRoute(async (req, res) => {
            res.setHeader("Referrer-Policy", "no-referrer");
            const header = req.get("Authorization");
            const token = header === undefined && typeof req.query.token === "string"
                ? req.query.token : bearer(header);
            if (!await mobileUser(server, token)) {
                return fail(res, 401, "authInvalidToken");
            }
            await updates.download(req.query.tag, req.query.asset, res);
        }));

        api.post("/auth/login", parseJson, asyncRoute(async (req, res) => {
            const { username, password, token } = req.body ?? {};
            if (typeof username !== "string" || typeof password !== "string" ||
                (token !== undefined && typeof token !== "string")) {
                return fail(res, 400, "authIncorrectCreds");
            }
            if (!await loginRateLimiter.pass((error) => {
                res.status(429).json(error);
            })) {
                return;
            }
            const user = await activeUser(username);
            if (!user || !verifyPassword(password, user.password)) {
                return fail(res, 401, "authIncorrectCreds");
            }
            if (user.twofa_status) {
                if (!token) {
                    res.json({
                        ok: false,
                        tokenRequired: true,
                    });
                    return;
                }
                if (!await consumeLoginTotp(user, token)) {
                    return fail(res, 401, "authInvalidToken");
                }
            }
            res.json({
                ok: true,
                token: User.createJWT(user, server.jwtSecret),
                tokenRequired: false,
                user: publicUser(user),
            });
        }));

        api.post("/auth/lan-login", asyncRoute(async (req, res) => {
            if (!acceptsLanLogin(req)) {
                return fail(res, 403, "authLanUnavailable");
            }
            const user = await R.findOne("user", "active = 1 ORDER BY id ASC") as User | null;
            if (!user || !server.jwtSecret) {
                return fail(res, 403, "authLanUnavailable");
            }
            res.json({
                ok: true,
                token: User.createJWT(user, server.jwtSecret),
                authMode: "lan",
                username: user.username,
            });
        }));

        api.get("/discover", (_req, res) => {
            const address = server.httpServer.address();
            res.json({
                ok: true,
                service: "dockge-o0521",
                name: osHostname(),
                port: typeof address === "object" && address ? address.port : server.config.port,
            });
        });

        api.get("/auth/me", protect, asyncRoute(async (req, res) => {
            res.json({
                ok: true,
                version: server.packageJSON.version,
                primaryHostname: await primaryHostname(req),
                user: publicUser(res.locals.mobileUser ?? await R.findOne("user")),
            });
        }));

        api.get("/stacks", protect, asyncRoute(async (req, res) => {
            const hostname = await primaryHostname(req);
            const { config } = await dashboard.load();
            res.json({
                ok: true,
                primaryHostname: hostname,
                stacks: await stacks.list(server, hostname, config),
            });
        }));

        api.get("/system/stats", protect, asyncRoute(async (_req, res) => {
            res.json({
                ok: true,
                ...await getSystemStats(),
            });
        }));

        api.get("/dashboard", protect, asyncRoute(async (_req, res) => {
            res.json(await dashboard.load());
        }));

        api.get("/notifications", protect, asyncRoute(async (req, res) => {
            const limit = req.query.limit ?? "50";
            if (typeof limit !== "string" || !/^\d+$/.test(limit) || Number(limit) < 1) {
                return fail(res, 400, "Invalid notification limit");
            }
            const { unreadCount, items } = await notifications.list(Number(limit));
            res.json({
                ok: true,
                unreadCount,
                items: items.map(mobileNotice),
            });
        }));

        api.post("/notifications/read", protect, parseJson, asyncRoute(async (req, res) => {
            const { ids = [], all = false } = req.body ?? {};
            if (typeof all !== "boolean" || !Array.isArray(ids) || ids.length > 200 ||
                !ids.every((id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 100) ||
                (!all && ids.length === 0)) {
                return fail(res, 400, "Specify notification IDs or set all to true");
            }
            res.json({
                ok: true,
                unreadCount: await notifications.read(ids, all),
            });
        }));

        api.post("/notifications/channel/register", protectChannel, asyncRoute(async (req, res) => {
            res.setHeader("Cache-Control", "no-store");
            res.json(await channel.register(requestOrigin(req), bearer(req.get("Authorization"))!));
        }));

        api.post("/notifications/channel/test", protectChannel, asyncRoute(async (_req, res) => {
            res.json(await channel.test());
        }));

        api.post("/notifications/push", authorize(server, channel), parseJson, asyncRoute(async (req, res) => {
            const { item } = await channel.publish(noticeInput(req.body));
            res.status(201).json({
                ok: true,
                item: mobileNotice(item),
            });
        }));

        api.delete("/notifications/:id", protect, asyncRoute(async (req, res) => {
            if (!await notifications.delete(req.params.id)) {
                return fail(res, 404, "Notification not found");
            }
            res.json({ ok: true });
        }));

        api.use((_req, res) => fail(res, 404, "API endpoint not found"));
        router.use(onError);
        return router;
    }
}
