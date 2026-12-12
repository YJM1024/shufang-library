import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "site");
// 测试用 SHU_FANG_STATE_DIR 指向独立的目录，线上服务不设这个变量就写 library/state。
const STATE_DIR = process.env.SHU_FANG_STATE_DIR
  ? path.resolve(process.env.SHU_FANG_STATE_DIR)
  : path.join(path.dirname(ROOT), "state");
const STATE_FILE = path.join(STATE_DIR, "library.json");
const BACKUP_FILE = path.join(STATE_DIR, "library.bak.json");
const PORT = Number(process.env.PORT || 6187);
const HOST = "127.0.0.1";
const MAX_BODY = 2 * 1024 * 1024;
const BACKUP_DIR = path.join(STATE_DIR, "backups");
const TOKEN_FILE = path.join(STATE_DIR, "write-token");

// 阅读状态只允许书房页面自己写：页面从 HTML 里的 meta 拿到写令牌，脚本没有令牌就写不进来。
// 令牌落在 state/ 里，重启服务不变，所以开着的页面刷新前不会失效。
function loadWriteToken() {
  try {
    const saved = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (saved) return saved;
  } catch {}
  const token = crypto.randomBytes(16).toString("hex");
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, token, "utf8");
  return token;
}

const WRITE_TOKEN = loadWriteToken();

function writeTokenFromRequest(request) {
  const url = new URL(request.url || "/", "http://internal");
  return url.searchParams.get("t") || request.headers["x-state-write-token"] || "";
}

// 双保险：写请求必须来自本站页面（同源），并带上页面里的写令牌。
function requestComesFromPage(request) {
  const host = request.headers.host;
  if (!host) return false;
  const expected = `http://${host}`;
  const origin = request.headers.origin;
  const referer = request.headers.referer;
  const fromPage = typeof origin === "string"
    ? origin === expected
    : typeof referer === "string" && referer.startsWith(`${expected}/`);
  if (!fromPage) return false;
  const site = request.headers["sec-fetch-site"];
  if (site && site !== "same-origin") return false;
  return true;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function send(response, status, body, type = "text/plain; charset=utf-8") {
  response.writeHead(status, {
    "Content-Type": type,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("state body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function stateTime(entry) {
  if (!entry || typeof entry !== "object") return 0;
  const stamp = typeof entry.updatedAt === "string" ? Date.parse(entry.updatedAt) : NaN;
  return Number.isFinite(stamp) ? stamp : 0;
}

// 已读只增不减：两处状态合并时，已读条目取并集，覆盖区间取并集，只有写入方明确
// 标了“手动未读”的条目才允许从已读里去掉。这样旧标签页、旧存档再写回来也回滚不了。
function unionIntervals(first, second) {
  const source = [...(Array.isArray(first) ? first : []), ...(Array.isArray(second) ? second : [])];
  const intervals = source
    .filter((pair) => Array.isArray(pair) && pair.length === 2)
    .map(([start, end]) => [Number(start), Number(end)])
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((left, right) => left[0] - right[0]);
  const merged = [];
  for (const [start, end] of intervals) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 0.0002) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function mergeEntry(previous, incoming) {
  if (!previous) return incoming;
  if (stateTime(incoming) < stateTime(previous)) return previous;
  const manualUnread = new Set(Array.isArray(incoming.manualUnread) ? incoming.manualUnread : []);
  const read = new Set([
    ...(Array.isArray(previous.read) ? previous.read : []),
    ...(Array.isArray(incoming.read) ? incoming.read : []),
  ]);
  for (const id of manualUnread) read.delete(id);
  const coverage = { ...(previous.coverage && typeof previous.coverage === "object" ? previous.coverage : {}) };
  for (const [id, intervals] of Object.entries(incoming.coverage || {})) {
    coverage[id] = unionIntervals(coverage[id], intervals);
  }
  return { ...incoming, read: [...read], coverage, manualUnread: [...manualUnread] };
}

// 合并而不是覆盖：客户端只带回它自己知道的书，没带上的书一律保留，避免任何一个
// 浏览器（尤其是存储为空的那个）把别的书的已读状态抹掉。
function mergeBooks(previous, incoming) {
  const merged = { ...(previous && typeof previous === "object" ? previous : {}) };
  for (const [id, entry] of Object.entries(incoming || {})) {
    if (!entry || typeof entry !== "object") continue;
    merged[id] = mergeEntry(merged[id], entry);
  }
  return merged;
}

function readPreviousState() {
  if (!fs.existsSync(STATE_FILE)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return parsed && typeof parsed === "object" && parsed.books ? parsed : null;
  } catch {
    return null;
  }
}

async function handleState(request, response) {
  if (request.method === "GET" || request.method === "HEAD") {
    if (!fs.existsSync(STATE_FILE)) {
      send(response, 404, JSON.stringify({ error: "no state" }), "application/json; charset=utf-8");
      return;
    }
    const body = fs.readFileSync(STATE_FILE, "utf8");
    response.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    });
    response.end(request.method === "HEAD" ? "" : body);
    return;
  }

  if (request.method === "PUT" || request.method === "POST") {
    if (!requestComesFromPage(request) || writeTokenFromRequest(request) !== WRITE_TOKEN) {
      try {
        fs.appendFileSync(
          path.join(path.dirname(ROOT), ".tmp", "state-rejected.log"),
          `${new Date().toISOString()} origin=${request.headers.origin || "-"} referer=${request.headers.referer || "-"} ua=${(request.headers["user-agent"] || "-").slice(0, 60)}\n`,
          "utf8",
        );
      } catch {}
      send(response, 403, JSON.stringify({ error: "state writes are only accepted from the book page" }), "application/json; charset=utf-8");
      return;
    }
    const raw = await readBody(request);
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      send(response, 400, JSON.stringify({ error: "invalid json" }), "application/json; charset=utf-8");
      return;
    }
    if (!data || typeof data !== "object" || !data.books || typeof data.books !== "object") {
      send(response, 400, JSON.stringify({ error: "invalid state" }), "application/json; charset=utf-8");
      return;
    }
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const previous = readPreviousState();
    const merged = {
      version: 1,
      lastBook: typeof data.lastBook === "string" ? data.lastBook : previous?.lastBook ?? null,
      books: mergeBooks(previous?.books, data.books),
    };
    const temp = `${STATE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(merged, null, 2), "utf8");
    if (previous) {
      try {
        fs.copyFileSync(STATE_FILE, BACKUP_FILE);
      } catch {}
      try {
        const day = new Date().toISOString().slice(0, 10);
        const daily = path.join(BACKUP_DIR, `library-${day}.json`);
        if (!fs.existsSync(daily)) {
          fs.mkdirSync(BACKUP_DIR, { recursive: true });
          fs.copyFileSync(STATE_FILE, daily);
        }
      } catch {}
    }
    fs.renameSync(temp, STATE_FILE);
    send(response, 200, JSON.stringify({ ok: true, books: Object.keys(merged.books).length }), "application/json; charset=utf-8");
    return;
  }

  send(response, 405, "Method not allowed");
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://${HOST}:${PORT}`);
    let pathname = decodeURIComponent(url.pathname);

    if (pathname === "/api/state") {
      await handleState(request, response);
      return;
    }

    if (pathname === "/" || pathname === "") pathname = "/index.html";

    const filePath = path.resolve(ROOT, `.${pathname}`);
    if (filePath !== ROOT && !filePath.startsWith(`${ROOT}${path.sep}`)) {
      send(response, 403, "Forbidden");
      return;
    }

    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      send(response, 404, `Not found: ${pathname}`);
      return;
    }

    const extension = path.extname(filePath).toLowerCase();
    const type = MIME[extension] || "application/octet-stream";
    const stat = fs.statSync(filePath);

    // 只在站点首页注入写令牌；页面据此才能写阅读状态。
    if (pathname === "/index.html") {
      const html = fs
        .readFileSync(filePath, "utf8")
        .replace(/<\/head>/i, `<meta name="state-write-token" content="${WRITE_TOKEN}"></head>`);
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(html),
        "Cache-Control": "no-store",
      });
      response.end(request.method === "HEAD" ? "" : html);
      return;
    }

    response.writeHead(200, {
      "Content-Type": type,
      "Content-Length": stat.size,
      "Cache-Control": "no-store",
    });

    if (request.method === "HEAD") {
      response.end();
      return;
    }

    fs.createReadStream(filePath).pipe(response);
  } catch (error) {
    console.error(error);
    send(response, 500, "Internal error");
  }
});

server.listen(PORT, HOST, () => {
  console.log(`书房: http://${HOST}:${PORT}`);
  console.log(`state: ${STATE_FILE}`);
});
