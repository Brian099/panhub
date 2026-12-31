import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const APP_VERSION = "1.3.5";

function opaqueDirectoryId(rawPath) {
  return rawPath ? crypto.createHash("sha256").update(String(rawPath)).digest("hex").slice(0, 16) : "";
}

export const PROVIDER_DEFS = [
  { id: "alipan", name: "阿里云盘", shortName: "阿里", color: "#6366f1", rootFid: "root", serverFile: "alipan.mjs" },
  { id: "cloud189", name: "天翼云盘", shortName: "天翼", color: "#2563eb", rootFid: "-11", serverFile: "cloud189.mjs" },
  { id: "pan115", name: "115网盘", shortName: "115", color: "#0ea5e9", rootFid: "0", serverFile: "pan115.mjs" },
  { id: "pan123", name: "123云盘", shortName: "123", color: "#16a34a", rootFid: "0", serverFile: "pan123.mjs" },
  { id: "ucpan", name: "UC网盘", shortName: "UC", color: "#f97316", rootFid: "0", serverFile: "ucpan.mjs" },
  { id: "quark", name: "夸克网盘", shortName: "夸克", color: "#8b5cf6", rootFid: "0", serverFile: "quark.mjs" }
];

export const PROVIDER_MAP = Object.fromEntries(PROVIDER_DEFS.map((p) => [p.id, p]));
export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
export const ACTIVE_TASK_STATES = new Set(["queued", "running", "scanning"]);
export const PAUSED_TASK_STATES = new Set(["paused", "paused_busy"]);
export const FINISHED_TASK_STATES = new Set(["success", "failed", "canceled", "interrupted"]);
const MAX_SYNC_FILES = 20000;
const MAX_TREE_DEPTH = 30;
const MAX_TARGET_LENGTH = 300;

export function nowIso() {
  return new Date().toISOString();
}

export function numberOr(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function safeName(value, fallback = "未命名") {
  let out = String(value ?? "")
    .replace(/\0/g, "")
    .replace(/[\\/]/g, "_")
    .replace(/[\u0001-\u001f\u007f]/g, "")
    .trim();
  out = out.replace(/[. ]+$/g, "");
  if (!out || out === "." || out === "..") out = fallback;
  if (out.length > 220) {
    const ext = path.extname(out).slice(0, 20);
    out = out.slice(0, Math.max(1, 220 - ext.length)) + ext;
  }
  return out;
}

/**
 * Accept only a relative directory below the app's shared download root.
 * "." and "" both mean the root itself. Absolute paths, drive letters and
 * dot-dot segments are rejected rather than partially normalized.
 */
export function normalizeTargetDir(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") throw new Error("目标目录必须是相对路径");
  const raw = value.trim().replace(/^\.\/+/, "");
  if (raw === "" || raw === ".") return "";
  if (raw.length > MAX_TARGET_LENGTH) throw new Error("目标目录过长");
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) {
    throw new Error("目标目录必须是网盘下载根目录下的相对路径");
  }
  if (raw.includes("\0")) throw new Error("目标目录包含非法字符");
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (parts.some((part) => part === "." || part === "..")) throw new Error("目标目录不能包含 . 或 ..");
  if (parts.some((part) => part.toLowerCase() === ".panhub-temp")) throw new Error("目标目录包含保留名称");
  return parts.join("/");
}

export function relativeUnder(root, value) {
  const resolved = path.resolve(root, ...value.split("/").filter(Boolean));
  const rel = path.relative(path.resolve(root), resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("路径越出下载根目录");
  return resolved;
}

export function normalizeSettings(raw = {}) {
  const busy = {};
  for (const provider of PROVIDER_DEFS) {
    const input = raw.busy?.[provider.id] || {};
    const periods = [];
    for (const period of Array.isArray(input.periods) ? input.periods : []) {
      if (!/^\d{2}:\d{2}$/.test(period.start || "") || !/^\d{2}:\d{2}$/.test(period.end || "")) continue;
      const [sh, sm] = period.start.split(":").map(Number);
      const [eh, em] = period.end.split(":").map(Number);
      if (sh > 23 || eh > 23 || sm > 59 || em > 59 || sh * 60 + sm === eh * 60 + em) continue;
      const days = [...new Set((Array.isArray(period.days) && period.days.length ? period.days : ALL_DAYS)
        .map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))];
      if (!days.length) days.push(...ALL_DAYS);
      periods.push({ start: period.start, end: period.end, days: days.sort((a, b) => a - b) });
    }
    busy[provider.id] = {
      pauseOnBusy: input.pauseOnBusy !== false,
      periods: periods.slice(0, 24)
    };
  }
  // One download limit shared by every cloud provider. If upgrading from the
  // short-lived per-provider schema, keep the highest configured allowance.
  const legacyValues = raw.providerConcurrency && typeof raw.providerConcurrency === "object"
    ? Object.values(raw.providerConcurrency).map(Number).filter((value) => Number.isFinite(value)) : [];
  const migratedConcurrency = legacyValues.length ? Math.max(...legacyValues) : 2;
  return {
    concurrency: Math.max(1, Math.min(6, Math.trunc(numberOr(raw.concurrency, migratedConcurrency)))),
    busy
  };
}

export function timeToMinutes(text) {
  if (!/^\d{2}:\d{2}$/.test(text || "")) return -1;
  const [hour, minute] = text.split(":").map(Number);
  if (hour > 23 || minute > 59) return -1;
  return hour * 60 + minute;
}

export function isBusyAt(date, config) {
  if (!config || !Array.isArray(config.periods)) return false;
  const current = date.getHours() * 60 + date.getMinutes();
  const day = date.getDay();
  for (const period of config.periods) {
    const start = timeToMinutes(period.start);
    const end = timeToMinutes(period.end);
    if (start < 0 || end < 0 || start === end) continue;
    const days = Array.isArray(period.days) && period.days.length ? period.days : ALL_DAYS;
    if (start < end) {
      if (days.includes(day) && current >= start && current < end) return true;
    } else {
      // Overnight period: the after-midnight part belongs to the previous day.
      if (days.includes(day) && current >= start) return true;
      const previousDay = (day + 6) % 7;
      if (days.includes(previousDay) && current < end) return true;
    }
  }
  return false;
}

export function dayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function newId() {
  return crypto.randomUUID();
}

export function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

export class JsonStore {
  constructor({ dataRoot }) {
    this.dataRoot = path.resolve(dataRoot);
    this.stagingRoot = path.join(this.dataRoot, "staging");
    fs.mkdirSync(this.dataRoot, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.stagingRoot, { recursive: true, mode: 0o700 });
  }

  userRoot(uid) {
    return path.join(this.dataRoot, "users", String(uid));
  }

  settingsPath(uid) {
    return path.join(this.userRoot(uid), "settings.json");
  }

  tasksPath(uid) {
    return path.join(this.userRoot(uid), "tasks.json");
  }

  schedulesPath(uid) {
    return path.join(this.userRoot(uid), "schedules.json");
  }

  readSettings(uid) {
    return normalizeSettings(readJsonFile(this.settingsPath(uid), {}));
  }

  writeSettings(uid, settings) {
    writeJsonAtomic(this.settingsPath(uid), settings);
  }

  readTasks(uid) {
    const value = readJsonFile(this.tasksPath(uid), []);
    return Array.isArray(value) ? value : [];
  }

  writeTasks(uid, tasks) {
    const clean = tasks.map((task) => {
      const out = {};
      for (const [key, value] of Object.entries(task)) if (!key.startsWith("_")) out[key] = value;
      return out;
    });
    writeJsonAtomic(this.tasksPath(uid), clean);
  }

  readSchedules(uid) {
    const value = readJsonFile(this.schedulesPath(uid), []);
    return Array.isArray(value) ? value : [];
  }

  writeSchedules(uid, schedules) {
    writeJsonAtomic(this.schedulesPath(uid), schedules);
  }

  syncStatePath(uid, planId) {
    return path.join(this.userRoot(uid), "sync-state", `${safeName(planId, "state")}.json`);
  }

  readSyncState(uid, planId) {
    const value = readJsonFile(this.syncStatePath(uid, planId), {});
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }

  writeSyncState(uid, planId, state) {
    writeJsonAtomic(this.syncStatePath(uid, planId), state);
  }
}

export class TaskManager {
  constructor({ store, pool, fnos = null, logger = () => {} }) {
    this.store = store;
    this.pool = pool;
    this.fnos = fnos;
    this.logger = logger;
    this.users = new Map();
    this.running = new Map();
    this._pumpQueued = false;
    this._tickTimer = null;
    this._closed = false;
  }

  ensureUser(uid) {
    uid = Number(uid);
    if (!Number.isInteger(uid) || uid <= 0) throw new Error("无效用户");
    if (this.users.has(uid)) return this.users.get(uid);
    const user = {
      settings: this.store.readSettings(uid),
      tasks: this.store.readTasks(uid),
      schedules: this.store.readSchedules(uid)
    };
    for (const task of user.tasks) {
      if (["running", "scanning"].includes(task.state)) {
        task.state = "queued";
        task.error = task.error || "应用上次退出时任务尚未完成，已加入重试队列";
      } else if (task.state === "queued") {
        task.state = "queued";
      }
      if (!Array.isArray(task.files)) task.files = [];
      if (!Number.isFinite(task.currentIndex)) task.currentIndex = 0;
      if (!Number.isFinite(task.completedBytes)) task.completedBytes = 0;
      if (!Number.isFinite(task.currentBytes)) task.currentBytes = 0;
      if (!Number.isFinite(task.totalBytes)) task.totalBytes = 0;
    }
    this.users.set(uid, user);
    return user;
  }

  loadExistingUsers() {
    const root = path.join(this.store.dataRoot, "users");
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && /^\d+$/.test(entry.name)) this.ensureUser(Number(entry.name));
      }
    } catch {}
  }

  persistSettings(uid) {
    this.store.writeSettings(uid, this.ensureUser(uid).settings);
  }

  persistTasks(uid) {
    this.store.writeTasks(uid, this.ensureUser(uid).tasks);
  }

  persistSchedules(uid) {
    this.store.writeSchedules(uid, this.ensureUser(uid).schedules);
  }

  providerBusy(uid, providerId, date = new Date()) {
    const settings = this.ensureUser(uid).settings;
    const cfg = settings.busy[providerId] || { pauseOnBusy: true, periods: [] };
    return Boolean(cfg.pauseOnBusy && isBusyAt(date, cfg));
  }

  publicTask(task) {
    // The expanded file list can contain thousands of entries and is an
    // internal resume journal; the UI only needs counters and progress.
    const { _runtime, files: _files, targetPath, ...rest } = task;
    const total = Number(task.totalBytes) || 0;
    const loaded = (Number(task.completedBytes) || 0) + (Number(task.currentBytes) || 0);
    return {
      ...rest,
      targetId: opaqueDirectoryId(targetPath),
      bytesDone: loaded,
      percent: total > 0 ? Math.min(100, Math.round((loaded / total) * 1000) / 10) : (task.state === "success" ? 100 : 0),
      stateLabel: TASK_STATE_LABELS[task.state] || task.state
    };
  }

  updateSettings(uid, patch = {}) {
    const user = this.ensureUser(uid);
    const input = { ...user.settings };
    if (patch.concurrency !== undefined) input.concurrency = patch.concurrency;
    if (patch.busy !== undefined) input.busy = patch.busy;
    let normalized;
    try {
      normalized = normalizeSettings(input);
    } catch (err) {
      throw new AppError(err.message || "设置无效", 400, "INVALID_SETTINGS");
    }
    user.settings = normalized;
    this.persistSettings(uid);
    this.applyBusy(new Date());
    return normalized;
  }

  async createDownloadTasks(uid, identity, body = {}) {
    const user = this.ensureUser(uid);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) throw new AppError("请选择至少一个文件或文件夹", 400, "NO_ITEMS");
    if (items.length > 500) throw new AppError("单次最多选择 500 项", 400, "TOO_MANY_ITEMS");
    const targetPath = String(body.targetPath || "");
    const targetLabel = String(body.targetLabel || "");
    if (!path.isAbsolute(targetPath)) throw new AppError("请选择已授权且可写的 NAS 保存目录", 400, "INVALID_TARGET_DIR");
    const groups = new Map();
    for (const raw of items) {
      const providerId = String(raw?.provider || raw?.source || "");
      if (!PROVIDER_MAP[providerId]) throw new AppError(`未知网盘来源：${providerId}`, 400, "INVALID_PROVIDER");
      const fid = String(raw?.fid ?? "");
      if (!fid) throw new AppError("文件缺少 fid", 400, "INVALID_ITEM");
      if (!groups.has(providerId)) groups.set(providerId, []);
      groups.get(providerId).push({
        provider: providerId,
        fid,
        name: safeName(raw.name),
        isDir: raw.isDir === true,
        size: Math.max(0, numberOr(raw.size, 0)),
        mtime: numberOr(raw.mtime, 0)
      });
    }
    const created = [];
    const now = nowIso();
    for (const [providerId, group] of groups) {
      const task = {
        id: newId(), uid, provider: providerId, kind: "manual", title: `下载 ${group.length} 个项目`,
        state: "queued", phase: "pending", items: group, targetPath, targetLabel,
        files: [], expanded: false, currentIndex: 0, completedBytes: 0, currentBytes: 0,
        totalBytes: 0, finishedBytes: 0, skippedFiles: 0, fileCount: 0,
        pauseReason: null, error: null, forceRestart: false, createdAt: now, updatedAt: now,
        startedAt: null, finishedAt: null, planId: null
      };
      user.tasks.push(task);
      created.push(task);
    }
    this.persistTasks(uid);
    this.applyBusy(new Date());
    this.pump();
    return created.map((task) => this.publicTask(task));
  }

  findTask(uid, id) {
    const user = this.ensureUser(uid);
    return user.tasks.find((task) => task.id === String(id)) || null;
  }

  listTasks(uid) {
    return this.ensureUser(uid).tasks.map((task) => this.publicTask(task)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  async pauseTask(uid, id) {
    const task = this.findTask(uid, id);
    if (!task) throw new AppError("任务不存在", 404, "TASK_NOT_FOUND");
    if (![...ACTIVE_TASK_STATES, ...PAUSED_TASK_STATES].includes(task.state)) {
      throw new AppError("当前状态不能暂停", 409, "INVALID_TASK_STATE");
    }
    task.pauseReason = "user";
    task.state = "paused";
    task.updatedAt = nowIso();
    const rt = this.running.get(task.id);
    if (rt) rt.controller.abort();
    this.persistTasks(uid);
    return this.publicTask(task);
  }

  async resumeTask(uid, id) {
    const task = this.findTask(uid, id);
    if (!task) throw new AppError("任务不存在", 404, "TASK_NOT_FOUND");
    if (![...PAUSED_TASK_STATES, "failed", "interrupted"].includes(task.state)) {
      throw new AppError("当前状态不能继续", 409, "INVALID_TASK_STATE");
    }
    task.pauseReason = null;
    task.error = null;
    task.state = "queued";
    task.updatedAt = nowIso();
    this.persistTasks(uid);
    this.applyBusy(new Date());
    this.pump();
    return this.publicTask(task);
  }

  async restartTask(uid, id) {
    const user = this.ensureUser(uid);
    const task = this.findTask(uid, id);
    if (!task) throw new AppError("任务不存在", 404, "TASK_NOT_FOUND");
    const rt = this.running.get(task.id);
    if (rt) {
      task.pauseReason = "restart";
      task.state = "paused";
      rt.controller.abort();
      await rt.promise.catch(() => {});
    }
    // Resetting makes the next pass re-download existing output as requested.
    for (const file of Array.isArray(task.files) ? task.files : []) {
      if (file?.destRel && path.isAbsolute(task.targetPath || "")) {
        const dest = relativeUnder(task.targetPath, file.destRel);
        await fs.promises.rm(`${dest}.panhub.part`, { force: true }).catch(() => {});
      }
    }
    task.currentIndex = 0;
    task.completedBytes = 0;
    task.currentBytes = 0;
    task.finishedBytes = 0;
    task.skippedFiles = 0;
    task.phase = task.expanded ? "downloading" : "pending";
    task.forceRestart = true;
    task.pauseReason = null;
    task.error = null;
    task.finishedAt = null;
    task.state = "queued";
    task.updatedAt = nowIso();
    this.persistTasks(uid);
    this.applyBusy(new Date());
    this.pump();
    return this.publicTask(task);
  }

  async deleteTask(uid, id, { withFiles = false } = {}) {
    const user = this.ensureUser(uid);
    const task = this.findTask(uid, id);
    if (!task) throw new AppError("任务不存在", 404, "TASK_NOT_FOUND");
    const rt = this.running.get(task.id);
    if (rt) {
      task.pauseReason = "delete";
      task.state = "paused";
      rt.controller.abort();
      await rt.promise.catch(() => {});
    }
    for (const file of Array.isArray(task.files) ? task.files : []) {
      if (!file?.destRel) continue;
      let dest;
      try {
        if (!path.isAbsolute(task.targetPath || "")) continue;
        dest = relativeUnder(task.targetPath, file.destRel);
      } catch {
        continue;
      }
      await fs.promises.rm(`${dest}.panhub.part`, { force: true }).catch(() => {});
      if (withFiles) await fs.promises.rm(dest, { force: true }).catch(() => {});
    }
    user.tasks = user.tasks.filter((item) => item.id !== task.id);
    this.persistTasks(uid);
    return { deleted: true, id: task.id, withFiles: withFiles === true };
  }

  applyBusy(date = new Date()) {
    if (this._closed) return;
    for (const [uid, user] of this.users) {
      let changed = false;
      for (const task of user.tasks) {
        if (task.provider && this.providerBusy(uid, task.provider, date)) {
          if (task.state === "queued") {
            task.state = "paused_busy";
            task.pauseReason = "busy";
            task.updatedAt = nowIso();
            changed = true;
          } else if (ACTIVE_TASK_STATES.has(task.state) && task.state !== "queued") {
            task.state = "paused_busy";
            task.pauseReason = "busy";
            task.updatedAt = nowIso();
            changed = true;
            const rt = this.running.get(task.id);
            if (rt) rt.controller.abort();
          }
        } else if (task.state === "paused_busy" && task.pauseReason === "busy") {
          task.state = "queued";
          task.pauseReason = null;
          task.updatedAt = nowIso();
          changed = true;
        }
      }
      if (changed) this.persistTasks(uid);
    }
    this.pump();
  }

  pump() {
    if (this._closed) return;
    for (;;) {
      let candidate = null;
      for (const [uid, user] of this.users) {
        if (!user) continue;
        const busy = Date.now();
        for (const task of user.tasks) {
          if (task.state !== "queued" || this.running.has(task.id)) continue;
          const limit = Math.max(1, Math.min(6, Number(user.settings.concurrency) || 2));
          let activeForUser = 0;
          for (const active of this.running.values()) {
            if (active.uid === uid) activeForUser += 1;
          }
          if (activeForUser >= limit) continue;
          if (this.providerBusy(uid, task.provider, new Date(busy))) {
            task.state = "paused_busy";
            task.pauseReason = "busy";
            this.persistTasks(uid);
            continue;
          }
          if (!candidate || String(task.createdAt).localeCompare(String(candidate.task.createdAt)) < 0) candidate = { uid, task };
        }
      }
      if (!candidate) break;
      this.runTask(candidate.uid, candidate.task);
    }
  }

  async runTask(uid, task) {
    if (this.running.has(task.id)) return;
    const rt = { uid, provider: task.provider, controller: new AbortController(), promise: null, lastPersist: 0 };
    this.running.set(task.id, rt);
    rt.promise = (async () => {
      try {
        task.state = "running";
        task.phase = task.expanded ? "downloading" : "scanning";
        task.startedAt = task.startedAt || nowIso();
        task.updatedAt = nowIso();
        task.error = null;
        this.persistTasks(uid);
        if (!this.fnos || !path.isAbsolute(task.targetPath || "")) {
          throw new AppError("下载保存目录尚未授权，请选择 NAS 目录后重新开始任务", 403, "TARGET_NOT_AUTHORIZED");
        }
        const authorizedTarget = await this.fnos.resolvePath(uid, task.targetPath, { requireWritable: true });
        if (!authorizedTarget) {
          throw new AppError("下载保存目录的授权已失效或当前用户不可写，请重新授权后重新开始任务", 403, "TARGET_NOT_AUTHORIZED");
        }
        const targetAbs = authorizedTarget.path;
        if (!(await fs.promises.stat(targetAbs)).isDirectory()) throw new AppError("下载保存目录不存在或不是文件夹", 400, "TARGET_NOT_DIRECTORY");
        if (!task.expanded) {
          const collected = [];
          const used = new Set();
          for (const item of task.items) {
            this.checkRunning(task);
            await this.collectItem(uid, task, item, "", collected, used, 0, new Set());
          }
          if (task.kind === "manual") {
            for (const file of collected) {
              const dir = path.posix.dirname(file.relPath);
              file.destRel = this.allocateManualRel(targetAbs, dir === "." ? file.name : `${dir}/${file.name}`, used);
            }
          } else {
            for (const file of collected) file.destRel = file.relPath;
          }
          task.files = collected;
          task.fileCount = collected.length;
          task.totalBytes = collected.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
          task.expanded = true;
          task.phase = "downloading";
          task.updatedAt = nowIso();
          this.persistTasks(uid);
        }
        this.checkRunning(task);
        const manifest = task.kind === "sync" && task.planId ? this.store.readSyncState(uid, task.planId) : null;
        while (task.currentIndex < task.files.length) {
          this.checkRunning(task);
          const file = task.files[task.currentIndex];
          const destAbs = relativeUnder(targetAbs, file.destRel);
          let skip = false;
          if (task.kind === "sync" && manifest && !task.forceRestart) {
            const old = manifest[file.destRel];
            if (old && String(old.fid) === String(file.fid) && Number(old.size) === Number(file.size) && Number(old.mtime) === Number(file.mtime) && old.status === "done") {
              try {
                const stat = await fs.promises.stat(destAbs);
                if (stat.isFile() && stat.size === Number(file.size)) skip = true;
              } catch {}
            }
          }
          if (!skip && task.kind === "manual" && !task.forceRestart) {
            try {
              const stat = await fs.promises.stat(destAbs);
              if (stat.isFile() && stat.size === Number(file.size)) skip = true;
            } catch {}
          }
          if (skip) {
            task.completedBytes += Number(file.size) || 0;
            task.currentBytes = 0;
            task.currentIndex += 1;
            task.skippedFiles += 1;
            task.updatedAt = nowIso();
            this.persistTasks(uid);
            continue;
          }
          await this.downloadFile(uid, task, rt, file, destAbs);
          this.checkRunning(task);
          task.completedBytes += Number(file.size) || 0;
          task.currentBytes = 0;
          task.currentIndex += 1;
          if (manifest) {
            manifest[file.destRel] = {
              fid: file.fid, size: Number(file.size) || 0, mtime: Number(file.mtime) || 0,
              status: "done", downloadedAt: nowIso()
            };
            this.store.writeSyncState(uid, task.planId, manifest);
          }
          task.updatedAt = nowIso();
          this.persistTasks(uid);
        }
        this.checkRunning(task);
        task.state = "success";
        task.phase = "done";
        task.forceRestart = false;
        task.finishedAt = nowIso();
        task.finishedBytes = task.completedBytes;
        task.updatedAt = nowIso();
        this.persistTasks(uid);
        if (task.planId) this.finishScheduledRun(uid, task, true);
      } catch (err) {
        if (["paused", "paused_busy"].includes(task.state) || task.pauseReason === "delete" || task.pauseReason === "restart") {
          return;
        }
        task.state = "failed";
        task.phase = "failed";
        task.error = String(err?.message || err).slice(0, 1000);
        task.finishedAt = nowIso();
        task.updatedAt = nowIso();
        this.persistTasks(uid);
        if (task.planId) this.finishScheduledRun(uid, task, false, task.error);
      } finally {
        this.running.delete(task.id);
        this.pump();
      }
    })();
    return rt.promise;
  }

  checkRunning(task) {
    if (task.state !== "running") {
      const error = new Error("task paused");
      error.name = "TaskPaused";
      throw error;
    }
  }

  async collectItem(uid, task, item, prefix, out, used, depth, seenFolders) {
    if (out.length >= MAX_SYNC_FILES) throw new Error(`目录文件数超过上限 ${MAX_SYNC_FILES}`);
    if (depth > MAX_TREE_DEPTH) throw new Error("目录层级过深，已中止");
    const safe = safeName(item.name);
    const rel = prefix ? `${prefix}/${safe}` : safe;
    if (item.isDir === true) {
      if (seenFolders.has(String(item.fid))) return;
      seenFolders.add(String(item.fid));
      this.checkRunning(task);
      const data = await this.providerJson(uid, task.provider, `/api/files?fid=${encodeURIComponent(item.fid)}`, { signal: this.running.get(task.id)?.controller.signal });
      const children = Array.isArray(data?.items) ? data.items : [];
      // A scheduled folder is copied into its dedicated targetDir, so its own
      // name is not repeated as another directory level. Nested folders keep
      // their names, and ordinary multi-select folder downloads keep the top
      // folder name as well.
      const childPrefix = task.kind === "sync" && depth === 0 ? "" : rel;
      for (const child of children) {
        this.checkRunning(task);
        await this.collectItem(uid, task, child, childPrefix, out, used, depth + 1, seenFolders);
      }
      return;
    }
    out.push({
      fid: String(item.fid), name: safe, relPath: rel,
      size: Math.max(0, numberOr(item.size, 0)), mtime: numberOr(item.mtime ?? item.mtimeMs ?? item.modifiedTime, 0),
      category: String(item.category || ""), isDir: false
    });
  }

  allocateManualRel(targetAbs, rel, used) {
    let candidate = rel;
    const dir = path.posix.dirname(rel);
    const base = path.posix.basename(rel);
    const ext = path.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    let counter = 1;
    const absolute = () => relativeUnder(targetAbs, candidate);
    while (used.has(candidate.toLowerCase()) || fs.existsSync(absolute())) {
      candidate = `${dir === "." ? "" : `${dir}/`}${stem} (${counter})${ext}`;
      counter += 1;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  }

  async providerJson(uid, provider, pathname, { signal } = {}) {
    const response = await this.pool.request(uid, provider, { path: pathname, signal });
    return response.data;
  }

  async downloadFile(uid, task, rt, file, destAbs) {
    const part = `${destAbs}.panhub.part`;
    await fs.promises.mkdir(path.dirname(destAbs), { recursive: true });
    let offset = 0;
    if (!task.forceRestart) {
      try {
        const stat = await fs.promises.stat(part);
        if (stat.isFile() && stat.size > 0) offset = stat.size;
      } catch {}
    } else {
      await fs.promises.rm(part, { force: true }).catch(() => {});
      await fs.promises.rm(destAbs, { force: true }).catch(() => {});
    }
    const expected = Number(file.size) || 0;
    if (expected > 0 && offset > expected) {
      offset = 0;
      await fs.promises.rm(part, { force: true }).catch(() => {});
    }
    if (task.kind === "sync" && offset === 0 && !task.forceRestart) {
      // A finished destination from a previous run is checked against the sync manifest above.
    }
    task.currentBytes = offset;
    let response;
    try {
      response = await this.pool.fetchRaw(uid, task.provider, {
        path: `/api/files/download?fid=${encodeURIComponent(file.fid)}&name=${encodeURIComponent(file.name)}`,
        headers: offset > 0 ? { Range: `bytes=${offset}-` } : {},
        signal: rt.controller.signal
      });
    } catch (err) {
      if (rt.controller.signal.aborted) throw err;
      throw new Error(`无法从网盘服务读取 ${file.name}: ${err.message}`);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`下载失败 HTTP ${response.status}: ${detail.slice(0, 300)}`);
    }
    let append = offset > 0 && response.status === 206;
    if (offset > 0 && !append) offset = 0;
    if (!response.body) throw new Error("网盘服务未返回文件内容");
    task.currentBytes = offset;
    let written = offset;
    const out = fs.createWriteStream(part, { flags: append ? "a" : "w", mode: 0o600 });
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (rt.controller.signal.aborted) {
          try { await reader.cancel(); } catch {}
          const abort = new Error("aborted");
          abort.name = "AbortError";
          throw abort;
        }
        const chunk = Buffer.from(value);
        if (!out.write(chunk)) await new Promise((resolve, reject) => { out.once("drain", resolve); out.once("error", reject); });
        written += chunk.length;
        task.currentBytes = written;
        task.updatedAt = nowIso();
        if (Date.now() - rt.lastPersist > 1000) {
          rt.lastPersist = Date.now();
          this.persistTasks(uid);
        }
      }
    } finally {
      await new Promise((resolve) => out.end(resolve));
    }
    if (expected > 0 && written !== expected) {
      throw new Error(`文件大小不一致：应为 ${expected}，实际 ${written}`);
    }
    await fs.promises.rm(destAbs, { force: true }).catch(() => {});
    await fs.promises.rename(part, destAbs);
    task.currentBytes = written;
  }

  setClockTicker(ms = 15000) {
    if (this._tickTimer) clearInterval(this._tickTimer);
    this._tickTimer = setInterval(() => {
      try {
        this.applyBusy(new Date());
        this.tickSchedules(new Date());
      } catch (err) {
        this.logger(`tick error: ${err.stack || err}`);
      }
    }, ms);
    if (typeof this._tickTimer.unref === "function") this._tickTimer.unref();
  }

  checkSchedulesNow() {
    this.tickSchedules(new Date());
    this.applyBusy(new Date());
    this.pump();
  }

  listSchedules(uid) {
    return this.ensureUser(uid).schedules.map((plan) => this.publicPlan(plan, new Date()));
  }

  validateScheduleInput(uid, body, existing = null) {
    const user = this.ensureUser(uid);
    const provider = String(body.provider ?? existing?.provider ?? "");
    if (!PROVIDER_MAP[provider]) throw new AppError("请选择有效的网盘", 400, "INVALID_PROVIDER");
    const folderFid = String(body.folderFid ?? existing?.folderFid ?? "");
    if (!folderFid) throw new AppError("来源文件夹 ID 不能为空", 400, "INVALID_FOLDER");
    const targetPath = String(body.targetPath ?? existing?.targetPath ?? "");
    const targetLabel = String(body.targetLabel ?? existing?.targetLabel ?? "");
    if (!path.isAbsolute(targetPath)) throw new AppError("请选择已授权且可写的 NAS 保存目录", 400, "INVALID_TARGET_DIR");
    const type = String(body.mode ?? existing?.mode ?? "daily") === "interval" ? "interval" : "daily";
    let time = String(body.time ?? existing?.time ?? "02:00");
    if (type === "daily" && timeToMinutes(time) < 0) throw new AppError("时间格式应为 HH:MM", 400, "INVALID_TIME");
    const intervalMinutes = Math.max(1, Math.min(525600, Math.trunc(numberOr(body.intervalMinutes ?? existing?.intervalMinutes, 1440))));
    const folderName = safeName(body.folderName ?? existing?.folderName ?? "根目录", "根目录");
    const name = String(body.name ?? existing?.name ?? `${folderName} 自动更新`).trim().slice(0, 80) || "自动更新";
    return {
      name, provider, folderFid, folderName, folderPath: String(body.folderPath ?? existing?.folderPath ?? "").slice(0, 1000),
      targetPath, targetLabel, mode: type, time, intervalMinutes,
      enabled: body.enabled !== undefined ? body.enabled === true : (existing?.enabled !== false)
    };
  }

  upsertSchedule(uid, body, id = null) {
    const user = this.ensureUser(uid);
    const existing = id ? user.schedules.find((plan) => plan.id === id) : null;
    if (id && !existing) throw new AppError("定时计划不存在", 404, "SCHEDULE_NOT_FOUND");
    const data = this.validateScheduleInput(uid, body, existing);
    const now = new Date();
    if (existing) {
      Object.assign(existing, data, { updatedAt: now.toISOString() });
      if (existing.mode === "interval" && body.intervalMinutes !== undefined) existing.lastRunAt = now.getTime();
      if (existing.mode === "daily" && body.time !== undefined && existing.time !== data.time) existing.lastRunDay = null;
      this.persistSchedules(uid);
      return this.publicPlan(existing, now);
    }
    const plan = {
      id: newId(), createdAt: now.toISOString(), updatedAt: now.toISOString(), ...data,
      lastRunAt: data.mode === "interval" ? now.getTime() : null, lastRunDay: null,
      lastStatus: "never", lastError: null, lastTaskId: null
    };
    user.schedules.push(plan);
    this.persistSchedules(uid);
    return this.publicPlan(plan, now);
  }

  publicPlan(plan, now = new Date()) {
    const { targetPath, ...visible } = plan;
    return { ...visible, targetId: opaqueDirectoryId(targetPath), nextRunAt: this.computeNextRun(plan, now) };
  }

  computeNextRun(plan, now) {
    if (!plan.enabled) return null;
    if (plan.mode === "interval") return new Date(Math.max(now.getTime(), Number(plan.lastRunAt || now.getTime()) + plan.intervalMinutes * 60000)).toISOString();
    const [hour, minute] = String(plan.time || "00:00").split(":").map(Number);
    const candidate = new Date(now);
    candidate.setHours(hour, minute, 0, 0);
    if (plan.lastRunDay === dayKey(now) || candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1);
    return candidate.toISOString();
  }

  removeSchedule(uid, id) {
    const user = this.ensureUser(uid);
    const plan = user.schedules.find((item) => item.id === id);
    if (!plan) throw new AppError("定时计划不存在", 404, "SCHEDULE_NOT_FOUND");
    user.schedules = user.schedules.filter((item) => item.id !== id);
    this.persistSchedules(uid);
    return { deleted: true, id };
  }

  toggleSchedule(uid, id, enabled) {
    const user = this.ensureUser(uid);
    const plan = user.schedules.find((item) => item.id === id);
    if (!plan) throw new AppError("定时计划不存在", 404, "SCHEDULE_NOT_FOUND");
    plan.enabled = enabled === true;
    if (plan.mode === "interval" && plan.enabled) plan.lastRunAt = Date.now();
    plan.updatedAt = nowIso();
    this.persistSchedules(uid);
    return this.publicPlan(plan, new Date());
  }

  runScheduleNow(uid, id) {
    const user = this.ensureUser(uid);
    const plan = user.schedules.find((item) => item.id === id);
    if (!plan) throw new AppError("定时计划不存在", 404, "SCHEDULE_NOT_FOUND");
    const task = this.createSyncTask(uid, plan, new Date());
    plan.lastRunAt = Date.now();
    plan.lastRunDay = dayKey(new Date());
    plan.lastStatus = "running";
    plan.lastTaskId = task.id;
    plan.lastError = null;
    this.persistSchedules(uid);
    return this.publicTask(task);
  }

  tickSchedules(now) {
    let changed = false;
    for (const [uid, user] of this.users) {
      for (const plan of user.schedules) {
        if (!plan.enabled) continue;
        const active = user.tasks.some((task) => task.planId === plan.id && (ACTIVE_TASK_STATES.has(task.state) || PAUSED_TASK_STATES.has(task.state)));
        if (active) continue;
        let due = false;
        if (plan.mode === "daily") {
          const nowMinutes = now.getHours() * 60 + now.getMinutes();
          due = timeToMinutes(plan.time) >= 0 && nowMinutes >= timeToMinutes(plan.time) && plan.lastRunDay !== dayKey(now);
        } else {
          due = now.getTime() - Number(plan.lastRunAt || 0) >= plan.intervalMinutes * 60000;
        }
        if (!due) continue;
        const task = this.createSyncTask(uid, plan, now);
        plan.lastRunAt = now.getTime();
        plan.lastRunDay = dayKey(now);
        plan.lastStatus = "running";
        plan.lastTaskId = task.id;
        plan.lastError = null;
        plan.updatedAt = now.toISOString();
        changed = true;
        this.logger(`schedule ${plan.name} -> task ${task.id}`);
      }
      if (changed) this.persistSchedules(uid);
    }
    return changed;
  }

  createSyncTask(uid, plan, now) {
    const user = this.ensureUser(uid);
    const active = user.tasks.find((task) => task.planId === plan.id && (ACTIVE_TASK_STATES.has(task.state) || PAUSED_TASK_STATES.has(task.state)));
    if (active) throw new AppError("该定时计划已有正在等待或执行的任务", 409, "SCHEDULE_ACTIVE");
    const task = {
      id: newId(), uid, provider: plan.provider, kind: "sync", planId: plan.id,
      title: `自动更新 · ${plan.name}`, state: "queued", phase: "pending",
      items: [{ provider: plan.provider, fid: plan.folderFid, name: plan.folderName, isDir: true, size: 0, mtime: 0 }],
      targetPath: plan.targetPath, targetLabel: plan.targetLabel || "", files: [], expanded: false, currentIndex: 0, completedBytes: 0, currentBytes: 0,
      totalBytes: 0, finishedBytes: 0, skippedFiles: 0, fileCount: 0, pauseReason: null, error: null,
      forceRestart: false, createdAt: now.toISOString(), updatedAt: now.toISOString(), startedAt: null,
      finishedAt: null
    };
    user.tasks.push(task);
    this.persistTasks(uid);
    this.applyBusy(now);
    this.pump();
    return task;
  }

  finishScheduledRun(uid, task, ok, error = null) {
    const user = this.ensureUser(uid);
    const plan = user.schedules.find((item) => item.id === task.planId);
    if (!plan) return;
    plan.lastStatus = ok ? "success" : "failed";
    plan.lastError = ok ? null : String(error || "下载失败").slice(0, 500);
    plan.updatedAt = nowIso();
    this.persistSchedules(uid);
  }

  close() {
    this._closed = true;
    if (this._tickTimer) clearInterval(this._tickTimer);
    for (const rt of this.running.values()) rt.controller.abort();
  }
}

export const TASK_STATE_LABELS = {
  queued: "等待中",
  running: "下载中",
  scanning: "扫描目录",
  paused: "已暂停",
  paused_busy: "忙时自动暂停",
  success: "已完成",
  failed: "失败",
  canceled: "已取消",
  interrupted: "已中断"
};

export class AppError extends Error {
  constructor(message, status = 400, code = "BAD_REQUEST") {
    super(message);
    this.status = status;
    this.code = code;
  }
}
