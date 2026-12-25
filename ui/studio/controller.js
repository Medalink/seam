import { toast } from "../signal/signal.js";
import {
  AIRFLOW, APPLICATORS, CHEMISTRY, DEPTH, DYE_BRANDS, FABRICS, FOLD_PRESETS, MOUNTS, PRETREATMENTS, SIZE_LIMITS, SIZE_PRESETS, SPEEDS,
  addBrand, addColor, applicatorOf, brandOf, computeFabricPhysics, dyeLabel, fabricOf, pretreatmentOf,
} from "./catalog.js";
import { BASELINE_CALIBRATION, SAVED_FIELD_COUNT, createSimulation, dropImpact, evaporationRate, gridSize, makeInk, penResponse } from "./physics.js";
import {
  appendFold, appendStage, bundleBounds, computeContacts, createCloth, createMesh, creaseLines, customCreaseDirected, cutPath, foldToWorld, gravityField,
  mountExposure, outerLayerAt, popFold, poseMesh, prepareStages, presetStages, restoreMask, snapCrease, stackLandingPoints, syncVertexMask, trimBias,
  trimCorners, worldToFold,
} from "./cloth.js";
import { PITCH_LIMIT, createRenderer } from "./renderer.js";
import { RING_SHARPNESS, dropOnSwatch, loadProfiles, saveProfile, solveCalibration, spotDiameterMm } from "./calibration.js";
import { coalesced, createSkyBridge, penFromPointer, penOrbits, penReading } from "./pen.js";
import { createGpuAccelerator } from "./physics-gpu.js";
import { skyHostApi } from "./host.js";
import {
  PROJECT_FORMAT, PROJECT_VERSION, deleteProject, downloadProject, fetchProject, listProjects, newProjectId, packFields, putProject, readProjectFile,
  relativeTime, saveBlob, unpackFields,
} from "./projects.js";

const $ = (id) => document.getElementById(id);
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const UNDO_DEPTH = 8;
const BRUSH_FLOOD = 1;
const BRUSH_FADE_FROM = 0.62;
const SPRAY_MS = 140;
const CREASE_DRAG_PX = 6;
const DELETE_CONFIRM_MS = 4000;
const UNTITLED = "Untitled silk";
const SAVED_SETTINGS = ["weave", "momme", "pretreat", "damp", "brand", "color", "applicator", "params", "depth", "tempC", "humidityPct", "air", "heat", "calibration", "brushRefill", "foldAssist"];

const state = {
  pointer: "paint",
  tool: null,
  weave: "habotai",
  momme: 6,
  size: "scarf",
  widthCm: 35,
  heightCm: 180,
  pretreat: "dry",
  damp: 40,
  brand: "dharma-acid",
  color: 3,
  applicator: "brush",
  params: Object.fromEntries(APPLICATORS.map((a) => [a.id, Object.fromEntries(a.params.map((p) => [p.id, p.value]))])),
  depth: DEPTH.value,
  brushRefill: true,
  foldAssist: true,
  speed: "1",
  lastSpeed: "1",
  tempC: 22,
  humidityPct: 50,
  air: "still",
  heat: false,
  preview: false,
  previewSide: "front",
  previewCreases: true,
  ring: "medium",
  calibration: { ...BASELINE_CALIBRATION },
  cursor: null,
};

const project = { id: null, name: UNTITLED, dirty: false };
const fabric = computeFabricPhysics(state.weave, state.momme);
let sim, model, mesh;
const anim = { progress: 0, target: 0, flip: 0, mountFrom: "flat", mountTo: "flat", mountT: 1, active: false };
const undoStack = [];
let textures = null;
let shownVersion = -1;
let poseDirty = true;
let overlayDirty = true;
let virtualDrop = null;
let realRate = 0;
let creases = [];
let dryTextures = null;
let previewVersion = -1;
let previewAt = 0;
let framedFolds = 0;
let shownBelow = false;
const dryCanvas = document.createElement("canvas");

const overlay = $("overlay");
const overlayCtx = overlay.getContext("2d");
const renderer = createRenderer($("stage"), overlay);
const stage = renderer.canvas;

function element(tag, props = {}, text) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "style") el.setAttribute("style", v);
    else if (k in el && typeof el[k] !== "function") el[k] = v;
    else el.setAttribute(k, v);
  }
  if (text != null) el.textContent = text;
  return el;
}

function fillSelect(select, items, value) {
  select.replaceChildren(...items.map((item) => element("option", { value: item.id }, item.name)));
  select.value = value;
}

const wiredSegs = new WeakSet();

function renderSeg(group, items, value, onPick) {
  if (!wiredSegs.has(group)) {
    wiredSegs.add(group);
    if (!group.childElementCount) group.append(...items.map((item) => element("button", { type: "button", value: item.id }, item.name)));
    group.addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (button && group.contains(button)) onPick(button.value);
    });
  }
  for (const button of group.children) button.setAttribute("aria-pressed", String(button.value === value));
}

const write = (el, text) => {
  if (el.textContent !== text) el.textContent = text;
};

function formatTime(seconds) {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

const activeBrand = () => brandOf(state.brand);
const activeColor = () => activeBrand().colors[Math.min(state.color, activeBrand().colors.length - 1)];
const activeApplicator = () => applicatorOf(state.applicator);
const conditions = () => ({ tempC: state.tempC, humidityPct: state.humidityPct, airflow: AIRFLOW.find((a) => a.id === state.air).speed });
const viewSide = () => (renderer.viewFromBelow() ? "bottom" : "top");

function buildSilk() {
  clearPendingFold();
  sim = createSimulation({ widthCm: state.widthCm, heightCm: state.heightCm, fabric });
  sim.conditions = conditions();
  sim.calibration = { ...state.calibration };
  model = createCloth({ widthCm: state.widthCm, heightCm: state.heightCm });
  mesh = createMesh(model);
  restage();
  textures = { front: new Uint8Array(sim.n * 4), back: new Uint8Array(sim.n * 4), wet: new Uint8Array(sim.n * 4) };
  dryTextures = { front: new Uint8ClampedArray(sim.n * 4), back: new Uint8ClampedArray(sim.n * 4) };
  dryCanvas.width = sim.nx;
  dryCanvas.height = sim.ny;
  previewVersion = -1;
  Object.assign(anim, { progress: 0, target: 0, flip: 0, mountFrom: "flat", mountTo: "flat", mountT: 1, active: false });
  state.cursor = { u: state.widthCm / 2, v: state.heightCm / 2 };
  poseMesh(mesh, model, anim);
  renderer.setMesh(mesh);
  renderer.setProps("flat", model);
  renderer.fit(mesh.bounds, "angle");
  framedFolds = 0;
  shownVersion = -1;
  settle();
}

const silkIsBlank = () => sim.isBlank() && !model.stages.length && !model.flipped && model.mount === "flat";
const keepSilk = () => pushUndo({ silk: { sim, model, mesh, textures, dryTextures, cursor: state.cursor } });

function replaceSilk(widthCm, heightCm, size) {
  state.size = size;
  if (widthCm === model.widthCm && heightCm === model.heightCm) {
    syncControls();
    return;
  }
  const keep = undoStack.length > 0 || !silkIsBlank();
  if (keep) keepSilk();
  state.widthCm = widthCm;
  state.heightCm = heightCm;
  buildSilk();
  markDirty();
  wake();
  toast(`New silk, ${widthCm} × ${heightCm} cm.${keep ? " Undo brings the previous one back." : ""}`);
}

const sizeOf = ({ widthCm, heightCm }) => SIZE_PRESETS.find((p) => p.widthCm === widthCm && p.heightCm === heightCm)?.id ?? "custom";

function restoreSilk(saved) {
  clearPendingFold();
  ({ sim, model, mesh, textures, dryTextures } = saved);
  Object.assign(state, { widthCm: model.widthCm, heightCm: model.heightCm, size: sizeOf(model), cursor: saved.cursor });
  sim.conditions = conditions();
  sim.calibration = { ...state.calibration };
  sim.maskChanged();
  dryCanvas.width = sim.nx;
  dryCanvas.height = sim.ny;
  previewVersion = -1;
  renderer.setMesh(mesh);
  showModel();
  frameFolds("keep");
}

function showModel() {
  restage();
  syncVertexMask(mesh, sim);
  Object.assign(anim, { progress: model.stages.length, target: model.stages.length, flip: model.flipped ? 1 : 0, mountFrom: model.mount, mountTo: model.mount, mountT: 1, active: false });
  renderer.setProps(model.mount, model);
  shownVersion = -1;
  settle();
}

function updateFabric() {
  stopVirtualDrop();
  Object.assign(fabric, computeFabricPhysics(state.weave, state.momme));
  if (!sim) return;
  restage();
  sim.maskChanged();
  poseDirty = true;
  shownVersion = -1;
  markDirty();
  syncControls();
  wake();
}

function restage() {
  clearPendingFold();
  prepareStages(mesh, model, fabric);
  creases = creaseLines(model);
}

const foldCount = () => Math.min(anim.target, model.stages.length);
const layerCount = () => mesh.stageData[foldCount()].layers;
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function stackText() {
  const folds = foldCount();
  return folds ? `${plural(folds, "fold")} · ${layerCount()} layers` : "Flat (1 layer)";
}

function settle() {
  poseMesh(mesh, model, anim);
  renderer.updatePose();
  poseDirty = false;
  const folded = model.mount === "flat" && model.stages.length > 0 && anim.progress >= model.stages.length;
  if (model.mount === "flat") computeContacts(model, sim);
  else mountExposure(model, sim);
  sim.contactsActive = folded;
  gravityField(mesh, model, sim);
  sim.hang = model.mount === "hang";
  sim.wake();
  syncControls();
}

function markDirty() {
  project.dirty = true;
  renderProject();
}

function pushUndo(entry) {
  undoStack.push(entry);
  if (undoStack.length > UNDO_DEPTH) undoStack.shift();
  $("undo").disabled = false;
  markDirty();
}

function checkpoint(fold = { stages: model.stages, preset: model.preset }) {
  sim.snapshot();
  pushUndo({ stages: structuredClone(fold.stages), preset: fold.preset, mount: model.mount, flipped: model.flipped });
}

function undo() {
  const shot = undoStack.pop();
  if (shot?.silk) {
    restoreSilk(shot.silk);
    announce(`Undone. Back to ${model.widthCm} × ${model.heightCm} cm silk.`);
  } else {
    if (!shot || !sim.restore()) return;
    Object.assign(model, { stages: shot.stages, preset: shot.preset, mount: shot.mount, flipped: shot.flipped });
    showModel();
    if (model.stages.length !== framedFolds) frameFolds("keep");
    announce("Undone");
  }
  $("undo").disabled = !undoStack.length;
  markDirty();
  wake();
}

function announce(text) {
  write($("stage-live"), text);
}

function setFold(id) {
  checkpoint();
  model.preset = id;
  model.stages = presetStages(id, model.widthCm, model.heightCm).map((stage) => ({ ...stage, under: model.flipped }));
  restage();
  anim.progress = 0;
  anim.target = model.stages.length;
  if (model.mount !== "flat") setMount("flat");
  startAnimation();
}

function commitUnfold() {
  if (model.stages.length <= anim.target) return;
  while (model.stages.length > anim.target) popFold(model);
  restage();
  anim.progress = Math.min(anim.progress, anim.target);
}

function stackFold(fold) {
  commitUnfold();
  const before = { stages: model.stages.slice(), preset: model.preset };
  const from = model.stages.length;
  if (!fold()) return false;
  checkpoint(before);
  restage();
  anim.progress = Math.min(anim.progress, from);
  anim.target = model.stages.length;
  if (model.mount !== "flat") setMount("flat");
  startAnimation();
  announce(stackText());
  return true;
}

function addFold(kind) {
  if (!stackFold(() => appendFold(model, mesh, kind))) toast("The folded silk is too small to fold that way again", { tone: "warning" });
}

function unfoldTo(count) {
  const from = foldCount();
  if (count >= from) {
    announce(from ? stackText() : "Already unfolded");
    return;
  }
  clearPendingFold();
  checkpoint({ stages: model.stages.slice(0, from), preset: model.preset });
  anim.target = count;
  startAnimation();
  announce(count ? `Unfolding to ${plural(count, "fold")}` : "Unfolding all folds");
}

function setMount(id) {
  if (id === model.mount && anim.mountT >= 1) return;
  clearPendingFold();
  anim.mountFrom = anim.mountT >= 1 ? model.mount : anim.mountTo;
  anim.mountTo = id;
  anim.mountT = 0;
  model.mount = id;
  renderer.setProps(id, model);
  markDirty();
  startAnimation();
}

function flip() {
  clearPendingFold();
  checkpoint();
  model.flipped = !model.flipped;
  startAnimation();
  announce(model.flipped ? "Turned over. The back is up." : "Turned over. The front is up.");
}

function startAnimation() {
  sim.contactsActive = false;
  anim.active = true;
  if (reduced.matches) {
    anim.progress = anim.target;
    anim.flip = model.flipped ? 1 : 0;
    anim.mountT = 1;
  }
  poseDirty = true;
  syncControls();
  wake();
}

function stepAnimation(dt) {
  if (!anim.active) return false;
  const towards = (value, target, rate) => (value < target ? Math.min(target, value + rate * dt) : Math.max(target, value - rate * dt));
  const foldRate = Math.max(1 / 0.7, model.stages.length / 2.4);
  anim.progress = towards(anim.progress, anim.target, foldRate);
  anim.flip = towards(anim.flip, model.flipped ? 1 : 0, 1 / 0.9);
  anim.mountT = towards(anim.mountT, 1, 1 / 0.9);
  poseDirty = true;
  const done = anim.progress === anim.target && anim.flip === (model.flipped ? 1 : 0) && anim.mountT >= 1;
  if (done) {
    anim.active = false;
    anim.mountFrom = model.mount;
    commitUnfold();
    settle();
    if (model.stages.length !== framedFolds) frameFolds("keep");
    else if (anim.target === 0) frameFolds("angle");
  }
  return true;
}

function frameFolds(preset) {
  renderer.fit(meshBoundsAfterPose(), preset);
  framedFolds = model.stages.length;
}

function meshBoundsAfterPose() {
  poseMesh(mesh, model, anim);
  renderer.updatePose();
  return mesh.bounds;
}

function inkNow() {
  return makeInk(activeBrand(), activeColor(), state.depth, fabric, pretreatmentOf(state.pretreat));
}

function reticleRadius() {
  const p = state.params[state.applicator];
  switch (state.applicator) {
    case "dropper": return dropImpact(p.volumeMl, p.heightCm).radiusCm;
    case "bottle": return (p.tipMm / 10) * 1.25;
    case "brush": return p.widthMm / 20;
    case "mist": return p.coneCm / 2;
    case "salt": return p.spreadCm / 2;
    case "resist": return Math.max(0.3, p.lineMm / 20);
    case "solvent": return dropImpact(p.volumeMl, 3).radiusCm;
    default: return 1;
  }
}

const SPRAY_SPACING = { mist: (p) => p.coneCm * 0.45, salt: (p) => p.spreadCm * 0.6, solvent: (p) => dropImpact(p.volumeMl, 3).radiusCm * 0.9 };

let stroke = null;
let pendingPaint = null;

function silkPen(pen, at) {
  if (!pen || (!pen.tiltX && !pen.tiltY)) return pen;
  const su = at.u < model.widthCm - 1 ? 1 : -1, sv = at.v < model.heightCm - 1 ? 1 : -1;
  const o = renderer.projectSurface(at.u, at.v, model.flipped);
  const pu = renderer.projectSurface(at.u + su, at.v, model.flipped);
  const pv = renderer.projectSurface(at.u, at.v + sv, model.flipped);
  const upright = { pressure: pen.pressure, tiltX: 0, tiltY: 0 };
  if (!o || !pu || !pv) return upright;
  const a = (pu[0] - o[0]) * su, b = (pv[0] - o[0]) * sv, c = (pu[1] - o[1]) * su, d = (pv[1] - o[1]) * sv;
  const det = a * d - b * c;
  if (!det) return upright;
  const sx = Math.tan((pen.tiltX * Math.PI) / 180), sy = Math.tan((pen.tiltY * Math.PI) / 180);
  const du = (d * sx - b * sy) / det, dv = (a * sy - c * sx) / det;
  const scale = Math.hypot(sx, sy) / (Math.hypot(du, dv) || 1);
  const deg = (t) => (Math.atan(t * scale) * 180) / Math.PI;
  return { pressure: pen.pressure, tiltX: deg(du), tiltY: deg(dv) };
}

function brushMl(brush, areaCm2, amount) {
  const loadMl = state.params.brush.loadMl;
  const fullness = brush.refill ? 1 : Math.min(1, brush.load / (loadMl * BRUSH_FADE_FROM));
  const want = areaCm2 * (fabric.capacityMlPerM2 / 1e4) * BRUSH_FLOOD * amount * fullness;
  if (brush.refill) return want;
  const ml = Math.min(brush.load, want);
  brush.load -= ml;
  return ml;
}

function spray(at, pen, ink, back) {
  const p = state.params[state.applicator];
  const { amount, lean } = penResponse(state.applicator, silkPen(pen, at));
  if (state.applicator === "mist") sim.applyMist({ ...at, volumeMl: p.volumeMl * amount, coneCm: p.coneCm, ink, back, lean });
  else if (state.applicator === "salt") sim.applySalt({ ...at, grainMm: p.grainMm, grains: Math.max(1, Math.round(p.grains * amount)), spreadCm: p.spreadCm, lean });
  else sim.applySolvent({ ...at, volumeMl: p.volumeMl * amount, alcohol: p.alcohol, back, lean });
}

function applyAt(hit, time, pen = null) {
  const p = state.params[state.applicator];
  const back = !hit.frontFace;
  const ink = activeApplicator().dyed ? inkNow() : null;
  const at = { u: hit.u, v: hit.v };
  const { amount, width, lean } = penResponse(state.applicator, silkPen(pen, at));
  switch (state.applicator) {
    case "dropper": {
      const impact = sim.applyDrop({ ...at, volumeMl: p.volumeMl * amount, heightCm: p.heightCm, ink, back, lean });
      announce(`Drop landed at ${impact.velocity.toFixed(1)} m/s, Weber number ${impact.weber.toFixed(0)}${impact.satellites ? `, ${impact.satellites} satellite drops` : ""}`);
      break;
    }
    case "mist":
    case "salt":
    case "solvent":
      spray(at, pen, ink, back);
      stroke = { kind: "spray", last: at, time, ink, back };
      break;
    case "bottle":
      sim.applySegment({ a: at, b: at, ml: p.flowMlS * 0.08 * amount, widthCm: (p.tipMm / 10) * 2.5, ink, back, lean });
      stroke = { kind: "bottle", last: at, time, ink, back };
      break;
    case "brush": {
      stroke = { kind: "brush", last: at, time, ink, back, load: p.loadMl, refill: state.brushRefill };
      const radius = (p.widthMm / 20) * width;
      sim.applySegment({ a: at, b: at, ml: brushMl(stroke, Math.PI * radius * radius, amount), widthCm: radius * 2, ink, back, direct: true, lean });
      break;
    }
    case "resist":
      sim.applyResist({ a: at, b: at, lineMm: p.lineMm * width });
      stroke = { kind: "resist", last: at };
      break;
  }
}

function continueStroke(hit, time, pen = null) {
  if (!stroke) return;
  if (!hit.hit) {
    stroke.lifted = true;
    return;
  }
  const at = { u: hit.u, v: hit.v };
  if (stroke.lifted) {
    stroke.lifted = false;
    stroke.last = at;
    stroke.time = time;
    if (stroke.kind === "scissors") stroke.points.push(at);
    return;
  }
  const p = state.params[state.applicator];
  const len = Math.hypot(at.u - stroke.last.u, at.v - stroke.last.v);
  if (stroke.kind === "scissors") {
    if (len > 0.4) {
      stroke.points.push(at);
      stroke.last = at;
    }
    overlayDirty = true;
    return;
  }
  if (stroke.kind === "spray") {
    const spacing = Math.max(0.6, SPRAY_SPACING[state.applicator]?.(p) ?? 1);
    if (len >= spacing || (time - stroke.time >= SPRAY_MS && len >= spacing * 0.25)) {
      spray(at, pen, stroke.ink, stroke.back);
      stroke.last = at;
      stroke.time = time;
    }
    return;
  }
  if (len < Math.min(sim.dx, sim.dy) * 0.5) return;
  const { amount, width, lean } = penResponse(stroke.kind, silkPen(pen, at));
  if (stroke.kind === "bottle") {
    const seconds = Math.min(0.25, (time - stroke.time) / 1000);
    sim.applySegment({ a: stroke.last, b: at, ml: p.flowMlS * seconds * amount, widthCm: (p.tipMm / 10) * 2.5, ink: stroke.ink, back: stroke.back, lean });
  } else if (stroke.kind === "brush") {
    const widthCm = (p.widthMm / 10) * width;
    sim.applySegment({ a: stroke.last, b: at, ml: brushMl(stroke, len * widthCm, amount), widthCm, ink: stroke.ink, back: stroke.back, direct: true, lean });
  } else if (stroke.kind === "resist") {
    sim.applyResist({ a: stroke.last, b: at, lineMm: p.lineMm * width });
  }
  stroke.last = at;
  stroke.time = time;
}

function cancelStroke() {
  pendingPaint = null;
  if (!stroke) return;
  stroke = null;
  overlayDirty = true;
  shownVersion = -1;
  wake();
}

function endStroke() {
  pendingPaint = null;
  if (!stroke) return;
  if (stroke.kind === "scissors" && stroke.points.length > 1) {
    checkpoint();
    cutPath(sim, stroke.points);
    syncVertexMask(mesh, sim);
    settle();
    announce("Cut");
  }
  stroke = null;
  overlayDirty = true;
  shownVersion = -1;
  wake();
}

let creaseDrag = null;
let pendingFold = null;

const bundleTop = () => mesh.bounds.max[2];
const foldScreen = (x, y, lift = 0) => renderer.projectWorld([...foldToWorld(model, mesh, x, y), bundleTop() + 0.05 + lift]);

function creasePoint(clientX, clientY) {
  const world = renderer.pickPlane(clientX, clientY, bundleTop());
  return world && worldToFold(model, mesh, world);
}

function rightOfSwipe(a, b) {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const sa = foldScreen(a.x, a.y), sb = foldScreen(b.x, b.y), s0 = foldScreen(mid.x, mid.y);
  const s1 = foldScreen(mid.x - (b.y - a.y) / len, mid.y + (b.x - a.x) / len);
  if (!sa || !sb || !s0 || !s1) return true;
  return (sb[0] - sa[0]) * (s1[1] - s0[1]) - (sb[1] - sa[1]) * (s1[0] - s0[0]) >= 0;
}

function worldAngle({ a, b }) {
  const [ax, ay] = foldToWorld(model, mesh, a.x, a.y), [bx, by] = foldToWorld(model, mesh, b.x, b.y);
  return Math.round(((((Math.atan2(by - ay, bx - ax) * 180) / Math.PI) % 180) + 180) % 180) % 180;
}

function planOnLine(line, free, flipSide) {
  const result = customCreaseDirected(model, mesh, line.a, line.b, flipSide);
  const segments = result.ok ? creaseLines({ ...model, stages: [...model.stages, result.stage] }).filter((segment) => segment.stage === model.stages.length) : [];
  return { line, free, flipSide, result, segments, angle: worldAngle(line) };
}

function planFold(a, b, free) {
  const box = bundleBounds(model, mesh);
  if (!box) return null;
  const line = free ? { a, b, label: "" } : snapCrease(a, b, box);
  return planOnLine(line, free, !rightOfSwipe(line.a, line.b));
}

function foldReady() {
  if (anim.active) return false;
  if (model.mount !== "flat") {
    toast("Lay the silk flat on the table to fold it", { tone: "warning" });
    return false;
  }
  return true;
}

function beginCrease(x, y, pointerId, free) {
  if (!foldReady()) return;
  const at = creasePoint(x, y);
  if (!at) return;
  creaseDrag = { pointerId, x, y, a: at, moved: false, free, draft: null };
  overlayDirty = true;
  wake();
}

function moveCrease(x, y, free) {
  const at = creasePoint(x, y);
  if (!at) return;
  if (!creaseDrag.moved && Math.hypot(x - creaseDrag.x, y - creaseDrag.y) < CREASE_DRAG_PX) return;
  creaseDrag.moved = true;
  creaseDrag.free = free;
  creaseDrag.draft = planFold(creaseDrag.a, at, free);
  renderTool();
  overlayDirty = true;
  wake();
}

function sideOf(plan, at) {
  const { p, n } = plan.result.stage;
  return (at.x - p[0]) * n[0] + (at.y - p[1]) * n[1];
}

function endCrease(x, y) {
  const drag = creaseDrag;
  creaseDrag = null;
  if (!drag.moved) {
    const at = pendingFold && creasePoint(x, y);
    if (at && sideOf(pendingFold, at) < 0) flipPendingSide();
  } else if (drag.draft?.result.ok) {
    pendingFold = drag.draft;
    announce(`Fold preview: ${pendingFold.result.movingCount > pendingFold.result.staticCount ? "the larger" : "the smaller"} side lifts over. Enter applies the fold, S flips the side, Escape cancels.`);
  } else {
    toast("Drag the crease across the silk so there is cloth on both sides", { tone: "warning" });
  }
  syncFoldConfirm();
}

function flipPendingSide() {
  if (!pendingFold) return;
  const next = planOnLine(pendingFold.line, pendingFold.free, !pendingFold.flipSide);
  if (!next.result.ok) return;
  pendingFold = next;
  announce("The other side folds over now");
  syncFoldConfirm();
}

function commitFold() {
  const stage = pendingFold?.result.ok && pendingFold.result.stage;
  if (!stage) return;
  clearPendingFold();
  stackFold(() => {
    appendStage(model, stage);
    return true;
  });
}

function clearPendingFold() {
  if (!pendingFold && !creaseDrag) return;
  pendingFold = null;
  creaseDrag = null;
  syncFoldConfirm();
}

function syncFoldConfirm() {
  $("fold-confirm").hidden = !pendingFold;
  overlayDirty = true;
  renderTool();
  wake();
}

const pointers = new Map();
let drag = null;
let hover = null;

function pinchDistance() {
  const [a, b] = [...pointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
}

stage.addEventListener("contextmenu", (event) => event.preventDefault());
const solidAt = (u, v) => sim.mask[sim.cellOf(u, v).i] >= 0.5;
const stacked = () => !anim.active && model.mount === "flat" && model.stages.length > 0;

function receivingLayer(u, v, side, frontFace = model.flipped === (side === "bottom")) {
  return stacked() ? outerLayerAt(model, sim, u, v, side) : { u, v, frontFace };
}

function pickSilk(clientX, clientY) {
  const hit = renderer.pick(clientX, clientY, { flipped: model.flipped, solid: solidAt });
  if (!hit.hit) return hit;
  const side = hit.fromBelow ? "bottom" : "top";
  return { ...hit, side, ...receivingLayer(hit.u, hit.v, side, hit.frontFace) };
}

function beginCamera(mode, x, y) {
  cancelStroke();
  creaseDrag = null;
  drag = { mode, x, y };
}

const clampPitch = (pitch) => Math.min(PITCH_LIMIT, Math.max(-PITCH_LIMIT, pitch));

function moveCamera(x, y) {
  const cam = renderer.camera;
  const dx = x - drag.x, dy = y - drag.y;
  if (drag.mode === "orbit") {
    cam.yaw -= dx * 0.008;
    cam.pitch = clampPitch(cam.pitch + dy * 0.006);
  } else {
    const k = cam.distance * 0.0016;
    cam.target[0] += (-Math.cos(cam.yaw) * dx - Math.sin(cam.yaw) * dy) * k;
    cam.target[1] += (-Math.sin(cam.yaw) * dx + Math.cos(cam.yaw) * dy) * k;
  }
  drag.x = x;
  drag.y = y;
  renderer.updateCamera();
}

function beginPaint(x, y, time, pen, id) {
  const hit = pickSilk(x, y);
  if (!hit.hit) {
    pendingPaint = { pointerId: id };
    return false;
  }
  pendingPaint = null;
  state.cursor = { u: hit.u, v: hit.v };
  if (state.tool === "scissors") {
    stroke = { kind: "scissors", points: [{ u: hit.u, v: hit.v }], last: { u: hit.u, v: hit.v } };
  } else {
    checkpoint();
    applyAt(hit, time, pen);
  }
  if (stroke) stroke.pointerId = id;
  wake();
  return true;
}

let penShown = null;
let penDirty = false;
let skyDevice = null;

function showPen(pen) {
  if (pen === penShown) return;
  penShown = pen;
  penDirty = true;
}

const creasing = () => state.tool === "crease" && state.pointer === "paint";

stage.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "pen" && sky.ownsPen()) return;
  stage.setPointerCapture(event.pointerId);
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (pointers.size === 2) {
    cancelStroke();
    creaseDrag = null;
    drag = { mode: "pinch", distance: pinchDistance() };
    return;
  }
  const pan = event.button === 1 || event.shiftKey;
  const orbit = event.button === 2 || (event.altKey && !creasing()) || penOrbits(event) || (state.pointer === "orbit" && event.button === 0);
  if (pan || orbit) {
    beginCamera(pan ? "pan" : "orbit", event.clientX, event.clientY);
    return;
  }
  if (event.button !== 0) return;
  if (creasing()) beginCrease(event.clientX, event.clientY, event.pointerId, !state.foldAssist || event.altKey);
  else beginPaint(event.clientX, event.clientY, event.timeStamp, penFromPointer(event), event.pointerId);
});

stage.addEventListener("pointermove", (event) => {
  if (event.pointerType === "pen" && sky.ownsPen()) return;
  const tracked = pointers.get(event.pointerId);
  if (tracked) {
    tracked.x = event.clientX;
    tracked.y = event.clientY;
  }
  hover = { x: event.clientX, y: event.clientY, time: event.timeStamp };
  showPen(penFromPointer(event));
  if (creaseDrag?.pointerId === event.pointerId) moveCrease(event.clientX, event.clientY, !state.foldAssist || event.altKey);
  else if (pendingPaint?.pointerId === event.pointerId && !drag) beginPaint(event.clientX, event.clientY, event.timeStamp, penFromPointer(event), event.pointerId);
  else if (stroke && !drag && stroke.pointerId === event.pointerId) {
    for (const point of coalesced(event)) continueStroke(pickSilk(point.clientX, point.clientY), point.timeStamp, penFromPointer(point));
  } else if (drag?.mode === "pinch" && pointers.size === 2) {
    const distance = pinchDistance();
    renderer.camera.distance = Math.min(1200, Math.max(25, renderer.camera.distance * (drag.distance / distance)));
    drag.distance = distance;
    renderer.updateCamera();
  } else if (drag) moveCamera(event.clientX, event.clientY);
  overlayDirty = true;
  wake();
});

let skyAt = { x: 0, y: 0 };

const skyPen = {
  down(x, y, pen, time) {
    skyAt = { x, y };
    if (drag || stroke || creaseDrag) return;
    if (creasing()) beginCrease(x, y, "sky", !state.foldAssist);
    else beginPaint(x, y, time, pen, "sky");
  },
  move(x, y, pen, time) {
    skyAt = { x, y };
    if (drag) return;
    if (creaseDrag?.pointerId === "sky") moveCrease(x, y, !state.foldAssist);
    else if (pendingPaint?.pointerId === "sky") beginPaint(x, y, time, pen, "sky");
    else if (stroke?.pointerId === "sky") continueStroke(pickSilk(x, y), time, pen);
  },
  up() {
    if (creaseDrag?.pointerId === "sky") endCrease(skyAt.x, skyAt.y);
    else if (stroke?.pointerId === "sky" || pendingPaint?.pointerId === "sky") endStroke();
  },
  orbitStart(x, y) {
    if (!pointers.size) beginCamera("orbit", x, y);
  },
  orbitMove(x, y) {
    if (drag?.mode === "orbit" && !pointers.size) moveCamera(x, y);
  },
  orbitEnd() {
    if (drag?.mode === "orbit" && !pointers.size) drag = null;
  },
  hover(x, y, pen) {
    hover = { x, y, time: performance.now() };
    showPen(pen);
    overlayDirty = true;
    wake();
  },
  leave() {
    hover = null;
    showPen(null);
    overlayDirty = true;
    wake();
  },
};

const SKY_NOTICES = {
  lost: "Sky stopped streaming the pen. Attach Sky again when it is back.",
  remote: "Sky streams the pen only to pages opened from localhost.",
};

const sky = createSkyBridge({
  surface: stage,
  pen: skyPen,
  onPhase(phase, detail) {
    const button = $("sky-attach");
    button.setAttribute("aria-pressed", String(phase !== "off"));
    if (phase === "probing") button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
    if (detail === "unreachable") toast("Sky is not answering. Open Sky and turn on Web canvas bridge.", { tone: "warning", timeout: 8000, action: { label: "Launch Sky", onClick: startSky } });
    else if (SKY_NOTICES[detail]) toast(SKY_NOTICES[detail], { tone: "warning" });
    if (phase === "paused") announce("Sky paused while this tab is in the background");
    if (phase === "off") skyDevice = null;
    penDirty = true;
    wake();
  },
  onReady(device) {
    const name = device.model || "pen tablet";
    if (skyDevice !== name) announce(`Sky attached: ${name}`);
    skyDevice = name;
    penDirty = true;
    wake();
  },
  onAction(source, delta) {
    endStroke();
    SKY_ACTIONS[source]?.(delta);
  },
});

const PRIMARY_PARAM = { dropper: "volumeMl", bottle: "flowMlS", brush: "widthMm", mist: "coneCm", salt: "spreadCm", resist: "lineMm", solvent: "volumeMl" };

function stepPrimary(delta) {
  const app = activeApplicator();
  const param = app.params.find((p) => p.id === PRIMARY_PARAM[app.id]);
  if (!param || !delta) return;
  const decimals = (String(param.step).split(".")[1] ?? "").length;
  const value = Number(Math.min(param.max, Math.max(param.min, state.params[app.id][param.id] + delta * param.step)).toFixed(decimals));
  state.params[app.id][param.id] = value;
  renderParams();
  announce(`${param.label} ${value} ${param.unit}`.trim());
  overlayDirty = true;
  wake();
}

function pickApplicator(id) {
  state.applicator = id;
  renderParams();
  syncControls();
}

function cycleColor() {
  state.color = (state.color + 1) % activeBrand().colors.length;
  renderActiveDye();
  renderTool();
}

const SKY_ACTIONS = {
  pen2: () => undo(),
  dial1: (delta) => stepPrimary(delta),
  dial2: (delta) => (delta < 0 ? undo() : unfoldTo(Math.max(0, foldCount() - 1))),
  key1: () => pickApplicator(APPLICATORS[(APPLICATORS.findIndex((a) => a.id === state.applicator) + 1) % APPLICATORS.length].id),
  key2: () => cycleColor(),
  key3: () => togglePreview(),
  key4: () => flip(),
  key5: () => (pendingFold ? commitFold() : addFold("half-v")),
  key6: () => toggleRun(),
};

function release(event) {
  if (event.pointerType === "pen" && sky.ownsPen() && !pointers.has(event.pointerId)) return;
  pointers.delete(event.pointerId);
  if (creaseDrag?.pointerId === event.pointerId) {
    if (event.type === "pointercancel") clearPendingFold();
    else endCrease(event.clientX, event.clientY);
  }
  if (event.type === "pointercancel") cancelStroke();
  if (pointers.size < 2 && drag?.mode === "pinch") drag = null;
  if (!pointers.size) {
    drag = null;
    endStroke();
  }
}
stage.addEventListener("pointerup", release);
stage.addEventListener("pointercancel", release);
stage.addEventListener("pointerleave", (event) => {
  if (event.pointerType === "pen" && sky.ownsPen()) return;
  hover = null;
  showPen(null);
  overlayDirty = true;
  wake();
});
stage.addEventListener("wheel", (event) => {
  event.preventDefault();
  renderer.camera.distance = Math.min(1200, Math.max(25, renderer.camera.distance * Math.exp(event.deltaY * 0.0012)));
  renderer.updateCamera();
  overlayDirty = true;
  wake();
}, { passive: false });

stage.addEventListener("keydown", (event) => {
  const cam = renderer.camera;
  const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (arrows[event.key]) {
    event.preventDefault();
    const [x, y] = arrows[event.key];
    if (event.shiftKey) {
      cam.yaw -= x * 0.12;
      cam.pitch = clampPitch(cam.pitch - y * 0.08);
      renderer.updateCamera();
    } else {
      state.cursor = {
        u: Math.min(model.widthCm, Math.max(0, state.cursor.u + x * (model.flipped ? -1 : 1))),
        v: Math.min(model.heightCm, Math.max(0, state.cursor.v + y)),
      };
      announce(`Applicator at ${state.cursor.u.toFixed(0)} by ${state.cursor.v.toFixed(0)} cm`);
    }
  } else if ((event.key === "Enter" || event.key === " ") && !pendingFold) {
    event.preventDefault();
    if (state.tool) return;
    const hit = { hit: true, ...receivingLayer(state.cursor.u, state.cursor.v, viewSide()) };
    checkpoint();
    applyAt(hit, event.timeStamp);
    if (stroke) continueStroke({ hit: true, u: hit.u, v: Math.min(model.heightCm, hit.v + 3) }, event.timeStamp + 400);
    stroke = null;
    shownVersion = -1;
  } else if (event.key === "+" || event.key === "=" || event.key === "-") {
    event.preventDefault();
    cam.distance = Math.min(1200, Math.max(25, cam.distance * (event.key === "-" ? 1.15 : 0.87)));
    renderer.updateCamera();
  } else return;
  overlayDirty = true;
  wake();
});

document.addEventListener("keydown", (event) => {
  const typing = event.target.closest?.("input, select, textarea, [contenteditable]");
  const command = event.ctrlKey || event.metaKey;
  if (command && !event.altKey && event.key.toLowerCase() === "s") {
    event.preventDefault();
    quickSave();
    return;
  }
  if (typing || document.querySelector("dialog[open]") || $("view-studio").hidden) return;
  if (command && !event.shiftKey && event.key.toLowerCase() === "z") {
    event.preventDefault();
    undo();
    return;
  }
  if (!pendingFold || command || event.altKey) return;
  const onControl = event.target !== stage && event.target.closest?.("button, a, [role=button], [role=tab]");
  if (event.key === "Escape") {
    event.preventDefault();
    clearPendingFold();
    announce("Fold cancelled");
  } else if (event.key === "Enter" && !onControl) {
    event.preventDefault();
    commitFold();
  } else if (event.key.toLowerCase() === "s" || (event.key === "Tab" && !event.shiftKey && event.target === stage)) {
    event.preventDefault();
    flipPendingSide();
  }
});

function drawRing(u, v, radius) {
  const points = [];
  for (let k = 0; k <= 40; k++) {
    const a = (k / 40) * Math.PI * 2;
    const q = renderer.projectSurface(Math.min(model.widthCm, Math.max(0, u + Math.cos(a) * radius)), Math.min(model.heightCm, Math.max(0, v + Math.sin(a) * radius)), model.flipped);
    if (q) points.push(q);
  }
  return points;
}

const rgb = (color) => `rgb(${color.join(",")})`;

function haloLine(ctx, points, { dash = [], width = 1.5, color = renderer.palette.fg, halo = true } = {}) {
  if (points.length < 2) return;
  const passes = halo ? [[renderer.palette.tone0, width + 1.5], [color, width]] : [[color, width]];
  for (const [paint, lineWidth] of passes) {
    ctx.beginPath();
    ctx.setLineDash(dash);
    ctx.strokeStyle = rgb(paint);
    ctx.lineWidth = lineWidth;
    points.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();
  }
}

function aim() {
  if (hover && !drag) {
    const hit = pickSilk(hover.x, hover.y);
    return hit.hit ? hit : null;
  }
  return document.activeElement === stage && state.cursor ? { ...state.cursor, side: viewSide() } : null;
}

const painting = () => !state.tool && state.pointer === "paint";

function drawFoldPlan(ctx, plan) {
  const { result } = plan;
  const palette = renderer.palette;
  if (result.movingSidePoly?.length) {
    ctx.beginPath();
    for (const poly of result.movingSidePoly) {
      const points = poly.map(([x, y]) => foldScreen(x, y));
      if (points.some((point) => !point)) continue;
      points.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
    }
    ctx.globalAlpha = result.ok ? 0.28 : 0.12;
    ctx.fillStyle = rgb(result.ok ? palette.accent : palette.pending);
    ctx.fill("nonzero");
    ctx.globalAlpha = 1;
  }
  if (result.line) {
    const ends = [foldScreen(...result.line.a), foldScreen(...result.line.b)].filter(Boolean);
    haloLine(ctx, ends, { width: 2, color: result.ok ? palette.fg : palette.pending, dash: result.ok ? [] : [6, 4] });
  }
  if (!result.ok || !result.arrow.reach) return;
  const { from, to, reach } = result.arrow;
  const arc = [];
  for (let k = 0; k <= 24; k++) {
    const s = k / 24;
    const point = foldScreen(from[0] + (to[0] - from[0]) * s, from[1] + (to[1] - from[1]) * s, Math.sin(Math.PI * s) * reach * 0.45);
    if (point) arc.push(point);
  }
  if (arc.length < 3) return;
  haloLine(ctx, arc, { width: 2, color: palette.accent });
  const [tx, ty] = arc[arc.length - 1], [px, py] = arc[arc.length - 3];
  const angle = Math.atan2(ty - py, tx - px);
  const head = (turn) => [tx - Math.cos(angle + turn) * 11, ty - Math.sin(angle + turn) * 11];
  haloLine(ctx, [head(0.45), [tx, ty], head(-0.45)], { width: 2, color: palette.accent });
}

function drawOverlay(at) {
  const dpr = overlay.width / Math.max(1, overlay.clientWidth);
  overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const plan = creaseDrag?.draft ?? pendingFold;
  if (plan) drawFoldPlan(overlayCtx, plan);
  if (stroke?.points) haloLine(overlayCtx, stroke.points.map((p) => renderer.projectSurface(p.u, p.v, model.flipped)).filter(Boolean), { dash: [6, 4] });
  if (at && painting()) haloLine(overlayCtx, drawRing(at.u, at.v, reticleRadius()));
  else if (at && state.tool === "scissors") haloLine(overlayCtx, drawRing(at.u, at.v, 0.6));
}

let previewTurn = { key: "", turned: false };

function previewTurned(width) {
  const w = model.widthCm, h = model.heightCm;
  const key = `${w}x${h}:${width}:${innerWidth}x${innerHeight}`;
  if (previewTurn.key !== key) {
    const besideStage = $("dry-preview").offsetTop === $("stage-wrap").offsetTop;
    const height = $("dry-preview-frame").clientHeight + (besideStage ? document.querySelector(".sd-studio-dock").offsetHeight : 0);
    previewTurn = { key, turned: w !== h && (h > w) !== (height > width) };
  }
  return previewTurn.turned;
}

function previewLayout(width, height) {
  const pad = 12;
  const w = model.widthCm, h = model.heightCm;
  const upright = Math.min((width - pad * 2) / w, (height - pad * 2) / h);
  const sideways = Math.min((width - pad * 2) / h, (height - pad * 2) / w);
  const turned = previewTurned(width);
  const scale = Math.max(0.01, turned ? sideways : upright);
  const ox = (width - (turned ? h : w) * scale) / 2;
  const oy = (height - (turned ? w : h) * scale) / 2;
  const at = turned ? (u, v) => [ox + v * scale, oy + (w - u) * scale] : (u, v) => [ox + u * scale, oy + v * scale];
  return { turned, scale, ox, oy, at };
}

function refreshDryImage(now) {
  sim.renderDryPreview(dryTextures.front, dryTextures.back);
  const side = state.previewSide === "back" ? dryTextures.back : dryTextures.front;
  dryCanvas.getContext("2d").putImageData(new ImageData(side, sim.nx, sim.ny), 0, 0);
  previewVersion = sim.version;
  previewAt = now;
}

function drawPreview(at) {
  const canvas = $("dry-preview-canvas");
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = rgb(renderer.table);
  ctx.fillRect(0, 0, width, height);
  const layout = previewLayout(width, height);
  ctx.save();
  ctx.translate(layout.ox, layout.oy + (layout.turned ? model.widthCm * layout.scale : 0));
  if (layout.turned) ctx.rotate(-Math.PI / 2);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(dryCanvas, 0, 0, model.widthCm * layout.scale, model.heightCm * layout.scale);
  ctx.restore();
  if (state.previewCreases) {
    const folds = foldCount();
    for (const segment of creases) {
      if (segment.stage < folds) haloLine(ctx, [layout.at(...segment.a), layout.at(...segment.b)], { dash: [4, 4], width: 1, color: renderer.palette.fgMuted, halo: false });
    }
  }
  const plan = creaseDrag?.draft ?? pendingFold;
  for (const segment of plan?.segments ?? []) haloLine(ctx, [layout.at(...segment.a), layout.at(...segment.b)], { dash: [6, 3], width: 2, color: renderer.palette.accent });
  if (!at || !painting() || anim.active) return;
  const points = stackLandingPoints(model, sim, at.u, at.v, at.side ?? viewSide());
  const spot = reticleRadius() * layout.scale;
  points.forEach(({ u, v }, k) => {
    const [x, y] = layout.at(u, v);
    const ring = [];
    const radius = k === 0 ? Math.max(5, spot) : 5;
    for (let s = 0; s <= 24; s++) ring.push([x + Math.cos((s / 24) * Math.PI * 2) * radius, y + Math.sin((s / 24) * Math.PI * 2) * radius]);
    haloLine(ctx, ring, k === 0 ? { width: 2 } : {});
    haloLine(ctx, [[x - 2, y], [x + 2, y]]);
    haloLine(ctx, [[x, y - 2], [x, y + 2]]);
  });
}

const DRY_NOW_FRAME_MS = 27;
const DRY_NOW_TEXTURE_MS = 120;
const DRY_NOW_PREVIEW_MS = 250;
const GPU_FRAME_MS = 8;
const GPU_DRY_NOW_MS = 20;
const GPU_CATCH_UP_S = 0.25;
let gpu = null;
let gpuOwed = 0;
let frame = 0;
let last = 0;
let statusAt = 0;
let texturedAt = 0;
let chromeMs = 6;

function wake() {
  if (!frame && !document.hidden) frame = requestAnimationFrame(tick);
}

function physicsRunning() {
  return state.speed !== "pause" && sim.wet;
}

function tick(now) {
  frame = 0;
  const started = performance.now();
  const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
  last = now;
  let busy = stepAnimation(dt);
  let fastForward = false;
  let physicsMs = 0;
  if (physicsRunning() && !anim.active) {
    const speed = SPEEDS.find((s) => s.id === state.speed);
    fastForward = speed.rate === Infinity;
    const seconds = fastForward ? 1800 : speed.rate * dt;
    if (gpu?.ready && !stroke) {
      gpuOwed += dt;
      if (!gpu.busy) {
        const wall = gpuOwed;
        const due = fastForward ? seconds : speed.rate * Math.min(wall, GPU_CATCH_UP_S);
        const running = sim;
        gpuOwed = 0;
        gpu.run(running, due, fastForward ? GPU_DRY_NOW_MS : GPU_FRAME_MS).then((done) => {
          if (running === sim) landed(done, wall, fastForward);
        });
      }
    } else {
      const budget = fastForward ? Math.min(24, Math.max(6, DRY_NOW_FRAME_MS - chromeMs)) : 9;
      const physicsStart = performance.now();
      const done = sim.advance(seconds, budget);
      physicsMs = performance.now() - physicsStart;
      landed(done, dt, fastForward);
    }
    busy = true;
  }
  const holdTexture = fastForward && sim.wet && now - texturedAt < DRY_NOW_TEXTURE_MS;
  if (sim.version !== shownVersion && !holdTexture) {
    sim.renderTexture(textures.front, textures.back, textures.wet);
    renderer.uploadTextures(textures.front, textures.back, textures.wet, sim.nx, sim.ny);
    shownVersion = sim.version;
    texturedAt = now;
    overlayDirty = true;
  }
  if (poseDirty) {
    poseMesh(mesh, model, anim);
    renderer.updatePose();
    poseDirty = false;
  }
  renderer.render({ heat: state.heat, translucency: fabric.translucency, luster: fabric.luster, sizeCm: [model.widthCm, model.heightCm], flipped: model.flipped });
  if (renderer.viewFromBelow() !== shownBelow) {
    shownBelow = renderer.viewFromBelow();
    penDirty = true;
  }
  const at = aim();
  drawOverlay(at);
  if (penDirty) renderTool();
  if (state.preview) {
    if (sim.version !== previewVersion && (!busy || now - previewAt > (fastForward ? DRY_NOW_PREVIEW_MS : 90))) refreshDryImage(now);
    drawPreview(at);
  }
  overlayDirty = false;
  if (now - statusAt > 250 || !busy) {
    statusAt = now;
    renderStatus();
  }
  if (fastForward) chromeMs += (performance.now() - started - physicsMs - chromeMs) * 0.2;
  if (busy) wake();
  else last = 0;
}

function landed(done, wallSeconds, dryNow) {
  if (done == null) return;
  realRate = realRate * 0.9 + (done / wallSeconds) * 0.1;
  if (!sim.wet) finishedDrying(dryNow);
  wake();
}

function finishedDrying(dryNow) {
  if (dryNow) {
    state.speed = state.lastSpeed;
    syncControls();
  }
  announce(`Dry after ${((sim.lastDryTime ?? 0) / 60).toFixed(0)} minutes`);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden && frame) {
    cancelAnimationFrame(frame);
    frame = 0;
    last = 0;
  } else wake();
});
document.addEventListener("sd:theme", () => {
  renderer.refreshTheme();
  wake();
});
new ResizeObserver(() => {
  renderer.resize();
  sky.resized();
  wake();
}).observe($("stage-wrap"));
new ResizeObserver(wake).observe($("dry-preview-frame"));

function renderStatus() {
  const s = sim.stats();
  const weave = fabricOf(state.weave);
  const folds = foldCount();
  write($("st-silk"), `${state.momme} mm ${weave.name} · ${fabric.gsm.toFixed(1)} g/m²`);
  write($("st-size"), `${model.widthCm} × ${model.heightCm} cm · ${folds ? `${plural(folds, "fold")} (${layerCount()} layers)` : "Unfolded"}`);
  write($("st-wet"), `Wet ${s.wetAreaPct.toFixed(0)}% · saturation ${s.saturationPct.toFixed(0)}% · ${MOUNTS.find((m) => m.id === model.mount).name}${model.flipped ? ", back up" : ""}`);
  write($("st-time"), `${formatTime(s.elapsed)} · ${s.appliedMl.toFixed(2)} mL applied · ${gpu?.ready ? "WebGPU" : "CPU"}`);
  const speed = SPEEDS.find((x) => x.id === state.speed);
  const evap = evaporationRate(sim.conditions) * sim.calibration.evaporationScale * 3600 * 1e4;
  let hint = `Evaporation ${evap.toFixed(0)} mL/m² an hour.`;
  if (physicsRunning() && speed.rate !== Infinity && realRate > 0 && realRate < speed.rate * 0.8) hint += ` Running at ${realRate.toFixed(realRate < 10 ? 1 : 0)}x while this wet.`;
  if (!s.wet) hint += " The silk is dry.";
  write($("dry-hint"), hint);
  const badge = $("preview-state");
  write(badge, s.wet ? "Projected dry" : "Dry");
  badge.dataset.tone = s.wet ? "pending" : "success";
  $("dry-preview-canvas").setAttribute("aria-label", `Unfolded silk ${state.previewSide}, ${s.wet ? "projected dry" : "dry"}${folds && state.previewCreases ? `, with ${plural(folds, "crease")}` : ""}`);
}

function renderParams() {
  const app = activeApplicator();
  const fields = app.params.map((p) => ({ ...p, value: state.params[app.id][p.id], key: p.id }));
  if (app.dyed) fields.push({ ...DEPTH, value: state.depth, key: "depth" });
  const controls = fields.map((p) => {
    const id = `param-${p.key}`;
    const output = element("output", { for: id }, `${p.value} ${p.unit}`.trim());
    const input = element("input", { className: "sd-slider", type: "range", id, min: p.min, max: p.max, step: p.step, value: p.value });
    input.addEventListener("input", () => {
      const value = Number(input.value);
      if (p.key === "depth") state.depth = value;
      else state.params[app.id][p.key] = value;
      write(output, `${value} ${p.unit}`.trim());
      overlayDirty = true;
      wake();
    });
    const label = element("label", { className: "sd-field", htmlFor: id });
    const head = element("span", { className: "sd-field-label" }, p.label + " ");
    head.append(output);
    label.append(head, input);
    return label;
  });
  if (app.id === "brush") {
    const refill = element("input", { type: "checkbox", id: "brush-refill", checked: state.brushRefill });
    refill.addEventListener("change", () => {
      state.brushRefill = refill.checked;
    });
    const label = element("label", { className: "sd-check" });
    label.append(refill, document.createTextNode(" Refill continuously"));
    const row = element("div", { className: "sd-field sd-studio-auto sd-studio-switches" });
    row.append(label);
    controls.push(row);
  }
  $("params").replaceChildren(...controls);
}

function renderRack() {
  const brand = activeBrand();
  const rack = $("rack");
  rack.replaceChildren(...brand.colors.map((color, k) => element("button", {
    type: "button", className: "sd-swatch", style: `--who: ${color.hex}`, "aria-label": dyeLabel(color), "aria-pressed": String(k === state.color), "data-color": k,
  })));
  renderActiveDye();
}

function renderActiveDye() {
  const color = activeColor();
  const chip = element("i", { className: "sd-swatch-chip", style: `--who: ${color.hex}` });
  const label = element("b", {}, dyeLabel(color));
  $("active-dye").replaceChildren(chip, label, document.createTextNode(CHEMISTRY[color.chemistry]?.label ?? ""));
  for (const button of $("rack").children) button.setAttribute("aria-pressed", String(Number(button.dataset.color) === state.color));
}

function creaseText() {
  const plan = creaseDrag?.draft ?? pendingFold;
  if (!plan) return `${state.foldAssist ? "Assisted" : "Free"} fold · drag a crease across the silk, from anywhere on the table`;
  const parts = [plan.free ? "Free fold" : "Assisted fold", `${plan.angle}°`];
  if (plan.line.label) parts.push(plan.line.label);
  if (!plan.result.ok) parts.push("cross the silk");
  else parts.push(creaseDrag ? "release to preview, Flip side to reverse" : "Enter applies, S flips side");
  return parts.join(" · ");
}

function renderTool() {
  const app = activeApplicator();
  const chip = $("tool-chip");
  let text;
  if (state.pointer === "orbit") text = "Orbit: drag to turn the table";
  else if (state.tool === "crease") text = creaseText();
  else if (state.tool === "scissors") text = "Cut along a line";
  else text = `${app.dyed ? `${app.name} · ${dyeLabel(activeColor())}` : app.name}${renderer.viewFromBelow() ? " · underside" : ""}`;
  if (penShown) text += ` · ${penReading(penShown)}`;
  else if (sky.phase === "paused") text += " · Sky paused";
  else if (sky.phase === "streaming" && skyDevice) text += ` · Sky · ${skyDevice}`;
  penDirty = false;
  chip.hidden = !(app.dyed && !state.tool && state.pointer === "paint");
  chip.style.setProperty("--who", activeColor().hex);
  write($("tool-text"), text);
}

function renderProject() {
  write($("project-name"), project.name);
  $("project-dirty").hidden = !project.dirty;
}

function syncControls() {
  const weave = fabricOf(state.weave);
  const momme = $("momme");
  momme.min = weave.momme[0];
  momme.max = weave.momme[1];
  momme.value = state.momme;
  write($("momme-out"), `${state.momme} mm`);
  write($("fabric-out"), `${weave.name} · ${fabric.gsm.toFixed(1)} g/m² · ${fabric.thicknessMm.toFixed(3)} mm`);
  $("weave").value = state.weave;
  $("size").value = state.size;
  $("width").value = state.widthCm;
  $("height").value = state.heightCm;
  $("pretreat").value = state.pretreat;
  $("damp-field").hidden = state.pretreat !== "damp";
  write($("damp-out"), `${state.damp}%`);
  renderSeg($("mount"), MOUNTS, model?.mount ?? "flat", (id) => {
    if (id !== "flat" && model.stages.length) anim.target = 0;
    setMount(id);
  });
  if (model) {
    $("fold").value = model.preset;
    for (const out of document.querySelectorAll("[data-fold-stack]")) write(out, stackText());
  }
  $("crease").setAttribute("aria-pressed", String(state.tool === "crease"));
  $("scissors").setAttribute("aria-pressed", String(state.tool === "scissors"));
  renderSeg($("fold-assist"), [], state.foldAssist ? "assisted" : "free", (id) => {
    state.foldAssist = id === "assisted";
    syncControls();
  });
  renderSeg($("pointer"), [{ id: "orbit" }, { id: "paint" }], state.pointer, setPointer);
  $("stage-wrap").dataset.pointer = state.pointer;
  renderSeg($("applicator"), APPLICATORS, state.applicator, pickApplicator);
  renderSeg($("speed"), SPEEDS, state.speed, (id) => {
    if (id !== "pause" && id !== "dry") state.lastSpeed = id;
    state.speed = id;
    syncControls();
    wake();
  });
  $("run").setAttribute("aria-pressed", String(state.speed !== "pause"));
  renderSeg($("air"), AIRFLOW, state.air, (id) => {
    state.air = id;
    sim.conditions = conditions();
    syncControls();
  });
  $("temp").value = state.tempC;
  $("rh").value = state.humidityPct;
  write($("temp-out"), `${state.tempC} °C`);
  write($("rh-out"), `${state.humidityPct}% RH`);
  $("hang").checked = model?.mount === "hang";
  $("heat").checked = state.heat;
  $("dry-preview").hidden = !state.preview;
  $("workspace").dataset.preview = String(state.preview);
  for (const button of document.querySelectorAll("[data-preview-toggle]")) button.setAttribute("aria-pressed", String(state.preview));
  renderSeg($("preview-side"), [], state.previewSide, (id) => {
    state.previewSide = id;
    previewVersion = -1;
    syncControls();
    wake();
  });
  $("preview-creases").checked = state.previewCreases;
  renderSeg($("ring"), Object.entries(RING_SHARPNESS).map(([id, r]) => ({ id, name: r.label })), state.ring, (id) => {
    state.ring = id;
    syncControls();
  });
  renderTool();
  renderProject();
}

function setPointer(id) {
  state.pointer = id;
  if (id === "orbit") setTool(null);
  syncControls();
  overlayDirty = true;
  wake();
}

function setTool(tool) {
  state.tool = tool && state.tool !== tool ? tool : null;
  if (state.tool) state.pointer = "paint";
  if (state.tool !== "crease") clearPendingFold();
  syncControls();
  overlayDirty = true;
  wake();
}

fillSelect($("weave"), FABRICS, state.weave);
fillSelect($("size"), [...SIZE_PRESETS, { id: "custom", name: "Custom size" }], state.size);
fillSelect($("pretreat"), PRETREATMENTS, state.pretreat);
fillSelect($("fold"), [...FOLD_PRESETS, { id: "custom", name: "Custom stack" }], "flat");
$("fold").querySelector('[value="custom"]').disabled = true;
const fillBrands = () => fillSelect($("brand"), DYE_BRANDS.map((b) => ({ id: b.id, name: b.short })), state.brand);
fillBrands();
fillSelect($("custom-chemistry"), Object.entries(CHEMISTRY).map(([id, c]) => ({ id, name: c.label })), "leveling");

$("weave").addEventListener("change", (event) => {
  state.weave = event.target.value;
  const weave = fabricOf(state.weave);
  state.momme = Math.min(weave.momme[1], Math.max(weave.momme[0], state.momme));
  updateFabric();
});
$("momme").addEventListener("input", (event) => {
  state.momme = Number(event.target.value);
  updateFabric();
});
$("size").addEventListener("change", (event) => {
  const preset = SIZE_PRESETS.find((p) => p.id === event.target.value);
  if (!preset) {
    state.size = "custom";
    $("width").focus();
    return;
  }
  replaceSilk(preset.widthCm, preset.heightCm, preset.id);
});
for (const id of ["width", "height"]) {
  $(id).addEventListener("change", (event) => {
    const value = Math.round(Math.min(SIZE_LIMITS.max, Math.max(SIZE_LIMITS.min, Number(event.target.value) || SIZE_LIMITS.min)));
    const next = { widthCm: state.widthCm, heightCm: state.heightCm, [id === "width" ? "widthCm" : "heightCm"]: value };
    replaceSilk(next.widthCm, next.heightCm, sizeOf(next));
  });
}
function soak() {
  const spec = pretreatmentOf(state.pretreat);
  const waterFraction = spec.water ?? state.damp / 100;
  if (!waterFraction && !spec.salt) return;
  checkpoint();
  sim.pretreat({ waterFraction, salt: spec.salt });
  shownVersion = -1;
  wake();
}
$("pretreat").addEventListener("change", (event) => {
  state.pretreat = event.target.value;
  syncControls();
  soak();
});
$("damp").addEventListener("input", (event) => {
  state.damp = Number(event.target.value);
  write($("damp-out"), `${state.damp}%`);
});
$("damp").addEventListener("change", soak);
$("fold").addEventListener("change", (event) => setFold(event.target.value));
for (const button of document.querySelectorAll("[data-add-fold]")) button.addEventListener("click", () => addFold(button.dataset.addFold));
for (const button of document.querySelectorAll("[data-unfold]")) button.addEventListener("click", () => unfoldTo(button.dataset.unfold === "one" ? Math.max(0, foldCount() - 1) : 0));
$("crease").addEventListener("click", () => setTool("crease"));
$("scissors").addEventListener("click", () => setTool("scissors"));
$("flip").addEventListener("click", flip);
$("fold-apply").addEventListener("click", commitFold);
$("fold-flip").addEventListener("click", flipPendingSide);
$("fold-cancel").addEventListener("click", () => {
  clearPendingFold();
  announce("Fold cancelled");
});
for (const button of document.querySelectorAll("[data-cut]")) {
  button.addEventListener("click", () => {
    clearPendingFold();
    checkpoint();
    ({ corners: trimCorners, bias: trimBias, restore: restoreMask })[button.dataset.cut](sim);
    syncVertexMask(mesh, sim);
    settle();
    poseDirty = true;
    shownVersion = -1;
    wake();
  });
}
$("brand").addEventListener("change", (event) => {
  state.brand = event.target.value;
  state.color = 0;
  renderRack();
  renderTool();
});
$("rack").addEventListener("click", (event) => {
  const button = event.target.closest(".sd-swatch");
  if (!button) return;
  state.color = Number(button.dataset.color);
  renderActiveDye();
  renderTool();
});
$("temp").addEventListener("input", (event) => {
  state.tempC = Number(event.target.value);
  sim.conditions = conditions();
  syncControls();
});
$("rh").addEventListener("input", (event) => {
  state.humidityPct = Number(event.target.value);
  sim.conditions = conditions();
  syncControls();
});
$("hang").addEventListener("change", (event) => {
  if (event.target.checked && model.stages.length) anim.target = 0;
  setMount(event.target.checked ? "hang" : "flat");
});
$("heat").addEventListener("change", (event) => {
  state.heat = event.target.checked;
  wake();
});
function toggleRun() {
  state.speed = state.speed === "pause" ? state.lastSpeed : "pause";
  syncControls();
  wake();
}

function togglePreview() {
  state.preview = !state.preview;
  previewVersion = -1;
  syncControls();
  wake();
}

$("run").addEventListener("click", toggleRun);
$("undo").addEventListener("click", undo);
$("sky-attach").addEventListener("click", () => sky.toggle());
for (const button of document.querySelectorAll("[data-preview-toggle]")) button.addEventListener("click", togglePreview);
$("preview-creases").addEventListener("change", (event) => {
  state.previewCreases = event.target.checked;
  renderStatus();
  wake();
});
function resetSilk() {
  clearPendingFold();
  checkpoint();
  sim.reset();
  Object.assign(model, { stages: [], preset: "flat", flipped: false });
  restage();
  syncVertexMask(mesh, sim);
  Object.assign(anim, { progress: 0, target: 0, flip: 0 });
  setMount("flat");
  poseDirty = true;
  shownVersion = -1;
  settle();
  if (framedFolds) frameFolds("keep");
  wake();
}
$("reset").addEventListener("click", () => {
  resetSilk();
  announce("Fresh silk. Undo brings the last one back.");
});
for (const button of document.querySelectorAll("[data-cam]")) {
  button.addEventListener("click", () => {
    renderer.fit(mesh.bounds, button.dataset.cam === "reset" ? "angle" : button.dataset.cam);
    overlayDirty = true;
    wake();
  });
}

const customBrand = $("custom-brand");
function fillCustomBrands() {
  fillSelect(customBrand, [...DYE_BRANDS.map((b) => ({ id: b.id, name: b.short })), { id: "new", name: "New dye line" }], state.brand);
}
customBrand.addEventListener("change", () => {
  $("custom-line-field").hidden = customBrand.value !== "new";
});
$("custom-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const data = new FormData(event.target);
  let brandId = data.get("brand");
  if (brandId === "new") {
    const name = String(data.get("line") || "").trim();
    if (!name) {
      toast("Name the new dye line", { tone: "warning" });
      return;
    }
    const chem = String(data.get("chemistry"));
    const kind = { reactive: "reactive", steam: "steam", pigment: "pigment" }[chem] ?? "acid";
    brandId = addBrand({ name, kind, viscosity: kind === "pigment" ? 1.6 : 1 }).id;
  }
  const color = addColor(brandId, { code: String(data.get("code") || "").trim(), name: String(data.get("name")).trim(), hex: String(data.get("hex")), chemistry: String(data.get("chemistry")) });
  state.brand = brandId;
  state.color = brandOf(brandId).colors.indexOf(color);
  fillBrands();
  renderRack();
  renderTool();
  markDirty();
  event.target.closest("dialog").close();
  event.target.reset();
  toast(`Added ${dyeLabel(color)}`, { tone: "success" });
});
document.querySelector('[data-sd-open="custom-dye"]').addEventListener("click", fillCustomBrands);

function measurementFromForm() {
  const data = new FormData($("calibrate-form"));
  return {
    profile: String(data.get("profile") || "My studio").trim(),
    diameterMm: Number(data.get("diameter")),
    minutes: Number(data.get("minutes")),
    tempC: Number(data.get("temp")),
    humidityPct: Number(data.get("rh")),
    ring: state.ring,
  };
}

function renderProfiles() {
  const profiles = loadProfiles();
  $("profiles").replaceChildren(...profiles.map((p) => {
    const row = element("div");
    const load = element("button", { type: "button", className: "sd-btn sd-btn-sm" }, "Load");
    load.addEventListener("click", () => {
      stopVirtualDrop();
      state.calibration = { ...p.calibration };
      sim.calibration = { ...state.calibration };
      write($("calibrate-result"), `Loaded ${p.name}.`);
    });
    row.append(element("span", {}, p.name), load);
    return row;
  }));
}

function describeCalibration(result) {
  const c = result.calibration;
  return `Baseline model: ${result.baseline.diameterMm.toFixed(0)} mm, dry in ${result.baseline.dryMinutes.toFixed(0)} minutes. Calibrated: ${result.predicted.diameterMm.toFixed(0)} mm, ${result.predicted.dryMinutes.toFixed(0)} minutes. Permeability ×${c.permeabilityScale.toFixed(2)}, evaporation ×${c.evaporationScale.toFixed(2)}, strike ×${c.strikeScale.toFixed(2)}, ring ×${c.coffeeRingScale.toFixed(2)}.`;
}

$("calibrate-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const button = $("apply-calibration");
  if (button.getAttribute("aria-busy") === "true") return;
  button.setAttribute("aria-busy", "true");
  write($("calibrate-result"), "Running the swatch model…");
  setTimeout(() => {
    const m = measurementFromForm();
    const result = solveCalibration({ weaveId: state.weave, momme: state.momme, measurement: { diameterMm: m.diameterMm, dryMinutes: m.minutes, ring: m.ring, tempC: m.tempC, humidityPct: m.humidityPct } });
    stopVirtualDrop();
    state.calibration = result.calibration;
    sim.calibration = { ...result.calibration };
    write($("calibrate-result"), describeCalibration(result));
    button.removeAttribute("aria-busy");
  }, 40);
});
$("save-profile").addEventListener("click", () => {
  const m = measurementFromForm();
  saveProfile({ name: m.profile || "My studio", calibration: state.calibration, measurement: m });
  renderProfiles();
  write($("calibrate-result"), `Saved ${m.profile}.`);
});
function stopVirtualDrop() {
  if (!virtualDrop) return;
  clearTimeout(virtualDrop.timer);
  virtualDrop = null;
  $("virtual-drop").removeAttribute("aria-busy");
}

$("virtual-drop").addEventListener("click", () => {
  if (virtualDrop) return;
  const m = measurementFromForm();
  const swatch = dropOnSwatch({ fabric: { ...fabric }, calibration: state.calibration, conditions: { tempC: m.tempC, humidityPct: m.humidityPct, airflow: 1 } });
  const job = (virtualDrop = { timer: 0 });
  $("virtual-drop").setAttribute("aria-busy", "true");
  write($("calibrate-result"), "Drying a virtual 1 mL drop on a flat, dry swatch of this silk…");
  const run = () => {
    if (virtualDrop !== job) return;
    swatch.advance(1800, 12);
    if (swatch.wet) {
      job.timer = setTimeout(run, 0);
      return;
    }
    stopVirtualDrop();
    const text = `Virtual drop dried to ${spotDiameterMm(swatch).toFixed(0)} mm in ${((swatch.lastDryTime ?? 0) / 60).toFixed(0)} minutes. You measured ${m.diameterMm} mm in ${m.minutes} minutes.`;
    write($("calibrate-result"), text);
    toast(text, { timeout: 6000 });
  };
  run();
});
for (const opener of document.querySelectorAll('[data-sd-open="calibrate"]')) opener.addEventListener("click", renderProfiles);

function fillRecipe() {
  const s = sim.stats();
  const pre = pretreatmentOf(state.pretreat);
  write($("recipe-silk"), `${model.widthCm} × ${model.heightCm} cm ${fabricOf(state.weave).name}, ${state.momme} mm: ${s.silkGrams.toFixed(1)} g dry. Pre-treatment: ${pre.name.toLowerCase()}. Total dye ${s.owgPct.toFixed(2)}% OWG.`);
  const rows = [...sim.ledger.values()];
  if (!rows.length) {
    const empty = element("tr");
    empty.append(element("td", { colSpan: 4 }, "No dye applied yet."));
    $("recipe-rows").replaceChildren(empty);
  } else {
    $("recipe-rows").replaceChildren(...rows.map((row) => {
      const tr = element("tr");
      const name = element("td");
      name.append(element("i", { className: "sd-swatch-chip", style: `--who: ${row.hex}` }), document.createTextNode(`${row.brand} ${row.code ? row.code + " " : ""}${row.name}`));
      tr.append(name, element("td", { className: "sd-studio-num" }, row.ml.toFixed(2)), element("td", { className: "sd-studio-num" }, row.grams.toFixed(3)), element("td", { className: "sd-studio-num" }, s.silkGrams ? ((100 * row.grams) / s.silkGrams).toFixed(2) : "0"));
      return tr;
    }));
  }
  const used = new Set(rows.map((r) => r.brand));
  write($("recipe-fix"), DYE_BRANDS.filter((b) => used.has(b.short) && b.fixation).map((b) => `${b.short}: ${b.fixation}.`).join(" ") || "Fix the dye the way its maker asks before the first rinse.");
}
$("recipe-open").addEventListener("click", fillRecipe);

$("download").addEventListener("click", () => {
  const scale = Math.max(1, Math.floor(900 / Math.max(sim.nx * 2, sim.ny)));
  const gap = 24;
  const canvas = document.createElement("canvas");
  canvas.width = sim.nx * scale * 2 + gap * 3;
  canvas.height = sim.ny * scale + gap * 2 + 28;
  const ctx = canvas.getContext("2d");
  const p = renderer.palette;
  ctx.fillStyle = rgb(p.tone1);
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const side = document.createElement("canvas");
  side.width = sim.nx;
  side.height = sim.ny;
  [textures.front, textures.back].forEach((data, k) => {
    side.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(data), sim.nx, sim.ny), 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(side, gap + k * (sim.nx * scale + gap), gap + 28, sim.nx * scale, sim.ny * scale);
    ctx.fillStyle = rgb(p.fg);
    ctx.font = `500 16px ${getComputedStyle(document.body).fontFamily}`;
    ctx.fillText(k ? "Back" : "Front", gap + k * (sim.nx * scale + gap), gap + 16);
  });
  canvas.toBlob((blob) => blob && saveBlob(blob, "seam.png"), "image/png");
});

const THUMB = { width: 72, height: 80 };

function thumbnail() {
  sim.renderDryPreview(dryTextures.front, dryTextures.back);
  const side = document.createElement("canvas");
  side.width = sim.nx;
  side.height = sim.ny;
  side.getContext("2d").putImageData(new ImageData(dryTextures.front, sim.nx, sim.ny), 0, 0);
  const canvas = document.createElement("canvas");
  canvas.width = THUMB.width;
  canvas.height = THUMB.height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = rgb(renderer.table);
  ctx.fillRect(0, 0, THUMB.width, THUMB.height);
  const scale = Math.min((THUMB.width - 8) / model.widthCm, (THUMB.height - 8) / model.heightCm);
  const w = model.widthCm * scale, h = model.heightCm * scale;
  ctx.drawImage(side, (THUMB.width - w) / 2, (THUMB.height - h) / 2, w, h);
  previewVersion = -1;
  return canvas.toDataURL("image/png");
}

function customDyes() {
  return DYE_BRANDS.map(({ id, name, short, kind, viscosity, fixation, colors }) => ({ id, name, short, kind, viscosity, fixation, colors }));
}

const sameDye = (a, b) => a.code === b.code && a.name === b.name && a.hex === b.hex;

function mergeDyes(saved = []) {
  const ids = new Map();
  for (const brand of Array.isArray(saved) ? saved : []) {
    if (typeof brand?.name !== "string" || !Array.isArray(brand.colors)) continue;
    const target = DYE_BRANDS.find((b) => b.id === brand.id) ?? DYE_BRANDS.find((b) => b.name === brand.name) ?? addBrand(brand);
    for (const color of brand.colors) {
      if (typeof color?.name === "string" && /^#[0-9a-f]{6}$/i.test(color.hex ?? "") && !target.colors.some((c) => sameDye(c, color))) addColor(target.id, color);
    }
    ids.set(brand.id, { target, colors: brand.colors });
  }
  return ids;
}

async function captureProject(name) {
  const { fields, ...rest } = sim.exportState();
  const cam = renderer.camera;
  return {
    meta: { name, widthCm: model.widthCm, heightCm: model.heightCm, weave: fabricOf(state.weave).name, momme: state.momme, folds: model.stages.length, layers: layerCount(), appliedMl: sim.appliedMl, thumbnail: thumbnail() },
    state: {
      format: PROJECT_FORMAT,
      version: PROJECT_VERSION,
      studio: structuredClone(Object.fromEntries(SAVED_SETTINGS.map((key) => [key, state[key]]))),
      camera: { yaw: cam.yaw, pitch: cam.pitch, distance: cam.distance, target: [...cam.target] },
      cloth: { widthCm: model.widthCm, heightCm: model.heightCm, mount: model.mount, flipped: model.flipped, preset: model.preset, stages: structuredClone(model.stages) },
      dyes: customDyes(),
      sim: { ...rest, fields: await packFields(fields) },
    },
  };
}

const MAX_IMPORTED_STAGES = 256;
const finiteList = (list, length) => Array.isArray(list) && list.length === length && list.every(Number.isFinite);

function readCloth(cloth) {
  const size = (value) => Number.isFinite(value) && value >= SIZE_LIMITS.min && value <= SIZE_LIMITS.max;
  if (!cloth || !size(cloth.widthCm) || !size(cloth.heightCm)) throw new Error("The project's silk size is missing or out of range.");
  if (!Array.isArray(cloth.stages)) throw new Error("The project's folds are missing.");
  if (cloth.stages.length > MAX_IMPORTED_STAGES) throw new Error(`The project has more than ${MAX_IMPORTED_STAGES} folds.`);
  const stages = cloth.stages.map((stage) => {
    if (stage?.type === "scrunch" && Number.isFinite(stage.seed)) return { type: "scrunch", seed: stage.seed };
    if (stage?.type !== "crease" || !finiteList(stage.p, 2) || !finiteList(stage.n, 2)) throw new Error("The project has a fold this studio cannot read.");
    return { type: "crease", p: [...stage.p], n: [...stage.n], kind: typeof stage.kind === "string" ? stage.kind : undefined, under: stage.under === true };
  });
  const mount = MOUNTS.some((m) => m.id === cloth.mount) ? cloth.mount : "flat";
  const preset = typeof cloth.preset === "string" ? cloth.preset : "custom";
  return { widthCm: cloth.widthCm, heightCm: cloth.heightCm, mount, flipped: cloth.flipped === true, preset, stages };
}

function applySettings(saved, dyes) {
  if (!saved || typeof saved !== "object") return;
  if (FABRICS.some((f) => f.id === saved.weave)) state.weave = saved.weave;
  const weave = fabricOf(state.weave);
  if (Number.isFinite(saved.momme)) state.momme = Math.min(weave.momme[1], Math.max(weave.momme[0], Math.round(saved.momme)));
  if (PRETREATMENTS.some((p) => p.id === saved.pretreat)) state.pretreat = saved.pretreat;
  if (Number.isFinite(saved.damp)) state.damp = saved.damp;
  const dye = dyes.get(saved.brand);
  const savedColor = dye?.colors[saved.color];
  if (dye) {
    state.brand = dye.target.id;
    state.color = Math.max(0, savedColor ? dye.target.colors.findIndex((c) => sameDye(c, savedColor)) : 0);
  } else if (DYE_BRANDS.some((b) => b.id === saved.brand)) {
    state.brand = saved.brand;
    const last = Math.max(0, DYE_BRANDS.find((b) => b.id === saved.brand).colors.length - 1);
    state.color = Number.isInteger(saved.color) ? Math.min(last, Math.max(0, saved.color)) : 0;
  }
  if (APPLICATORS.some((a) => a.id === saved.applicator)) state.applicator = saved.applicator;
  for (const app of APPLICATORS) {
    for (const param of app.params) {
      const value = saved.params?.[app.id]?.[param.id];
      if (Number.isFinite(value)) state.params[app.id][param.id] = Math.min(param.max, Math.max(param.min, value));
    }
  }
  if (Number.isFinite(saved.depth)) state.depth = Math.min(DEPTH.max, Math.max(DEPTH.min, saved.depth));
  if (Number.isFinite(saved.tempC)) state.tempC = saved.tempC;
  if (Number.isFinite(saved.humidityPct)) state.humidityPct = saved.humidityPct;
  if (AIRFLOW.some((a) => a.id === saved.air)) state.air = saved.air;
  for (const key of ["heat", "brushRefill", "foldAssist"]) if (typeof saved[key] === "boolean") state[key] = saved[key];
  if (saved.calibration && Object.keys(BASELINE_CALIBRATION).every((key) => Number.isFinite(saved.calibration[key]))) state.calibration = { ...saved.calibration };
}

async function restoreProject(saved, identity) {
  const cloth = readCloth(saved.state?.cloth);
  const { nx, ny } = gridSize(cloth.widthCm, cloth.heightCm);
  const fields = await unpackFields(saved.state.sim?.fields, SAVED_FIELD_COUNT * nx * ny * Float32Array.BYTES_PER_ELEMENT);
  stopVirtualDrop();
  cancelStroke();
  const before = { ...project };
  const settings = structuredClone(Object.fromEntries(SAVED_SETTINGS.map((key) => [key, state[key]])));
  keepSilk();
  try {
    applySettings(saved.state.studio, mergeDyes(saved.state.dyes));
    Object.assign(fabric, computeFabricPhysics(state.weave, state.momme));
    Object.assign(state, { widthCm: cloth.widthCm, heightCm: cloth.heightCm, size: sizeOf(cloth), tool: null });
    buildSilk();
    sim.importState({ ...saved.state.sim, fields });
    Object.assign(model, { mount: cloth.mount, flipped: cloth.flipped, preset: cloth.preset, stages: cloth.stages });
    showModel();
    const cam = saved.state.camera;
    if (cam && [cam.yaw, cam.pitch, cam.distance].every(Number.isFinite) && finiteList(cam.target, 3)) {
      Object.assign(renderer.camera, { yaw: cam.yaw, pitch: clampPitch(cam.pitch), distance: Math.min(1200, Math.max(25, cam.distance)), target: [...cam.target] });
      renderer.updateCamera();
    } else frameFolds("keep");
    framedFolds = model.stages.length;
  } catch (error) {
    Object.assign(state, settings);
    Object.assign(fabric, computeFabricPhysics(state.weave, state.momme));
    undo();
    Object.assign(project, before);
    renderProject();
    throw error;
  }
  fillBrands();
  renderRack();
  renderParams();
  Object.assign(project, identity, { dirty: false });
  syncControls();
  wake();
}

const projectsStatus = (text) => write($("projects-status"), text);

async function busy(button, work, report = projectsStatus) {
  if (button.getAttribute("aria-busy") === "true") return;
  button.setAttribute("aria-busy", "true");
  try {
    await work();
  } catch (error) {
    report(error.message);
    toast(error.message, { tone: "danger" });
  } finally {
    button.removeAttribute("aria-busy");
  }
}

async function saveAs(id, name) {
  const saved = await putProject(id, await captureProject(name));
  Object.assign(project, { id, name: saved.meta.name, dirty: false });
  $("project-name-input").value = project.name;
  renderProject();
  projectsStatus(`Saved ${project.name}.`);
  toast(`Saved ${project.name}`, { tone: "success" });
}

const projectName = () => $("project-name-input").value.trim().slice(0, 80) || UNTITLED;

function quickSave() {
  if (document.querySelector("dialog[open]")) return;
  if (!project.id) {
    const focusName = () => {
      $("project-name-input").focus();
      $("project-name-input").select();
    };
    if (location.hash === "#projects") focusName();
    else {
      addEventListener("hashchange", focusName, { once: true });
      location.hash = "#projects";
    }
    return;
  }
  busy($("save-project"), () => saveAs(project.id, project.name));
}

const describeProject = (meta) => [`${meta.widthCm} × ${meta.heightCm} cm`, `${meta.weave} ${meta.momme} mm`, meta.folds ? `${plural(meta.folds, "fold")}, ${meta.layers} layers` : "flat", `${Number(meta.appliedMl).toFixed(1)} mL`, relativeTime(meta.updatedAt)].join(" · ");

function projectRow(meta) {
  const row = element("div", { className: "sd-file", role: "listitem", style: "max-width:none" });
  row.append(element("img", { className: "sd-file-type", src: meta.thumbnail || "", alt: "", width: 36, height: 40 }));
  const body = element("div", { className: "sd-file-body" });
  const title = element("span", { className: "sd-file-name" }, meta.name);
  body.append(title, element("span", { className: "sd-file-meta" }, describeProject(meta)));
  if (meta.id === project.id) body.append(element("span", { className: "sd-badge", "data-tone": "success" }, "Open now"));
  const actions = element("div", { className: "sd-cluster", style: "flex-basis:100%" });
  const button = (text, label, onClick) => {
    const control = element("button", { type: "button", className: "sd-btn sd-btn-sm", "aria-label": `${label} ${meta.name}` }, text);
    control.addEventListener("click", () => onClick(control));
    actions.append(control);
    return control;
  };
  button("Load", "Load", (control) => busy(control, async () => {
    await restoreProject(await fetchProject(meta.id), { id: meta.id, name: meta.name });
    projectsStatus(`Loaded ${meta.name}. Undo brings the previous silk back.`);
    $("project-name-input").value = meta.name;
    location.hash = "#studio";
    toast(`Loaded ${meta.name}`, { tone: "success" });
  }));
  button("Rename", "Rename", (control) => {
    if (control.dataset.editing) return busy(control, async () => {
      const name = body.querySelector("input").value.trim().slice(0, 80);
      if (!name) throw new Error("Name the project.");
      const saved = await fetchProject(meta.id);
      await putProject(meta.id, { meta: { ...saved.meta, name }, state: saved.state });
      if (meta.id === project.id) {
        project.name = name;
        $("project-name-input").value = name;
        renderProject();
      }
      projectsStatus(`Renamed to ${name}.`);
      await refreshProjects();
    });
    const input = element("input", { className: "sd-input", value: meta.name, maxLength: 80, "aria-label": `New name for ${meta.name}` });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        control.click();
      }
    });
    title.replaceWith(input);
    control.dataset.editing = "true";
    control.textContent = "Save name";
    input.focus();
    input.select();
  });
  button("Duplicate", "Duplicate", (control) => busy(control, async () => {
    const saved = await fetchProject(meta.id);
    await putProject(newProjectId(), { meta: { ...saved.meta, name: `${saved.meta.name} copy`.slice(0, 80) }, state: saved.state });
    projectsStatus(`Duplicated ${meta.name}.`);
    await refreshProjects();
  }));
  button("Delete", "Delete", (control) => {
    if (!control.dataset.confirm) {
      control.dataset.confirm = "true";
      control.dataset.tone = "danger";
      control.textContent = "Delete for good";
      setTimeout(() => {
        delete control.dataset.confirm;
        delete control.dataset.tone;
        control.textContent = "Delete";
      }, DELETE_CONFIRM_MS);
      return;
    }
    busy(control, async () => {
      await deleteProject(meta.id);
      if (meta.id === project.id) {
        Object.assign(project, { id: null, dirty: true });
        renderProject();
      }
      projectsStatus(`Deleted ${meta.name}.`);
      await refreshProjects();
    });
  });
  row.append(body, actions);
  return row;
}

async function refreshProjects() {
  const list = $("project-list");
  list.setAttribute("aria-busy", "true");
  try {
    const projects = await listProjects();
    list.replaceChildren(...(projects.length ? projects.map(projectRow) : [element("p", { className: "sd-empty", role: "listitem" }, "No saved projects yet. Name this silk and save it.")]));
  } catch (error) {
    list.replaceChildren(element("p", { className: "sd-empty", role: "listitem" }, `Saved projects could not be listed. ${error.message}`));
  } finally {
    list.removeAttribute("aria-busy");
  }
}

function openProjects() {
  $("project-name-input").value = project.name;
  projectsStatus(project.id ? `Open: ${project.name}${project.dirty ? ", with unsaved changes" : ""}.` : "This silk is not saved yet.");
  refreshProjects();
}
$("save-project").addEventListener("click", quickSave);
$("project-save").addEventListener("click", (event) => busy(event.currentTarget, async () => {
  await saveAs(project.id ?? newProjectId(), projectName());
  await refreshProjects();
}));
$("project-copy").addEventListener("click", (event) => busy(event.currentTarget, async () => {
  const name = projectName();
  await saveAs(newProjectId(), name === project.name && project.id ? `${name} copy`.slice(0, 80) : name);
  await refreshProjects();
}));
$("project-new").addEventListener("click", () => {
  stopVirtualDrop();
  cancelStroke();
  if (!silkIsBlank() || undoStack.length) keepSilk();
  buildSilk();
  Object.assign(project, { id: null, name: UNTITLED, dirty: false });
  $("project-name-input").value = UNTITLED;
  projectsStatus("New blank silk. Undo brings the previous one back.");
  syncControls();
  wake();
  refreshProjects();
});
$("project-export").addEventListener("click", (event) => busy(event.currentTarget, async () => {
  const saved = await captureProject(projectName());
  downloadProject({ ...saved, meta: { ...saved.meta, updatedAt: new Date().toISOString() } });
  projectsStatus(`Exported ${saved.meta.name}.`);
}));
$("project-import").addEventListener("click", () => $("project-file").click());
$("project-file").addEventListener("change", (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file) return;
  busy($("project-import"), async () => {
    const saved = readProjectFile(await file.text());
    const name = String(saved.meta?.name || file.name.replace(/\.(?:seam|silkdye)\.json$|\.json$/i, "") || UNTITLED).slice(0, 80);
    await restoreProject(saved, { id: null, name });
    $("project-name-input").value = name;
    projectsStatus(`Imported ${name}. Save it to keep it in this studio.`);
    project.dirty = true;
    renderProject();
  });
});

const skyStatus = (text) => write($("sky-status"), text);

async function refreshSky() {
  try {
    const config = await skyHostApi.config();
    $("sky-path").value = config.configuredPath || config.resolvedPath || "";
    $("sky-launch").disabled = !config.exists;
    skyStatus(config.exists ? `Found Sky at ${config.resolvedPath}` : "Sky was not found. Enter the full path to sky.exe and save it.");
  } catch (error) {
    skyStatus(error.message);
  }
}

function startSky() {
  return busy($("sky-launch"), async () => {
    const started = await skyHostApi.launch();
    if (started.dryRun) {
      skyStatus(`Found Sky at ${started.path}. Launching is turned off for this run, so Sky was not started.`);
      toast("Sky was found. Launching is turned off for this run.");
      return;
    }
    skyStatus(`Started ${started.path}`);
    toast("Sky is starting. Turn on Web canvas bridge in Sky, then attach.", { timeout: 8000, action: { label: "Attach Sky", onClick: () => !sky.attached() && sky.toggle() } });
  }, skyStatus);
}

const VIEW_OPENED = { projects: openProjects, settings: refreshSky };
document.addEventListener("seam:view", (event) => VIEW_OPENED[event.detail]?.());
VIEW_OPENED[document.documentElement.dataset.view]?.();
$("sky-path-save").addEventListener("click", (event) => busy(event.currentTarget, async () => {
  const config = await skyHostApi.setPath($("sky-path").value);
  $("sky-launch").disabled = !config.exists;
  skyStatus(config.configuredPath ? `Saved. Sky will start from ${config.configuredPath}` : `Using the detected Sky${config.resolvedPath ? ` at ${config.resolvedPath}` : ""}.`);
}, skyStatus));
$("sky-launch").addEventListener("click", startSky);

if (renderer.mode !== "webgl") {
  const notice = $("notice");
  notice.hidden = false;
  notice.textContent = renderer.mode === "canvas"
    ? "This browser cannot draw the studio in 3D here, so it shows the silk flat from above. Folds still bleed dye between layers."
    : "This browser cannot draw the studio table.";
}
stage.addEventListener("webglcontextrestored", () => {
  shownVersion = -1;
  poseDirty = true;
  wake();
});

renderRack();
renderParams();
buildSilk();
project.dirty = false;
renderProject();
wake();
createGpuAccelerator().then((accelerator) => {
  gpu = accelerator;
  renderStatus();
}, () => {});
