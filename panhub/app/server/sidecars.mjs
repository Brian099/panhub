import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_DEFS, PROVIDER_MAP } from "./config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IDENTITY_KEYS = ["x-trim-userid", "x-trim-username", "x-trim-isadmin"];

export class ProviderError extends Error {
  constructor(message, { status = 502, code = "", provider = "" } = {}) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = code;
    this.provider = provider;
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function identityHeaders(uid, extra = {}) {
  return {
    "x-trim-userid": String(uid),
    "x-trim-username": "panhub-user",
    "x-trim-isadmin": "true",
    ...extra
  };
}

export class SidecarPool {
  constructor({ providerDir, dataRoot, stagingRoot, logger = () => {}, externalProviders = {} }) {
    this.providerDir = path.resolve(providerDir);
    this.dataRoot = path.resolve(dataRoot);
    this.stagingRoot = path.resolve(stagingRoot);
    this.logger = logger;
    this.externalProviders = { ...externalProviders };
    this.children = new Map();
    this.endpoints = new Map();
    this.capabilities = new Map();
    this.logStreams = new Map();
  }

  endpoint(providerId) {
    const entry = this.endpoints.get(providerId);
    if (!entry) throw new ProviderError(`网盘服务 ${providerId} 尚未就绪`, { code: "SIDECAR_NOT_READY", provider: providerId });
    return entry.baseUrl;
  }

  async start() {
    const tasks = [];
    for (const def of PROVIDER_DEFS) {
      const external = this.externalProviders[def.id];
      if (external) {
        const baseUrl = String(external).replace(/\/+$/, "");
        if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(baseUrl)) {
          throw new Error(`external provider ${def.id} must be a loopback HTTP URL`);
        }
        this.endpoints.set(def.id, { baseUrl, external: true });
        tasks.push(this.loadCapabilities(def.id));
      } else {
        tasks.push(this.startOne(def));
      }
    }
    await Promise.all(tasks);
  }

  async startOne(def) {
    const providerData = path.join(this.dataRoot, "providers", def.id);
    const etcDir = path.join(providerData, "etc");
    const emptyWww = path.join(providerData, "empty-www");
    fs.mkdirSync(etcDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(emptyWww, { recursive: true, mode: 0o700 });
    const port = await freePort();
    const script = path.join(this.providerDir, `${def.id}.mjs`);
    if (!fs.existsSync(script)) throw new Error(`provider backend missing: ${script}`);
    const args = [
      script,
      "--data", providerData,
      "--etc", etcDir,
      "--www", emptyWww,
      "--port", String(port),
      "--log-root", path.join(this.dataRoot, "logs", "providers", def.id)
    ];
    if (def.id === "quark") {
      const cli = path.join(this.providerDir, "vendor-quark", "quark-drive.cjs");
      if (!fs.existsSync(cli)) throw new Error("Quark official CLI bundle is missing");
      args.push("--cli", cli);
    }
    const logDir = path.join(this.dataRoot, "logs", "providers");
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const logStream = fs.createWriteStream(path.join(logDir, `${def.id}.log`), { flags: "a", mode: 0o600 });
    this.logStreams.set(def.id, logStream);
    // Only the app-private upload staging area needs to be accepted by the
    // child upload validators. User-facing download destinations are written
    // by the parent process to explicitly authorized fnOS directories.
    const sandboxRoots = [this.stagingRoot];
    for (const root of [...sandboxRoots]) {
      try { sandboxRoots.push(fs.realpathSync(root)); } catch {}
    }
    const env = {
      ...process.env,
      TRIM_SANDBOX_ROOTS: [...new Set(sandboxRoots)].filter(Boolean).join(","),
      PANHUB_PROVIDER: def.id
    };
    // These forked backends must validate local paths only against the
    // parent PANHUB app's two allowed roots, not present themselves as
    // separately registered fnOS applications.
    delete env.TRIM_API_TOKEN;
    const child = spawn(process.execPath, args, {
      cwd: path.dirname(script),
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.on("data", (chunk) => logStream.write(chunk));
    child.stderr.on("data", (chunk) => logStream.write(chunk));
    child.on("exit", (code, signal) => {
      if (!this.stopping) this.logger(`provider ${def.id} exited unexpectedly code=${code} signal=${signal}`);
      if (this.children.get(def.id)?.child === child) this.children.delete(def.id);
    });
    this.children.set(def.id, { child, port, script });
    const baseUrl = `http://127.0.0.1:${port}`;
    this.endpoints.set(def.id, { baseUrl, external: false });
    const deadline = Date.now() + 25000;
    let lastError = "";
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new ProviderError(`网盘服务 ${def.name} 启动失败（退出码 ${child.exitCode}）`, { code: "SIDECAR_EXIT", provider: def.id });
      try {
        const response = await fetch(`${baseUrl}/api/health`, {
          headers: identityHeaders(1000), signal: AbortSignal.timeout(1500)
        });
        if (response.ok) break;
        lastError = `HTTP ${response.status}`;
      } catch (err) {
        lastError = err.message;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!this.endpoints.get(def.id) || Date.now() >= deadline) {
      throw new ProviderError(`网盘服务 ${def.name} 未能在限定时间就绪：${lastError}`, { code: "SIDECAR_TIMEOUT", provider: def.id });
    }
    await this.loadCapabilities(def.id);
  }

  async loadCapabilities(providerId) {
    try {
      const result = await this.request(1000, providerId, { path: "/api/me", timeoutMs: 8000 });
      if (result?.data) {
        // /api/me works without reading private state. Capabilities are a
        // separate endpoint; keep this call only as readiness evidence.
      }
      const caps = await this.request(1000, providerId, { path: "/api/capabilities", timeoutMs: 8000 });
      this.capabilities.set(providerId, caps.data || {});
    } catch (err) {
      this.logger(`provider ${providerId} capability probe failed: ${err.message}`);
    }
  }

  async request(uid, providerId, { path: requestPath, method = "GET", body, headers = {}, signal, timeoutMs = 30000 } = {}) {
    if (!PROVIDER_MAP[providerId]) throw new ProviderError("未知网盘", { status: 400, code: "INVALID_PROVIDER", provider: providerId });
    const url = `${this.endpoint(providerId)}${requestPath.startsWith("/") ? requestPath : `/${requestPath}`}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("provider request timeout")), timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    let payload;
    const finalHeaders = identityHeaders(uid, { ...headers });
    if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
      finalHeaders["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(url, { method, headers: finalHeaders, body: payload, signal: controller.signal });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ProviderError(`无法连接 ${PROVIDER_MAP[providerId].name} 服务`, { status: 502, code: "PROVIDER_UNREACHABLE", provider: providerId });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new ProviderError(`${PROVIDER_MAP[providerId].name} 服务返回了非 JSON 响应`, { status: 502, code: "BAD_PROVIDER_RESPONSE", provider: providerId });
    }
    if (!response.ok || (json && json.code !== undefined && json.code !== 0 && json.code !== "0")) {
      throw new ProviderError(String(json?.msg || json?.message || `网盘服务错误（HTTP ${response.status}）`).slice(0, 500), {
        status: response.status >= 400 && response.status < 500 ? response.status : 502,
        code: String(json?.code ?? ""), provider: providerId
      });
    }
    return { status: response.status, data: json?.data ?? json, envelope: json };
  }

  /**
   * Raw upstream Response, used for file streams. HTTP error statuses are
   * deliberately returned to the caller instead of thrown.
   */
  async fetchRaw(uid, providerId, { path: requestPath, method = "GET", headers = {}, body, signal } = {}) {
    const url = `${this.endpoint(providerId)}${requestPath.startsWith("/") ? requestPath : `/${requestPath}`}`;
    const finalHeaders = identityHeaders(uid, { ...headers });
    return fetch(url, { method, headers: finalHeaders, body, signal, redirect: "manual" });
  }

  async stopAll() {
    this.stopping = true;
    const waits = [];
    for (const { child } of this.children.values()) {
      if (child.exitCode !== null) continue;
      try { child.kill("SIGTERM"); } catch {}
      waits.push(new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          resolve();
        }, 4000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      }));
    }
    await Promise.allSettled(waits);
    for (const stream of this.logStreams.values()) stream.end();
    this.children.clear();
  }
}
