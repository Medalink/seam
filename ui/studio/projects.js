import { projectsApi } from "./host.js";

export const PROJECT_FORMAT = "silk-dye-project";
export const PROJECT_VERSION = 1;

const FIELD_ENCODING = "gzip+base64/float32le";
const BASE64_CHUNK = 0x8000;

export const listProjects = async () => (await projectsApi.list()).projects;
export const fetchProject = (id) => projectsApi.get(id);
export const putProject = (id, project) => projectsApi.save(id, project);
export const deleteProject = (id) => projectsApi.remove(id);

export function newProjectId() {
  return `seam-${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
}

async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

async function inflateAtMost(bytes, expectedBytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > expectedBytes) {
      await reader.cancel();
      throw new Error("The project's silk fields are larger than the silk they describe.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function toBase64(bytes) {
  let text = "";
  for (let k = 0; k < bytes.length; k += BASE64_CHUNK) text += String.fromCharCode(...bytes.subarray(k, k + BASE64_CHUNK));
  return btoa(text);
}

function fromBase64(text) {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let k = 0; k < raw.length; k++) bytes[k] = raw.charCodeAt(k);
  return bytes;
}

export async function packFields(fields) {
  const names = Object.keys(fields);
  const n = names.length ? fields[names[0]].length : 0;
  const all = new Float32Array(names.length * n);
  names.forEach((name, k) => all.set(fields[name], k * n));
  const packed = await pipe(new Uint8Array(all.buffer), new CompressionStream("gzip"));
  return { encoding: FIELD_ENCODING, names, cells: n, data: toBase64(packed) };
}

export async function unpackFields(packed, maxBytes) {
  if (packed?.encoding !== FIELD_ENCODING || !Array.isArray(packed.names) || !Number.isInteger(packed.cells) || packed.cells < 0) throw new Error("The project's silk fields use an unknown format.");
  const { names, cells } = packed;
  const expectedBytes = names.length * cells * 4;
  if (expectedBytes > maxBytes) throw new Error("The project's silk fields are larger than its silk.");
  const bytes = await inflateAtMost(fromBase64(String(packed.data ?? "")), expectedBytes);
  if (bytes.byteLength !== expectedBytes) throw new Error("The project's silk fields are incomplete.");
  const all = new Float32Array(bytes.buffer, bytes.byteOffset, names.length * cells);
  return Object.fromEntries(names.map((name, k) => [name, all.slice(k * cells, (k + 1) * cells)]));
}

export function readProjectFile(text) {
  let project;
  try {
    project = JSON.parse(text);
  } catch {
    throw new Error("That file is not a Seam or silk dye project.");
  }
  if (project?.state?.format !== PROJECT_FORMAT) throw new Error("That file is not a Seam or silk dye project.");
  if (project.state.version > PROJECT_VERSION) throw new Error("That project was saved by a newer studio.");
  return project;
}

export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function downloadProject(project) {
  const slug = project.meta.name.replace(/[^\w -]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "silk";
  saveBlob(new Blob([JSON.stringify(project)], { type: "application/json" }), `${slug}.seam.json`);
}

export function relativeTime(iso, now = Date.now()) {
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return "just now";
  const units = [["day", 86400], ["hour", 3600], ["minute", 60]];
  const [unit, size] = units.find(([, s]) => seconds >= s);
  const count = Math.floor(seconds / size);
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}
