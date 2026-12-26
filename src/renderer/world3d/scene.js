/** The 3D view of a ride through Nordmarken. Loaded only when the rider has turned 3D on. */
import { NordmarkenGround } from '../../core/nordmarken-ground.js';
import { SmoothRider, pathPose } from '../../core/ride-view.js';
import { loadHuman, makeCyclist } from './cyclist.js';
import { Forest } from './forest.js';
import { QUALITY } from './quality.js';
import { addScenery } from './scenery.js';
import { HAZE_COLOUR, SUN_DIRECTION, createSky } from './sky.js';
import { TERRAIN_SPAN_M, Terrain } from './terrain.js';
import * as THREE from './three.js';

const LANE_M = 1.35; // The rider keeps to the right
const WHEEL_RADIUS_M = 0.34;
const CAMERA_BACK_M = 5.3;
const CAMERA_UP_M = 2.0;

let sharedGround = null; // Takes about a second to build, and is the same for every quality
const breathe = () => new Promise((r) => setTimeout(r, 0));

export class NordmarkenScene {
  /**
   * @param {HTMLElement} host element that the picture fills
   * @param {{quality: string, getState: () => object}} options getState returns
   *   { ride, tickAgeSec, running, cadenceRpm } every frame
   */
  constructor(host, { quality = 'medium', getState }) {
    this.host = host;
    this.quality = QUALITY[quality] || QUALITY.medium;
    this.getState = getState;
    this.view = new SmoothRider();
    this.seconds = 0;
    this.phase = 0.6;
    this.cadence = 0;
    this.stand = 0;
    this.heading = 0;
    this.slope = 0;
    this.frames = 0;
    this.drawn = 0;
    this.scale = 1;
    this.frameMs = 16;
    this.disposed = false;
    this.playing = false;
  }

  async load(onProgress = () => {}) {
    onProgress('Bygger landskapet…');
    await breathe();
    sharedGround ||= new NordmarkenGround();
    const ground = (this.ground = sharedGround);
    if (this.disposed) return;

    const q = this.quality;
    const shadows = q.shadowMap > 0;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'world-canvas';
    this.host.prepend(this.canvas);
    const renderer = (this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: q.antialias,
      powerPreference: 'high-performance',
    }));
    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      if (!this.disposed) this.onLost?.();
    });
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.92;
    renderer.shadowMap.enabled = shadows;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const scene = (this.scene = new THREE.Scene());
    scene.fog = new THREE.FogExp2(HAZE_COLOUR, 0.000062);
    this.camera = new THREE.PerspectiveCamera(58, 16 / 9, 0.35, 42000);
    this.sky = createSky(q.clouds);
    this._addLight(shadows);
    this._addReflections();
    scene.add(this.sky);

    onProgress('Bygger vägar och byar…');
    await breathe();
    this.terrain = new Terrain(ground, scene, { detail: q.terrainDetail, receiveShadow: shadows });
    this.scenery = addScenery(scene, ground, {
      shadows,
      span: TERRAIN_SPAN_M,
      rockMaterial: this.terrain.rockMaterial,
    });
    await breathe();
    this.forest = new Forest(ground, scene, q, shadows);
    this.forest.bakeDistantTrees(renderer);

    onProgress('Klär på cyklisten…');
    const human = await loadHuman(new URL('./assets/rider.gltf', import.meta.url).href);
    await breathe();
    if (this.disposed) return;
    this.cyclist = makeCyclist(human);
    scene.add(this.cyclist.root);

    onProgress('Planterar skogen…');
    this._resize();
    this._place(0);
    // Everything close to the rider is ready before the first picture
    for (let i = 0; i < 400 && !this.disposed; i++) {
      const { x, z } = this.camera.position;
      this.terrain.update(x, z, 25);
      this.forest.update(x, z, 0, 25);
      if (!this.terrain.busy && !this.forest.busy) break;
      await breathe();
    }
    if (this.disposed) return;
    this._observer = new ResizeObserver(() => this._resize());
    this._observer.observe(this.host);
  }

  _addLight(shadows) {
    this.scene.add(new THREE.HemisphereLight('#c4d9ee', '#59603f', 1.55));
    const sun = (this.sun = new THREE.DirectionalLight('#fff0d6', 3.1));
    sun.castShadow = shadows;
    if (shadows) {
      sun.shadow.mapSize.setScalar(this.quality.shadowMap);
      Object.assign(sun.shadow.camera, { left: -48, right: 48, top: 48, bottom: -48, near: 1, far: 320 });
      sun.shadow.bias = -0.0004;
      sun.shadow.normalBias = 0.03;
    }
    this.scene.add(sun, sun.target);
  }

  _addReflections() {
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const world = new THREE.Scene();
    world.add(this.sky);
    this.scene.environment = pmrem.fromScene(world, 0, 1, 2000).texture;
    this.scene.environmentIntensity = 0.45;
    pmrem.dispose();
  }

  _resize() {
    const w = Math.max(1, this.host.clientWidth);
    const h = Math.max(1, this.host.clientHeight);
    const ratio = Math.min(window.devicePixelRatio || 1, this.quality.maxPixelRatio) * this.scale;
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // Wide screens keep a natural height of view, narrow ones a useful width
    this.camera.fov = w / h > 1.4 ? 55 : 66;
    // Moved up a little: the panels at the bottom must not hide the legs
    this.camera.setViewOffset(w, h, 0, h * 0.075, w, h);
  }

  _place(dt) {
    const { ride, tickAgeSec, running, cadenceRpm } = this.getState();
    const { nav } = ride;
    this.view.step(dt, { odoM: nav.odoM, tickAgeSec, running });
    const odo = this.view.odoM;
    const p = pathPose(nav, odo);
    const wheel = { x: p.x - p.tz * LANE_M, y: p.y + 0.01, z: p.z + p.tx * LANE_M };

    // Legs turn with the real cadence and rest when the rider coasts or pauses
    const cadence = running ? cadenceRpm : 0;
    this.cadence += (cadence - this.cadence) * (1 - Math.exp(-dt * 3));
    if (this.cadence < 1) this.cadence = 0;
    this.phase = (this.phase + (this.cadence / 60) * Math.PI * 2 * dt) % (Math.PI * 2);
    const up = running && ride.standsUp({ gradePct: p.gradePct, cadenceRpm: this.cadence }) ? 1 : 0;
    this.stand += (up - this.stand) * (1 - Math.exp(-dt * 2.4));

    const c = this.cyclist;
    c.place({ ...wheel, tx: p.tx, tz: p.tz, grade: p.slope, curve: p.curve }, this.view.speedMps);
    c.setPhase(this.phase, { st: this.stand, sway: this.cadence > 5 ? 1 : 0.2, look: 0.05 * Math.sin(this.seconds * 0.7) });
    c.roll((odo / WHEEL_RADIUS_M) % (Math.PI * 2));

    // The camera stays behind the rider and swings softly into bends, also hairpins
    const ahead = pathPose(nav, odo + 9);
    const heading = Math.atan2(p.tx + ahead.tx * 0.7, p.tz + ahead.tz * 0.7);
    const jumped = Math.hypot(p.x - this.camera.position.x, p.z - this.camera.position.z) > 60;
    const ease = jumped || dt === 0 ? 1 : 1 - Math.exp(-dt * 2.2);
    const turn = heading - this.heading;
    this.heading += Math.atan2(Math.sin(turn), Math.cos(turn)) * ease;
    this.slope += (p.slope - this.slope) * ease;
    const hx = Math.sin(this.heading);
    const hz = Math.cos(this.heading);
    const centre = LANE_M * 0.55; // Slightly left of the rider, so that the road ahead is seen
    const eye = this.camera.position.set(
      p.x - p.tz * centre - hx * CAMERA_BACK_M,
      0,
      p.z + p.tx * centre - hz * CAMERA_BACK_M
    );
    eye.y = Math.max(
      p.y - this.slope * CAMERA_BACK_M + CAMERA_UP_M,
      this.ground.height(eye.x, eye.z) + 1.1
    );
    this.camera.lookAt(
      p.x - p.tz * centre + hx * 10,
      p.y + this.slope * 10 + 1.25,
      p.z + p.tx * centre + hz * 10
    );
    this.sky.position.copy(eye);

    // The shadow box follows in whole texels, otherwise shadow edges shimmer
    const step = 96 / (this.quality.shadowMap || 1024);
    const snap = (v) => Math.round(v / step) * step;
    this.sun.target.position.set(snap(p.x + p.tx * 26), snap(p.y), snap(p.z + p.tz * 26));
    this.sun.position.copy(this.sun.target.position).addScaledVector(SUN_DIRECTION, 160);
  }

  /** Lowers the resolution a step when the computer cannot keep up, and raises it again. */
  _adapt(dt) {
    this.frameMs += (Math.min(100, dt * 1000) - this.frameMs) * 0.03;
    if (++this.frames % 90 !== 0) return;
    const before = this.scale;
    if (this.frameMs > 21) this.scale = Math.max(this.quality.minScale, this.scale - 0.1);
    else if (this.frameMs < 17.2 && this.scale < 1) this.scale = Math.min(1, this.scale + 0.05);
    if (this.scale !== before) this._resize();
  }

  /** Draws one picture, `dt` seconds after the previous one. */
  render(dt) {
    this.seconds += dt;
    this._place(dt);
    const { x, z } = this.camera.position;
    this.terrain.update(x, z, 2.5);
    this.forest.update(x, z, this.seconds, 1.5);
    this.scenery.waterTime.value = this.seconds;
    if (this.drawn++ % 30 === 0) this.scenery.update(x, z);
    this.sky.material.uniforms.time.value = this.seconds;
    this.renderer.render(this.scene, this.camera);
  }

  start() {
    if (this.playing || this.disposed) return;
    this.playing = true;
    let last = performance.now();
    const loop = (now) => {
      if (!this.playing) return;
      this._request = requestAnimationFrame(loop);
      const dt = Math.max(0, Math.min(0.1, (now - last) / 1000));
      last = now;
      this.render(dt);
      this._adapt(dt);
    };
    this._request = requestAnimationFrame(loop);
  }

  stop() {
    this.playing = false;
    cancelAnimationFrame(this._request);
  }

  dispose() {
    this.stop();
    this.disposed = true;
    this._observer?.disconnect();
    this.scene?.traverse((o) => {
      o.geometry?.dispose();
      for (const m of [o.material].flat()) {
        m?.map?.dispose();
        m?.normalMap?.dispose();
        m?.dispose();
      }
    });
    this.forest?.target?.dispose();
    this.renderer?.dispose();
    this.renderer?.forceContextLoss();
    this.canvas?.remove();
  }
}
