import localforage from "localforage";

import { getServerDoc, putServerDoc, serverStorageAvailable } from "@/lib/server-storage";

export type LogDomain = "image" | "video";
export type GenerationLogRecord = Record<string, unknown> & { id?: string };

const docNames: Record<LogDomain, string> = {
    image: "infinite-canvas:image_generation_logs",
    video: "infinite-canvas:video_generation_logs",
};
const localStores: Record<LogDomain, LocalForage> = {
    image: localforage.createInstance({ name: "infinite-canvas", storeName: "image_generation_logs" }),
    video: localforage.createInstance({ name: "infinite-canvas", storeName: "video_generation_logs" }),
};

async function readLocalLogs(domain: LogDomain): Promise<GenerationLogRecord[]> {
    const logs: GenerationLogRecord[] = [];
    await localStores[domain].iterate<GenerationLogRecord, void>((value) => {
        if (value && typeof value === "object") logs.push(value);
    });
    return logs;
}

async function writeLocalLogs(domain: LogDomain, logs: GenerationLogRecord[]) {
    await localStores[domain].clear();
    await Promise.all(logs.map((log) => (log.id ? localStores[domain].setItem(log.id, log) : undefined)));
}

async function readAll(domain: LogDomain): Promise<GenerationLogRecord[]> {
    if (serverStorageAvailable()) {
        const doc = await getServerDoc(docNames[domain]);
        if (doc !== null) {
            try {
                const parsed = JSON.parse(doc) as { logs?: GenerationLogRecord[] };
                return Array.isArray(parsed.logs) ? parsed.logs : [];
            } catch {
                return [];
            }
        }
        if (serverStorageAvailable()) {
            // 服务端还没有日志文档：把本地历史迁上去，之后以服务端为准
            const local = await readLocalLogs(domain);
            if (local.length && (await writeAll(domain, local))) await localStores[domain].clear();
            return local;
        }
    }
    return readLocalLogs(domain);
}

async function writeAll(domain: LogDomain, logs: GenerationLogRecord[]): Promise<boolean> {
    if (serverStorageAvailable() && (await putServerDoc(docNames[domain], JSON.stringify({ logs })))) return true;
    await writeLocalLogs(domain, logs);
    return false;
}

export async function readGenerationLogs(domain: LogDomain): Promise<GenerationLogRecord[]> {
    return readAll(domain);
}

export async function putGenerationLog(domain: LogDomain, log: { id?: string } & object): Promise<void> {
    const record = log as GenerationLogRecord;
    const logs = await readAll(domain);
    const index = logs.findIndex((item) => item.id && item.id === record.id);
    if (index >= 0) logs[index] = record;
    else logs.push(record);
    await writeAll(domain, logs);
}

export async function removeGenerationLogs(domain: LogDomain, ids: string[]): Promise<void> {
    const removed = new Set(ids);
    const logs = (await readAll(domain)).filter((log) => !log.id || !removed.has(log.id));
    await writeAll(domain, logs);
}

export async function replaceGenerationLogs(domain: LogDomain, logs: GenerationLogRecord[]): Promise<void> {
    await writeAll(domain, logs);
}
