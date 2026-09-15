import { createReadStream, createWriteStream, promises as fsp } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Plugin } from "vite";

const DOC_NAME_PATTERN = /^[A-Za-z0-9:_-]+$/;
const BLOB_KEY_PATTERN = /^[a-z-]+:[A-Za-z0-9_-]+$/;
const META_SUFFIX = ".meta.json";
const TMP_SUFFIX = ".tmp";

type BlobMeta = { mimeType: string };

/** 提供同源共享存储 API：文档(JSON 状态) + 媒体 blob，数据落盘 data/storage/，所有访问同一 dev server 的浏览器共享。 */
export function storagePlugin(dataDir: string): Plugin {
    const docsDir = path.join(dataDir, "docs");
    const blobsDir = path.join(dataDir, "blobs");
    const ready = Promise.all([fsp.mkdir(docsDir, { recursive: true }), fsp.mkdir(blobsDir, { recursive: true })]).then(() => undefined);

    const handler = async (req: IncomingMessage, res: ServerResponse) => {
        await ready;
        const url = new URL(req.url || "/", "http://localhost");
        const segments = url.pathname.split("/").filter(Boolean);
        const method = req.method || "GET";

        if (segments[0] === "docs" && segments.length === 2 && DOC_NAME_PATTERN.test(segments[1])) {
            return handleDoc(req, res, method, path.join(docsDir, segments[1]));
        }
        if (segments[0] === "blobs" && segments.length === 1 && method === "GET") {
            return handleBlobList(res);
        }
        if (segments[0] === "blobs" && segments.length === 2) {
            const key = decodeURIComponent(segments[1]);
            if (BLOB_KEY_PATTERN.test(key)) return handleBlob(req, res, method, key);
        }
        sendJson(res, 404, { ok: false, error: "not found" });
    };

    async function handleDoc(req: IncomingMessage, res: ServerResponse, method: string, file: string) {
        if (method === "GET") {
            try {
                const content = await fsp.readFile(file, "utf8");
                res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
                res.end(content);
            } catch {
                sendJson(res, 404, { ok: false, error: "doc not found" });
            }
            return;
        }
        if (method === "PUT") {
            const body = await readBody(req);
            await atomicWrite(file, body);
            sendJson(res, 200, { ok: true, bytes: Buffer.byteLength(body) });
            return;
        }
        if (method === "DELETE") {
            await fsp.rm(file, { force: true });
            sendJson(res, 200, { ok: true });
            return;
        }
        sendJson(res, 405, { ok: false, error: "method not allowed" });
    }

    async function handleBlobList(res: ServerResponse) {
        const entries = await fsp.readdir(blobsDir);
        const items = [];
        for (const entry of entries) {
            if (entry.endsWith(META_SUFFIX) || entry.endsWith(TMP_SUFFIX)) continue;
            const stat = await fsp.stat(path.join(blobsDir, entry)).catch(() => null);
            if (!stat?.isFile()) continue;
            const meta = await readBlobMeta(entry);
            items.push({ key: decodeURIComponent(entry), bytes: stat.size, mimeType: meta.mimeType });
        }
        sendJson(res, 200, { ok: true, blobs: items });
    }

    async function handleBlob(req: IncomingMessage, res: ServerResponse, method: string, key: string) {
        const encoded = encodeURIComponent(key);
        const file = path.join(blobsDir, encoded);
        if (method === "GET" || method === "HEAD") {
            const stat = await fsp.stat(file).catch(() => null);
            if (!stat?.isFile()) {
                sendJson(res, 404, { ok: false, error: "blob not found" });
                return;
            }
            const meta = await readBlobMeta(encoded);
            const headers: Record<string, string | number> = {
                "content-type": meta.mimeType || "application/octet-stream",
                "content-length": stat.size,
                "cache-control": "public, max-age=31536000, immutable",
                "accept-ranges": "bytes",
            };
            const range = method === "GET" ? parseRange(req.headers.range, stat.size) : null;
            if (range) {
                res.writeHead(206, { ...headers, "content-length": range.end - range.start + 1, "content-range": `bytes ${range.start}-${range.end}/${stat.size}` });
                createReadStream(file, { start: range.start, end: range.end }).pipe(res);
                return;
            }
            res.writeHead(200, headers);
            if (method === "HEAD") return res.end();
            createReadStream(file).pipe(res);
            return;
        }
        if (method === "PUT") {
            const tmp = file + TMP_SUFFIX;
            await new Promise<void>((resolvePromise, rejectPromise) => {
                const out = createWriteStream(tmp);
                req.pipe(out);
                out.on("finish", () => resolvePromise());
                out.on("error", rejectPromise);
                req.on("error", rejectPromise);
            });
            await fsp.rename(tmp, file);
            await fsp.writeFile(file + META_SUFFIX, JSON.stringify({ mimeType: String(req.headers["content-type"] || "") } satisfies BlobMeta));
            const stat = await fsp.stat(file);
            sendJson(res, 200, { ok: true, bytes: stat.size });
            return;
        }
        if (method === "DELETE") {
            await fsp.rm(file, { force: true });
            await fsp.rm(file + META_SUFFIX, { force: true });
            sendJson(res, 200, { ok: true });
            return;
        }
        sendJson(res, 405, { ok: false, error: "method not allowed" });
    }

    async function readBlobMeta(encoded: string): Promise<BlobMeta> {
        try {
            return JSON.parse(await fsp.readFile(path.join(blobsDir, encoded + META_SUFFIX), "utf8")) as BlobMeta;
        } catch {
            return { mimeType: "" };
        }
    }

    async function atomicWrite(file: string, content: string) {
        const tmp = file + TMP_SUFFIX;
        await fsp.writeFile(tmp, content);
        await fsp.rename(tmp, file);
    }

    return {
        name: "infinite-canvas-storage",
        configureServer(server) {
            server.middlewares.use("/api/storage", (req, res, next) => {
                handler(req, res).catch(next);
            });
        },
        configurePreviewServer(server) {
            server.middlewares.use("/api/storage", (req, res, next) => {
                handler(req, res).catch(next);
            });
        },
    };
}

function parseRange(header: string | undefined, size: number): { start: number; end: number } | null {
    const match = header?.match(/^bytes=(\d*)-(\d*)$/);
    if (!match || (!match[1] && !match[2])) return null;
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] ? (match[2] ? Math.min(Number(match[2]), size - 1) : size - 1) : size - 1;
    if (start > end || start >= size) return null;
    return { start, end };
}

function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolvePromise, rejectPromise) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
        req.on("error", rejectPromise);
    });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
}
