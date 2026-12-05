import type { Request } from "express";
import { BlockList, isIP } from "node:net";

const local = new BlockList();
local.addSubnet("127.0.0.0", 8);
local.addSubnet("10.0.0.0", 8);
local.addSubnet("172.16.0.0", 12);
local.addSubnet("192.168.0.0", 16);
local.addAddress("::1", "ipv6");
local.addSubnet("fc00::", 7, "ipv6");
local.addSubnet("fe80::", 10, "ipv6");

export function isLanPeer(address?: string): boolean {
    if (!address) {
        return false;
    }
    const family = isIP(address);
    return family !== 0 && local.check(address, family === 6 ? "ipv6" : "ipv4");
}

export function acceptsLanLogin(req: Request): boolean {
    if (process.env.DOCKGE_LAN_AUTO_LOGIN?.trim().toLowerCase() === "false" ||
        !isLanPeer(req.socket.remoteAddress)) {
        return false;
    }
    for (const name of [ "x-forwarded-for", "x-real-ip", "cf-connecting-ip", "true-client-ip" ]) {
        const addresses = req.get(name);
        if (addresses !== undefined && !addresses.split(",").every((address) => isLanPeer(address.trim()))) {
            return false;
        }
    }
    // This endpoint does not interpret RFC 7239 proxy chains or CDN markers
    // that do not themselves identify the original client.
    const proxyWithoutClient = (req.get("X-Forwarded-Host") !== undefined ||
        req.get("X-Forwarded-Proto") !== undefined) &&
        req.get("X-Forwarded-For") === undefined && req.get("X-Real-IP") === undefined;
    if (proxyWithoutClient || req.get("Forwarded") !== undefined || req.get("CF-Ray") !== undefined) {
        return false;
    }
    const origin = req.get("Origin");
    if (origin !== undefined || req.get("Sec-Fetch-Site") !== undefined) {
        // Browser clients must be same-origin and use a LAN IP literal. This
        // also keeps arbitrary websites from obtaining a JWT via DNS rebinding.
        try {
            const url = new URL(`${req.protocol}://${req.get("Host")}`);
            return req.get("Sec-Fetch-Site") === "same-origin" &&
                (origin === undefined || origin === url.origin) &&
                isLanPeer(url.hostname.replace(/^\[|\]$/g, ""));
        } catch {
            return false;
        }
    }
    return true;
}
