import * as signal from "./signal/signal.js";
import { whileActive } from "./idle.mjs";

export async function desktopUpdate() {
  const { invoke } = window.__TAURI__.core;
  const offer = await invoke("check_update");
  if (!offer) return null;
  const [version, notes] = offer;
  return {
    version,
    notes: notes.split("\n").filter(Boolean),
    apply: () => invoke("install_update", { version }),
  };
}

export function watchTelemetry() {
  for (const node of document.querySelectorAll("[data-sd-telemetry]")) {
    const stop = signal.mountTelemetry?.(node);
    if (window.__TAURI__ && stop) whileActive(() => signal.mountTelemetry(node), { stop, holder: node });
    else stop?.();
  }
}
