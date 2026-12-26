/** Connects the cockpit to the 3D world: settings, route, junctions, readouts and the scene. */
import { SECTIONS, ROUTE_PRESETS, sampleSection } from '../core/nordmarken-route.js';
import { WorldRide } from '../core/world-ride.js';
import { defaultGraphics, sanitizeWorldSettings } from '../core/world-settings.js';
import { $, showToast, state } from './state.js';

const STORAGE_KEY = 'robur.world3d';
const TURN_ARROWS = { left: '←', straight: '↑', right: '→' };

const world = {
  settings: sanitizeWorldSettings(null, { enabled: false, quality: 'low' }),
  ride: new WorldRide(),
  scene: null,
  sceneReady: false,
  sample: {},
  onModeChange: () => {},
  junctionKey: '',
  map: null,
};

export const isWorldOn = () => world.settings.enabled;
export const getWorldRide = () => world.ride;
export const getWorldScene = () => world.scene;

const decimal = (value, digits = 1) => value.toFixed(digits).replace('.', ',').replace(/^-/, '−');
export const formatGrade = (pct) => `${decimal(Math.abs(pct) < 0.05 ? 0 : pct)} %`;

function graphicsCardName() {
  const gl = document.createElement('canvas').getContext('webgl2', {
    powerPreference: 'high-performance',
  });
  if (!gl) return '';
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const name = gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return name;
}

function loadSettings() {
  let stored = null;
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY));
  } catch {
    // Damaged or blocked storage: use the defaults
  }
  const known = typeof stored?.enabled === 'boolean';
  return sanitizeWorldSettings(
    stored,
    known ? { enabled: false, quality: 'medium' } : defaultGraphics(graphicsCardName())
  );
}

function saveSettings() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(world.settings));
  } catch {
    // The choice then lasts until the app is closed
  }
}

/* ---------- The ride ---------- */

/** A new workout starts at the beginning of the chosen route. */
export function resetWorldRide() {
  world.ride.restart(world.settings.routeId);
  world.sample = {};
}

/** Moves the rider one second. The road decides the speed, both in ERG and in free riding. */
export function rideWorldSecond(sample) {
  if (!isWorldOn()) return sample;
  const { speedKmh } = world.ride.tick({
    watts: sample.powerWatts || 0,
    weightKg: state.settings.weightKg,
  });
  world.sample = sample;
  return { ...sample, speedKmh };
}

export function turnInWorld(step) {
  if (!isWorldOn() || !world.ride.nav.junction) return;
  world.ride.nav.stepTurn(step);
  refreshWorldUi();
}

/* ---------- The picture ---------- */

function sceneState() {
  const { powerWatts = 0, cadenceRpm = null } = world.sample;
  return {
    ride: world.ride,
    running: state.engine?.getState().status === 'running',
    tickAgeSec: (performance.now() - state.lastTickWallMs) / 1000,
    // Some trainers send no cadence: then the legs turn at a normal pace
    cadenceRpm: cadenceRpm ?? (powerWatts > 10 ? 85 : 0),
  };
}

function removeScene() {
  world.scene?.dispose();
  world.scene = null;
  world.sceneReady = false;
}

function giveUp(err) {
  console.warn('3D world unavailable:', err);
  removeScene();
  world.settings.enabled = false; // Not stored: next start tries again
  showToast('3D-världen kunde inte visas på den här datorn. Du kan cykla vidare utan 3D.', true);
  applySettings();
}

async function loadScene() {
  const stage = $('world-stage');
  stage.dataset.state = 'loading';
  let scene = null;
  try {
    const { NordmarkenScene } = await import('./world3d/scene.js');
    if (world.scene || !shouldShowScene()) return;
    scene = new NordmarkenScene(stage, { quality: world.settings.quality, getState: sceneState });
    world.scene = scene;
    scene.onLost = () => giveUp(new Error('WebGL context lost'));
    await scene.load((message) => {
      $('world-loading-text').textContent = message;
    });
    if (world.scene !== scene) return; // Turned off or replaced meanwhile
    world.sceneReady = true;
    stage.dataset.state = 'ready';
    syncScene();
  } catch (err) {
    if (scene === world.scene) giveUp(err);
  }
}

const shouldShowScene = () => isWorldOn() && $('view-cockpit').classList.contains('active');

/** Loads the scene when it is first needed, and lets it rest while another view is open. */
export function syncScene() {
  if (!isWorldOn()) removeScene();
  else if (world.sceneReady) shouldShowScene() ? world.scene.start() : world.scene.stop();
  else if (shouldShowScene() && !world.scene) void loadScene();
}

function applySettings() {
  const { enabled, quality, routeId } = world.settings;
  $('view-cockpit').classList.toggle('world-on', enabled);
  $('world-stage').classList.toggle('hidden', !enabled);
  $('world-hud').classList.toggle('hidden', !enabled);
  $('world-options').classList.toggle('hidden', !enabled);
  $('btn-world-toggle').setAttribute('aria-pressed', String(enabled));
  $('btn-world-toggle').textContent = enabled ? '3D-värld: PÅ' : '3D-värld: AV';
  $('sel-world-quality').value = quality;
  $('sel-world-route').value = routeId;
  syncScene();
  world.onModeChange();
}

/* ---------- Readouts ---------- */

function roadPoints(section, n) {
  return Array.from({ length: n + 1 }, (_, i) => sampleSection(section, (i / n) * section.lengthM));
}

function drawMap() {
  const canvas = $('world-map');
  const ctx = canvas.getContext('2d');
  if (!world.map) {
    const roads = SECTIONS.map((s) => ({ s, pts: roadPoints(s, 90) }));
    const all = roads.flatMap((r) => r.pts);
    const xs = all.map((p) => p.x);
    const zs = all.map((p) => p.z);
    const [x0, z0] = [Math.min(...xs), Math.min(...zs)];
    const k = Math.min((canvas.width - 20) / (Math.max(...xs) - x0), (canvas.height - 20) / (Math.max(...zs) - z0));
    const at = (p) => [10 + (p.x - x0) * k, 10 + (p.z - z0) * k];
    world.map = { at, roads: roads.map((r) => ({ s: r.s, pts: r.pts.map(at) })) };
  }
  const { at, roads } = world.map;
  const { nav } = world.ride;
  const line = (pts, colour, width) => {
    ctx.strokeStyle = colour;
    ctx.lineWidth = width;
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();
  };
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.lineJoin = 'round';
  for (const r of roads) line(r.pts, 'rgba(255,255,255,.4)', 2.5);
  // The road ridden now and the one that comes next
  for (const leg of nav.legs.filter((l) => l.endM >= nav.odoM).slice(0, 2)) {
    const road = roads.find((r) => r.s === leg.section);
    line(road.pts, leg === nav.leg ? '#22d3ee' : 'rgba(34,211,238,.55)', 4.5);
  }
  const [x, y] = at(nav.position);
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#ea580c';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.arc(x, y, 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

function refreshJunction() {
  const panel = $('world-junction');
  const junction = world.ride.nav.junction;
  panel.classList.toggle('hidden', !junction);
  if (!junction) {
    world.junctionKey = '';
    return;
  }
  $('world-junction-title').textContent = `${junction.name} om ${Math.max(0, Math.round(junction.distanceM / 10) * 10)} m`;
  const list = $('world-junction-options');
  const key = junction.options.map((o) => `${o.turn}${o.sectionId}`).join();
  if (key !== world.junctionKey) {
    // Rebuilt only for a new junction, so that a click is never lost to the 1 Hz update
    world.junctionKey = key;
    list.replaceChildren(
      ...junction.options.map((o, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'turn-btn';
        btn.dataset.turn = o.turn;
        const arrow = document.createElement('span');
        arrow.className = 'turn-arrow';
        arrow.textContent = TURN_ARROWS[o.turn];
        const road = document.createElement('strong');
        road.textContent = o.road;
        const info = document.createElement('small');
        const climb = Math.round(o.climbM);
        info.textContent = `mot ${o.towards} · ${decimal(o.km)} km · ${climb < 0 ? '−' : '+'}${Math.abs(climb)} m`;
        btn.append(arrow, road, info);
        btn.addEventListener('click', () => {
          world.ride.nav.chooseTurn(i);
          refreshWorldUi();
        });
        return btn;
      })
    );
  }
  [...list.children].forEach((btn, i) => btn.setAttribute('aria-pressed', String(i === junction.selected)));
}

export function refreshWorldUi() {
  if (!isWorldOn()) return;
  const { nav } = world.ride;
  const { gradePct, elevM } = nav.position;
  const status = state.engine?.getState().status;
  $('sel-world-route').disabled = status === 'running' || status === 'paused';
  $('world-road').textContent = nav.roadName;
  $('world-grade').textContent = formatGrade(gradePct);
  $('world-grade').dataset.steep = gradePct > 8 ? 'very' : gradePct > 4 ? 'some' : 'no';
  $('world-elevation').textContent = `${Math.round(elevM)} m ö.h.`;
  $('world-left').textContent = `${decimal(Math.max(0, nav.leg.endM - nav.odoM) / 1000)} km kvar på vägen`;
  $('world-bend').textContent = nav.bend ? `Kurva ${nav.bend} av 21` : '';
  $('road-grade-readout').textContent = formatGrade(world.ride.trainerGradePct);
  refreshJunction();
  drawMap();
}

/* ---------- Start ---------- */

export function initWorld({ onModeChange }) {
  world.onModeChange = onModeChange;
  world.settings = loadSettings();

  const select = $('sel-world-route');
  for (const [kind, label] of [['tour', 'Turer'], ['road', 'Vägar']]) {
    const group = document.createElement('optgroup');
    group.label = label;
    for (const p of ROUTE_PRESETS.filter((r) => r.kind === kind)) {
      group.append(new Option(`${p.name} (${decimal(p.km)} km)`, p.id));
    }
    select.append(group);
  }
  select.addEventListener('change', () => {
    world.settings.routeId = select.value;
    saveSettings();
    resetWorldRide();
    refreshWorldUi();
    select.blur(); // Gives the keyboard back to the cockpit
  });
  $('sel-world-quality').addEventListener('change', (e) => {
    world.settings.quality = e.target.value;
    saveSettings();
    removeScene();
    syncScene();
    e.target.blur();
  });
  $('btn-world-toggle').addEventListener('click', () => {
    world.settings.enabled = !world.settings.enabled;
    saveSettings();
    applySettings();
  });
  resetWorldRide();
  applySettings();
}
