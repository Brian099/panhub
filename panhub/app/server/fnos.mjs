import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export function directoryId(rawPath) {
  return crypto.createHash("sha256").update(String(rawPath)).digest("hex").slice(0, 16);
}

/**
 * Narrow fnOS open-API client. The bearer token is read from the environment
 * supplied by the host at launch and is never returned by the HTTP handlers.
 */
export class FnosIntegration {
  constructor({ socketPath, token, appName = "panhub", testMode = false, logger = () => {} }) {
    this.socketPath = socketPath || process.env.TRIM_API_SOCKET || "/var/run/trim_open_gateway_apiscope.socket";
    this.token = token === undefined ? process.env.TRIM_API_TOKEN : token;
    this.appName = appName;
    this.testMode = testMode;
    this.logger = logger;
    this.cache = new Map();
    this.testDirs = new Map();
    this.labelCache = new Map();
  }

  available() {
    return this.testMode || Boolean(this.token);
  }

  rawCall(req, data = {}, timeoutMs = 12000) {
    if (!this.token) return Promise.reject(new Error("当前不在飞牛 fnOS 应用宿主环境中，无法调用目录授权 API"));
    const payload = JSON.stringify({ reqId: crypto.randomUUID(), req, appName: this.appName, data });
    return new Promise((resolve, reject) => {
      const request = http.request({
        socketPath: this.socketPath,
        path: "/api/v1/trimapp",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          Authorization: `Bearer ${this.token}`
        }
      }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          let json;
          try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
          catch { return reject(new Error(`fnOS API 返回非 JSON（HTTP ${response.statusCode}）`)); }
          if (response.statusCode !== 200 || Number(json.code) !== 0) {
            return reject(new Error(String(json.msg || json.message || `fnOS API 错误（HTTP ${response.statusCode}）`)));
          }
          resolve(json.data ?? {});
        });
      });
      request.setTimeout(timeoutMs, () => request.destroy(new Error("fnOS API 请求超时")));
      request.on("error", reject);
      request.end(payload);
    });
  }

  async call(req, data) {
    try { return await this.rawCall(req, data); }
    catch (error) {
      this.logger(`fnos ${req} failed: ${error.message}`);
      throw error;
    }
  }

  clearCache(uid) {
    if (uid === undefined) this.cache.clear(); else this.cache.delete(Number(uid));
  }

  addTestDirectory(rawPath) {
    if (!this.testMode) throw new Error("test mode is disabled");
    const resolved = path.resolve(String(rawPath || ""));
    if (!path.isAbsolute(resolved)) throw new Error("目录必须是绝对路径");
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) throw new Error("不是目录");
    this.testDirs.set(resolved, { writable: true, readable: true });
    this.clearCache();
    return resolved;
  }

  async semanticLabels(rawPaths) {
    const result = new Map();
    const missing = [];
    for (const rawPath of rawPaths) {
      const cached = this.labelCache.get(rawPath);
      if (cached) result.set(rawPath, cached); else missing.push(rawPath);
    }
    if (missing.length) {
      if (this.testMode) {
        for (const rawPath of missing) {
          const label = `测试目录/…/${path.basename(rawPath) || "根目录"}`;
          this.labelCache.set(rawPath, label); result.set(rawPath, label);
        }
      } else {
        try {
          const converted = await this.call("trim.file.convertPath", { path: missing, language: "zh-CN" });
          // Deployed fnOS versions return the converted rows directly; the
          // documented wrapper shape (data.result) is accepted as well.
          const rows = Array.isArray(converted) ? converted
            : Array.isArray(converted?.result) ? converted.result : [];
          if (!rows.length) this.logger(`fnos convertPath returned no rows: ${JSON.stringify(converted).slice(0, 400)}`);
          for (const rawPath of missing) {
            const row = rows.find((item) => item.path === rawPath);
            if (!row) this.logger(`fnos convertPath did not match a requested path: ${JSON.stringify(converted).slice(0, 400)}`);
            // Never expose the raw /volx internal path in the returned label.
            const label = String(row?.semanticPath || `NAS 目录/${path.basename(rawPath) || "目录"}`);
            this.labelCache.set(rawPath, label); result.set(rawPath, label);
          }
        } catch (error) {
          this.logger(`fnos trim.file.convertPath failed: ${error.message}`);
          for (const rawPath of missing) {
            const label = `NAS 目录/${path.basename(rawPath) || "目录"}`;
            this.labelCache.set(rawPath, label); result.set(rawPath, label);
          }
        }
      }
    }
    return result;
  }

  // PanHub is an administrator-only app and uses fnOS application shared
  // authorization. The folder list is app-wide; checkUserACL is still checked
  // for the current administrator before exposing or writing a directory.
  async listUserDirs(uid, { force = false } = {}) {
    uid = Number(uid);
    const now = Date.now();
    const cached = this.cache.get(uid);
    if (!force && cached && now - cached.at < 2500) return cached.dirs;
    let rawPaths;
    if (this.testMode) {
      rawPaths = [...this.testDirs.keys()];
    } else {
      const data = await this.call("trim.file.getSharedAccessibleFolders", {});
      rawPaths = Array.isArray(data?.paths) ? data.paths.filter((item) => typeof item === "string" && path.isAbsolute(item)) : [];
    }
    rawPaths = [...new Set(rawPaths.map((item) => path.resolve(item)))];
    if (!rawPaths.length) {
      const empty = [];
      this.cache.set(uid, { at: now, dirs: empty });
      return empty;
    }
    let aclRows = [];
    if (!this.testMode) {
      try {
        const acl = await this.call("trim.file.checkUserACL", { uid, path: rawPaths });
        aclRows = Array.isArray(acl) ? acl : [];
      } catch {}
    }
    const labels = await this.semanticLabels(rawPaths);
    const dirs = [];
    for (const rawPath of rawPaths) {
      const acl = aclRows.find((item) => item.path === rawPath);
      let actualDir = false;
      let osWritable = false;
      try {
        actualDir = (await fs.promises.stat(rawPath)).isDirectory();
        if (actualDir) await fs.promises.access(rawPath, fs.constants.X_OK | fs.constants.W_OK);
        osWritable = true;
      } catch {}
      const writable = this.testMode ? actualDir && osWritable : acl?.writable === true && actualDir && osWritable;
      dirs.push({
        id: directoryId(rawPath), path: rawPath, label: labels.get(rawPath) || "NAS 目录",
        readable: this.testMode ? actualDir : acl?.readable === true && actualDir,
        writable
      });
    }
    dirs.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
    this.cache.set(uid, { at: now, dirs });
    return dirs;
  }

  publicDir(dir) {
    return { id: dir.id, label: dir.label, writable: dir.writable, readable: dir.readable };
  }

  async resolveDir(uid, id, { requireWritable = false, force = false } = {}) {
    if (!id) return null;
    const dirs = await this.listUserDirs(uid, { force });
    const dir = dirs.find((item) => item.id === String(id));
    if (!dir) throw new Error("目录未授权、授权已移除或目录不存在，请重新选择 NAS 目录");
    if (requireWritable && !dir.writable) throw new Error("当前用户对该目录没有写权限，或应用尚未获得目录授权，请重新授权");
    return dir;
  }

  async resolvePath(uid, rawPath, { requireWritable = false } = {}) {
    const dirs = await this.listUserDirs(uid);
    const dir = dirs.find((item) => path.resolve(item.path) === path.resolve(String(rawPath || "")));
    if (!dir) return null;
    if (requireWritable && !dir.writable) return null;
    return dir;
  }
}
