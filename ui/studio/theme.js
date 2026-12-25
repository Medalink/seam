const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|software|basic render/i;

let onGraphicsCard = null;

function hasGraphicsCard() {
  if (onGraphicsCard !== null) return onGraphicsCard;
  const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
  if (!gl) return false;
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  onGraphicsCard = !SOFTWARE_RENDERER.test(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return onGraphicsCard;
}

/** A WebGL2 context on a graphics card, or null so the caller can draw the canvas another way. */
export function openWebGL2(canvas) {
  try {
    if (!hasGraphicsCard()) return null;
    return canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
    });
  } catch {
    return null;
  }
}

export function createColorParser() {
  const probe = document.createElement("canvas");
  probe.width = 1;
  probe.height = 1;
  const pctx = probe.getContext("2d", { willReadFrequently: true });
  return (raw, fallback) => {
    if (!raw || !pctx) return fallback;
    pctx.clearRect(0, 0, 1, 1);
    pctx.fillStyle = raw;
    pctx.fillRect(0, 0, 1, 1);
    const d = pctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2]];
  };
}

export function mixRgbArr(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

export function readThemePalette(canvas, parseColor) {
  const css = getComputedStyle(canvas);
  const tok = (name, fallback) => parseColor(css.getPropertyValue("--sd-" + name).trim(), fallback);
  const tone0 = tok("tone-0", [7, 7, 8]);
  return {
    isLight: (tone0[0] + tone0[1] + tone0[2]) / 3 > 128,
    tone0,
    tone1: tok("tone-1", [14, 15, 16]),
    tone2: tok("tone-2", [19, 20, 22]),
    tone3: tok("tone-3", [25, 26, 29]),
    fg: tok("fg", [250, 250, 250]),
    fgMuted: tok("fg-muted", [184, 184, 184]),
    fgSubtle: tok("fg-subtle", [130, 130, 136]),
    accent: tok("accent", [0, 212, 255]),
    pending: tok("pending", [255, 184, 0]),
  };
}
