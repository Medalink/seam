import { createServer } from "node:http";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};
const port = Number(process.env.PORT ?? 4390);
const host = `127.0.0.1:${port}`;
const hosts = new Set([host, `localhost:${port}`]);
const origins = new Set([`http://${host}`, `http://localhost:${port}`]);
const dataDir = fileURLToPath(new URL("./data/", import.meta.url));
const projectsDir = join(dataDir, "projects");
const configFile = join(dataDir, "config.json");
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_THUMBNAIL_CHARS = 256 * 1024;
const PROJECT_ID = /^seam-[a-z0-9-]{4,59}$/;
const SKY_BINARY = /^sky(\.exe)?$/i;
const SKY_LAUNCH_DRY = process.env.SEAM_SKY_LAUNCH === "dry";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sendJson = (response, status, body) => response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
const missing = (error) => error?.code === "ENOENT";

async function readJsonBody(request) {
  if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) throw new HttpError(415, "Send the request body as application/json.");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "The request body is larger than 16 MiB.");
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "The request body is not valid JSON.");
  }
}

async function writeAtomic(file, data) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data);
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

async function readConfig() {
  try {
    const config = JSON.parse(await readFile(configFile, "utf8"));
    return config && typeof config === "object" ? config : {};
  } catch (error) {
    if (missing(error) || error instanceof SyntaxError) return {};
    throw error;
  }
}

async function isSkyBinary(path) {
  if (typeof path !== "string" || !isAbsolute(path) || !SKY_BINARY.test(basename(path))) return false;
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function skyCandidates(saved) {
  const local = process.env.LOCALAPPDATA;
  return [
    saved,
    process.env.SEAM_SKY_PATH,
    local && join(local, "Programs", "Sky", "sky.exe"),
    local && join(local, "Sky", "sky.exe"),
  ].filter((path) => typeof path === "string" && path);
}

async function skyConfig() {
  const config = await readConfig();
  const configuredPath = typeof config.skyPath === "string" ? config.skyPath : "";
  const candidates = await Promise.all(skyCandidates(configuredPath).map(async (path) => ({ path, exists: await isSkyBinary(path) })));
  const resolvedPath = candidates.find((candidate) => candidate.exists)?.path ?? null;
  return { configuredPath, resolvedPath, exists: resolvedPath !== null, candidates };
}

async function saveSkyPath(body) {
  if (typeof body?.path !== "string") throw new HttpError(400, "Send the Sky app path as a string.");
  const path = body.path.trim();
  if (path && !(await isSkyBinary(path))) throw new HttpError(400, "Choose the sky.exe file of an installed or built Sky app, as a full path.");
  const config = await readConfig();
  if (path) config.skyPath = path;
  else delete config.skyPath;
  await writeAtomic(configFile, JSON.stringify(config, null, 2));
  return skyConfig();
}

async function launchSky(body) {
  const { resolvedPath } = await skyConfig();
  if (!resolvedPath || !(await isSkyBinary(resolvedPath))) throw new HttpError(404, "Sky binary not found. Set its path in Settings.");
  if (SKY_LAUNCH_DRY || body?.dryRun === true) return { ok: true, path: resolvedPath, dryRun: true };
  await new Promise((resolve, reject) => {
    const child = spawn(resolvedPath, [], { cwd: dirname(resolvedPath), detached: true, stdio: "ignore" });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
    child.once("error", (error) => reject(new HttpError(500, `Sky did not start: ${error.message}`)));
  });
  return { ok: true, path: resolvedPath };
}

const projectFile = (id, suffix) => join(projectsDir, `${id}${suffix}`);
const finite = (value) => (Number.isFinite(value) ? value : 0);

function projectMeta(id, meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new HttpError(400, "Send the project meta as an object.");
  const name = typeof meta.name === "string" ? meta.name.trim().slice(0, 80) : "";
  if (!name) throw new HttpError(400, "Name the project.");
  const thumbnail = typeof meta.thumbnail === "string" && meta.thumbnail.startsWith("data:image/") && meta.thumbnail.length <= MAX_THUMBNAIL_CHARS ? meta.thumbnail : "";
  return {
    id,
    name,
    updatedAt: new Date().toISOString(),
    widthCm: finite(meta.widthCm),
    heightCm: finite(meta.heightCm),
    weave: typeof meta.weave === "string" ? meta.weave.slice(0, 40) : "",
    momme: finite(meta.momme),
    folds: finite(meta.folds),
    layers: finite(meta.layers),
    appliedMl: finite(meta.appliedMl),
    thumbnail,
  };
}

async function listProjects() {
  let names;
  try {
    names = await readdir(projectsDir);
  } catch (error) {
    if (missing(error)) return { projects: [] };
    throw error;
  }
  const projects = [];
  for (const name of names.filter((entry) => entry.endsWith(".meta.json"))) {
    try {
      const meta = JSON.parse(await readFile(join(projectsDir, name), "utf8"));
      if (PROJECT_ID.test(meta?.id ?? "")) projects.push(meta);
    } catch {}
  }
  projects.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { projects };
}

async function readProject(id) {
  try {
    return await readFile(projectFile(id, ".json"));
  } catch (error) {
    if (missing(error)) throw new HttpError(404, "No saved project has that id.");
    throw error;
  }
}

async function saveProject(id, body) {
  if (!body?.state || typeof body.state !== "object" || Array.isArray(body.state)) throw new HttpError(400, "Send the project state as an object.");
  const meta = projectMeta(id, body.meta);
  await writeAtomic(projectFile(id, ".json"), JSON.stringify({ meta, state: body.state }));
  await writeAtomic(projectFile(id, ".meta.json"), JSON.stringify(meta));
  return { ok: true, meta };
}

async function deleteProject(id) {
  const removed = await Promise.all([".meta.json", ".json"].map((suffix) => unlink(projectFile(id, suffix)).then(() => true, (error) => {
    if (missing(error)) return false;
    throw error;
  })));
  if (!removed.some(Boolean)) throw new HttpError(404, "No saved project has that id.");
  return { ok: true };
}

async function api(request, response, pathname) {
  const { method } = request;
  const origin = request.headers.origin;
  const mutating = !["GET", "HEAD"].includes(method);
  if (origin ? !origins.has(origin) : mutating) throw new HttpError(403, "Only the Seam page on this computer can call the studio API.");
  if (pathname === "/api/sky/config") {
    if (method === "GET") return sendJson(response, 200, await skyConfig());
    if (method === "POST") return sendJson(response, 200, await saveSkyPath(await readJsonBody(request)));
    throw new HttpError(405, "Use GET or POST.");
  }
  if (pathname === "/api/sky/launch") {
    if (method !== "POST") throw new HttpError(405, "Use POST.");
    return sendJson(response, 200, await launchSky(await readJsonBody(request)));
  }
  if (pathname === "/api/projects") {
    if (method !== "GET") throw new HttpError(405, "Use GET.");
    return sendJson(response, 200, await listProjects());
  }
  const match = pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (!match) throw new HttpError(404, "No such API route.");
  const id = match[1];
  if (!PROJECT_ID.test(id)) throw new HttpError(400, "Project ids start with seam- followed by 4 to 59 lowercase letters, digits and hyphens.");
  if (method === "GET") {
    const saved = await readProject(id);
    return response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(saved);
  }
  if (method === "PUT") return sendJson(response, 200, await saveProject(id, await readJsonBody(request)));
  if (method === "DELETE") return sendJson(response, 200, await deleteProject(id));
  throw new HttpError(405, "Use GET, PUT or DELETE.");
}

createServer(async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; img-src 'self' data:; font-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:47321; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
  if (!hosts.has(request.headers.host)) return response.writeHead(400).end();
  const pathname = request.url.split("?")[0];
  if (pathname.startsWith("/api/")) {
    try {
      await api(request, response, pathname);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error);
      if (!response.headersSent) sendJson(response, status, { error: status === 500 ? "The studio server could not finish that request." : error.message });
    }
    return;
  }
  if (pathname === "/favicon.ico") return response.writeHead(204).end();
  const file = pathname === "/" ? "/index.html" : pathname;
  const type = types[extname(file)];
  if (!type || !/^\/[a-zA-Z0-9_./-]+$/.test(file) || file.includes("..") || file.endsWith("/") || !["GET", "HEAD"].includes(request.method)) {
    return response.writeHead(404).end();
  }
  try {
    const body = await readFile(new URL(`./ui${file}`, import.meta.url));
    response.writeHead(200, { "Content-Type": type }).end(body);
  } catch {
    response.writeHead(404).end();
  }
}).listen(port, "127.0.0.1", () => console.log(`http://${host}/`));
