import type { Agent } from "node:http";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";

export function outboundProxyURL(env: NodeJS.ProcessEnv = process.env): URL | undefined {
    const value = [ env.DOCKGE_OUTBOUND_PROXY, env.ALL_PROXY, env.HTTPS_PROXY, env.HTTP_PROXY ]
        .map((item) => item?.trim()).find(Boolean);
    if (!value) {
        return;
    }
    try {
        const url = new URL(value.replace(/^socks5:/i, "socks5h:"));
        if (!url.hostname || ![ "socks5h:", "http:", "https:" ].includes(url.protocol) ||
            (url.pathname && url.pathname !== "/") || url.search || url.hash) {
            throw new Error();
        }
        return url;
    } catch {
        throw new Error("Invalid Dockge outbound proxy configuration");
    }
}

export function outboundHttpsAgent(proxy?: URL): Agent | undefined {
    if (!proxy) {
        return;
    }
    return proxy.protocol === "socks5h:"
        ? new SocksProxyAgent(proxy, { timeout: 15000 })
        : new HttpsProxyAgent(proxy);
}
