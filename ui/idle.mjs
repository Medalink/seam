const APP_IDLE_MS = 15_000;
const OPEN_POPOVER = ":has(:popover-open)";
const listeners = new Set();
const holders = new Set();
let started = false;
let idle = false;
let quiet = false;
let timer;

const unfocused = () => document.hidden || !document.hasFocus();

function apply(next) {
  if (idle === next) return;
  idle = next;
  document.documentElement.toggleAttribute("data-idle", next);
  for (const listener of listeners) listener(next);
}

function settle() {
  quiet = true;
  if (![...holders].some(holder => holder.matches(OPEN_POPOVER))) apply(true);
}

function markActive() {
  quiet = false;
  apply(false);
  clearTimeout(timer);
  timer = setTimeout(settle, APP_IDLE_MS);
}

function markInput() {
  if (!unfocused()) markActive();
}

function markIdle() {
  clearTimeout(timer);
  apply(true);
}

function start() {
  started = true;
  for (const type of ["pointerdown", "pointerover", "pointermove", "keydown", "wheel", "touchstart"]) {
    window.addEventListener(type, markInput, { capture: true, passive: true });
  }
  window.addEventListener("focus", markActive);
  window.addEventListener("blur", markIdle);
  document.addEventListener("visibilitychange", () => (document.hidden ? markIdle() : markInput()));
  if (unfocused()) markIdle();
  else markActive();
}

export function whileActive(begin, { stop, holder } = {}) {
  if (!started) start();
  if (holder) {
    holders.add(holder);
    holder.addEventListener("toggle", () => quiet && settle(), true);
  }
  const listener = next => {
    if (!next) stop ??= begin();
    else if (stop) {
      stop();
      stop = undefined;
    }
  };
  listeners.add(listener);
  listener(idle);
}
