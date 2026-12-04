import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import type { Agent, IncomingMessage, ServerResponse } from "node:http";
import { get } from "node:https";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { rcompare, valid } from "semver";
import { outboundHttpsAgent, outboundProxyURL } from "./outbound-proxy";

const apkType = "application/vnd.android.package-archive";
const assetPattern = /^[\w.-]{1,180}\.apk$/i;
const tagPattern = /^v?\d[\dA-Za-z.+-]{0,79}$/;
const assetHosts = new Set([ "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "github-releases.githubusercontent.com" ]);
const maxAPKSize = 512 * 1024 * 1024;

type Asset = { name: string; size: number; url: string };
type Release = { tag: string; version: string; notes: string; publishedAt: string; assets: Asset[] };
type RequestUpstream = (url: URL, signal?: AbortSignal) => Promise<IncomingMessage>;

export class AppUpdateError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

function versionOf(tag: string) {
    return tagPattern.test(tag) ? valid(tag) : null;
}

function isHTTPS(url: URL) {
    return url.protocol === "https:" && !url.port && !url.username && !url.password;
}

function assetOrder(asset: { name: string }) {
    if (asset.name.endsWith("-universal.apk")) {
        return 0;
    }
    return asset.name.endsWith("-arm64-v8a.apk") ? 2 : 1;
}

async function missing<T>(work: Promise<T>) {
    try {
        return await work;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return;
        }
        throw error;
    }
}

function object(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

export class AppUpdateService {
    private readonly cacheDir: string;
    private latestCache?: { release: Release; expires: number };
    private latestRequest?: Promise<Release>;
    private readonly downloads = new Map<string, Promise<void>>();
    private request?: RequestUpstream;
    private proxyEnabled = false;

    constructor(dataDir: string, request?: RequestUpstream,
        private readonly configuredRepo = process.env.DOCKDESK_GITHUB_REPO?.trim() || "QFgood/dead") {
        this.cacheDir = path.join(dataDir, "apk-cache");
        this.request = request;
    }

    private get repo() {
        if (!/^[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*$/i.test(this.configuredRepo)) {
            throw new AppUpdateError(503, "Invalid DOCKDESK_GITHUB_REPO configuration");
        }
        return this.configuredRepo;
    }

    private async openUpstream(url: URL, signal?: AbortSignal) {
        if (!this.request) {
            let agent: Agent | undefined;
            try {
                const proxy = outboundProxyURL();
                this.proxyEnabled = Boolean(proxy);
                agent = outboundHttpsAgent(proxy);
            } catch {
                throw new AppUpdateError(503, "Invalid Dockge outbound proxy configuration");
            }
            this.request = (target, abort) => new Promise((resolve, reject) => {
                const request = get(target, {
                    agent,
                    signal: abort,
                    headers: {
                        "User-Agent": "Dockge-DockDesk-Updates",
                        "Accept": target.hostname === "api.github.com" ? "application/vnd.github+json" : "application/octet-stream",
                    },
                });
                const timer = setTimeout(() => request.destroy(new Error("Upstream handshake timeout")), 15000);
                request.setTimeout(30000, () => request.destroy(new Error("Upstream idle timeout")));
                request.once("response", (response) => {
                    clearTimeout(timer);
                    resolve(response);
                });
                request.once("error", (error) => {
                    clearTimeout(timer);
                    reject(error);
                });
            });
        }
        try {
            return await this.request(url, signal);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            const reason = code && /^[A-Z0-9_]+$/.test(code) ? code
                : error instanceof Error && /^(Upstream handshake|Upstream idle) timeout$/.test(error.message) ? error.message : "connection failed";
            throw new AppUpdateError(502, `GitHub upstream: ${reason}`);
        }
    }

    private async release(endpoint: string, requestedTag?: string): Promise<Release> {
        const upstream = await this.openUpstream(new URL(`https://api.github.com/repos/${this.repo}/releases/${endpoint}`), AbortSignal.timeout(25000));
        if (upstream.statusCode !== 200) {
            upstream.destroy();
            throw new AppUpdateError(upstream.statusCode === 404 ? 404 : 502, `GitHub Releases returned HTTP ${upstream.statusCode}`);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        try {
            for await (const chunk of upstream) {
                size += chunk.length;
                if (size > 4 * 1024 * 1024) {
                    throw new AppUpdateError(502, "GitHub release response too large");
                }
                chunks.push(chunk);
            }
        } catch (error) {
            if (error instanceof AppUpdateError) {
                throw error;
            }
            throw new AppUpdateError(502, "GitHub release connection interrupted");
        }
        let data;
        try {
            data = object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
            throw new AppUpdateError(502, "Invalid GitHub release response");
        }
        const tag = typeof data.tag_name === "string" ? data.tag_name : "";
        const version = versionOf(tag);
        if (!version || (requestedTag && requestedTag !== tag)) {
            throw new AppUpdateError(502, "Unexpected GitHub release tag");
        }

        const assets: Asset[] = [];
        for (const raw of Array.isArray(data.assets) ? data.assets : []) {
            const { name, size, browser_download_url: download } = object(raw);
            if (typeof name !== "string" || !assetPattern.test(name) || typeof size !== "number" ||
                !Number.isSafeInteger(size) || size <= 0 || size > maxAPKSize || typeof download !== "string") {
                continue;
            }
            const url = URL.canParse(download) ? new URL(download) : null;
            if (url && isHTTPS(url) && url.hostname === "github.com" && !url.search && !url.hash &&
                url.pathname === `/${this.repo}/releases/download/${encodeURIComponent(tag)}/${name}`) {
                assets.push({ name,
                    size,
                    url: url.href });
            }
        }
        if (!assets.length) {
            throw new AppUpdateError(404, "No APK assets on this GitHub release");
        }
        assets.sort((a, b) => assetOrder(a) - assetOrder(b));
        return {
            tag,
            version,
            notes: typeof data.body === "string" ? data.body : "",
            publishedAt: typeof data.published_at === "string" ? data.published_at : "",
            assets,
        };
    }

    private async getLatest(force: boolean) {
        if (!force && this.latestCache && this.latestCache.expires > Date.now()) {
            return this.latestCache.release;
        }
        this.latestRequest ??= this.release("latest").then((release) => {
            this.latestCache = { release,
                expires: Date.now() + 300000 };
            return release;
        }).finally(() => {
            this.latestRequest = undefined;
        });
        return this.latestRequest;
    }

    private async assetInfo(tag: string, asset: Asset, primary = false) {
        const query = new URLSearchParams({ tag });
        if (!primary) {
            query.set("asset", asset.name);
        }
        return {
            assetName: asset.name,
            assetSize: asset.size,
            downloadPath: `/api/app-update/download?${query}`,
            directDownloadUrl: asset.url,
            cached: Boolean(await this.cachedAsset(tag, asset.name, asset.size)),
        };
    }

    async latest(force = false) {
        const release = await this.getLatest(force);
        return {
            ok: true,
            tagName: release.tag,
            version: release.version,
            releaseNotes: release.notes,
            publishedAt: release.publishedAt,
            ...await this.assetInfo(release.tag, release.assets[0], true),
            proxyEnabled: this.proxyEnabled,
            assets: await Promise.all(release.assets.map((asset) => this.assetInfo(release.tag, asset))),
        };
    }

    private async cachedAsset(tag: string, name: string, expectedSize?: number) {
        const filename = path.join(this.cacheDir, tag, name);
        const receipt = await missing(readFile(filename + ".repo", "utf8"));
        if (!receipt) {
            return;
        }
        const info = await missing(stat(filename));
        if (info?.isFile() && info.size > 0 && info.size <= maxAPKSize &&
            receipt === `${this.repo}\n${info.size}` &&
            (expectedSize === undefined || info.size === expectedSize)) {
            return { filename,
                size: info.size };
        }
    }

    private async archive(url: URL, signal: AbortSignal) {
        for (let hop = 0; hop <= 5; hop++) {
            if (!isHTTPS(url) || !assetHosts.has(url.hostname)) {
                throw new AppUpdateError(502, "GitHub APK redirected outside the allowed hosts");
            }
            const upstream = await this.openUpstream(url, signal);
            if (upstream.statusCode === 200) {
                return upstream;
            }
            upstream.destroy();
            if (![ 301, 302, 303, 307, 308 ].includes(upstream.statusCode ?? 0) || !upstream.headers.location) {
                throw new AppUpdateError(502, `GitHub APK returned HTTP ${upstream.statusCode}`);
            }
            url = new URL(upstream.headers.location, url);
        }
        throw new AppUpdateError(502, "Too many GitHub APK redirects");
    }

    private headers(res: ServerResponse, asset: string, size: number, cached: boolean) {
        res.setHeader("Content-Type", apkType);
        res.setHeader("Content-Length", size);
        res.setHeader("Content-Disposition", `attachment; filename="${asset}"`);
        res.setHeader("X-DockDesk-APK-Cache", cached ? "HIT" : "MISS");
    }

    private async stream(tag: string, asset: Asset, res: ServerResponse) {
        const directory = path.join(this.cacheDir, tag);
        const filename = path.join(directory, asset.name);
        const temporary = filename + `.${randomUUID()}.tmp`;
        const receipt = filename + ".repo";
        const abort = new AbortController();
        const onClose = () => {
            if (!res.writableFinished) {
                abort.abort();
            }
        };
        res.once("close", onClose);
        try {
            await mkdir(directory, { recursive: true });
            const file = await open(temporary, "wx", 0o600);
            try {
                if (res.destroyed) {
                    return;
                }
                const upstream = await this.archive(new URL(asset.url), abort.signal);
                const length = upstream.headers["content-length"];
                if (length !== undefined && Number(length) !== asset.size) {
                    upstream.destroy();
                    throw new AppUpdateError(502, "GitHub APK length differs from release metadata");
                }
                this.headers(res, asset.name, asset.size, false);
                let received = 0;
                const cache = new Transform({
                    transform(chunk: Buffer, _encoding, done) {
                        received += chunk.length;
                        if (received > asset.size) {
                            return done(new Error("GitHub APK exceeds expected length"));
                        }
                        void file.writeFile(chunk).then(() => done(null, chunk), done);
                    },
                    flush(done) {
                        done(received === asset.size ? null : new Error("Incomplete GitHub APK"));
                    },
                });
                await pipeline(upstream, cache, res, { signal: abort.signal });
            } finally {
                await file.close();
            }
            await rm(receipt, { force: true });
            await rename(temporary, filename);
            // A missing receipt after an interrupted write causes a safe cache miss.
            await writeFile(receipt, `${this.repo}\n${asset.size}`, { mode: 0o600 });
        } finally {
            res.removeListener("close", onClose);
            await rm(temporary, { force: true });
        }
    }

    private async prune() {
        const entries = await readdir(this.cacheDir, { withFileTypes: true });
        const tags = entries.filter((entry) => entry.isDirectory() && versionOf(entry.name))
            .map(({ name }) => name).sort(rcompare);
        let complete = 0;
        for (const tag of tags) {
            const directory = path.join(this.cacheDir, tag);
            const names = await missing(readdir(directory)) ?? [];
            if (!names.some((name) => name.endsWith(".apk.repo"))) {
                continue;
            }
            if (++complete > 2 && ![ ...this.downloads.keys() ].some((key) => key.startsWith(tag + "/"))) {
                await rm(directory, { recursive: true,
                    force: true });
            }
        }
    }

    async download(rawTag: unknown, rawAsset: unknown, res: ServerResponse) {
        if (typeof rawTag !== "string" || !versionOf(rawTag) ||
            (rawAsset !== undefined && (typeof rawAsset !== "string" || !assetPattern.test(rawAsset)))) {
            throw new AppUpdateError(400, "Invalid APK tag or asset");
        }
        const tag = rawTag;
        const known = this.latestCache?.release.tag === tag ? this.latestCache.release : undefined;
        const preferred = rawAsset || known?.assets[0].name;
        const names = preferred ? [ preferred ] : (await missing(readdir(path.join(this.cacheDir, tag))) ?? [])
            .filter((name) => assetPattern.test(name)).sort((a, b) => assetOrder({ name: a }) - assetOrder({ name: b }));
        for (const name of names) {
            const cached = await this.cachedAsset(tag, name);
            if (cached) {
                this.headers(res, name, cached.size, true);
                await pipeline(createReadStream(cached.filename), res);
                return;
            }
        }
        const release = known ?? await this.release(`tags/${encodeURIComponent(tag)}`, tag);
        const asset = rawAsset ? release.assets.find((item) => item.name === rawAsset) : release.assets[0];
        if (!asset) {
            throw new AppUpdateError(404, "APK asset not found");
        }
        const key = `${tag}/${asset.name}`;
        const previous = this.downloads.get(key);
        if (previous) {
            await previous;
            const cached = await this.cachedAsset(tag, asset.name, asset.size);
            if (!cached) {
                throw new AppUpdateError(502, "APK cache was not completed");
            }
            this.headers(res, asset.name, cached.size, true);
            await pipeline(createReadStream(cached.filename), res);
            return;
        }
        if (res.destroyed) {
            return;
        }
        const work = this.stream(tag, asset, res);
        this.downloads.set(key, work);
        try {
            await work;
        } finally {
            this.downloads.delete(key);
            // Cache retention failures must not corrupt an otherwise successful download.
            await this.prune().catch(() => undefined);
        }
    }
}
