import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import type { Agent, IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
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
const metadataTTL = 15 * 60 * 1000;
const redirects = [ 301, 302, 303, 307, 308 ];

type Asset = { name: string; size: number | null; url: string };
type Release = { tag: string; version: string; notes: string; publishedAt: string; assets: Asset[] };
type RequestUpstream = (url: URL, signal?: AbortSignal, headers?: IncomingHttpHeaders) => Promise<IncomingMessage>;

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

async function readMetadata(upstream: IncomingMessage) {
    if (upstream.statusCode !== 200) {
        upstream.destroy();
        throw new AppUpdateError(upstream.statusCode === 404 ? 404 : 502, `GitHub Releases returned HTTP ${upstream.statusCode}`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
        for await (const chunk of upstream) {
            const buffer = Buffer.from(chunk);
            size += buffer.length;
            if (size > 4 * 1024 * 1024) {
                throw new AppUpdateError(502, "GitHub release response too large");
            }
            chunks.push(buffer);
        }
    } catch (error) {
        if (error instanceof AppUpdateError) {
            throw error;
        }
        throw new AppUpdateError(502, "GitHub release connection interrupted");
    }
    return Buffer.concat(chunks).toString("utf8");
}

function decodeEntities(text: string) {
    const named: Record<string, string> = { amp: "&",
        apos: "'",
        gt: ">",
        lt: "<",
        quot: "\"",
        nbsp: " " };
    return text.replace(/&(#x[\da-f]+|#\d+|amp|apos|gt|lt|quot|nbsp);/gi, (match, entity: string) => {
        if (!entity.startsWith("#")) {
            return named[entity.toLowerCase()] ?? match;
        }
        const hex = entity[1].toLowerCase() === "x";
        const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    });
}

export class AppUpdateService {
    private readonly cacheDir: string;
    private latestCache?: { release: Release; expires: number };
    private latestRequest?: Promise<Release>;
    private apiValidator?: { etag: string; release: Release };
    private readonly downloads = new Map<string, Promise<void>>();
    private request?: RequestUpstream;
    private proxyEnabled = false;

    constructor(dataDir: string, request?: RequestUpstream,
        private readonly configuredRepo = process.env.DOCKDESK_GITHUB_REPO?.trim() || "QFgood/dead",
        private readonly githubToken = process.env.DOCKDESK_GITHUB_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim()) {
        this.cacheDir = path.join(dataDir, "apk-cache");
        this.request = request;
    }

    private get repo() {
        if (!/^[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*$/i.test(this.configuredRepo)) {
            throw new AppUpdateError(503, "Invalid DOCKDESK_GITHUB_REPO configuration");
        }
        return this.configuredRepo;
    }

    private async openUpstream(url: URL, signal?: AbortSignal, headers?: IncomingHttpHeaders) {
        if (!this.request) {
            let agent: Agent | undefined;
            try {
                const proxy = outboundProxyURL();
                this.proxyEnabled = Boolean(proxy);
                agent = outboundHttpsAgent(proxy);
            } catch {
                throw new AppUpdateError(503, "Invalid Dockge outbound proxy configuration");
            }
            this.request = (target, abort, requestHeaders) => new Promise((resolve, reject) => {
                const request = get(target, {
                    agent,
                    signal: abort,
                    headers: {
                        "User-Agent": "Dockge-DockDesk-Updates",
                        "Accept": "application/octet-stream",
                        ...requestHeaders,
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
            return await this.request(url, signal, headers);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            const reason = code && /^[A-Z0-9_]+$/.test(code) ? code
                : error instanceof Error && /^(Upstream handshake|Upstream idle) timeout$/.test(error.message) ? error.message : "connection failed";
            throw new AppUpdateError(502, `GitHub upstream: ${reason}`);
        }
    }

    private async apiLatest(signal: AbortSignal): Promise<Release> {
        const validator = this.apiValidator;
        const upstream = await this.openUpstream(new URL(`https://api.github.com/repos/${this.repo}/releases/latest`), signal, {
            "Accept": "application/vnd.github+json",
            "Authorization": `Bearer ${this.githubToken}`,
            ...(validator ? { "If-None-Match": validator.etag } : {}),
        });
        if (upstream.statusCode === 304 && validator) {
            upstream.destroy();
            return validator.release;
        }
        const response = await readMetadata(upstream);
        let data;
        try {
            data = object(JSON.parse(response));
        } catch {
            throw new AppUpdateError(502, "Invalid GitHub release response");
        }
        const tag = typeof data.tag_name === "string" ? data.tag_name : "";
        const version = versionOf(tag);
        if (!version) {
            throw new AppUpdateError(502, "Unexpected GitHub release tag");
        }

        const assets: Asset[] = [];
        for (const raw of Array.isArray(data.assets) ? data.assets : []) {
            const { name, size, browser_download_url: download } = object(raw);
            if (typeof name !== "string" || !assetPattern.test(name) || typeof size !== "number" ||
                !Number.isSafeInteger(size) || size <= 0 || size > maxAPKSize || typeof download !== "string") {
                continue;
            }
            const pathname = `/releases/download/${tag}/${name}`;
            if (this.releasePath(download) === pathname) {
                assets.push({ name,
                    size,
                    url: `https://github.com/${this.repo}/releases/download/${encodeURIComponent(tag)}/${name}` });
            }
        }
        if (!assets.length) {
            throw new AppUpdateError(404, "No APK assets on this GitHub release");
        }
        assets.sort((a, b) => assetOrder(a) - assetOrder(b));
        const release = {
            tag,
            version,
            notes: typeof data.body === "string" ? data.body : "",
            publishedAt: typeof data.published_at === "string" ? data.published_at : "",
            assets,
        };
        const etag = upstream.headers.etag;
        this.apiValidator = etag ? { etag,
            release } : undefined;
        return release;
    }

    private releasePath(href: string) {
        const origin = "https://github.com";
        const url = URL.canParse(href, origin) ? new URL(href, origin) : null;
        if (!url || !isHTTPS(url) || url.hostname !== "github.com" || url.search || url.hash) {
            return;
        }
        const prefix = `/${this.repo}`;
        if (url.pathname.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()) {
            try {
                return decodeURIComponent(url.pathname.slice(prefix.length));
            } catch {
                return;
            }
        }
    }

    private async webAssets(tag: string, signal: AbortSignal): Promise<Asset[]> {
        const encodedTag = encodeURIComponent(tag);
        const page = await readMetadata(await this.openUpstream(
            new URL(`https://github.com/${this.repo}/releases/expanded_assets/${encodedTag}`), signal, { "Accept": "text/html" }));
        const assets = new Map<string, Asset>();
        const prefix = `/releases/download/${tag}/`;
        for (const [ , , href ] of page.matchAll(/<a\b[^>]*?\s+href\s*=\s*(["'])([^"']+)\1/gi)) {
            const target = this.releasePath(decodeEntities(href));
            const name = target?.startsWith(prefix) ? target.slice(prefix.length) : "";
            if (assetPattern.test(name)) {
                assets.set(name, { name,
                    size: null,
                    url: `https://github.com/${this.repo}/releases/download/${encodedTag}/${name}` });
            }
        }
        if (!assets.size) {
            throw new AppUpdateError(404, "No APK assets on this GitHub release");
        }
        return [ ...assets.values() ].sort((a, b) => assetOrder(a) - assetOrder(b));
    }

    private async webNotes(tag: string, signal: AbortSignal) {
        const feed = await readMetadata(await this.openUpstream(
            new URL(`https://github.com/${this.repo}/releases.atom`), signal, { "Accept": "application/atom+xml" }));
        for (const [ , entry ] of feed.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
            const id = entry.match(/<id>([^<]+)<\/id>/i)?.[1];
            if (!id?.endsWith(`/${tag}`)) {
                continue;
            }
            const content = entry.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i)?.[1] ?? "";
            const notes = decodeEntities(decodeEntities(content)
                .replace(/<li\b[^>]*>/gi, "- ")
                .replace(/<\/(p|li|h[1-6])>|<br\s*\/?>/gi, "\n")
                .replace(/<[^>]*>/g, "")).trim();
            const timestamp = entry.match(/<published>([^<]+)<\/published>/i)?.[1]
                ?? entry.match(/<updated>([^<]+)<\/updated>/i)?.[1] ?? "";
            return { notes,
                publishedAt: Number.isFinite(Date.parse(timestamp)) ? timestamp : "" };
        }
        return { notes: "",
            publishedAt: "" };
    }

    private async fetchLatest(): Promise<Release> {
        // Validate configuration before trying either upstream, and leave time for
        // the public web fallback within the mobile client's request deadline.
        const repo = this.repo;
        const deadline = Date.now() + 13000;
        const remaining = (limit: number) => AbortSignal.timeout(Math.min(limit, Math.max(0, deadline - Date.now())));
        if (this.githubToken) {
            try {
                return await this.apiLatest(remaining(5000));
            } catch (error) {
                if (error instanceof AppUpdateError && error.status === 503) {
                    throw error;
                }
            }
        }

        const signal = remaining(13000);
        const upstream = await this.openUpstream(new URL(`https://github.com/${repo}/releases/latest`), signal, { "Accept": "text/html" });
        const location = upstream.headers.location;
        upstream.destroy();
        const prefix = "/releases/tag/";
        const target = location && this.releasePath(location);
        const tag = target?.startsWith(prefix) ? target.slice(prefix.length) : "";
        const version = versionOf(tag);
        if (!redirects.includes(upstream.statusCode ?? 0) || !version) {
            throw new AppUpdateError(upstream.statusCode === 404 ? 404 : 502,
                `GitHub latest release returned an invalid redirect (HTTP ${upstream.statusCode})`);
        }
        const [ assets, details ] = await Promise.all([
            this.webAssets(tag, signal),
            this.webNotes(tag, remaining(2000))
                .catch(() => ({ notes: "",
                    publishedAt: "" })),
        ]);
        if (this.apiValidator?.release.tag !== tag) {
            this.apiValidator = undefined;
        }
        return { tag,
            version,
            assets,
            ...details };
    }

    private async getLatest(force: boolean) {
        if (!force && this.latestCache && this.latestCache.expires > Date.now()) {
            return this.latestCache.release;
        }
        this.latestRequest ??= this.fetchLatest().then((release) => {
            this.latestCache = { release,
                expires: Date.now() + metadataTTL };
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
        const cached = await this.cachedAsset(tag, asset.name, asset.size ?? undefined);
        return {
            assetName: asset.name,
            assetSize: asset.size ?? cached?.size ?? 0,
            downloadPath: `/api/app-update/download?${query}`,
            directDownloadUrl: asset.url,
            cached: Boolean(cached),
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
            if (!redirects.includes(upstream.statusCode ?? 0) || !upstream.headers.location) {
                throw new AppUpdateError(502, `GitHub APK returned HTTP ${upstream.statusCode}`);
            }
            url = new URL(upstream.headers.location, url);
        }
        throw new AppUpdateError(502, "Too many GitHub APK redirects");
    }

    private headers(res: ServerResponse, asset: string, size: number | null, cached: boolean) {
        res.setHeader("Content-Type", apkType);
        if (size !== null) {
            res.setHeader("Content-Length", size);
        }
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
        let received = 0;
        try {
            await mkdir(directory, { recursive: true });
            const file = await open(temporary, "wx", 0o600);
            try {
                if (res.destroyed) {
                    return;
                }
                const upstream = await this.archive(new URL(asset.url), abort.signal);
                const length = upstream.headers["content-length"];
                const upstreamSize = length === undefined ? null : Number(length);
                if (upstreamSize !== null && (!Number.isSafeInteger(upstreamSize) ||
                    upstreamSize <= 0 || upstreamSize > maxAPKSize ||
                    (asset.size !== null && upstreamSize !== asset.size))) {
                    upstream.destroy();
                    throw new AppUpdateError(502, "Invalid GitHub APK length");
                }
                const expectedSize = asset.size ?? upstreamSize;
                this.headers(res, asset.name, expectedSize, false);
                const cache = new Transform({
                    transform(chunk: Buffer, _encoding, done) {
                        received += chunk.length;
                        if (received > (expectedSize ?? maxAPKSize)) {
                            return done(new Error("GitHub APK exceeds expected length"));
                        }
                        void file.writeFile(chunk).then(() => done(null, chunk), done);
                    },
                    flush(done) {
                        done(received > 0 && (expectedSize === null || received === expectedSize) ? null : new Error("Incomplete GitHub APK"));
                    },
                });
                await pipeline(upstream, cache, res, { signal: abort.signal });
            } finally {
                await file.close();
            }
            await rm(receipt, { force: true });
            await rename(temporary, filename);
            // A missing receipt after an interrupted write causes a safe cache miss.
            await writeFile(receipt, `${this.repo}\n${received}`, { mode: 0o600 });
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
        const assets = known?.assets ?? await this.webAssets(tag, AbortSignal.timeout(13000));
        const asset = rawAsset ? assets.find((item) => item.name === rawAsset) : assets[0];
        if (!asset) {
            throw new AppUpdateError(404, "APK asset not found");
        }
        const key = `${tag}/${asset.name}`;
        const previous = this.downloads.get(key);
        if (previous) {
            await previous;
            const cached = await this.cachedAsset(tag, asset.name, asset.size ?? undefined);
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
