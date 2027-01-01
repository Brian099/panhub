#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  APP_VERSION, AppError, JsonStore, PROVIDER_DEFS, PROVIDER_MAP, TaskManager,
  isBusyAt, nowIso, numberOr, safeName
} from "./config.mjs";
import { ProviderError, SidecarPool } from "./sidecars.mjs";
import { FnosIntegration, directoryId } from "./fnos.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8"
};
const GATEWAY_PREFIX = "/app/panhub";
const DEFAULT_PORTS = {};

function parseArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];
    if (!current.startsWith("--")) continue;
    const key = current.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      index += 1;
    } else args[key] = true;
  }
  return args;
}

function identity(req, config) {
  const raw = req.headers["x-trim-userid"];
  let uid = Number(Array.isArray(raw) ? raw[0] : raw);
  if (!Number.isFinite(uid) || uid <= 0) uid = Number(config.devUid) || 0;
  let username = String(req.headers["x-trim-username"] || "user");
  try { username = decodeURIComponent(username); } catch {}
  return { uid, username, isAdmin: String(req.headers["x-trim-isadmin"] || "").toLowerCase() === "true" };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  if (res.headersSent) return res.destroy();
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

function ok(res, data) {
  sendJson(res, 200, { ok: true, data });
}

function fail(res, error) {
  const status = Number(error?.status) > 0 ? Number(error.status) : (error instanceof ProviderError ? 502 : 500);
  const code = error?.code || (status === 404 ? "NOT_FOUND" : "INTERNAL_ERROR");
  let message = error?.message || "服务器内部错误";
  if (error instanceof ProviderError && !error.provider) message = "网盘服务不可用";
  sendJson(res, status, { ok: false, error: { code: String(code), message, provider: error?.provider || undefined } });
}

async function readJson(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) throw new AppError("请求体过大", 413, "BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not object");
    return value;
  } catch {
    throw new AppError("请求体不是有效 JSON 对象", 400, "INVALID_JSON");
  }
}

function normalizeBrowseItem(item, providerId) {
  return {
    provider: providerId,
    fid: String(item.fid ?? item.id ?? ""),
    parentFid: String(item.parentFid ?? item.parent ?? ""),
    name: String(item.name ?? item.file_name ?? "未命名"),
    isDir: item.isDir === true || item.type === "folder" || item.type === "dir",
    size: Math.max(0, numberOr(item.size, 0)),
    mtime: numberOr(item.mtime ?? item.mtimeMs ?? item.modifiedTime ?? item.updatedAt, 0),
    ctime: numberOr(item.ctime ?? item.createdAt, 0),
    category: String(item.category ?? ""),
    mediaType: String(item.mediaType ?? ""),
    thumbnail: String(item.thumbnail ?? ""),
    pathText: String(item.path ?? item.pathText ?? item.fullPath ?? "")
  };
}

function providerSort(a, b) {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  return String(a.name).localeCompare(String(b.name), "zh-CN", { numeric: true });
}

function publicProviders(pool) {
  return PROVIDER_DEFS.map((def) => ({ id: def.id, name: def.name, shortName: def.shortName, color: def.color, rootFid: def.rootFid }));
}

function safePublicError(error) {
  const message = String(error?.message || "操作失败").slice(0, 500);
  return { message, code: String(error?.code || "") };
}

async function listLocalDirs(root, max = 500) {
  const output = [""];
  let truncated = false;
  async function walk(relative, depth) {
    if (depth > 5 || output.length >= max) return;
    let entries = [];
    try {
      entries = await fs.promises.readdir(relative ? path.join(root, relative) : root, { withFileTypes: true });
    } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (relative === "" && entry.name === "System Volume Information") continue;
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (output.length >= max) { truncated = true; break; }
      output.push(next);
      await walk(next, depth + 1);
    }
  }
  await walk("", 0);
  return { dirs: output, truncated };
}

function authStartSpec(providerId) {
  if (providerId === "cloud189") return { path: "/api/account/qr/start", body: {} };
  if (providerId === "ucpan") return { path: "/api/account/login/start", body: { mode: "qr" } };
  return { path: "/api/account/login/start", body: {} };
}

function authPollSpec(providerId, body) {
  if (providerId === "cloud189") return { path: "/api/account/qr/poll", body: { handle: body.handle } };
  if (providerId === "ucpan") return { path: "/api/account/login/poll", body: { loginId: body.loginId } };
  return { path: "/api/account/login/qr", body: { cancel: body.cancel === true } };
}

export async function createRuntime(options = {}) {
  const dataRoot = path.resolve(options.dataRoot || path.join(process.cwd(), "data"));
  const devUid = Number(options.devUid || 0);
  fs.mkdirSync(path.join(dataRoot, "logs"), { recursive: true, mode: 0o700 });
  const logFile = path.join(dataRoot, "logs", "panhub.log");
  let logger = (message) => {
    try { fs.appendFileSync(logFile, `${nowIso()} ${String(message).replace(/[\r\n]+/g, " ")}\n`, { mode: 0o600 }); } catch {}
  };
  if (options.logger) logger = options.logger;
  const store = new JsonStore({ dataRoot });
  const testMode = options.testMode === true || process.env.PANHUB_TEST_MODE === "1";
  const fnos = options.fnos || new FnosIntegration({ appName: "panhub", testMode, logger });
  let pool;
  if (options.pool) pool = options.pool;
  else {
    let externalProviders = options.externalProviders || {};
    try {
      const fileExternal = JSON.parse(fs.readFileSync(path.join(dataRoot, "external-providers.json"), "utf8"));
      if (fileExternal && typeof fileExternal === "object") externalProviders = { ...externalProviders, ...fileExternal };
    } catch {}
    pool = new SidecarPool({
      providerDir: path.join(__dirname, "providers"),
      dataRoot,
      stagingRoot: store.stagingRoot,
      logger,
      externalProviders
    });
  }
  if (options.startBackends !== false) await pool.start();
  const tasks = new TaskManager({ store, pool, fnos, logger });
  tasks.loadExistingUsers();
  tasks.checkSchedulesNow();
  tasks.setClockTicker(options.tickMs || 15000);
  const inflightUploads = new Set();
  async function cleanupStaging() {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    async function walk(dir) {
      let entries = [];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile() && !inflightUploads.has(full)) {
          try { if ((await fs.promises.stat(full)).mtimeMs < cutoff) await fs.promises.rm(full, { force: true }); } catch {}
        }
      }
    }
    await walk(store.stagingRoot);
  }
  cleanupStaging().catch(() => {});
  const housekeeping = setInterval(() => cleanupStaging().catch(() => {}), 6 * 60 * 60 * 1000);
  housekeeping.unref?.();
  const config = { dataRoot, devUid, testMode };

  async function providersSnapshot(uid) {
    const now = new Date();
    const user = tasks.ensureUser(uid);
    const results = [];
    for (const def of PROVIDER_DEFS) {
      const busyCfg = user.settings.busy[def.id] || { pauseOnBusy: true, periods: [] };
      const base = {
        ...publicProviders(pool).find((item) => item.id === def.id),
        online: true,
        bound: false,
        account: null,
        status: "unbound",
        isBusy: isBusyAt(now, busyCfg),
        pauseOnBusy: busyCfg.pauseOnBusy !== false,
        periods: busyCfg.periods,
        capabilities: pool.capabilities?.get?.(def.id) || null
      };
      try {
        const me = await pool.request(uid, def.id, { path: "/api/me", timeoutMs: 8000 });
        const data = me.data || {};
        results.push({
          ...base,
          bound: data.bound === true,
          account: data.account || null,
          status: data.status || (data.bound ? "ok" : "unbound")
        });
      } catch (error) {
        results.push({ ...base, online: false, error: safePublicError(error).message });
      }
    }
    return results;
  }

  async function browse(uid, body) {
    const requested = Array.isArray(body.providers) && body.providers.length ? body.providers : PROVIDER_DEFS.map((p) => p.id);
    const ids = [...new Set(requested.map(String))].filter((id) => PROVIDER_MAP[id]);
    const paths = body.paths && typeof body.paths === "object" ? body.paths : {};
    const items = [];
    const errors = {};
    const counts = {};
    await Promise.all(ids.map(async (id) => {
      try {
        const fid = String(paths[id] ?? PROVIDER_MAP[id].rootFid);
        const result = await pool.request(uid, id, { path: `/api/files?fid=${encodeURIComponent(fid)}`, timeoutMs: 60000 });
        const raw = Array.isArray(result.data?.items) ? result.data.items : [];
        const normalized = raw.map((item) => normalizeBrowseItem(item, id)).filter((item) => item.fid);
        counts[id] = normalized.length;
        items.push(...normalized);
      } catch (error) {
        if (error instanceof ProviderError && error.status === 401) {
          errors[id] = "账号尚未连接或授权已过期，请点击左侧“连接账号”";
        } else {
          errors[id] = safePublicError(error).message;
        }
      }
    }));
    items.sort(providerSort);
    return { items, errors, counts };
  }

  async function searchAll(uid, body) {
    const keyword = String(body.keyword || "").trim().slice(0, 100);
    if (!keyword) throw new AppError("请输入搜索关键词", 400, "EMPTY_QUERY");
    const requested = Array.isArray(body.providers) ? body.providers : PROVIDER_DEFS.map((provider) => provider.id);
    const ids = [...new Set(requested.map(String))].filter((id) => PROVIDER_MAP[id]);
    if (!ids.length) return { keyword, items: [], errors: {}, counts: {} };
    const items = [];
    const errors = {};
    const counts = {};
    await Promise.all(ids.map(async (id) => {
      try {
        // Every bundled adapter exposes a documented search endpoint. Omitting
        // a folder id asks the provider to search its accessible drive rather
        // than only the visible directory, which is what mixed search needs.
        const result = await pool.request(uid, id, {
          path: `/api/files/search?keyword=${encodeURIComponent(keyword)}&limit=100`,
          timeoutMs: 60000
        });
        const raw = Array.isArray(result.data) ? result.data
          : Array.isArray(result.data?.items) ? result.data.items
          : Array.isArray(result.data?.list) ? result.data.list : [];
        const normalized = raw.map((item) => normalizeBrowseItem(item, id)).filter((item) => item.fid);
        counts[id] = normalized.length;
        items.push(...normalized);
      } catch (error) {
        if (error instanceof ProviderError && error.status === 401) {
          errors[id] = "账号尚未连接或授权已过期，请点击左侧“连接账号”";
        } else {
          errors[id] = safePublicError(error).message;
        }
      }
    }));
    const order = Object.fromEntries(PROVIDER_DEFS.map((provider, index) => [provider.id, index]));
    items.sort((a, b) => (order[a.provider] - order[b.provider]) || providerSort(a, b));
    return { keyword, items, errors, counts };
  }

  function publicSettings(uid) {
    const raw = tasks.ensureUser(uid).settings;
    return {
      concurrency: raw.concurrency,
      busy: raw.busy
    };
  }

  async function authorizedDirs(uid, { force = false, match = "" } = {}) {
    if (!fnos.available()) {
      throw new AppError("当前不在飞牛 fnOS 应用宿主环境中，无法使用 NAS 目录授权", 503, "FNOS_UNAVAILABLE");
    }
    try {
      const dirs = await fnos.listUserDirs(uid, { force });
      return {
        available: true, testMode: fnos.testMode, dirs: dirs.map((dir) => fnos.publicDir(dir)),
        matchedId: match ? (dirs.find((dir) => dir.path === path.resolve(match))?.id || "") : ""
      };
    } catch (error) {
      throw new AppError(`读取 fnOS 授权目录失败：${String(error.message || error).slice(0, 300)}`, 502, "FNOS_API_ERROR");
    }
  }

  async function chosenDirectory(uid, id) {
    try {
      const dir = await fnos.resolveDir(uid, id, { requireWritable: true, force: true });
      if (!dir) throw new AppError("请选择要保存到的 NAS 目录", 400, "TARGET_REQUIRED");
      return dir;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(String(error.message || "保存目录不可用"), 409, "TARGET_NOT_AUTHORIZED");
    }
  }

  const server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url || "/", "http://localhost");
    let pathname = requestUrl.pathname;
    if (pathname === GATEWAY_PREFIX) pathname = "/";
    else if (pathname.startsWith(`${GATEWAY_PREFIX}/`)) pathname = pathname.slice(GATEWAY_PREFIX.length) || "/";
    const who = identity(req, config);
    try {
      if (pathname.startsWith("/api/")) {
        if (!who.uid) throw new AppError("缺少网关用户身份", 401, "UNAUTHENTICATED");
        const uid = who.uid;

        if (pathname === "/api/health" && req.method === "GET") {
          return ok(res, { status: "up", app: "panhub", version: APP_VERSION, time: nowIso(), fnos: fnos.available(), testMode: fnos.testMode });
        }

        if (pathname === "/api/providers" && req.method === "GET") {
          return ok(res, { providers: await providersSnapshot(uid), serverTime: nowIso() });
        }

        if (pathname === "/api/authorized-dirs" && req.method === "GET") {
          if (requestUrl.searchParams.get("refresh") === "1") fnos.clearCache(uid);
          return ok(res, await authorizedDirs(uid, { force: requestUrl.searchParams.get("refresh") === "1", match: requestUrl.searchParams.get("match") || "" }));
        }

        if (pathname === "/api/test/authorize-dir" && req.method === "POST") {
          if (!fnos.testMode) throw new AppError("接口不存在", 404, "NOT_FOUND");
          const body = await readJson(req);
          let resolved;
          try { resolved = fnos.addTestDirectory(body.path); }
          catch (error) { throw new AppError(String(error.message || "测试目录无效"), 400, "INVALID_TEST_DIR"); }
          const dirs = await authorizedDirs(uid, { force: true });
          return ok(res, { dir: dirs.dirs.find((item) => item.id === directoryId(resolved)), ...dirs });
        }

        if (pathname === "/api/providers/quark/auth/revoke-qr" && req.method === "GET") {
          const qrPath = requestUrl.searchParams.get("p") || "";
          if (!qrPath) throw new AppError("缺少解除授权二维码路径", 400, "MISSING_QR_PATH");
          const upstream = await pool.fetchRaw(uid, "quark", { path: `/api/account/revoke-qr?p=${encodeURIComponent(qrPath)}` });
          if (!upstream.ok) {
            throw new AppError(upstream.status === 404 ? "解除授权二维码不存在或已过期" : `读取解除授权二维码失败（HTTP ${upstream.status}）`, upstream.status === 404 ? 404 : 502, "REVOKE_QR_UNAVAILABLE");
          }
          const image = Buffer.from(await upstream.arrayBuffer());
          res.writeHead(200, { "Content-Type": "image/png", "Content-Length": image.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
          return res.end(image);
        }

        let match = pathname.match(/^\/api\/providers\/([^/]+)\/auth\/(start|poll|token|revoke|complete)$/);
        if (match) {
          const providerId = decodeURIComponent(match[1]);
          if (!PROVIDER_MAP[providerId]) throw new AppError("未知网盘", 404, "PROVIDER_NOT_FOUND");
          const body = req.method === "POST" ? await readJson(req) : {};
          if (match[2] === "start") {
            const spec = authStartSpec(providerId);
            const result = await pool.request(uid, providerId, { method: "POST", path: spec.path, body: spec.body, timeoutMs: providerId === "quark" ? 55000 : 30000 });
            return ok(res, result.data);
          }
          if (match[2] === "poll") {
            const spec = authPollSpec(providerId, body);
            const result = await pool.request(uid, providerId, { method: "POST", path: spec.path, body: spec.body, signal: req.destroyed ? AbortSignal.abort() : undefined });
            return ok(res, result.data);
          }
          if (match[2] === "token") {
            if (providerId === "quark" && body.code) {
              const result = await pool.request(uid, providerId, { method: "POST", path: "/api/account/login/complete", body: { code: String(body.code) }, timeoutMs: 65000 });
              return ok(res, result.data || { bound: true });
            }
            const upstream = ["alipan", "pan123"].includes(providerId) ? "/api/account/login/token" : "/api/account/login/cookie";
            const result = await pool.request(uid, providerId, { method: "POST", path: upstream, body: { token: body.token, cookie: body.cookie }, timeoutMs: 30000 });
            return ok(res, result.data);
          }
          if (match[2] === "complete") {
            if (providerId !== "quark") throw new AppError("该网盘不支持此登录步骤", 400, "NOT_SUPPORTED");
            const result = await pool.request(uid, providerId, { method: "POST", path: "/api/account/login/complete", body: { code: String(body.code || "") }, timeoutMs: 65000 });
            return ok(res, result.data || { bound: true });
          }
          const result = await pool.request(uid, providerId, { method: "POST", path: "/api/account/revoke", body: {}, timeoutMs: 15000 });
          return ok(res, result.data);
        }

        // Quark's original NAS downloader falls back to the web-authorized
        // direct link when the official CLI rejects a file above 50 MiB.
        // Expose the provider's own second-step QR authorization to our UI.
        let webAuthMatch = pathname.match(/^\/api\/providers\/quark\/web-auth\/(start|poll|status|revoke)$/);
        if (webAuthMatch) {
          const action = webAuthMatch[1];
          if ((action === "status" || action === "poll") && req.method !== "GET") throw new AppError("请求方法不支持", 405, "METHOD_NOT_ALLOWED");
          if ((action === "start" || action === "revoke") && req.method !== "POST") throw new AppError("请求方法不支持", 405, "METHOD_NOT_ALLOWED");
          const token = requestUrl.searchParams.get("token") || "";
          const upstreamPath = action === "poll" ? `/api/web-auth/poll?token=${encodeURIComponent(token)}` : `/api/web-auth/${action}`;
          const result = await pool.request(uid, "quark", {
            method: action === "start" || action === "revoke" ? "POST" : "GET",
            path: upstreamPath,
            body: action === "start" || action === "revoke" ? {} : undefined,
            timeoutMs: action === "poll" ? 45000 : 25000
          });
          return ok(res, result.data);
        }

        if (pathname === "/api/browse" && req.method === "POST") {
          const body = await readJson(req);
          return ok(res, await browse(uid, body));
        }

        if (pathname === "/api/search" && req.method === "POST") {
          return ok(res, await searchAll(uid, await readJson(req)));
        }

        if (pathname === "/api/settings" && req.method === "GET") {
          const dirs = await authorizedDirs(uid);
          return ok(res, { settings: publicSettings(uid), directories: dirs.dirs });
        }

        if (pathname === "/api/settings" && req.method === "PUT") {
          const body = await readJson(req);
          const patch = { concurrency: body.concurrency, busy: body.busy };
          tasks.updateSettings(uid, patch);
          return ok(res, { settings: publicSettings(uid), directories: (await fnos.listUserDirs(uid)).map((dir) => fnos.publicDir(dir)) });
        }

        if (pathname === "/api/tasks" && req.method === "GET") {
          return ok(res, { tasks: tasks.listTasks(uid), running: tasks.running.size });
        }

        if (pathname === "/api/tasks/download" && req.method === "POST") {
          const body = await readJson(req);
          if (!body.targetId) throw new AppError("每次下载都必须选择 NAS 保存目录", 400, "TARGET_REQUIRED");
          const dir = await chosenDirectory(uid, body.targetId);
          return ok(res, { tasks: await tasks.createDownloadTasks(uid, who, { items: body.items, targetPath: dir.path, targetLabel: dir.label }) });
        }

        match = pathname.match(/^\/api\/tasks\/([^/]+)\/(pause|resume|restart)$/);
        if (match && req.method === "POST") {
          const id = decodeURIComponent(match[1]);
          let task;
          if (match[2] === "pause") task = await tasks.pauseTask(uid, id);
          else if (match[2] === "resume") task = await tasks.resumeTask(uid, id);
          else task = await tasks.restartTask(uid, id);
          return ok(res, { task });
        }

        match = pathname.match(/^\/api\/tasks\/([^/]+)$/);
        if (match && req.method === "DELETE") {
          return ok(res, await tasks.deleteTask(uid, decodeURIComponent(match[1]), { withFiles: requestUrl.searchParams.get("withFiles") === "true" }));
        }

        if (pathname === "/api/uploads" && req.method === "GET") {
          const lists = await Promise.all(PROVIDER_DEFS.map(async (def) => {
            try {
              const result = await pool.request(uid, def.id, { path: "/api/transfers?type=upload", timeoutMs: 12000 });
              return (Array.isArray(result.data?.items) ? result.data.items : []).map((task) => ({ ...task, provider: def.id }));
            } catch { return []; }
          }));
          return ok(res, { items: lists.flat().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))) });
        }

        match = pathname.match(/^\/api\/uploads\/([^/]+)\/([^/]+)\/(cancel|resume|delete)$/);
        if (match && req.method === "POST") {
          const providerId = decodeURIComponent(match[1]);
          const taskId = decodeURIComponent(match[2]);
          if (!PROVIDER_MAP[providerId]) throw new AppError("未知网盘", 404, "PROVIDER_NOT_FOUND");
          const action = match[3];
          const body = action === "delete" ? { withFiles: false } : {};
          const result = await pool.request(uid, providerId, { method: "POST", path: `/api/transfers/${encodeURIComponent(taskId)}/${action}`, body, timeoutMs: 15000 });
          return ok(res, result.data);
        }

        if (pathname === "/api/schedules" && req.method === "GET") {
          return ok(res, { schedules: tasks.listSchedules(uid) });
        }

        if (pathname === "/api/schedules" && req.method === "POST") {
          const body = await readJson(req);
          if (!body.targetId) throw new AppError("请选择该计划保存到的 NAS 目录", 400, "TARGET_REQUIRED");
          const dir = await chosenDirectory(uid, body.targetId);
          const plan = tasks.upsertSchedule(uid, { ...body, targetPath: dir.path, targetLabel: dir.label });
          tasks.checkSchedulesNow();
          return ok(res, { schedule: plan });
        }

        match = pathname.match(/^\/api\/schedules\/([^/]+)$/);
        if (match && req.method === "PUT") {
          const body = await readJson(req);
          const patch = { ...body };
          if (body.targetId) {
            const dir = await chosenDirectory(uid, body.targetId);
            patch.targetPath = dir.path;
            patch.targetLabel = dir.label;
          }
          const plan = tasks.upsertSchedule(uid, patch, decodeURIComponent(match[1]));
          tasks.checkSchedulesNow();
          return ok(res, { schedule: plan });
        }
        if (match && req.method === "DELETE") {
          return ok(res, tasks.removeSchedule(uid, decodeURIComponent(match[1])));
        }

        match = pathname.match(/^\/api\/schedules\/([^/]+)\/(toggle|run)$/);
        if (match && req.method === "POST") {
          const id = decodeURIComponent(match[1]);
          if (match[2] === "toggle") {
            const body = await readJson(req);
            return ok(res, { schedule: tasks.toggleSchedule(uid, id, body.enabled === true) });
          }
          return ok(res, { task: tasks.runScheduleNow(uid, id) });
        }

        if (pathname === "/api/files/folder" && req.method === "POST") {
          const body = await readJson(req);
          if (!PROVIDER_MAP[body.provider]) throw new AppError("未知网盘", 400, "INVALID_PROVIDER");
          const name = String(body.name || "").trim();
          if (!name || name.length > 200) throw new AppError("文件夹名称无效", 400, "INVALID_NAME");
          const result = await pool.request(uid, body.provider, { method: "POST", path: "/api/files/folder", body: { parentFid: body.parentFid, name } });
          return ok(res, result.data);
        }

        if (pathname === "/api/files/rename" && req.method === "POST") {
          const body = await readJson(req);
          if (!PROVIDER_MAP[body.provider]) throw new AppError("未知网盘", 400, "INVALID_PROVIDER");
          const newName = String(body.newName || "").trim();
          if (!newName || newName.length > 200) throw new AppError("新名称无效", 400, "INVALID_NAME");
          const result = await pool.request(uid, body.provider, {
            method: "POST", path: "/api/files/rename",
            body: { fid: body.fid, item: body.item, oldName: body.oldName || body.item?.name || body.name, newName, name: newName, isDir: body.isDir === true }
          });
          return ok(res, result.data);
        }

        if (pathname === "/api/files/delete" && req.method === "POST") {
          const body = await readJson(req);
          if (!PROVIDER_MAP[body.provider]) throw new AppError("未知网盘", 400, "INVALID_PROVIDER");
          const items = (Array.isArray(body.items) ? body.items : []).map((item) => ({
            fid: String(item.fid || ""), name: String(item.name || ""), isDir: item.isDir === true, category: item.category || ""
          })).filter((item) => item.fid);
          if (!items.length) throw new AppError("请选择要删除的项目", 400, "NO_ITEMS");
          const result = await pool.request(uid, body.provider, { method: "POST", path: "/api/files/delete", body: { items, fids: items.map((item) => item.fid) }, timeoutMs: 60000 });
          return ok(res, result.data);
        }

        if (pathname === "/api/upload" && req.method === "POST") {
          const providerId = String(requestUrl.searchParams.get("provider") || "");
          if (!PROVIDER_MAP[providerId]) throw new AppError("未知网盘", 400, "INVALID_PROVIDER");
          const parentFid = String(requestUrl.searchParams.get("parentFid") || PROVIDER_MAP[providerId].rootFid);
          const originalName = safeName(requestUrl.searchParams.get("name") || "未命名");
          const stageDir = path.join(store.stagingRoot, String(uid));
          // Group-read on the transient upload only; this lets an explicitly
          // configured external provider service read the staged file. The
          // normal bundled provider runs as the same package user.
          await fs.promises.mkdir(stageDir, { recursive: true, mode: 0o750 });
          const token = crypto.randomBytes(8).toString("hex");
          const stagePath = path.join(stageDir, `${token}-${originalName}`);
          inflightUploads.add(stagePath);
          try {
            await pipeline(req, fs.createWriteStream(stagePath, { flags: "wx", mode: 0o640 }));
            const result = await pool.request(uid, providerId, {
              method: "POST", path: "/api/transfers/upload", timeoutMs: 60000,
              body: { localPaths: [stagePath], parentFid, name: originalName, conflict: "rename" }
            });
            return ok(res, { task: result.data, provider: providerId });
          } catch (error) {
            await fs.promises.rm(stagePath, { force: true }).catch(() => {});
            if (error instanceof ProviderError) throw error;
            if (/aborted|unexpected end|Premature close/i.test(String(error?.message))) throw new AppError("上传在完成前被中断", 400, "UPLOAD_ABORTED");
            throw error;
          } finally {
            inflightUploads.delete(stagePath);
          }
        }

        if (pathname === "/api/browser-download" && req.method === "GET") {
          const providerId = String(requestUrl.searchParams.get("provider") || "");
          if (!PROVIDER_MAP[providerId]) throw new AppError("未知网盘", 400, "INVALID_PROVIDER");
          const fid = String(requestUrl.searchParams.get("fid") || "");
          if (!fid) throw new AppError("缺少文件 ID", 400, "MISSING_FID");
          const name = safeName(requestUrl.searchParams.get("name") || fid);
          const controller = new AbortController();
          const onClose = () => { if (!res.writableEnded) controller.abort(); };
          req.on("aborted", onClose);
          res.on("close", onClose);
          const headers = {};
          if (req.headers.range) headers.Range = String(req.headers.range);
          const upstream = await pool.fetchRaw(uid, providerId, {
            path: `/api/files/download?fid=${encodeURIComponent(fid)}&name=${encodeURIComponent(name)}`,
            headers, signal: controller.signal
          });
          if (!upstream.ok) {
            const text = await upstream.text().catch(() => "");
            let message = text;
            try { message = JSON.parse(text)?.msg || text; } catch {}
            throw new ProviderError(String(message || `下载失败 HTTP ${upstream.status}`).slice(0, 400), { status: upstream.status === 404 ? 404 : 502, provider: providerId });
          }
          const responseHeaders = {
            "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
            "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
            "Cache-Control": "no-store",
            "Accept-Ranges": upstream.headers.get("accept-ranges") || "bytes"
          };
          for (const key of ["content-length", "content-range"]) {
            const value = upstream.headers.get(key);
            if (value) responseHeaders[key.replace(/(^|-)([a-z])/g, (_m, a, b) => a + b.toUpperCase())] = value;
          }
          res.writeHead(upstream.status, responseHeaders);
          if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
          else res.end();
          return;
        }

        throw new AppError("接口不存在", 404, "NOT_FOUND");
      }

      // Static UI. API routes are handled above; unknown API paths never fall through.
      if (!["GET", "HEAD"].includes(req.method || "GET")) return sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Not Found" } });
      let relative;
      try { relative = decodeURIComponent(pathname).replace(/^\/+/, ""); }
      catch { return sendJson(res, 400, { ok: false, error: { code: "BAD_PATH", message: "非法路径" } }); }
      if (!relative) relative = "index.html";
      const target = path.resolve(PUBLIC_DIR, relative);
      if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Forbidden");
      }
      let stat;
      try { stat = await fs.promises.stat(target); } catch { stat = null; }
      if (!stat || !stat.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return res.end("Not Found");
      }
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[path.extname(target).toLowerCase()] || "application/octet-stream",
        "Content-Length": stat.size,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer"
      });
      if (req.method === "HEAD") return res.end();
      fs.createReadStream(target).pipe(res);
      return;
    } catch (error) {
      if (res.headersSent) {
        try { res.destroy(error); } catch {}
        return;
      }
      if (!(error instanceof AppError) && !(error instanceof ProviderError)) logger(`request error: ${error.stack || error}`);
      fail(res, error);
    }
  });

  const runtime = {
    server, pool, store, tasks, fnos, logger, config,
    async close() {
      tasks.close();
      clearInterval(housekeeping);
      server.close();
      if (pool.stopAll) await pool.stopAll();
    }
  };
  return runtime;
}

async function main() {
  const args = parseArgs();
  const dataRoot = path.resolve(String(args.data || process.env.TRIM_PKGVAR || "./data"));
  const socketPath = args.socket ? path.resolve(String(args.socket)) : "";
  const port = args.port ? Number(args.port) : 0;
  if (!socketPath && !port) throw new Error("必须指定 --socket 或 --port");
  let externalProviders = {};
  if (process.env.PANHUB_EXTERNAL_PROVIDERS) {
    try { externalProviders = JSON.parse(process.env.PANHUB_EXTERNAL_PROVIDERS); } catch {}
  }
  const devUid = Number(args.devUid || process.env.PANHUB_DEV_UID || 0);
  const runtime = await createRuntime({ dataRoot, devUid, externalProviders, tickMs: Number(args.tickMs || 15000) });
  let listenAddress;
  if (socketPath) {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    try { fs.rmSync(socketPath, { force: true }); } catch {}
    await new Promise((resolve, reject) => {
      const onError = (err) => { runtime.server.off("listening", onListen); reject(err); };
      const onListen = () => { runtime.server.off("error", onError); resolve(); };
      runtime.server.once("error", onError);
      runtime.server.once("listening", onListen);
      runtime.server.listen(socketPath);
    });
    try { fs.chmodSync(socketPath, 0o660); } catch {}
    listenAddress = socketPath;
  } else {
    await new Promise((resolve, reject) => {
      runtime.server.once("error", reject);
      runtime.server.listen(port, "127.0.0.1", resolve);
    });
    listenAddress = `127.0.0.1:${port}`;
  }
  runtime.logger(`PanHub ${APP_VERSION} ready on ${listenAddress}`);
  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    runtime.logger(`received ${signal}, closing`);
    try {
      runtime.tasks.close();
      runtime.server.close();
      await runtime.pool.stopAll?.();
      if (socketPath) { try { fs.rmSync(socketPath, { force: true }); } catch {} }
      process.exit(0);
    } catch (err) {
      runtime.logger(`shutdown error: ${err.message}`);
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("uncaughtException", (err) => { runtime.logger(`uncaughtException: ${err.stack || err}`); });
  process.on("unhandledRejection", (err) => { runtime.logger(`unhandledRejection: ${err?.stack || err}`); });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((err) => {
  console.error("PanHub startup failed:", err.stack || err);
  process.exit(1);
});

export { main };
