import localforage from "localforage";
import { nanoid } from "nanoid";

import { withLocalProxy } from "@/stores/use-config-store";
import { deleteServerBlob, getServerBlob, headServerBlob, listServerBlobs, putServerBlob, serverBlobUrl, serverStorageAvailable } from "@/lib/server-storage";

export type UploadedFile = { url: string; storageKey: string; bytes: number; mimeType: string; width?: number; height?: number; durationMs?: number };

const store = localforage.createInstance({ name: "infinite-canvas", storeName: "media_files" });
const objectUrls = new Map<string, string>();

export async function uploadMediaFile(input: string | Blob, prefix = "file"): Promise<UploadedFile> {
    const blob = typeof input === "string" ? await (await fetch(withLocalProxy(input))).blob() : input;
    const storageKey = `${prefix}:${nanoid()}`;
    const localUrl = URL.createObjectURL(blob);
    const meta = blob.type.startsWith("video/") ? await readVideoMeta(localUrl) : blob.type.startsWith("audio/") ? await readAudioMeta(localUrl) : {};
    if (serverStorageAvailable() && (await putServerBlob(storageKey, blob))) {
        URL.revokeObjectURL(localUrl);
        const url = serverBlobUrl(storageKey);
        objectUrls.set(storageKey, url);
        return { url, storageKey, bytes: blob.size, mimeType: blob.type || "application/octet-stream", ...meta };
    }
    await store.setItem(storageKey, blob);
    objectUrls.set(storageKey, localUrl);
    return { url: localUrl, storageKey, bytes: blob.size, mimeType: blob.type || "application/octet-stream", ...meta };
}

export async function resolveMediaUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    const cached = objectUrls.get(storageKey);
    if (cached) return cached;
    if (serverStorageAvailable()) {
        const exists = await headServerBlob(storageKey);
        if (exists) return serverBlobUrl(storageKey);
        if (exists === false) {
            const local = await store.getItem<Blob>(storageKey);
            if (!local) return fallback;
            // 首启迁移：本地独有的媒体补传到服务端
            if (await putServerBlob(storageKey, local)) {
                await store.removeItem(storageKey);
                return serverBlobUrl(storageKey);
            }
            const url = URL.createObjectURL(local);
            objectUrls.set(storageKey, url);
            return url;
        }
    }
    const blob = await store.getItem<Blob>(storageKey);
    if (!blob) return fallback;
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function getMediaBlob(storageKey: string) {
    if (serverStorageAvailable()) {
        const blob = await getServerBlob(storageKey);
        if (blob) return blob;
        if (!serverStorageAvailable()) return store.getItem<Blob>(storageKey);
        const local = await store.getItem<Blob>(storageKey);
        if (local && (await putServerBlob(storageKey, local))) await store.removeItem(storageKey);
        return local;
    }
    return store.getItem<Blob>(storageKey);
}

export async function setMediaBlob(storageKey: string, blob: Blob) {
    if (serverStorageAvailable() && (await putServerBlob(storageKey, blob))) {
        await store.removeItem(storageKey);
        const url = serverBlobUrl(storageKey);
        objectUrls.set(storageKey, url);
        return url;
    }
    await store.setItem(storageKey, blob);
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function deleteStoredMedia(keys: Iterable<string>) {
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            const url = objectUrls.get(key);
            if (url && url.startsWith("blob:")) URL.revokeObjectURL(url);
            objectUrls.delete(key);
            await deleteServerBlob(key);
            await store.removeItem(key);
        }),
    );
}

export async function cleanupUnusedMedia(usedData: unknown) {
    const usedKeys = collectMediaStorageKeys(usedData);
    if (serverStorageAvailable()) {
        const blobs = await listServerBlobs();
        if (blobs) {
            await Promise.all(blobs.filter((blob) => !blob.key.startsWith("image:") && !usedKeys.has(blob.key)).map((blob) => deleteServerBlob(blob.key)));
            return;
        }
    }
    const unused: string[] = [];
    await store.iterate((_value, key) => {
        if (!usedKeys.has(key)) unused.push(key);
    });
    await Promise.all(unused.map((key) => store.removeItem(key)));
}

export function collectMediaStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.includes(":")) keys.add(value.storageKey);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectMediaStorageKeys(child, keys)) : collectMediaStorageKeys(item, keys)));
    return keys;
}

function readVideoMeta(url: string) {
    return new Promise<{ width: number; height: number; durationMs?: number }>((resolve) => {
        const video = document.createElement("video");
        const done = () => resolve({ width: video.videoWidth || 1280, height: video.videoHeight || 720, durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined });
        video.onloadedmetadata = done;
        video.onerror = done;
        video.src = url;
    });
}

function readAudioMeta(url: string) {
    return new Promise<{ durationMs?: number }>((resolve) => {
        const audio = document.createElement("audio");
        const done = () => resolve({ durationMs: Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : undefined });
        audio.onloadedmetadata = done;
        audio.onerror = done;
        audio.src = url;
    });
}
