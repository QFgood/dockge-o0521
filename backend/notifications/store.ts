import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

const maxItems = 200;

export interface NoticeInput {
    sourceId: string;
    sourceName?: string;
    title: string;
    body: string;
    level: string;
    targetModuleId?: string;
    priority?: number;
    tags?: string[];
}

export interface Notice extends NoticeInput {
    id: string;
    createdAt: string;
    read: boolean;
}

function isNotice(value: unknown): value is Notice {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const item = value as Partial<Notice>;
    return typeof item.id === "string" && typeof item.createdAt === "string"
        && typeof item.title === "string" && typeof item.body === "string"
        && typeof item.sourceId === "string" && typeof item.level === "string"
        && typeof item.read === "boolean"
        && (item.targetModuleId === undefined || typeof item.targetModuleId === "string")
        && (item.sourceName === undefined || typeof item.sourceName === "string")
        && (item.priority === undefined || Number.isInteger(item.priority) && item.priority >= 1 && item.priority <= 5)
        && (item.tags === undefined || Array.isArray(item.tags) && item.tags.every((tag) => typeof tag === "string"));
}

export class NotificationsStore {
    private readonly filename: string;
    private pending = Promise.resolve();

    constructor(dataDir: string) {
        this.filename = path.join(dataDir, "notifications.json");
    }

    private async load(): Promise<Notice[]> {
        try {
            const value: unknown = JSON.parse(await fs.readFile(this.filename, "utf8"));
            if (!Array.isArray(value) || !value.every(isNotice)) {
                throw new Error("Invalid notifications file");
            }
            return value.slice(0, maxItems);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return [];
            }
            throw error;
        }
    }

    async list(limit: number) {
        const items = await this.load();
        return {
            items: items.slice(0, Math.max(0, Math.min(limit, maxItems))),
            unreadCount: this.unread(items),
        };
    }

    push(input: NoticeInput) {
        return this.update((items) => {
            const item = {
                ...input,
                id: randomUUID(),
                createdAt: new Date().toISOString(),
                read: false,
            };
            items.unshift(item);
            return item;
        });
    }

    read(ids: string[], all: boolean) {
        return this.update((items) => {
            const selected = new Set(ids);
            for (const item of items) {
                if (all || selected.has(item.id)) {
                    item.read = true;
                }
            }
            return this.unread(items);
        });
    }

    delete(id: string) {
        return this.update((items) => {
            const index = items.findIndex((item) => item.id === id);
            if (index === -1) {
                return false;
            }
            items.splice(index, 1);
            return true;
        });
    }

    private unread(items: Notice[]) {
        return items.filter((item) => !item.read).length;
    }

    private update<T>(mutate: (items: Notice[]) => T): Promise<T> {
        const result = this.pending.then(async () => {
            const items = await this.load();
            const value = mutate(items);
            const temp = `${this.filename}.${randomUUID()}.tmp`;
            await fs.mkdir(path.dirname(this.filename), { recursive: true });
            try {
                await fs.writeFile(temp, JSON.stringify(items.slice(0, maxItems)), {
                    flag: "wx",
                    mode: 0o600,
                });
                await fs.rename(temp, this.filename);
            } finally {
                await fs.rm(temp, { force: true });
            }
            return value;
        });
        this.pending = result.then(() => {}, () => {});
        return result;
    }
}
