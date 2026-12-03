import os from "node:os";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

export function cpuUsage(before: os.CpuInfo[], after: os.CpuInfo[]): number {
    if (before.length !== after.length) {
        return 0;
    }
    let total = 0;
    let idle = 0;
    for (let index = 0; index < after.length; index++) {
        const from = before[index].times;
        const to = after[index].times;
        const elapsed = to.user - from.user + to.nice - from.nice + to.sys - from.sys
            + to.irq - from.irq + to.idle - from.idle;
        if (elapsed >= 0 && to.idle >= from.idle) {
            total += elapsed;
            idle += to.idle - from.idle;
        }
    }
    return total > 0 ? percentage(total - idle, total) : 0;
}

function percentage(part: number, total: number): number {
    return total > 0 ? Math.round(Math.min(1, Math.max(0, part / total)) * 1000) / 10 : 0;
}

export function parseMeminfo(text: string): { total: number; available: number } | null {
    const total = Number(/^MemTotal:\s+(\d+)\s+kB\s*$/m.exec(text)?.[1]) * 1024;
    const available = Number(/^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(text)?.[1]) * 1024;
    if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(available)) {
        return null;
    }
    return {
        total,
        available: Math.min(total, available),
    };
}

async function readMemory() {
    if (os.platform() === "linux") {
        try {
            const info = parseMeminfo(await readFile("/proc/meminfo", "utf8"));
            if (info) {
                return info;
            }
        } catch {
            // The process may not have access to procfs.
        }
    }
    return {
        total: os.totalmem(),
        available: os.freemem(),
    };
}

async function sampleSystem() {
    const before = os.cpus();
    const [ memory ] = await Promise.all([ readMemory(), setTimeout(250) ]);
    const after = os.cpus();
    const used = Math.max(0, memory.total - memory.available);
    return {
        cpuPercent: cpuUsage(before, after),
        cpuCores: after.length,
        loadAvg: os.loadavg(),
        memoryPercent: percentage(used, memory.total),
        memoryUsedBytes: used,
        memoryTotalBytes: memory.total,
        uptimeSeconds: Math.floor(os.uptime()),
        timestamp: new Date().toISOString(),
    };
}

let pending: ReturnType<typeof sampleSystem> | undefined;

export function getSystemStats() {
    // Polling clients arriving in the same sample window share the CPU snapshots.
    pending ??= sampleSystem().finally(() => {
        pending = undefined;
    });
    return pending;
}
