import type { StateStorage } from "zustand/middleware";

import { localForageStorage } from "@/lib/localforage-storage";

const STORAGE_API_BASE = "/api/storage";
let serverDown = typeof window === "undefined";

/** 服务端共享存储是否可用；不可用时（静态部署等）自动降级浏览器本地存储。 */
export function serverStorageAvailable() {
    return !serverDown;
}

async function storageFetch(path: string, init?: RequestInit): Promise<Response | null> {
    if (serverDown) return null;
    try {
        const response = await fetch(`${STORAGE_API_BASE}${path}`, init);
        serverDown = false;
        return response;
    } catch {
        serverDown = true;
        return null;
    }
}

/** zustand persist 的服务端存储引擎：写穿透到 dev server，本地 localforage 仅作降级与首启迁移来源。 */
export const serverStorage: StateStorage = {
    getItem: async (name) => {
        const response = await storageFetch(`/docs/${name}`);
        if (response?.ok) return response.text();
        const local = await localForageStorage.getItem(name);
        if (response && response.status === 404 && local) {
            // 首次切换到服务端存储：把本地数据迁上去，之后以服务端为准
            await storageFetch(`/docs/${name}`, { method: "PUT", headers: { "content-type": "application/json" }, body: local });
        }
        return local;
    },
    setItem: async (name, value) => {
        const response = await storageFetch(`/docs/${name}`, { method: "PUT", headers: { "content-type": "application/json" }, body: value });
        if (response?.ok) return localForageStorage.removeItem(name);
        await localForageStorage.setItem(name, value);
    },
    removeItem: async (name) => {
        await storageFetch(`/docs/${name}`, { method: "DELETE" });
        await localForageStorage.removeItem(name);
    },
};

export async function getServerDoc(name: string): Promise<string | null> {
    const response = await storageFetch(`/docs/${name}`);
    if (!response || !response.ok) return null;
    return response.text();
}

export async function putServerDoc(name: string, value: string): Promise<boolean> {
    const response = await storageFetch(`/docs/${name}`, { method: "PUT", headers: { "content-type": "application/json" }, body: value });
    return Boolean(response?.ok);
}

export type ServerBlobInfo = { key: string; bytes: number; mimeType: string };

export function serverBlobUrl(key: string) {
    return `${STORAGE_API_BASE}/blobs/${encodeURIComponent(key)}`;
}

export async function listServerBlobs(): Promise<ServerBlobInfo[] | null> {
    const response = await storageFetch("/blobs");
    if (!response?.ok) return null;
    const body = (await response.json()) as { blobs?: ServerBlobInfo[] };
    return body.blobs || [];
}

export async function headServerBlob(key: string): Promise<boolean | null> {
    const response = await storageFetch(`/blobs/${encodeURIComponent(key)}`, { method: "HEAD" });
    if (!response) return null;
    return response.ok;
}

export async function getServerBlob(key: string): Promise<Blob | null> {
    const response = await storageFetch(`/blobs/${encodeURIComponent(key)}`);
    if (!response?.ok) return null;
    return response.blob();
}

export async function putServerBlob(key: string, blob: Blob): Promise<boolean> {
    const response = await storageFetch(`/blobs/${encodeURIComponent(key)}`, { method: "PUT", headers: { "content-type": blob.type || "application/octet-stream" }, body: blob });
    return Boolean(response?.ok);
}

export async function deleteServerBlob(key: string): Promise<void> {
    await storageFetch(`/blobs/${encodeURIComponent(key)}`, { method: "DELETE" });
}
