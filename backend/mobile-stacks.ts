import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parse as parseEnv } from "dotenv";
import yaml from "yaml";
import { envsubstYAML, parseDockerPort, RUNNING } from "../common/util-common";
import type { DashboardConfigStore } from "./dashboard/config";
import type { DockgeServer } from "./dockge-server";
import { Stack } from "./stack";

type DashboardConfig = Awaited<ReturnType<DashboardConfigStore["load"]>>["config"];
type ScanDocker = typeof runDocker;
type Port = { service: string; hostPort: number; containerPort: number; protocol: string };
type Container = { Service: string; Name: string; State: string; Health?: string; Publishers?: unknown };

const execute = promisify(execFile);

async function runDocker(args: string[], cwd?: string): Promise<string> {
    const { stdout } = await execute("docker", args, {
        cwd,
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
}

function object(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
}

function portNumber(value: unknown): number {
    const port = typeof value === "string" || typeof value === "number" ? Number(value) : 0;
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
}

function asPort(service: string, host: unknown, target: unknown, transport: unknown): Port[] {
    const hostPort = portNumber(host);
    const containerPort = portNumber(target);
    const protocol = typeof transport === "string" ? transport.toLowerCase() : "tcp";
    return hostPort && containerPort && [ "tcp", "udp", "sctp" ].includes(protocol)
        ? [{ service,
            hostPort,
            containerPort,
            protocol }]
        : [];
}

export function parseComposeContainers(stdout: string): Container[] {
    let rows: unknown[];
    try {
        const parsed: unknown = JSON.parse(stdout);
        rows = Array.isArray(parsed) ? parsed : [ parsed ];
    } catch {
        // Older Compose versions produce newline-delimited objects.
        rows = [];
        for (const line of stdout.split("\n")) {
            if (!line.trim()) {
                continue;
            }
            try {
                rows.push(JSON.parse(line));
            } catch {
                // Non-JSON output is not a container record.
            }
        }
    }
    return rows.filter((row): row is Container => {
        const item = object(row);
        return typeof item.Service === "string" && typeof item.State === "string" && typeof item.Name === "string";
    });
}

export function declaredPorts(compose: unknown, hostname: string): Port[] {
    const ports: Port[] = [];
    for (const [ service, config ] of Object.entries(object(object(compose).services))) {
        const entries = object(config).ports;
        if (!Array.isArray(entries)) {
            continue;
        }
        for (const raw of entries) {
            let published: unknown;
            let target: unknown;
            let protocol: unknown;
            if (typeof raw === "string") {
                const [ binding, suffix ] = raw.split("/");
                const parts = binding.split(":");
                if (parts.length < 2) {
                    continue; // Target-only entries have no fixed host port.
                }
                [ published, target ] = parts.slice(-2);
                protocol = suffix;
            } else {
                const entry = object(raw);
                published = entry.published;
                target = entry.target;
                protocol = entry.protocol;
            }
            const host = String(published);
            const container = String(target);
            if (!/^\d+(?:-\d+)?$/.test(host) || !/^\d+(?:-\d+)?$/.test(container)) {
                continue;
            }
            const parsed = parseDockerPort(`${host}:${container}/${protocol ?? "tcp"}`, hostname);
            const [ firstHost, hostEnd ] = parsed.display.split("-").map(portNumber);
            const lastHost = hostEnd ?? firstHost;
            const [ firstTarget, targetEnd ] = container.split("-").map(portNumber);
            const lastTarget = targetEnd ?? firstTarget;
            if (!firstHost || !lastHost || !firstTarget || !lastTarget || lastHost < firstHost || lastTarget < firstTarget) {
                continue;
            }
            // A published range for one target represents a pool of possible ports.
            const additional = lastHost - firstHost === lastTarget - firstTarget ? lastHost - firstHost : 0;
            for (let offset = 0; offset <= additional; offset++) {
                ports.push(...asPort(service, firstHost + offset, firstTarget + offset, protocol));
            }
        }
    }
    return ports;
}

function parseYaml(text: string): unknown {
    try {
        return yaml.parse(text);
    } catch {
        return {};
    }
}

export function isLocalAddress(host: string): boolean {
    return [ "localhost", "127.0.0.1", "0.0.0.0", "::1", "::" ].includes(host.toLowerCase().replace(/^\[|\]$|\.$/g, ""));
}

function accessHostname(hostname: string): string {
    return hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
}

function stackUrls(stackName: string, compose: unknown, config: DashboardConfig, hostname: string): string[] {
    const groups = new Map(config.groups.filter((group) => group.enabled).map((group) => [ group.id, group.order ]));
    const groupDefault = config.groups[0].id;
    const overrides = config.stackLinkOverrides as Record<string, { groupId?: string; order?: number; hidden?: boolean }>;
    const raw = object(object(compose)["x-dockge"]).urls;
    const links: { url: string; group: string; order: number }[] = [];
    if (config.settings.showStackUrls && Array.isArray(raw)) {
        for (const url of raw) {
            if (typeof url !== "string") {
                continue;
            }
            // Match the IDs generated by dashboard:stack for local projects.
            const hash = createHash("sha256").update(url).digest("hex").slice(0, 24);
            const override = overrides[`stack:local:${encodeURIComponent(stackName)}:${hash}`];
            if (!override?.hidden) {
                links.push({
                    url,
                    group: override?.groupId ?? groupDefault,
                    order: override?.order ?? 1000,
                });
            }
        }
    }
    // Ordinary manual links are standalone. Honor explicit local Stack associations when present.
    for (const item of config.manualLinks as { stackName?: string; endpoint?: string; url: string; groupId: string; order: number; enabled: boolean }[]) {
        if (item.enabled && item.stackName === stackName && (!item.endpoint || item.endpoint === "local")) {
            links.push({
                url: item.url,
                group: item.groupId,
                order: item.order,
            });
        }
    }
    const urls = new Set<string>();
    for (const link of links.filter((link) => groups.has(link.group)).sort((a, b) =>
        groups.get(a.group)! - groups.get(b.group)! || a.order - b.order)) {
        try {
            const value = new URL(link.url);
            if ([ "http:", "https:" ].includes(value.protocol) && !value.username && !value.password) {
                if (isLocalAddress(value.hostname)) {
                    if (!hostname || isLocalAddress(hostname)) {
                        continue;
                    }
                    value.hostname = accessHostname(hostname);
                    urls.add(value.toString());
                } else {
                    urls.add(link.url);
                }
            }
        } catch {
            // Ignore invalid Compose links.
        }
    }
    return [ ...urls ];
}

export class MobileStackReader {
    private active = 0;
    private waiters: (() => void)[] = [];

    constructor(private readonly docker: ScanDocker = runDocker) {}

    async list(server: DockgeServer, hostname: string, dashboard: DashboardConfig) {
        const stacks = await Stack.getStackList(server);
        return Promise.all([ ...stacks.values() ].map((stack) =>
            this.withSlot(() => this.describe(stack, hostname, dashboard))));
    }

    private async withSlot<T>(callback: () => Promise<T>): Promise<T> {
        if (this.active < 5) {
            this.active++;
        } else {
            await new Promise<void>((resolve) => this.waiters.push(resolve));
        }
        try {
            return await callback();
        } finally {
            const next = this.waiters.shift();
            if (next) {
                next();
            } else {
                this.active--;
            }
        }
    }

    private async describe(stack: Stack, hostname: string, dashboard: DashboardConfig) {
        const managed = stack.isManagedByDockge;
        const files = managed ? [] : stack.composeConfigFiles.filter((file) => path.isAbsolute(file));
        const containers = await this.containers(stack, managed, files);
        const composeText = managed ? stack.composeYAML :
            files[0] ? await readFile(files[0], "utf8").catch(() => "") : "";
        const running = containers.filter((container) => container.State === "running");
        const services = new Map<string, { name: string; status: string }[]>();
        for (const item of containers) {
            const entries = services.get(item.Service) ?? [];
            entries.push({
                name: item.Name,
                status: item.Health || item.State,
            });
            services.set(item.Service, entries);
        }

        let ports: Port[];
        if (running.length > 0) {
            ports = running.flatMap((container) => {
                const publishers = container.Publishers;
                return Array.isArray(publishers) ? publishers.flatMap((raw) => {
                    const item = object(raw);
                    return asPort(container.Service, item.PublishedPort, item.TargetPort, item.Protocol);
                }) : [];
            });
        } else {
            ports = [];
            if (composeText && (containers.length > 0 || stack.status !== RUNNING)) {
                const globalEnv = managed ? await readFile(path.join(stack.path, "../global.env"), "utf8").catch(() => "") : "";
                const localEnv = managed ? stack.composeENV :
                    await readFile(path.join(path.dirname(files[0]), ".env"), "utf8").catch(() => "");
                const env = {
                    ...parseEnv(globalEnv),
                    ...parseEnv(localEnv),
                };
                try {
                    ports = declaredPorts(parseYaml(envsubstYAML(composeText, env)), hostname);
                } catch {
                    // An invalid or unresolved declaration has no published ports to report.
                }
            }
        }
        const uniquePorts = new Map<string, Port>();
        for (const port of ports) {
            const key = `${port.service}:${port.hostPort}:${port.containerPort}`;
            if (!uniquePorts.has(key) || port.protocol === "tcp") {
                uniquePorts.set(key, port);
            }
        }
        return {
            name: stack.name,
            status: stack.status,
            isManagedByDockge: managed,
            runningContainers: running.length,
            urls: stackUrls(stack.name, parseYaml(composeText), dashboard, hostname),
            ports: [ ...uniquePorts.values() ].map((port) => ({
                ...port,
                url: port.protocol === "tcp" && hostname && !isLocalAddress(hostname)
                    ? `http://${accessHostname(hostname)}:${port.hostPort}` : null,
            })),
            services: Object.fromEntries(services),
        };
    }

    private async containers(stack: Stack, managed: boolean, files: string[]): Promise<Container[]> {
        let compose: Container[] = [];
        try {
            if (managed || files.length > 0) {
                const command = [ "ps", "--all", "--format", "json" ];
                const args = managed ? stack.getComposeOptions(command[0], ...command.slice(1)) :
                    [ "compose", "--project-name", stack.name, ...files.flatMap((file) => [ "-f", file ]), ...command ];
                compose = parseComposeContainers(await this.docker(args, managed ? stack.path : path.dirname(files[0])));
            }
        } catch {
            // Engine inspection also works when the Compose files are unavailable.
        }

        try {
            const ids = (await this.docker([
                "ps", "--all", "--quiet", "--filter", `label=com.docker.compose.project=${stack.name}`,
            ])).split(/\s+/).filter((id) => /^[a-f0-9]{12,64}$/.test(id));
            if (!ids.length) {
                return compose;
            }
            const result: unknown = JSON.parse(await this.docker([ "inspect", "--type", "container", ...ids ]));
            if (!Array.isArray(result)) {
                return compose;
            }
            return result.map((raw): Container => {
                const item = object(raw);
                const labels = object(object(item.Config).Labels);
                const state = object(item.State);
                const ports = object(object(item.NetworkSettings).Ports);
                return {
                    Service: String(labels["com.docker.compose.service"] ?? ""),
                    Name: String(item.Name ?? "").replace(/^\//, ""),
                    State: String(state.Status ?? ""),
                    Health: String(object(state.Health).Status ?? ""),
                    Publishers: Object.entries(ports).flatMap(([ target, bindings ]) =>
                        Array.isArray(bindings) ? bindings.map((binding) => ({
                            PublishedPort: object(binding).HostPort,
                            TargetPort: target.split("/")[0],
                            Protocol: target.split("/")[1],
                        })) : []),
                };
            });
        } catch {
            return compose;
        }
    }
}
