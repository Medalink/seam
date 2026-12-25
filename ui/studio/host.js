const tauri = window.__TAURI__;

export const desktop = Boolean(tauri);

const invoke = async (command, args) => {
  try {
    return await tauri.core.invoke(command, args);
  } catch (error) {
    throw new Error(typeof error === "string" ? error : error?.message || String(error));
  }
};

if (desktop) invoke("seam_sky_detach", {}).catch(() => {});

async function call(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `The studio server answered ${response.status}.`);
  return body;
}

const send = (method, url, body) => call(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const PROJECTS = "/api/projects";

export const projectsApi = desktop
  ? {
    list: () => invoke("seam_projects_list"),
    get: (id) => invoke("seam_project_get", { id }),
    save: (id, payload) => invoke("seam_project_save", { id, payload }),
    remove: (id) => invoke("seam_project_delete", { id }),
  }
  : {
    list: () => call(PROJECTS),
    get: (id) => call(`${PROJECTS}/${id}`),
    save: (id, payload) => send("PUT", `${PROJECTS}/${id}`, payload),
    remove: (id) => call(`${PROJECTS}/${id}`, { method: "DELETE" }),
  };

export const skyHostApi = desktop
  ? {
    config: () => invoke("seam_sky_config"),
    setPath: (path) => invoke("seam_sky_set_config", { path }),
    launch: () => invoke("seam_sky_launch"),
  }
  : {
    config: () => call("/api/sky/config"),
    setPath: (path) => send("POST", "/api/sky/config", { path }),
    launch: () => send("POST", "/api/sky/launch", {}),
  };

class DesktopSkyStream {
  static #streams = new Map();
  static #listening = null;
  static #next = 1;

  #handlers = new Map();
  #id = DesktopSkyStream.#next++;
  #open = true;
  onerror = null;

  constructor(aspect) {
    DesktopSkyStream.#streams.set(this.#id, this);
    DesktopSkyStream.#listening ??= tauri.event.listen("seam:sky-event", ({ payload }) => DesktopSkyStream.#streams.get(payload?.stream)?.#receive(payload));
    DesktopSkyStream.#listening
      .then(() => this.#open && invoke("seam_sky_attach", { stream: this.#id, aspect }))
      .catch(() => this.#fail());
  }

  addEventListener(name, handle) {
    if (!this.#handlers.has(name)) this.#handlers.set(name, []);
    this.#handlers.get(name).push(handle);
  }

  close() {
    if (!this.#open) return;
    this.#open = false;
    DesktopSkyStream.#streams.delete(this.#id);
    invoke("seam_sky_detach", { stream: this.#id }).catch(() => {});
  }

  #fail() {
    if (!this.#open) return;
    this.onerror?.();
  }

  #receive({ event, data }) {
    if (!this.#open) return;
    if (event === "closed") {
      this.#fail();
      return;
    }
    const message = { data: JSON.stringify(data ?? null) };
    for (const handle of this.#handlers.get(event) ?? []) handle(message);
  }
}

export const SKY_BRIDGE = "http://127.0.0.1:47321";

export const skyStreamApi = desktop
  ? {
    probe: () => invoke("seam_sky_probe"),
    open: (aspect) => new DesktopSkyStream(aspect),
  }
  : {
    async probe(timeoutMs) {
      const reply = await fetch(`${SKY_BRIDGE}/status`, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
      if (!reply.ok) throw new Error(`Sky answered ${reply.status}.`);
      return reply.json();
    },
    open: (aspect) => new EventSource(`${SKY_BRIDGE}/events?aspect=${aspect.toFixed(4)}`),
  };
