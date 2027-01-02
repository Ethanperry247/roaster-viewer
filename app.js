// Roaster digital twin viewer. Loads build/roaster.glb + build/roaster.meta.json (roaster-twin build) and, when
// present, build/cfd.json (3D airflow, physics/cfd.py). The live roast panel talks to roaster-twin serve (/api).
//
// Performance: the static parts are drawn as one THREE.BatchedMesh (one draw call; per-part colour, visibility
// and matrix), only the parts that move or glow (drum, burner tubes) stay separate meshes. Rendering is on
// demand: nothing is drawn unless the camera, the UI, live data or an animation changed something.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";

const $ = id => document.getElementById(id);
const store = {                                   // per-viewer conveniences only; never required
  get(k, d) { try { const v = localStorage.getItem("twin." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("twin." + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

// ---------------------------------------------------------------- vocabulary
const SYSTEMS = {
  cart: ["Cart & frame", 0x8c8f94], drum: ["Drum & drive", 0xb07a3e], heat: ["Oven & burner", 0xd0532f],
  gas: ["Gas train", 0xd9a400], air: ["Exhaust & air", 0x5b8fc9], cooling: ["Cooling tray", 0x4aa3a3],
  controls: ["Controls & wiring", 0x7a5fb5],
};
const FIDELITY_COLORS = { L0: 0xc0392b, L1: 0xd4a017, L2: 0x3d8b5a, L3: 0x2f6fb5 };
const FIDELITY_TEXT = {
  L0: ["Placeholder", "a rough box standing in for a part we haven't chosen yet"],
  L1: ["From datasheets", "shaped from catalogue dimensions, not yet checked against the real part"],
  L2: ["Checked", "checked against a drawing, datasheet or measurement"],
  L3: ["Build-ready", "ready to fabricate, or the maker's exact model"],
};
const SOURCE_COLORS = { buy: 0x3b6fb6, laser: 0xd08a2c, make: 0x6c8f3d, "fab-shop": 0xb5452f };
const SOURCE_TEXT = { buy: "Bought ready-made", laser: "Laser-cut plate (we send a file, it comes back cut)",
  make: "Made by us (cut, drill, bolt)", "fab-shop": "Made by a fabrication shop" };
const MODE_HINT = {
  material: "Each part in its own material colour.",
  thermal: "How hot each surface gets while roasting at full design heat. Dark is cool, bright yellow is hottest.",
  stress: "Frame tubes only: how many times stronger each tube is than the worst bump or turn needs. Green is plenty, red is too little.",
  fidelity: "How sure we are of each part's shape: from rough placeholder (red) to build-ready (blue).",
  source: "Where each part comes from.",
};
const STATE_TEXT = {
  OFF: ["Off", "Press Start: the fan purges the oven, then the burner lights and the machine preheats."],
  PURGE: ["Purging", "The fan clears the oven of any gas before lighting (a safety step)."],
  IGNITE: ["Lighting", "Spark on; waiting for the flame sensor to see a flame."],
  PREHEAT: ["Preheating", "Heating the drum and air to the charge temperature. Wait for Ready."],
  READY: ["Ready", "Pick a batch size and press Charge to load the beans."],
  ROAST: ["Roasting", "Watch the bean temperature (red). Press Drop to dump the beans into the cooling tray."],
  COOL: ["Cooling down", "Burner off; the fan runs until the machine is cool, then it switches off."],
  FAULT: ["Stopped by a safety interlock", ""],
};
const nice = n => {
  const w = n.replace(/^asm_bolts_|^cart_bolts_/, "bolts: ").split("_")
    .map(s => /^\d+$/.test(s) ? String(Number(s) + 1) : ({ vfd: "VFD", tc: "TC", pb8: "PB-8", ss: "SS" })[s] ?? s);
  const t = w.join(" ");
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const fmt = (v, d = 0) => v == null || Number.isNaN(v) ? "—" : Number(v).toFixed(d);

// ---------------------------------------------------------------- renderer / scene
const vp = $("viewport"), status = $("status");
const PERF = new URLSearchParams(location.search).has("perf");
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
const PIXEL_RATIO = Math.min(devicePixelRatio, 1.5);
renderer.setPixelRatio(PIXEL_RATIO);
renderer.localClippingEnabled = true;
vp.prepend(renderer.domElement);
const labels = new CSS2DRenderer();
Object.assign(labels.domElement.style, { position: "absolute", top: "0", left: "0", pointerEvents: "none" });
vp.appendChild(labels.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 100);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.screenSpacePanning = true;

let dirty = true;
const requestRender = () => { dirty = true; };
controls.addEventListener("change", requestRender);
controls.addEventListener("start", () => { renderer.setPixelRatio(1); cancelTween(); });
controls.addEventListener("end", () => { renderer.setPixelRatio(PIXEL_RATIO); requestRender(); });
for (const ev of ["input", "change", "click", "keydown"]) document.addEventListener(ev, requestRender);
const cssVar = k => getComputedStyle(document.documentElement).getPropertyValue(k).trim();
function setBackground() { scene.background = new THREE.Color(cssVar("--bg") || "#f4f2ee"); requestRender(); }
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", setBackground);
new MutationObserver(setBackground).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8170, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.8);
sun.position.set(-2, 4, 3);
scene.add(sun);
const grid = new THREE.GridHelper(4, 16, 0x999999, 0xcccccc);
grid.material.opacity = 0.35; grid.material.transparent = true;
grid.position.set(0.6, 0, -0.3);
scene.add(grid);

// Overlays are in the CAD frame (mm, Z up); this group applies the glTF Z-up -> Y-up turn and mm -> m.
const world = new THREE.Group();
world.rotation.x = -Math.PI / 2;
world.scale.setScalar(0.001);
scene.add(world);
const cad = (x, y, z) => new THREE.Vector3(x / 1000, z / 1000, -y / 1000);      // CAD mm -> three m

function resize() {
  const w = vp.clientWidth, h = vp.clientHeight;
  renderer.setSize(w, h); labels.setSize(w, h);
  camera.aspect = w / Math.max(h, 1); camera.updateProjectionMatrix();
  requestRender();
}
new ResizeObserver(resize).observe(vp);

// ---------------------------------------------------------------- load
// 0091: the 5 lb low is the main design (build/); 0131: the only one (the alternatives are archived).
const BASE = "build/";
let meta, gltf, cfd = null;
try {
  [gltf, meta] = await Promise.all([
    new GLTFLoader().loadAsync(BASE + "roaster.glb", e => {
      if (e.total) status.textContent = `Loading the 3D model… ${Math.round(100 * e.loaded / e.total)}% of ${(e.total / 1e6).toFixed(0)} MB`;
    }),
    fetch(BASE + "roaster.meta.json").then(r => r.json()),
  ]);
} catch (e) {
  status.textContent = `Could not load the model (${BASE}roaster.glb). Run \`roaster-twin build\` first.`;
  throw e;
}
// 0131: the stored CFD was the archived original 5 lb's; the overlay below stays idle (cfd null) until FID-27 runs it
// on the main design and the export writes build/cfd.json again
scene.add(gltf.scene);
gltf.scene.updateMatrixWorld(true);

// ---------------------------------------------------------------- parts: batched static + separate moving parts
const LIVE_NODES = {
  dr: n => n.startsWith("drum_") && !["drum_deck_plate", "drum_deck_legs", "drum_deck_standoffs", "drum_motor", "drum_gearbox"].includes(n),
  hs: n => ["housing_shell", "rear_bulkhead", "housing_front_flange"].includes(n),
  ov: n => n.startsWith("oven_liner") || n === "oven_baffle", fb: n => n.startsWith("firebrick_0") || n === "firebrick_rails",
  du: n => n === "hot_air_duct",
};
// three batches: static parts; the drum (turns with the drum pivot in the live roast); the burner tubes (their
// own material, so they can glow). Each mesh is one instance; a part's instances share its colour and visibility.
// 0124: a part marked perforated (meta.perforated) gets a batch of its own, "<group>|perf|<name>", whose shader cuts its
// holes at true size (perfMaterial); a drum one still turns with the drum (every "drum..." batch goes on the pivot).
const groupOf = n => (LIVE_NODES.dr(n) || n === "drum_shaft" ? "drum" : n === "burner_tubes" ? "burner" : "static")
  + (meta.parts[n]?.perforated ? "|perf|" + n : "");
const parts = new Map();          // name -> { name, meta, group, inst: [instanceId], base: [Color], matrices: [Matrix4] }
const buckets = { static: [], drum: [], burner: [] };
gltf.scene.traverse(o => {
  if (!meta.parts[o.name] || parts.has(o.name)) return;
  const p = { name: o.name, meta: meta.parts[o.name], group: groupOf(o.name), inst: [], base: [], matrices: [] };
  o.traverse(m => { if (m.isMesh) (buckets[p.group] ??= []).push({ mesh: m, part: p }); });
  parts.set(o.name, p);
});
// 0124: holes cut in the fragment shader, in the batch's own frame (they turn with the drum): round holes on a 60 deg
// stagger, only on faces square to the plate's axis and inside its annulus. Too small on screen to resolve, the plate
// is drawn as a screen-door at its open fraction instead (no moire), so it always reads as see-through.
function perfMaterial(pf) {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.25, roughness: 0.55 });
  const c = cad(...pf.centre_mm), ax = { x: 0, y: 2, z: 1 }[pf.axis];        // CAD axis -> three component
  mat.onBeforeCompile = sh => {
    Object.assign(sh.uniforms, {
      perfC: { value: c }, perfAx: { value: ax }, perfR: { value: pf.hole_d_mm / 2000 }, perfP: { value: pf.pitch_mm / 1000 },
      perfOpen: { value: pf.open_frac }, perfR1: { value: pf.r_mm / 1000 }, perfR0: { value: (pf.r_in_mm ?? 0) / 1000 },
    });
    sh.vertexShader = "varying vec3 vPerfPos;\nvarying vec3 vPerfN;\n" + sh.vertexShader.replace("#include <batching_vertex>",
      `#include <batching_vertex>
      #ifdef USE_BATCHING
        vPerfPos = (batchingMatrix * vec4(position, 1.0)).xyz; vPerfN = mat3(batchingMatrix) * normal;
      #else
        vPerfPos = position; vPerfN = normal;
      #endif`);
    sh.fragmentShader = `uniform vec3 perfC; uniform int perfAx; uniform float perfR, perfP, perfOpen, perfR1, perfR0;
      varying vec3 vPerfPos; varying vec3 vPerfN;
      ` + sh.fragmentShader.replace("void main() {", `void main() {
      {
        vec3 d = vPerfPos - perfC, n = normalize(vPerfN);
        float an = perfAx == 0 ? n.x : perfAx == 1 ? n.y : n.z;
        vec2 q = perfAx == 0 ? d.yz : perfAx == 1 ? d.xz : d.xy;
        float rr = length(q);
        if (abs(an) > 0.7 && rr < perfR1 && rr > perfR0) {
          float h = perfP * 0.8660254, fw = length(fwidth(q));
          if (fw < perfR * 0.6) {
            float j0 = floor(q.y / h + 0.5), best = 1e9;
            for (int k = -1; k <= 1; k++) {
              float j = j0 + float(k), off = mod(j, 2.0) * 0.5 * perfP;
              vec2 cc = vec2(floor((q.x - off) / perfP + 0.5) * perfP + off, j * h);
              best = min(best, distance(q, cc));
            }
            if (best < perfR) discard;
          } else if (fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453) < perfOpen) discard;
        }
      }`);
  };
  mat.customProgramCacheKey = () => "perf";
  return mat;
}
function clean(g) {                // one layout for every batch: indexed, position + normal
  const out = new THREE.BufferGeometry();
  out.setAttribute("position", g.getAttribute("position"));
  if (!g.getAttribute("normal")) g.computeVertexNormals();
  out.setAttribute("normal", g.getAttribute("normal"));
  out.setIndex(g.index ?? [...Array(g.getAttribute("position").count).keys()]);
  return out;
}
const batches = {}, byInstance = {};
for (const [key, list] of Object.entries(buckets)) {
  if (!list.length) continue;
  const geos = list.map(s => clean(s.mesh.geometry));
  const nV = geos.reduce((a, g) => a + g.getAttribute("position").count, 0), nI = geos.reduce((a, g) => a + g.index.count, 0);
  const pf = key.includes("|perf|") ? list[0].part.meta.perforated : null;
  const mat = pf ? perfMaterial(pf) : new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.25, roughness: 0.55 });
  const b = new THREE.BatchedMesh(list.length, nV, nI, mat);
  b.name = key; byInstance[key] = [];
  list.forEach((s, k) => {
    const id = b.addInstance(b.addGeometry(geos[k]));
    b.setMatrixAt(id, s.mesh.matrixWorld);
    const base = s.mesh.material.color.clone();
    b.setColorAt(id, base);
    s.part.inst.push(id); s.part.base.push(base); s.part.matrices.push(s.mesh.matrixWorld.clone());
    byInstance[key][id] = s.part;
    s.mesh.removeFromParent(); s.mesh.geometry.dispose(); s.mesh.material.dispose();
  });
  scene.add(b);
  batches[key] = b;
}
const batchOf = p => batches[p.group];
const meshCount = Object.values(buckets).reduce((a, l) => a + l.length, 0);
status.textContent = meta.counts ? `${meta.counts.made_parts} made parts · ${meta.counts.bought_lines} bought lines · ${meta.counts.physical_fasteners} fasteners` : `${parts.size} parts`;
setTimeout(() => status.style.display = "none", 1800);

// part bounding boxes (three coords) from the CAD envelopes
const boxOf = names => {
  const b = new THREE.Box3();
  for (const n of names) {
    const bb = parts.get(n)?.meta.bbox_mm; if (!bb) continue;
    b.expandByPoint(cad(bb[0], bb[1], bb[2])); b.expandByPoint(cad(bb[3], bb[4], bb[5]));
  }
  return b;
};
const modelBox = boxOf([...parts.keys()]);

// ---------------------------------------------------------------- state
const state = { shown: new Set(Object.keys(SYSTEMS)), hidden: new Set(), only: null, mode: "material", xray: false, cut: false };
const cutPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
let selected = null;

function isVisible(p) {
  if (state.only && !state.only.has(p.name)) return false;
  return state.shown.has(p.meta.subsystem) && !state.hidden.has(p.name);
}
function applyVisibility() {
  for (const p of parts.values()) {
    const v = isVisible(p), b = batchOf(p);
    for (const id of p.inst) b.setVisibleAt(id, v);
  }
  requestRender();
}

// ---------------------------------------------------------------- colours
const _c = new THREE.Color(), _cB = new THREE.Color(), SEL = new THREE.Color(0xff7a1a);
function thermalColor(tc, out = new THREE.Color()) {
  const stops = [[0, 0x000004], [0.25, 0x420a68], [0.5, 0x932667], [0.7, 0xdd513a], [0.85, 0xfca50a], [1, 0xfcffa4]];
  const t = Math.min(1, Math.max(0, Math.log(Math.max(tc, 20) / 20) / Math.log(900 / 20)));
  for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) {
    const [t0, c0] = stops[i - 1], [t1, c1] = stops[i];
    return out.setHex(c0).lerp(_cB.setHex(c1), (t - t0) / (t1 - t0));
  }
  return out.setHex(stops.at(-1)[1]);
}
function sfColor(sf, out = new THREE.Color()) {
  const t = Math.min(1, Math.max(0, (sf - 1.5) / 4.5));
  return t < 1 / 3 ? out.setHex(0xd62728).lerp(_cB.setHex(0xff9f1c), t * 3)
                   : out.setHex(0xff9f1c).lerp(_cB.setHex(0x2ca02c), (t - 1 / 3) * 1.5);
}
const live = { on: false, s: {}, hist: [] };
const partTemp = m => {
  if (live.on && live.s.nodes_c) for (const [k, f] of Object.entries(LIVE_NODES)) if (f(m.name)) return live.s.nodes_c[k];
  return m.surface_temp_c ?? m.design_temp_c;
};
function partColor(p, base) {
  if (state.mode === "thermal") { const t = partTemp(p.meta); return t == null ? _c.setHex(0x8a8f96) : thermalColor(t, _c); }
  if (state.mode === "stress") return p.meta.frame_sf == null ? _c.setHex(0xd9d9d9) : sfColor(p.meta.frame_sf, _c);
  if (state.mode === "fidelity") return _c.setHex(FIDELITY_COLORS[p.meta.fidelity] ?? 0x888888);
  if (state.mode === "source") return _c.setHex(SOURCE_COLORS[p.meta.source] ?? 0x888888);
  return _c.copy(base);
}
const applied = { xray: null, cut: null, mode: null };
function applyColors() {
  const program = applied.xray !== state.xray || applied.cut !== state.cut;
  for (const p of parts.values()) {
    const sel = p === selected, b = batchOf(p);
    p.inst.forEach((id, k) => {
      const c = partColor(p, p.base[k]);
      b.setColorAt(id, sel ? c.lerp(SEL, 0.6) : c);
    });
  }
  if (program) {
    for (const mat of Object.values(batches).map(b => b.material)) {
      mat.transparent = state.xray; mat.opacity = state.xray ? 0.25 : 1; mat.depthWrite = !state.xray;
      mat.clippingPlanes = state.cut ? [cutPlane] : [];
      mat.side = state.cut ? THREE.DoubleSide : THREE.FrontSide;
      mat.needsUpdate = true;
    }
    applied.xray = state.xray; applied.cut = state.cut;
  }
  if (applied.mode !== state.mode) { applied.mode = state.mode; renderLegend(); }
  requestRender();
}

// ---------------------------------------------------------------- legend
const legend = $("legend");
const ticks = list => `<div class="ticks">${list.map(([t, l]) => `<span style="left:${(100 * t).toFixed(1)}%;transform:translateX(${t < .05 ? 0 : t > .95 ? -100 : -50}%)">${l}</span>`).join("")}</div>`;
function renderLegend() {
  const hex = c => "#" + new THREE.Color(c).getHexString();
  const sw = (c, t) => `<div><span class="sw" style="background:${hex(c)}"></span>${t}</div>`;
  $("mode-hint").textContent = MODE_HINT[state.mode];
  legend.classList.toggle("show-mobile", state.mode !== "material");
  if (state.mode === "thermal") {
    const g = [0, .25, .5, .7, .85, 1].map(t => "#" + thermalColor(20 * Math.pow(900 / 20, t)).getHexString());
    legend.innerHTML = `<b>Surface temperature while roasting</b><div class="bar" style="background:linear-gradient(90deg,${g})"></div>
      ${ticks([[20, "20 °C"], [100, "100"], [300, "300"], [900, "900 °C"]].map(([v, l]) => [Math.log(v / 20) / Math.log(45), l]))}
      <div class="hint">${live.on ? "Live from the running roast where measured; the rest" : "Computed"} from the heat model. Click a part for its number.</div>`;
  } else if (state.mode === "stress") {
    const g = [1.5, 2.25, 3, 4.5, 6].map(v => "#" + sfColor(v).getHexString());
    legend.innerHTML = `<b>Frame strength margin</b><div class="bar" style="background:linear-gradient(90deg,${g})"></div>
      ${ticks([[0, "1.5×"], [1 / 3, "3× (our rule)"], [1, "6×+"]])}
      <div class="hint">Strength ÷ load in the worst case: a 2 g bump, hard braking or cornering. Grey parts aren't frame tubes.</div>`;
  } else if (state.mode === "fidelity") {
    const n = {}; for (const p of parts.values()) n[p.meta.fidelity] = (n[p.meta.fidelity] || 0) + 1;
    legend.innerHTML = "<b>How sure we are of each shape</b>" + Object.entries(FIDELITY_COLORS)
      .map(([k, c]) => sw(c, `${FIDELITY_TEXT[k][0]} · ${n[k] || 0} parts`)).join("");
  } else if (state.mode === "source") {
    legend.innerHTML = "<b>Where each part comes from</b>" + Object.entries(SOURCE_COLORS).map(([k, c]) => sw(c, SOURCE_TEXT[k])).join("");
  } else {
    legend.innerHTML = `<b>Tip</b> · click a part to learn about it · <kbd>H</kbd> help`;
  }
}
$("colormode").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  state.mode = b.dataset.mode;
  document.querySelectorAll("#colormode button").forEach(x => x.classList.toggle("on", x === b));
  applyColors();
});

// ---------------------------------------------------------------- systems panel
const sysEl = $("systems");
for (const [key, [label, col]] of Object.entries(SYSTEMS)) {
  const n = [...parts.values()].filter(p => p.meta.subsystem === key).length;
  if (!n) continue;
  const row = document.createElement("div");
  row.className = "sysrow";
  row.innerHTML = `<label><input type="checkbox" checked data-sys="${key}"><span class="dot" style="background:#${new THREE.Color(col).getHexString()}"></span>${label} <small>${n}</small></label>
    <button class="btn small ghost" data-only="${key}" title="Show only ${label.toLowerCase()}">only</button>`;
  sysEl.appendChild(row);
}
sysEl.addEventListener("change", e => {
  const k = e.target.dataset.sys; if (!k) return;
  e.target.checked ? state.shown.add(k) : state.shown.delete(k);
  state.only = null; applyVisibility();
});
sysEl.addEventListener("click", e => {
  const k = e.target.closest("button")?.dataset.only; if (!k) return;
  state.shown = new Set([k]); state.only = null; state.hidden.clear();
  sysEl.querySelectorAll("input").forEach(i => (i.checked = i.dataset.sys === k));
  applyVisibility();
  frameBox(boxOf([...parts.values()].filter(p => p.meta.subsystem === k).map(p => p.name)));
});
function showAll() {
  state.shown = new Set(Object.keys(SYSTEMS)); state.hidden.clear(); state.only = null;
  sysEl.querySelectorAll("input").forEach(i => (i.checked = true));
  applyVisibility();
}
$("show-all").onclick = showAll;

// ---------------------------------------------------------------- part list + search
const listEl = $("partlist");
const isBolts = p => /_bolts|_fasteners$/.test(p.name);
function renderList(q = "") {
  q = q.trim().toLowerCase();
  const groups = {};
  for (const p of parts.values()) {
    if (isBolts(p) && !q) continue;                                     // bolt sets only when searching
    const hay = (p.name + " " + nice(p.name) + " " + (p.meta.note || "") + " " + (p.meta.cat_model || "")).toLowerCase();
    if (q && !q.split(/\s+/).every(w => hay.includes(w))) continue;
    (groups[p.meta.subsystem] ??= []).push(p);
  }
  listEl.innerHTML = Object.entries(SYSTEMS).filter(([k]) => groups[k]).map(([k, [label]]) => `
    <details ${q ? "open" : ""}><summary>${label} <small>${groups[k].length}</small></summary><ul>${groups[k]
      .sort((a, b) => isBolts(a) - isBolts(b) || nice(a.name).localeCompare(nice(b.name)))
      .map(p => `<li><button data-part="${p.name}" class="${p === selected ? "sel" : ""}">${nice(p.name)}${p.meta.mass_kg >= 1 ? ` <small>${p.meta.mass_kg.toFixed(1)} kg</small>` : ""}</button></li>`).join("")}</ul></details>`).join("")
    || `<p class="hint">No part matches “${q}”.</p>`;
}
renderList();
$("search").addEventListener("input", e => renderList(e.target.value));
listEl.addEventListener("click", e => {
  const n = e.target.closest("button")?.dataset.part; if (!n) return;
  select(parts.get(n), true);
});

// ---------------------------------------------------------------- camera: presets, focus, tween
const VIEWS = {
  iso: new THREE.Vector3(-1, 0.78, 1.15), front: new THREE.Vector3(-1, 0.18, 0.0001), left: new THREE.Vector3(0.0001, 0.18, 1),
  right: new THREE.Vector3(0.0001, 0.18, -1), back: new THREE.Vector3(1, 0.25, 0.0001), top: new THREE.Vector3(0.0001, 1, 0.0002),
};
let tween = null;
function cancelTween() { tween = null; }
function flyTo(pos, target, dur = 650) {
  tween = { t0: performance.now(), dur, p0: camera.position.clone(), p1: pos, q0: controls.target.clone(), q1: target };
  requestRender();
}
function frameBox(box, dir = null, dur) {
  if (box.isEmpty()) return;
  const c = box.getCenter(new THREE.Vector3()), r = box.getSize(new THREE.Vector3()).length() / 2;
  const vfov = THREE.MathUtils.degToRad(camera.fov), hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect);
  const d = Math.max(r, 0.08) / Math.sin(Math.min(vfov, hfov) / 2) * 0.9;            // fits a phone screen too
  const v = (dir ?? camera.position.clone().sub(controls.target)).clone().normalize();
  flyTo(c.clone().add(v.multiplyScalar(d)), c, dur);
}
function setView(name, dur) {
  frameBox(modelBox, VIEWS[name], dur);
  document.querySelectorAll("#views [data-view]").forEach(b => b.classList.toggle("on", b.dataset.view === name));
}
$("views").addEventListener("click", e => { const v = e.target.closest("button")?.dataset.view; if (v) setView(v); });
const FOCUS = {
  drum: p => /^drum_(pipe|front|rear|flight|hub)|^housing|^faceplate|^rear_bulkhead|^exhaust_hood/.test(p.name),
  burner: p => p.meta.subsystem === "heat",
  exhaust: p => p.meta.subsystem === "air" && !/stack/.test(p.name),
  cooling: p => p.meta.subsystem === "cooling",
  controls: p => /controls_(enclosure|pan)/.test(p.name),
  gas: p => p.meta.subsystem === "gas",
  cart: p => p.meta.subsystem === "cart",
};
// the turning drum with its shell hidden: the paddles, rear plate, hub and shaft (0080)
function showInsideDrum(dur) {
  showAll();
  // 0125: with drum_fasteners (every paddle-cage, flight and hub bolt in one part): left out, every hole was empty
  state.only = new Set([...parts.keys()].filter(n => /^drum_(paddle|flight|rear_plate|perf_disc|hub|shaft$|fasteners$)/.test(n)));
  applyVisibility();
  for (const id of ["ov-names", "ov-air"]) if ($(id)?.checked) $(id).click();       // out of the way
  frameBox(boxOf([...state.only].filter(n => n !== "drum_shaft")), VIEWS.iso, dur);
}
// the bolted drum housing with its skin, insulation and faceplate hidden: rods, shell, feet, clips (0083)
function showHousing(dur) {
  showAll();
  state.only = new Set([...parts.keys()].filter(n => /^housing_(?!skin$|skin_screws|blanket)|^rear_bulkhead|^drum_(rear_seal|pipe|paddle|shaft$|fasteners)|^drum_deck_plate/.test(n)));
  applyVisibility();
  for (const id of ["ov-names", "ov-air"]) if ($(id)?.checked) $(id).click();
  frameBox(boxOf([...state.only].filter(n => /^housing|^rear_bulkhead/.test(n))), VIEWS.iso, dur);
}
$("focus").addEventListener("change", e => {
  if (e.target.value === "housing") { showHousing(); e.target.value = ""; return; }
  if (e.target.value === "inside") { showInsideDrum(); e.target.value = ""; return; }
  const f = FOCUS[e.target.value]; if (!f) return;
  frameBox(boxOf([...parts.values()].filter(f).map(p => p.name)), VIEWS.iso);
  e.target.value = "";
});
camera.position.set(-1.6, 2.2, 3.4);
controls.target.copy(modelBox.getCenter(new THREE.Vector3()));

// ---------------------------------------------------------------- overlays: air path (1D model route)
const airGroup = new THREE.Group(); world.add(airGroup);
const flows = [];
function addFlow(points, colorA, colorB, count, speed, group = airGroup, size = 9) {
  const pts = points.map(p => new THREE.Vector3(...p));
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + pts[i].distanceTo(pts[i - 1]));
  const total = cum.at(-1);
  if (group === airGroup) group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),
    new THREE.LineBasicMaterial({ color: colorA, transparent: true, opacity: 0.35 })));
  const mesh = new THREE.InstancedMesh(new THREE.SphereGeometry(size, 8, 6), new THREE.MeshBasicMaterial(), count);
  group.add(mesh);
  const f = { pts, cum, total, mesh, count, speed, ca: new THREE.Color(colorA), cb: new THREE.Color(colorB), group };
  flows.push(f);
  return f;
}
function at(f, s, out) {
  let lo = 1, hi = f.cum.length - 1;                     // binary search: the segment holding arc length s
  while (lo < hi) { const m = (lo + hi) >> 1; if (f.cum[m] < s) lo = m + 1; else hi = m; }
  const i = lo, t = (s - f.cum[i - 1]) / Math.max(1e-6, f.cum[i] - f.cum[i - 1]);
  return out.copy(f.pts[i - 1]).lerp(f.pts[i], Math.min(1, t));
}
addFlow(meta.overlays.air_path.process, 0xff5a1f, 0xffc15a, 70, 260);
addFlow(meta.overlays.air_path.dilution, 0x4aa3ff, 0x9fd0ff, 14, 220);
const m4 = new THREE.Matrix4(), _v = new THREE.Vector3(), _fc = new THREE.Color();
function animateFlows(t) {
  for (const f of flows) {
    if (!f.group.visible) continue;
    for (let k = 0; k < f.count; k++) {
      const s = ((k / f.count) * f.total + t * f.speed) % f.total;
      f.mesh.setMatrixAt(k, m4.makeTranslation(at(f, s, _v)));
      if (f.ca) f.mesh.setColorAt(k, _fc.copy(f.ca).lerp(f.cb, s / f.total));
    }
    f.mesh.instanceMatrix.needsUpdate = true;
    if (f.mesh.instanceColor) f.mesh.instanceColor.needsUpdate = true;
  }
}
$("ov-air").onchange = e => { airGroup.visible = e.target.checked; requestRender(); };

// ---------------------------------------------------------------- overlay: 3D airflow (CFD streamlines)
const cfdGroup = new THREE.Group(); world.add(cfdGroup); cfdGroup.visible = false;
const speedColor = (u, umax, out) => {                  // viridis-like: slow = deep blue, fast = yellow
  const stops = [0x30123b, 0x4662d7, 0x36aaf9, 0x1ae4b6, 0x72fe5e, 0xc8ef34, 0xfaba39, 0xf66b19];
  const t = Math.min(1, Math.max(0, u / umax)) * (stops.length - 1), i = Math.min(Math.floor(t), stops.length - 2);
  return out.setHex(stops[i]).lerp(_cB.setHex(stops[i + 1]), t - i);
};
let cfdCase = null, cfdDots = null;
function drawCFD(name) {
  cfdGroup.clear(); flows.splice(0, flows.length, ...flows.filter(f => f.group !== cfdGroup));
  const lines = cfd?.streamlines?.[name]; if (!lines) return;
  cfdCase = name;
  const all = lines.flatMap(l => l.u); const umax = Math.max(1, all.sort((a, b) => a - b)[Math.floor(all.length * 0.97)] || 1);
  const pos = [], col = [];
  for (const l of lines) for (let i = 0; i < l.pts.length - 1; i++) {
    pos.push(...l.pts[i], ...l.pts[i + 1]);
    for (const k of [i, i + 1]) { speedColor(l.u[k] ?? 0, umax, _fc); col.push(_fc.r, _fc.g, _fc.b); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  cfdGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85, depthTest: false })));
  // moving dots, one per streamline, at a speed proportional to the local gas speed (time scaled 1/4)
  const dotGeo = new THREE.SphereGeometry(5, 8, 6);
  cfdDots = new THREE.InstancedMesh(dotGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false }), lines.length);
  cfdDots.renderOrder = 2;
  cfdDots.userData.lines = lines.map(l => {
    const pts = l.pts.map(p => new THREE.Vector3(...p)), cum = [0], tcum = [0];
    for (let i = 1; i < pts.length; i++) {
      const ds = pts[i].distanceTo(pts[i - 1]);
      cum.push(cum[i - 1] + ds);
      tcum.push(tcum[i - 1] + ds / 1000 / Math.max(0.05, ((l.u[i] ?? 0.3) + (l.u[i - 1] ?? 0.3)) / 2));    // s
    }
    return { pts, cum, tcum, T: tcum.at(-1), off: Math.random() };
  });
  cfdGroup.add(cfdDots);
  renderCFDCard(name, umax);
  requestRender();
}
function animateCFD(t) {
  if (!cfdDots || !cfdGroup.visible) return;
  cfdDots.userData.lines.forEach((L, k) => {
    const tt = ((t * 0.25 / Math.max(L.T, 1e-3) + L.off) % 1) * L.T;
    let lo = 1, hi = L.tcum.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (L.tcum[m] < tt) lo = m + 1; else hi = m; }
    const a = (tt - L.tcum[lo - 1]) / Math.max(1e-6, L.tcum[lo] - L.tcum[lo - 1]);
    cfdDots.setMatrixAt(k, m4.makeTranslation(_v.copy(L.pts[lo - 1]).lerp(L.pts[lo], Math.min(1, a))));
  });
  cfdDots.instanceMatrix.needsUpdate = true;
}
const CASE_TEXT = { empty: "Empty drum, as drawn", empty_sealed: "Empty drum, with a rear seal", bed_5lb: "5 lb of beans",
  bed_1lb: "1 lb of beans" };
function renderCFDCard(name, umax) {
  const r = cfd.results[name], lim = cfd.limits ?? {};
  const g = [0, .15, .3, .45, .6, .75, .9, 1].map(t => "#" + speedColor(t, 1, new THREE.Color()).getHexString());
  const bp = Math.round(100 * r.bypass_frac), bpOk = r.bypass_frac <= (lim.bypass_max_frac ?? 0.15);
  const cases = Object.keys(cfd.results);
  $("cfdcard").innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
      <b>3D airflow simulation</b>${cases.length > 1 ? `<select class="btn small" id="cfd-case">${cases.map(c => `<option value="${c}" ${c === name ? "selected" : ""}>${CASE_TEXT[c] ?? c}</option>`).join("")}</select>` : `<span class="hint">${CASE_TEXT[name] ?? name}</span>`}</div>
    <p style="margin:6px 0"><span class="big ${bpOk ? "ok" : "bad"}">${bp}%</span> of the hot air goes <b>around</b> the drum instead of through the beans
      <span class="hint">(target: at most ${Math.round(100 * (lim.bypass_max_frac ?? 0.15))}%)</span></p>
    <p style="margin:6px 0">Pressure drop, rear plenum → hood outlet: <b>${fmt(r.dp_pa)} Pa</b> <span class="hint">(${fmt(r.dp_inwc, 2)} in WC)</span></p>
    <div><b>Lines</b> follow the air; <b>colour</b> = speed; dots move with the air (¼ speed).</div>
    <div class="bar" style="height:9px;border-radius:3px;margin:5px 0 2px;background:linear-gradient(90deg,${g})"></div>
    <div style="display:flex;justify-content:space-between" class="hint"><span>0 m/s</span><span>${fmt(umax / 2, 1)}</span><span>${fmt(umax, 1)}+ m/s</span></div>
    <div class="hint" style="margin-top:4px">OpenFOAM, ${(r.cells / 1e6).toFixed(1)} M cells, computed from the CAD. Use X-ray to see inside.</div>`;
  $("cfd-case")?.addEventListener("change", e => drawCFD(e.target.value));
}
if (cfd && Object.keys(cfd.streamlines ?? {}).length) {
  $("ov-cfd-row").style.display = "";
  const first = ["empty_sealed", "bed_5lb", "empty"].find(c => cfd.streamlines[c]) ?? Object.keys(cfd.streamlines)[0];
  drawCFD(first);
  const r = cfd.results;
  $("cfd-about").innerHTML = Object.entries(r).map(([k, v]) => `<div><b>${CASE_TEXT[k] ?? k}</b>: ${Math.round(100 * v.bypass_frac)}% of the air bypasses the beans; ${fmt(v.dp_pa)} Pa plenum → hood.</div>`).join("")
    + `<div style="margin-top:4px">Turn on <i>3D airflow simulation</i> under Overlays to see the streamlines.</div>`;
}
let airBeforeCFD = true;
$("ov-cfd").onchange = e => {
  cfdGroup.visible = e.target.checked;
  if (e.target.checked) { airBeforeCFD = $("ov-air").checked; $("ov-air").checked = false; airGroup.visible = false; }
  else if (airBeforeCFD) { $("ov-air").checked = true; airGroup.visible = true; }
  $("cfdcard").style.display = e.target.checked ? "block" : "none";
  if (e.target.checked && !state.xray) { $("ov-xray").checked = true; state.xray = true; applyColors(); }
  if (e.target.checked) frameBox(boxOf(["housing_shell", "exhaust_hood", "rear_bulkhead", "faceplate"]), VIEWS.iso);
  requestRender();
};

// ---------------------------------------------------------------- overlay: names of the main parts (clickable)
const NAMES = [
  ["hopper", "Bean hopper", "green beans go in here"], ["housing_skin", "Drum", "the beans tumble and roast inside"],
  ["oven_shell", "Oven & burner", "gas flame heats the air"], ["exhaust_hood", "Exhaust hood", "hot air leaves the drum"],
  ["cyclone", "Cyclone", "spins out the chaff"], ["exhaust_fan", "Exhaust blower", "pulls air through everything"],
  ["stack", "Stack", "exhaust out"], ["cooling_tray", "Cooling tray", "roasted beans cool here"],
  ["controls_enclosure", "Control box", "computer, drives, safety"], ["gas_combination_valve", "Gas valve", "safety shut-off + 2 stages"],
  ["drum_motor", "Drum motor", "turns the drum"],
];
const nameGroup = new THREE.Group(); scene.add(nameGroup);
for (const [n, title, sub] of NAMES) {
  const p = parts.get(n); if (!p) continue;
  const bb = p.meta.bbox_mm;
  const div = document.createElement("div");
  div.className = "name3d"; div.innerHTML = `${title}<small>${sub}</small>`;
  div.addEventListener("pointerdown", e => e.stopPropagation());
  div.addEventListener("click", e => { e.stopPropagation(); select(p, true); });
  const lab = new CSS2DObject(div);
  lab.position.copy(cad((bb[0] + bb[3]) / 2, (bb[1] + bb[4]) / 2, bb[5] + 25));
  lab.userData.part = p;
  nameGroup.add(lab);
}
$("ov-names").onchange = e => { nameGroup.visible = e.target.checked; requestRender(); };

// ---------------------------------------------------------------- overlay: dimensions (OPT-5)
// meta.dimensions: dimension lines in the CAD frame (mm) with extension lines back to the machine and a label
const dimGroup = new THREE.Group(); world.add(dimGroup); dimGroup.visible = false;
const dimLabels = new THREE.Group(); scene.add(dimLabels); dimLabels.visible = false;
{
  const mat = new THREE.LineBasicMaterial({ color: 0xc0392b, depthTest: false, transparent: true });
  for (const dm of meta.dimensions ?? []) {
    const a = new THREE.Vector3(...dm.a), b = new THREE.Vector3(...dm.b);
    const off = new THREE.Vector3(...dm.off).normalize();
    const tick = off.clone().multiplyScalar(25);
    const pts = [a, b,
                 a.clone().sub(tick), a.clone().add(tick), b.clone().sub(tick), b.clone().add(tick)];
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    g.setIndex([0, 1, 2, 3, 4, 5]);
    const ls = new THREE.LineSegments(g, mat); ls.renderOrder = 10; dimGroup.add(ls);
    const div = document.createElement("div");
    div.className = "dim3d";
    div.textContent = `${dm.label}: ${(dm.value_mm / 25.4).toFixed(1)} in (${Math.round(dm.value_mm)} mm)`;
    const lab = new CSS2DObject(div);
    const m = a.clone().add(b).multiplyScalar(0.5).add(off.clone().multiplyScalar(40));
    lab.position.copy(cad(m.x, m.y, m.z));
    dimLabels.add(lab);
  }
}
$("ov-dims").onchange = e => { dimGroup.visible = dimLabels.visible = e.target.checked; requestRender(); };

// ---------------------------------------------------------------- overlays: sensors, cables, bean bed
const sensorGroup = new THREE.Group(); world.add(sensorGroup); sensorGroup.visible = false;
const sensorDivs = {};
for (const s of meta.overlays.sensors) {
  const dot = new THREE.Mesh(new THREE.SphereGeometry(14, 12, 8), new THREE.MeshBasicMaterial({ color: 0x2f7dd1 }));
  dot.position.set(...s.pos);
  const div = document.createElement("div");
  div.className = "label3d";
  const short = s.name.replace(/\s*\(.*\)\s*$/, "");
  div.innerHTML = `<b>${s.tag}</b> ${short}`;
  div.title = s.name;
  sensorDivs[s.tag] = { div, name: short };
  const lab = new CSS2DObject(div); lab.position.set(0, 0, 30); dot.add(lab);
  sensorGroup.add(dot);
}
const cableGroup = new THREE.Group(); world.add(cableGroup); cableGroup.visible = false;
const CABLE_COLORS = { signal: 0x2f9e44, control: 0xe8a33d, power: 0x3b5bdb, noisy: 0xd6336c };
for (const c of meta.overlays.cables ?? []) {
  const pts = c.pts.map(p => new THREE.Vector3(...p));
  const path = new THREE.CurvePath();
  for (let k = 0; k < pts.length - 1; k++) path.add(new THREE.LineCurve3(pts[k], pts[k + 1]));
  cableGroup.add(new THREE.Mesh(new THREE.TubeGeometry(path, Math.max(8, pts.length * 6), c.od / 2, 6, false),
    new THREE.MeshBasicMaterial({ color: CABLE_COLORS[c.cls] ?? 0x888888, transparent: c.stage > 1, opacity: c.stage > 1 ? 0.45 : 1 })));
}
$("ov-cables").onchange = e => { cableGroup.visible = e.target.checked; requestRender(); };
$("ov-sensors").onchange = e => { sensorGroup.visible = e.target.checked; requestRender(); };
$("ov-xray").onchange = e => { state.xray = e.target.checked; applyColors(); };

const bedGroup = new THREE.Group(); world.add(bedGroup); bedGroup.visible = false;
const bedMat = new THREE.MeshStandardMaterial({ color: 0x8b5a2b, transparent: true, opacity: 0.85 });   // tinted live by roast colour
let bedBatch = "5lb";
function drawBed() {
  bedGroup.clear();
  const B = meta.overlays.bed; if (!B) return;
  const b = B.batches[bedBatch], [ay, az] = B.axis_yz_mm, [x0, x1] = B.x_mm;
  const shape = new THREE.Shape(b.poly_yz_mm.map(([y, z]) => new THREE.Vector2(y, z)));
  const mesh = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: x1 - x0 - 30, bevelEnabled: false }), bedMat);
  mesh.matrixAutoUpdate = false;
  mesh.matrix.makeBasis(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0));
  mesh.matrix.setPosition(x0 + 15, ay, az);
  bedGroup.add(mesh);
  const [py, pz] = b.probe_yz_mm;
  const tip = new THREE.Mesh(new THREE.SphereGeometry(9, 12, 8), new THREE.MeshBasicMaterial({ color: b.covered ? 0x2ca02c : 0xd62728 }));
  tip.position.set(x0 + 40, ay + py, az + pz);
  const div = document.createElement("div");
  div.className = "label3d";
  div.innerHTML = `<b>Bean probe</b> ${b.covered ? "in the beans" : "not covered — reads air, not beans"}<br>${b.curtain_pct}% of the beans are falling through the air`;
  const lab = new CSS2DObject(div); lab.position.set(0, 0, 40); tip.add(lab);
  bedGroup.add(tip);
  requestRender();
}
drawBed();
$("ov-bed").onchange = e => {
  bedGroup.visible = e.target.checked;
  if (e.target.checked && !state.xray) { $("ov-xray").checked = true; state.xray = true; applyColors(); }
  requestRender();
};
$("bedbatch").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b?.dataset.lb) return;
  bedBatch = b.dataset.lb;
  document.querySelectorAll("#bedbatch button").forEach(x => x.classList.toggle("on", x === b));
  drawBed();
});

// ---------------------------------------------------------------- section cut + explode
const cutSlider = $("cut");
function applyCut() {
  // the slider runs across the cart (CAD Y); CAD Y maps to three -Z, so the plane keeps z <= -y
  cutPlane.constant = -cutSlider.value / 1000; requestRender();
}
$("cut-on").onchange = e => { state.cut = e.target.checked; applyCut(); applyColors(); };
cutSlider.oninput = () => { if (!state.cut) { state.cut = true; $("cut-on").checked = true; applyColors(); } applyCut(); };

const center = modelBox.getCenter(new THREE.Vector3());
const subDir = {};
for (const k of Object.keys(SYSTEMS)) {
  const d = boxOf([...parts.values()].filter(p => p.meta.subsystem === k).map(p => p.name)).getCenter(new THREE.Vector3()).sub(center);
  d.y = Math.max(d.y, 0) + (k === "cart" ? -0.4 : 0.15);
  subDir[k] = k === "cart" ? new THREE.Vector3(0, -0.6, 0) : d;
}
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion();
$("explode").oninput = e => {
  const f = e.target.value / 100;
  for (const p of parts.values()) {
    const delta = (subDir[p.meta.subsystem] ?? new THREE.Vector3()).clone().multiplyScalar(f * 1.2);
    const b = batchOf(p);
    p.inst.forEach((id, k) => b.setMatrixAt(id, _m.makeTranslation(delta).multiply(p.matrices[k])));
  }
  requestRender();
};

// ---------------------------------------------------------------- picking, hover, selection
const ray = new THREE.Raycaster();
const ndc = new THREE.Vector2();
function pick(clientX, clientY) {
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  for (const h of ray.intersectObjects(Object.values(batches), false)) {
    if (state.cut && cutPlane.distanceToPoint(h.point) < 0) continue;
    const p = byInstance[h.object.name]?.[h.batchId ?? h.instanceId];
    if (p && isVisible(p)) return p;
  }
  return null;
}
let down = null;
renderer.domElement.addEventListener("pointerdown", e => { down = { x: e.clientX, y: e.clientY }; });
renderer.domElement.addEventListener("pointerup", e => {
  if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) { down = null; return; }   // a drag, not a click
  down = null;
  select(pick(e.clientX, e.clientY));
});
const tip = $("tip");
let hoverT = 0;
renderer.domElement.addEventListener("pointermove", e => {
  if (e.pointerType !== "mouse" || e.buttons) { tip.style.display = "none"; return; }
  const now = performance.now(); if (now - hoverT < 90) return; hoverT = now;
  const p = pick(e.clientX, e.clientY);
  const r = vp.getBoundingClientRect();
  if (!p) { tip.style.display = "none"; renderer.domElement.style.cursor = ""; return; }
  const t = partTemp(p.meta);
  const extra = state.mode === "thermal" ? (t == null ? "" : ` · ${Math.round(t)} °C`)
    : state.mode === "stress" ? (p.meta.frame_sf == null ? "" : ` · ${p.meta.frame_sf.toFixed(1)}× strength`)
    : state.mode === "fidelity" ? ` · ${(FIDELITY_TEXT[p.meta.fidelity] ?? [""])[0]}`
    : state.mode === "source" ? ` · ${SOURCE_TEXT[p.meta.source] ?? ""}` : "";
  tip.textContent = nice(p.name) + extra;
  tip.style.left = e.clientX - r.left + "px"; tip.style.top = e.clientY - r.top + "px";
  tip.style.display = "block"; renderer.domElement.style.cursor = "pointer";
});
renderer.domElement.addEventListener("pointerleave", () => (tip.style.display = "none"));

function select(p, focus = false) {
  selected = p;
  try {
    const u = new URL(location.href);
    p ? u.searchParams.set("part", p.name) : u.searchParams.delete("part");
    history.replaceState(null, "", u);
  } catch { /* file:// or sandboxed */ }
  showInfo();
  applyColors();
  listEl.querySelectorAll("button.sel").forEach(b => b.classList.remove("sel"));
  if (p) {
    listEl.querySelector(`button[data-part="${p.name}"]`)?.classList.add("sel");
    showTab("part");
    if (focus) frameBox(boxOf([p.name]));
  }
}
function showInfo() {
  const el = $("info");
  if (!selected) {
    el.innerHTML = `<p class="hint">Click any part in the 3D view, or search on the left, to see what it is, who makes it and how hot it gets.</p>`;
    return;
  }
  const m = selected.meta, bb = m.bbox_mm;
  const size = [bb[3] - bb[0], bb[4] - bb[1], bb[5] - bb[2]].map(v => (v / 25.4).toFixed(1)).join(" × ");
  const t = partTemp(m), fid = FIDELITY_TEXT[m.fidelity] ?? [m.fidelity, ""];
  const tempNote = m.surface_temp_source || m.temp_source || (m.design_temp_c == null ? "" : "design rating");
  const [sys] = SYSTEMS[m.subsystem] ?? [m.subsystem];
  const maker = m.cat_maker ? `${m.cat_maker}${m.cat_model ? " " + m.cat_model : ""}` : "";
  el.innerHTML = `
    <div class="part-title">${nice(m.name)}</div>
    <div><span class="pill">${sys}</span><span class="pill">${SOURCE_TEXT[m.source] ?? m.source}</span></div>
    <p class="part-desc">${m.note || m.cat_desc || ""}</p>
    <div class="actions">
      <button class="btn small" data-act="focus" title="F">Zoom to it</button>
      <button class="btn small" data-act="only">Show only this</button>
      <button class="btn small" data-act="hide">Hide it</button>
      <button class="btn small ghost" data-act="clear" title="Esc">Deselect</button>
    </div>
    <dl>
      ${maker ? `<dt>Maker / model</dt><dd>${maker}${m.cat_usd ? `<br><span class="sub">about $${Math.round(m.cat_usd)} each</span>` : ""}</dd>` : ""}
      <dt>Weight</dt><dd>${m.mass_kg == null ? "—" : `${m.mass_kg.toFixed(2)} kg <span class="sub">(${(m.mass_kg * 2.2046).toFixed(1)} lb)</span>`}</dd>
      <dt>Size</dt><dd>${size} in <span class="sub">(L × W × H)</span></dd>
      <dt>Temperature</dt><dd>${t == null ? "room temperature" : `${Math.round(t)} °C <span class="sub">(${Math.round(t * 9 / 5 + 32)} °F)</span>`}${tempNote ? `<br><span class="sub">${tempNote}</span>` : ""}</dd>
      ${m.frame_sf != null ? `<dt>Strength</dt><dd>${m.frame_sf.toFixed(1)}× the worst load <span class="sub">(${m.frame_stress_mpa} MPa, ${m.frame_case}; our rule is 3×)</span></dd>` : ""}
      <dt>Material</dt><dd>${m.material}</dd>
      <dt>Confidence</dt><dd><span class="sw" style="background:#${new THREE.Color(FIDELITY_COLORS[m.fidelity] ?? 0x888888).getHexString()}"></span>${fid[0]}: ${fid[1]}${m.evidence ? `<br><span class="sub">${m.evidence}</span>` : ""}</dd>
      <dt>Code name</dt><dd><code>${m.name}</code></dd>
    </dl>`;
}
$("info").addEventListener("click", e => {
  const a = e.target.closest("button")?.dataset.act; if (!a || !selected) return;
  if (a === "focus") frameBox(boxOf([selected.name]));
  if (a === "only") { state.only = new Set([selected.name]); applyVisibility(); frameBox(boxOf([selected.name])); }
  if (a === "hide") { state.hidden.add(selected.name); applyVisibility(); select(null); }
  if (a === "clear") select(null);
});

// ---------------------------------------------------------------- tabs
function showTab(name) {
  document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("on", t.id === "tab-" + name));
  store.set("tab", name);
}
$("tabs").addEventListener("click", e => { const t = e.target.closest("button")?.dataset.tab; if (t) showTab(t); });

// ---------------------------------------------------------------- checks, size, fidelity
const checksAll = meta.checks ?? [];
const nFail = checksAll.filter(c => !c.passed).length;
$("checks-n").textContent = nFail ? String(nFail) : "";
let checkFilter = "fail";
function renderChecks() {
  const list = checksAll.filter(c => checkFilter === "all" || !c.passed);
  $("checks").innerHTML = `<p class="hint">${checksAll.length - nFail} of ${checksAll.length} checks pass.</p>` + (list.map(c => `<div class="check">
    <div><span class="tag ${c.passed ? "pass" : "fail"}">${c.passed ? "PASS" : "OPEN"}</span>${c.name}</div>
    <div>${Number(c.value).toPrecision(3)} ${c.unit} <span class="note">(limit ${c.limit})</span></div>
    ${c.note ? `<div class="note">${c.note}</div>` : ""}</div>`).join("") || `<p class="hint">Nothing failing.</p>`);
}
renderChecks();
$("checkfilter").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  checkFilter = b.dataset.f;
  document.querySelectorAll("#checkfilter button").forEach(x => x.classList.toggle("on", x === b));
  renderChecks();
});
const totalKg = [...parts.values()].reduce((a, p) => a + (p.meta.mass_kg || 0), 0);
const sz = modelBox.getSize(new THREE.Vector3());
$("heights").innerHTML = `<dl>
  <dt>Height</dt><dd>${fmt(meta.heights_in.overall, 1)} in assembled · ${fmt(meta.heights_in.without_top_parts, 1)} in with the lift-off parts off</dd>
  <dt>Footprint</dt><dd>${fmt(sz.x / 0.0254, 0)} × ${fmt(sz.z / 0.0254, 0)} in</dd>
  <dt>Weight</dt><dd>${fmt(totalKg, 0)} kg (${fmt(totalKg * 2.2046, 0)} lb), ${parts.size} model entries</dd>${meta.counts ? `
  <dt>Parts</dt><dd>${meta.counts.made_parts} made · ${meta.counts.bought_lines} bought lines · ${meta.counts.physical_fasteners} fasteners (in ${meta.counts.fastener_groups} groups) · ${meta.counts.cables} cables</dd>` : ""}</dl>`;
if (meta.fidelity) {
  const f = meta.fidelity;
  $("fidelity").innerHTML = `<div>${Object.keys(FIDELITY_COLORS).map(k => `<span class="pill" style="background:#${new THREE.Color(FIDELITY_COLORS[k]).getHexString()};color:#fff">${FIDELITY_TEXT[k][0]} ${f.by_level[k] ?? 0}</span>`).join("")}</div>
    <p class="hint">Colour by <b>Confidence</b> to see which parts are which. ${f.catalog_verified} of ${f.catalog_total} bought parts are checked against their datasheets so far.</p>
    <details class="more"><summary>Physics models (${f.physics.length})</summary><dl>${f.physics.map(m => `<dt>${m.level}</dt><dd>${m.title ?? m.key}</dd>`).join("")}</dl>
    <p class="hint">P0 formulas · P1 lumped networks · P2 1-D / zoned · P3 full 3-D fields.</p></details>`;
}

// ---------------------------------------------------------------- live virtual roaster (roaster-twin serve)
const drumPivot = new THREE.Object3D();
{ // on the drum pipe's axis
  const b = parts.get("drum_pipe").meta.bbox_mm;
  drumPivot.position.copy(cad(b[0], (b[1] + b[4]) / 2, (b[2] + b[5]) / 2));
  scene.add(drumPivot);
}
let drumAttached = false;

async function api(msg) {
  try { const r = await fetch("/api/cmd", { method: "POST", body: JSON.stringify(msg) }); return r.json(); }
  catch { return { ok: false }; }
}
function liveFrame(dt) {
  const s = live.s;
  if (!drumAttached && batches.drum) {           // 0124: and the drum's perforated parts' own batches
    for (const [k, b] of Object.entries(batches)) if (k === "drum" || k.startsWith("drum|perf|")) drumPivot.attach(b);
    drumAttached = true;
  }
  const rpm = 45 * (s.drum_hz ?? 0) / 50;
  drumPivot.rotation.x += dt * rpm / 60 * 2 * Math.PI * Math.min(s.speed ?? 1, 3) * -1;
  const glow = s.flame ? (s.high ? 1 : 0.55) : 0;
  if (glow !== live.glow) {
    batches.burner?.material.emissive.setRGB(glow, glow * 0.35, 0);
    live.glow = glow; return true;
  }
  return rpm > 0;
}
function drawChart() {
  const cv = $("live-chart"), g = cv.getContext("2d");
  const W = cv.width, H = cv.height, h = live.hist;
  g.clearRect(0, 0, W, H);
  const muted = cssVar("--muted") || "#888";
  g.font = "9px system-ui, sans-serif";
  const Y = v => H - 16 - (H - 26) * v / 320, Yr = v => H - 16 - (H - 26) * Math.max(-2, Math.min(42, v)) / 40;   // RoR clipped to the chart
  g.strokeStyle = "#8883"; g.lineWidth = 1; g.fillStyle = muted;
  for (const v of [0, 100, 200, 300]) { g.beginPath(); g.moveTo(28, Y(v)); g.lineTo(W - 24, Y(v)); g.stroke(); g.fillText(v + "°", 2, Y(v) + 3); }
  for (const v of [0, 20, 40]) g.fillText(v, W - 20, Yr(v) + 3);
  if (h.length < 2) { g.fillText("The chart fills in as the roast runs", 40, H / 2); return; }
  const t0 = h[0].t, t1 = h.at(-1).t, X = t => 28 + (W - 52) * (t - t0) / Math.max(1, t1 - t0);
  g.fillStyle = "#ff9f1c1c";
  for (const r of h) g.fillRect(X(r.t), Y(r.burner * 3.2), 2, H - 16 - Y(r.burner * 3.2));
  const line = (key, col, f = Y) => { g.strokeStyle = col; g.lineWidth = 1.7; g.beginPath(); let st = false;
    for (const r of h) { const v = r[key]; if (v == null) { st = false; continue; } st ? g.lineTo(X(r.t), f(v)) : g.moveTo(X(r.t), f(v)); st = true; } g.stroke(); };
  line("inlet", "#999"); line("ET", "#3b82f6"); line("BT", "#e4572e"); line("ror", "#2ca02c", Yr);
  line("surf", "#f4a261"); line("core", "#7b4a2d");                       // detailed bean model only
  g.fillStyle = muted; g.fillText(`last ${Math.max(1, Math.round((t1 - t0) / 60))} min`, W - 70, H - 3);
}
function liveUpdate(s) {
  live.s = s;
  const last = live.hist.at(-1);
  if (!last || s.t > last.t) live.hist.push({ t: s.t, BT: s.BT, ET: s.ET, inlet: s.inlet, ror: s.ror, burner: s.burner,
                                              surf: s.beans?.surface_c ?? null, core: s.beans?.core_c ?? null });
  if (live.hist.length > 2400) live.hist.shift();
  const [title, text] = STATE_TEXT[s.state] ?? [s.state, ""];
  const roastMin = s.t_charge != null && s.in_drum_kg > 0 ? (s.t - s.t_charge) / 60 : null;
  $("live-state").innerHTML = `<b>${title}${roastMin != null ? ` · ${roastMin.toFixed(1)} min into the roast` : ""}</b>
    <span class="sub">${s.state === "FAULT" ? `Reason: ${s.fault}. Clear the fault, then press Reset.` : text}</span>
    ${s.faults?.length ? `<div style="color:var(--fail)">Active faults: ${s.faults.join(", ")}</div>` : ""}`;
  $("live-state").style.borderLeft = `4px solid ${s.state === "FAULT" ? "var(--fail)" : s.state === "ROAST" ? "var(--accent)" : s.state === "READY" ? "var(--pass)" : "var(--line)"}`;
  const ev = Object.entries(s.events || {}).filter(([k]) => k !== "charge").map(([k, v]) => `${k} at ${(v / 60).toFixed(1)} min`).join(" · ");
  $("live-stats").innerHTML = `
    <div><b>${fmt(s.BT)}°</b><span>beans</span></div><div><b>${fmt(s.ET)}°</b><span>exhaust</span></div>
    <div><b>${fmt(s.inlet)}°</b><span>hot air in (aim ${fmt(s.inlet_sp)})</span></div>
    <div><b>${fmt(s.ror, 1)}</b><span>°C/min rise</span></div>
    <div><b>${fmt(s.burner)}%</b><span>burner ${s.flame ? (s.high ? "high" : "low") : "off"}</span></div>
    <div><b>${fmt(s.scfm)}</b><span>SCFM air (${fmt(s.fan_hz)} Hz)</span></div>
    ${ev ? `<div style="grid-column:1/-1"><span>${ev}</span></div>` : ""}`;
  for (const [tag, key] of [["TE-101", "BT"], ["TE-102", "inlet"], ["TE-103", "ET"], ["TE-104", "oven"]])
    if (sensorDivs[tag]) sensorDivs[tag].div.innerHTML = `<b>${tag}</b> ${sensorDivs[tag].name} <b>${fmt(s[key])} °C</b>`;
  if (meta.overlays.bed && s.in_drum_kg > 0) {
    const lb = s.in_drum_kg / 0.45359237, key = lb > 4 ? "5lb" : lb > 2 ? "3lb" : "1lb";
    if (key !== bedBatch) { bedBatch = key; drawBed(); }
    bedGroup.visible = true;
  } else if (!$("ov-bed").checked) bedGroup.visible = false;
  renderBeans(s);
  drawChart();
  if (state.mode === "thermal") applyColors();
  if (sensorGroup.visible || bedGroup.visible !== live.bedShown) { live.bedShown = bedGroup.visible; requestRender(); }
}
const SPREAD_TEXT = [[0.03, "very even"], [0.08, "even"], [0.15, "a little uneven"], [9, "uneven"]];
function renderBeans(s) {
  const detailed = s.bean_model === "sphere";
  document.querySelectorAll("#live-beanmodel button").forEach(x => {
    x.classList.toggle("on", x.dataset.bm === s.bean_model);
    x.disabled = s.in_drum_kg > 0 && x.dataset.bm !== s.bean_model;   // switch between roasts only
  });
  document.querySelectorAll(".bean-key").forEach(x => { x.style.display = detailed ? "" : "none"; });
  const c = s.bean_colour, inDrum = s.in_drum_kg > 0;
  if (inDrum && c) {
    if (live.bedHex !== c.hex) { bedMat.color.set(c.hex); live.bedHex = c.hex; requestRender(); }
  } else if (live.bedHex) { bedMat.color.set(0x8b5a2b); live.bedHex = null; }
  if (!inDrum) { $("live-beans").innerHTML = ""; return; }
  const swatch = `<div style="display:flex;gap:8px;align-items:center;margin:6px 0">
      <span style="display:inline-block;width:26px;height:26px;border-radius:50%;background:${c.hex};border:1px solid var(--line);flex:none" title="estimated bean colour"></span>
      <span><b>Bean colour: ${c.stage}</b>${c.agtron_est != null ? ` · roughly Agtron ${c.agtron_est}` : ""}
      <br><small class="hint">${c.note}</small></span></div>`;
  const b = s.beans;
  if (!detailed || !b) { $("live-beans").innerHTML = swatch; return; }
  const spread = SPREAD_TEXT.find(([lim]) => b.roast_spread < lim)[1];
  $("live-beans").innerHTML = swatch + `<div class="stat">
      <div><b>${fmt(b.surface_c)}°</b><span>bean surface</span></div><div><b>${fmt(b.core_c)}°</b><span>bean core</span></div>
      <div><b>${fmt(b.moisture_pct, 1)}%</b><span>water left in the beans</span></div>
      <div><b>${fmt(b.weight_loss_pct, 1)}%</b><span>weight lost so far</span></div>
      <div style="grid-column:1/-1"><span>How evenly the batch is roasting: <b>${spread}</b>
        (${fmt(100 * b.roast_spread, 0)}% between the least and most roasted beans)${b.first_crack_s != null ? ` · first crack inside the beans at ${(b.first_crack_s / 60).toFixed(1)} min` : ""}</span></div></div>`;
}
(async () => {
  let s0;
  try { const r = await fetch("/api/state"); if (!r.ok) return; s0 = await r.json(); } catch { return; }
  live.on = true;
  $("live-off").style.display = "none"; $("live").style.display = "";
  live.hist = (s0.history || []).map(r => ({ ...r }));
  liveUpdate(s0);
  new EventSource("/api/stream").onmessage = e => liveUpdate(JSON.parse(e.data));
  $("live").addEventListener("click", async e => {
    const b = e.target.closest("button"); if (!b) return;
    const lb = Number(document.querySelector("#live-batch .on").dataset.lb);
    if (b.dataset.bm) { const r = await api({ cmd: "bean_model", model: b.dataset.bm }); if (!r.ok && r.error) $("live-beanmodel-hint").textContent = r.error; return; }
    if (b.dataset.cmd === "charge") return api({ cmd: "charge", lb });
    if (b.dataset.cmd === "new") { live.hist = []; return api({ cmd: "new", lb }); }
    if (b.dataset.cmd) return api({ cmd: b.dataset.cmd });
    if (b.dataset.fault) return api({ cmd: "fault", name: b.dataset.fault });
    if (b.dataset.lb) document.querySelectorAll("#live-batch button").forEach(x => x.classList.toggle("on", x === b));
    if (b.dataset.x) { document.querySelectorAll("#live-speed button").forEach(x => x.classList.toggle("on", x === b)); api({ cmd: "speed", x: Number(b.dataset.x) }); }
  });
  const bA = $("burner-auto"), bS = $("burner");
  bA.onchange = () => { bS.disabled = bA.checked; api({ cmd: "burner", pct: bA.checked ? null : Number(bS.value) }); };
  bS.oninput = () => api({ cmd: "burner", pct: Number(bS.value) });
  const fA = $("fan-auto"), fS = $("fan");
  fA.onchange = () => { fS.disabled = fA.checked; api({ cmd: "fan", hz: fA.checked ? null : Number(fS.value) }); };
  fS.oninput = () => api({ cmd: "fan", hz: Number(fS.value) });
  if (store.get("tab", "part") === "live") showTab("live");
})();

// ---------------------------------------------------------------- help, theme, keys
const help = $("help");
const openHelp = () => help.classList.add("on");
const closeHelp = () => { help.classList.remove("on"); store.set("helpSeen", true); };
$("btn-help").onclick = openHelp;
$("help-close").onclick = closeHelp;
help.addEventListener("click", e => { if (e.target === help) closeHelp(); });
if (!store.get("helpSeen", false)) openHelp();
const THEMES = ["auto", "light", "dark"];
function applyTheme(t) {
  if (t === "auto") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  $("btn-theme").title = `Theme: ${t} (click to change)`;
}
let theme = store.get("theme", "auto"); applyTheme(theme);
$("btn-theme").onclick = () => { theme = THEMES[(THEMES.indexOf(theme) + 1) % 3]; store.set("theme", theme); applyTheme(theme); };
document.addEventListener("keydown", e => {
  if (e.target.closest("input, select, textarea")) return;
  if (help.classList.contains("on")) { if (e.key === "Escape" || e.key === "Enter") closeHelp(); return; }
  const k = e.key.toLowerCase();
  if (k === "h" || k === "?") openHelp();
  else if (k === "escape") select(null);
  else if (k === "f" && selected) frameBox(boxOf([selected.name]));
  else if (k === "x") { $("ov-xray").click(); }
  else if ("123456".includes(k) && k) setView(["iso", "front", "left", "right", "back", "top"][Number(k) - 1]);
});

// ---------------------------------------------------------------- perf (?perf) + test hooks
const perfEl = $("perf"), frameMs = [];
if (PERF) perfEl.style.display = "block";
window.__twin = { parts, state, select: n => select(parts.get(n)), setView, applyColors, frameMs, pick, applyVisibility, frameBox, boxOf, VIEWS,
  info: () => ({ calls: renderer.info.render.calls, tris: renderer.info.render.triangles, parts: parts.size,
    meshes: meshCount, batches: Object.keys(batches) }) };

// ---------------------------------------------------------------- go
applyVisibility(); applyColors(); renderLegend(); resize(); setBackground(); setView("iso", 0);
{ const deep = parts.get(new URLSearchParams(location.search).get("part") ?? ""); if (deep) { select(deep, true); } }
if (new URLSearchParams(location.search).get("show") === "inside-drum") showInsideDrum(0);
if (new URLSearchParams(location.search).get("show") === "housing") showHousing(0);
const clock = new THREE.Clock();
let flowPhase = 0, sinceAnim = 0, cfdT = 0;
const ANIM_DT = 1 / 30;                                   // overlay animations alone run at 30 fps
renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.1);
  sinceAnim += dt;
  if (tween) {
    const a = Math.min(1, (performance.now() - tween.t0) / Math.max(tween.dur, 1)), e = a < .5 ? 2 * a * a : 1 - (-2 * a + 2) ** 2 / 2;
    camera.position.lerpVectors(tween.p0, tween.p1, e); controls.target.lerpVectors(tween.q0, tween.q1, e);
    if (a >= 1) tween = null;
    dirty = true;
  }
  if (controls.update()) dirty = true;
  const animDrum = live.on && liveFrame(dt);
  const flowRate = live.on ? Math.max(0, live.s.scfm ?? 0) / 50 : 1;
  flowPhase += dt * flowRate; cfdT += dt;
  const overlayAnim = (airGroup.visible && flowRate > 0) || cfdGroup.visible;
  if (!(dirty || animDrum || (overlayAnim && sinceAnim >= ANIM_DT))) return;
  if (airGroup.visible) animateFlows(flowPhase);
  animateCFD(cfdT);
  const t0 = performance.now();
  renderer.render(scene, camera);
  for (const lab of nameGroup.children) lab.visible = isVisible(lab.userData.part) && !state.only;
  for (const g of [nameGroup, sensorGroup, bedGroup]) {
    if (g.visible) labels.render(g, camera);
    else if (g.userData.labelsShown) g.traverse(o => { if (o.isCSS2DObject) o.element.style.display = "none"; });
    if (g.visible && !g.userData.labelsShown) g.traverse(o => { if (o.isCSS2DObject) o.element.style.display = ""; });
    g.userData.labelsShown = g.visible;
  }
  const ms = performance.now() - t0;
  frameMs.push(ms); if (frameMs.length > 120) frameMs.shift();
  if (PERF) {
    const avg = frameMs.reduce((a, b) => a + b, 0) / frameMs.length;
    perfEl.textContent = `render ${avg.toFixed(1)} ms · ${renderer.info.render.calls} draw calls · ${(renderer.info.render.triangles / 1000).toFixed(0)}k tris`;
  }
  dirty = false; sinceAnim = 0;
});
