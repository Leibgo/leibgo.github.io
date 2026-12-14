/* A five-a-side match on a floating sky island. A small stadium, four covered
   stands, floodlights and a 3D crowd sit on top of the island; below it the rock
   tapers into a cloud sea. The whole diorama is built with Three.js: the match
   always ends 2-1 to the blue team, then the captain lifts a trophy. Lighting,
   sky, clouds and the stadium glow follow the page's light/dark mode. */
import * as THREE from './three.module.min.js';

const canvas = document.querySelector('canvas[data-pitch]');
if (canvas) boot(canvas);

function boot(canvas) {
  const stack = canvas.closest('[data-pitch-stage]') || canvas.parentElement;
  const slide = canvas.closest('.hero-slide');
  const hud = {
    blue: document.querySelector('[data-score-blue]'),
    red: document.querySelector('[data-score-red]'),
    clock: document.querySelector('[data-pitch-clock]'),
    state: document.querySelector('[data-pitch-state]'),
  };
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
  } catch {
    stack.classList.add('is-fallback');
    if (slide) slide.classList.add('is-fallback');
    if (hud.state) hud.state.textContent = '需要 WebGL';
    return;
  }

  // ---------- pitch logic coordinates -> diorama metres ----------
  const PW = 40;
  const PH = 26;
  const PITCH_W = 30;
  const PITCH_D = 18;
  const SX = PITCH_W / PW;
  const SZ = PITCH_D / PH;
  const toWX = x => (x - PW / 2) * SX;
  const toWZ = y => (y - PH / 2) * SZ;
  const GROUND = 0.035;
  const GOAL_HALF = 2.15;
  const GOAL_H = 2.02;
  const GOAL_DEPTH = 1.15;
  const TAU = Math.PI * 2;

  // ---------- deterministic random ----------
  let seed = 20261214;
  const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const vrand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const rr = (a, b) => a + (b - a) * vrand();
  const pick = list => list[(vrand() * list.length) | 0];
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, x) => {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const lerpAngle = (a, b, t) => {
    let d = (b - a) % TAU;
    if (d > Math.PI) d -= TAU;
    if (d < -Math.PI) d += TAU;
    return a + d * t;
  };

  // ---------- renderer / camera ----------
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xd7eaff, 92, 330);
  const camera = new THREE.PerspectiveCamera(28, 2, 0.1, 600);
  const CAM_TARGET = new THREE.Vector3(0, -2.8, 0);
  const CEREMONY_TARGET = new THREE.Vector3(0, -0.6, 0);
  const CAM = { az: 0.655, el: 0.48, fitWide: 82, fitNarrow: 38, fitHigh: 40.5, fitHighNarrow: 35 };
  const camDir = new THREE.Vector3();
  const camTarget = new THREE.Vector3();

  function fitFor(aspect) {
    // Narrow cards crop the island rim rather than shrinking the stadium to dust.
    const fitW = lerp(CAM.fitNarrow, CAM.fitWide, smooth(1.15, 1.95, aspect));
    const fitH = lerp(CAM.fitHighNarrow, CAM.fitHigh, smooth(1.0, 1.7, aspect));
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
    return Math.max(fitW / (2 * tanHalf * aspect), fitH / (2 * tanHalf));
  }

  function fitCamera() {
    const aspect = camera.aspect || 2;
    camDir.set(Math.sin(CAM.az) * Math.cos(CAM.el), Math.sin(CAM.el), Math.cos(CAM.az) * Math.cos(CAM.el));
    camera.position.copy(CAM_TARGET).addScaledVector(camDir, fitFor(aspect));
    camera.lookAt(CAM_TARGET);
  }

  // ---------- canvas texture helpers ----------
  const makeCanvas = (w, h) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  };
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  function canvasTexture(source, srgb = true) {
    const texture = new THREE.CanvasTexture(source);
    if (srgb) texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = Math.min(8, maxAniso);
    return texture;
  }

  // Soft radial glow, reused for the sun, floodlights and lamps.
  const glowTexture = (() => {
    const c = makeCanvas(128, 128);
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.18, 'rgba(255,255,255,.72)');
    grad.addColorStop(0.45, 'rgba(255,255,255,.24)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
    return canvasTexture(c);
  })();

  // Soft cloud texture used for mist around the waterfall.
  const mistTexture = (() => {
    const c = makeCanvas(128, 64);
    const g = c.getContext('2d');
    for (let i = 0; i < 14; i += 1) {
      const x = 20 + vrand() * 88;
      const y = 22 + vrand() * 26;
      const r = 14 + vrand() * 24;
      const grad = g.createRadialGradient(x, y, 0, x, y, r);
      grad.addColorStop(0, 'rgba(255,255,255,.24)');
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, 128, 64);
    }
    return canvasTexture(c);
  })();

  // ---------- shared textures ----------
  function makeGrassNoise() {
    const c = makeCanvas(256, 256);
    const g = c.getContext('2d');
    g.fillStyle = 'rgb(238,242,229)';
    g.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 2600; i += 1) {
      const shade = 180 + ((vrand() * 70) | 0);
      g.fillStyle = `rgba(${shade - 18},${shade},${shade - 36},${0.16 + vrand() * 0.28})`;
      g.fillRect(vrand() * 256, vrand() * 256, 1 + vrand() * 2, 1 + vrand() * 4);
    }
    for (let i = 0; i < 22; i += 1) {
      g.strokeStyle = `rgba(255,255,244,${0.015 + vrand() * 0.03})`;
      g.lineWidth = 2 + vrand() * 3;
      g.beginPath();
      const x = vrand() * 256;
      g.moveTo(x, 0);
      g.lineTo(x + 6, 256);
      g.stroke();
    }
    const texture = canvasTexture(c);
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(9, 9);
    return texture;
  }
  const grassNoise = makeGrassNoise();

  function makePitchTexture() {
    const W = 2048;
    const H = Math.round(W * (PITCH_D / PITCH_W));
    const c = makeCanvas(W, H);
    const g = c.getContext('2d');
    const ppm = W / PITCH_W;
    const X = x => (x + PITCH_W / 2) * ppm;
    const Z = z => (z + PITCH_D / 2) * ppm;
    // mowing stripes, two layers so the turf reads like a checker
    for (let i = 0; i < 15; i += 1) {
      g.fillStyle = i % 2 ? '#3a8546' : '#2f753c';
      g.fillRect((i / 15) * W, 0, W / 15 + 1, H);
    }
    for (let i = 0; i < 7; i += 1) {
      g.fillStyle = i % 2 ? 'rgba(255,255,255,.035)' : 'rgba(0,0,0,.045)';
      g.fillRect(0, (i / 7) * H, W, H / 7 + 1);
    }
    // grass blades and worn patches
    for (let i = 0; i < 9000; i += 1) {
      const light = vrand() < 0.5;
      g.fillStyle = light ? `rgba(220,245,170,${0.03 + vrand() * 0.06})` : `rgba(0,25,5,${0.03 + vrand() * 0.06})`;
      g.fillRect(vrand() * W, vrand() * H, 1 + vrand() * 2, 2 + vrand() * 4);
    }
    for (let i = 0; i < 16; i += 1) {
      const x = vrand() * W;
      const y = vrand() * H;
      const rad = 40 + vrand() * 100;
      const grad = g.createRadialGradient(x, y, 0, x, y, rad);
      grad.addColorStop(0, vrand() < 0.5 ? 'rgba(214,195,143,.10)' : 'rgba(26,70,30,.12)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grad;
      g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
    }
    g.lineCap = 'butt';
    g.strokeStyle = 'rgba(247,250,238,.96)';
    g.lineWidth = 7;
    const line = (x1, z1, x2, z2) => {
      g.beginPath();
      g.moveTo(X(x1), Z(z1));
      g.lineTo(X(x2), Z(z2));
      g.stroke();
    };
    const rect = (x1, z1, x2, z2) => {
      g.strokeRect(X(x1), Z(z1), X(x2) - X(x1), Z(z2) - Z(z1));
    };
    const arc = (x, z, r, start, end) => {
      g.beginPath();
      g.arc(X(x), Z(z), r * ppm, start, end);
      g.stroke();
    };
    const bx = PITCH_W / 2 - 0.16;
    const bz = PITCH_D / 2 - 0.16;
    rect(-bx, -bz, bx, bz);
    line(0, -bz, 0, bz);
    g.beginPath();
    g.arc(X(0), Z(0), 2.35 * ppm, 0, TAU);
    g.stroke();
    g.fillStyle = 'rgba(247,250,238,.96)';
    g.beginPath();
    g.arc(X(0), Z(0), 0.13 * ppm, 0, TAU);
    g.fill();
    for (const side of [-1, 1]) {
      const gx = side * bx;
      const toward = -side;
      // penalty area, goal area and penalty spot
      rect(gx, -4.9, gx + toward * 4.5, 4.9);
      rect(gx, -2.7, gx + toward * 1.7, 2.7);
      const spotX = gx + toward * 3.1;
      g.beginPath();
      g.arc(X(spotX), Z(0), 0.09 * ppm, 0, TAU);
      g.fill();
      g.save();
      g.beginPath();
      if (side > 0) g.rect(0, 0, X(gx - 4.5), H);
      else g.rect(X(gx + 4.5), 0, W - X(gx + 4.5), H);
      g.clip();
      if (side > 0) arc(spotX, 0, 2.15, Math.PI * 0.5, Math.PI * 1.5);
      else arc(spotX, 0, 2.15, -Math.PI * 0.5, Math.PI * 0.5);
      g.restore();
      // corner arcs, each sweeping into the field
      const starts = side > 0 ? [Math.PI * 0.5, Math.PI] : [0, Math.PI * 1.5];
      for (let ci = 0; ci < 2; ci += 1) {
        g.beginPath();
        g.arc(X(gx), Z(ci === 0 ? -bz : bz), 0.62 * ppm, starts[ci], starts[ci] + Math.PI / 2);
        g.stroke();
      }
    }
    // wear over the paint
    for (let i = 0; i < 1500; i += 1) {
      g.fillStyle = `rgba(52,116,62,${0.05 + vrand() * 0.1})`;
      const px = vrand() * W;
      const py = vrand() * H;
      if (vrand() < 0.55) g.fillRect(px, py, 2 + vrand() * 5, 1 + vrand() * 3);
    }
    return canvasTexture(c);
  }
  const pitchTexture = makePitchTexture();

  function makeBallTexture() {
    const W = 512;
    const H = 256;
    const c = makeCanvas(W, H);
    const g = c.getContext('2d');
    g.fillStyle = '#f7f5ec';
    g.fillRect(0, 0, W, H);
    // subtle seam lines
    g.strokeStyle = 'rgba(90,94,96,.22)';
    g.lineWidth = 1;
    for (let i = 0; i < 6; i += 1) {
      g.beginPath();
      g.moveTo(0, i * 48);
      g.bezierCurveTo(140, i * 48 + 18, 360, i * 48 - 18, W, i * 48);
      g.stroke();
    }
    const pentagon = (u, v, r, rot = 0) => {
      g.beginPath();
      for (let i = 0; i < 5; i += 1) {
        const a = rot + (i / 5) * TAU;
        const x = u * W + Math.cos(a) * r;
        const y = v * H + Math.sin(a) * r * 0.85;
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.closePath();
      g.fill();
    };
    g.fillStyle = '#1c1f24';
    for (const [u, v, r] of [[0.5, 0.18, 30], [0.28, 0.43, 28], [0.72, 0.43, 28], [0.5, 0.68, 29], [0.06, 0.29, 22], [0.94, 0.29, 22], [0.06, 0.72, 22], [0.94, 0.72, 22], [0.5, 0.94, 22]]) pentagon(u, v, r, 0.3);
    const grad = g.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, 'rgba(255,255,255,.12)');
    grad.addColorStop(0.55, 'rgba(255,255,255,0)');
    grad.addColorStop(1, 'rgba(0,0,0,.13)');
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);
    return canvasTexture(c);
  }
  const ballTexture = makeBallTexture();

  function makeNetTexture() {
    const c = makeCanvas(128, 128);
    const g = c.getContext('2d');
    g.clearRect(0, 0, 128, 128);
    g.strokeStyle = 'rgba(246,249,244,.9)';
    g.lineWidth = 1.6;
    for (let i = 0; i <= 128; i += 16) {
      g.beginPath();
      g.moveTo(i, 0);
      g.lineTo(i, 128);
      g.stroke();
      g.beginPath();
      g.moveTo(0, i);
      g.lineTo(128, i);
      g.stroke();
    }
    const texture = canvasTexture(c);
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(5, 2.5);
    return texture;
  }
  const netTexture = makeNetTexture();

  // ---------- materials ----------
  const std = (color, extra = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.8, metalness: 0, ...extra });
  const meshMat = (color, extra = {}) => new THREE.MeshBasicMaterial({ color, toneMapped: false, ...extra });
  const grassMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: grassNoise,
    vertexColors: true,
    roughness: 1,
    metalness: 0,
    side: THREE.DoubleSide,
  });
  const rockMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.98,
    metalness: 0.02,
    flatShading: true,
    side: THREE.DoubleSide,
  });
  const soilMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 1,
    side: THREE.DoubleSide,
  });
  const pitchMaterial = std(0xffffff, { map: pitchTexture, roughness: 0.96 });
  const runoffMaterial = std(0x2f6037, { roughness: 1 });
  const concreteMaterial = std(0xc9c6bc, { roughness: 0.92 });
  const aisleMaterial = std(0x9f9c93, { roughness: 0.95 });
  const seatBlueMaterial = std(0x254ca9, { roughness: 0.72 });
  const seatWhiteMaterial = std(0xe3e7eb, { roughness: 0.72 });
  const roofTopMaterial = std(0xe9edf0, { roughness: 0.48, metalness: 0.34 });
  const roofUnderMaterial = std(0x4a5260, { roughness: 0.8, metalness: 0.2, side: THREE.BackSide });
  const facadeMaterial = std(0x39424f, { roughness: 0.72, metalness: 0.28 });
  const ribMaterial = std(0xbfc5cb, { roughness: 0.5, metalness: 0.4 });
  const darkMetalMaterial = std(0x1d232c, { roughness: 0.55, metalness: 0.55 });
  const whitePostMaterial = std(0xf2f4f1, { roughness: 0.42, metalness: 0.14 });
  const netMaterial = new THREE.MeshBasicMaterial({
    map: netTexture, transparent: true, opacity: 0.62, depthWrite: false,
    side: THREE.DoubleSide, toneMapped: false,
  });
  const treeTrunkMaterial = std(0x664733, { roughness: 1 });
  const treeLeafMaterials = [std(0x2c5e37, { roughness: 0.95 }), std(0x376f41, { roughness: 0.95 }), std(0x24512f, { roughness: 0.95 })];
  const boulderMaterial = rockMaterial;
  const ballMaterial = std(0xffffff, { map: ballTexture, roughness: 0.46, metalness: 0.03 });
  const cloudMaterial = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0, emissive: 0x000000, emissiveIntensity: 0 });
  const stripMaterial = meshMat(0xe6c98d);
  const glassMaterial = meshMat(0x27456f);
  const poleLampMaterial = meshMat(0xfff4d2);
  const waterfallMaterial = meshMat(0xdff3ff, { transparent: true, opacity: 0.92, side: THREE.DoubleSide, depthWrite: false });
  const netWaterMaterial = new THREE.MeshStandardMaterial({ color: 0x3d9ce0, roughness: 0.18, metalness: 0.28, transparent: true, opacity: 0.9 });
  const goldMaterial = std(0xe6c25c, { roughness: 0.24, metalness: 0.88, emissive: 0x3a2606, emissiveIntensity: 0.5 });
  const goalGlowMaterial = new THREE.SpriteMaterial({ map: glowTexture, color: 0xffd58a, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, opacity: 0, toneMapped: false });
  const lampGlowMaterial = goalGlowMaterial.clone();

  // ---------- sky, sun and stars ----------
  const skyCanvas = makeCanvas(8, 256);
  const skyCtx = skyCanvas.getContext('2d');
  const skyTexture = canvasTexture(skyCanvas);
  skyTexture.wrapS = skyTexture.wrapT = THREE.ClampToEdgeWrapping;
  const skyDome = new THREE.Mesh(
    new THREE.SphereGeometry(270, 32, 18),
    new THREE.MeshBasicMaterial({ map: skyTexture, side: THREE.BackSide, depthWrite: false, fog: false, toneMapped: false }),
  );
  skyDome.renderOrder = -20;
  scene.add(skyDome);

  const sunGroup = new THREE.Group();
  sunGroup.position.set(-120, -20, -30);
  const sunCore = new THREE.Mesh(new THREE.SphereGeometry(4.2, 24, 16), meshMat(0xfff7e0));
  const sunHalo = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture, color: 0xffedc0, transparent: true, opacity: 0.96, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, fog: false }));
  sunHalo.scale.set(48, 48, 1);
  sunGroup.add(sunHalo, sunCore);
  scene.add(sunGroup);

  const starGeometry = new THREE.BufferGeometry();
  {
    const positions = [];
    for (let i = 0; i < 1100; i += 1) {
      const a = vrand() * TAU;
      const y = -0.28 + vrand() * 1.25;
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      const R = 228;
      positions.push(Math.cos(a) * r * R, y * R, Math.sin(a) * r * R);
    }
    starGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  }
  const starMaterial = new THREE.PointsMaterial({ color: 0xf2f6ff, size: 1.55, sizeAttenuation: true, transparent: true, opacity: 0, depthWrite: false, fog: false, blending: THREE.AdditiveBlending });
  const stars = new THREE.Points(starGeometry, starMaterial);
  stars.renderOrder = -15;
  scene.add(stars);

  // ---------- lights ----------
  const hemiLight = new THREE.HemisphereLight(0xe8f4ff, 0x70825a, 1.0);
  scene.add(hemiLight);
  const sunLight = new THREE.DirectionalLight(0xfff3da, 2.8);
  sunLight.position.set(27, 45, 21);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.left = -35;
  sunLight.shadow.camera.right = 35;
  sunLight.shadow.camera.top = 35;
  sunLight.shadow.camera.bottom = -35;
  sunLight.shadow.camera.near = 1;
  sunLight.shadow.camera.far = 110;
  sunLight.shadow.bias = -0.0004;
  sunLight.shadow.normalBias = 0.035;
  sunLight.shadow.radius = 3;
  scene.add(sunLight, sunLight.target);
  scene.add(new THREE.AmbientLight(0xffffff, 0.08));

  const floodLights = [];
  const spotSpecs = [
    [[-9, 7.15, -10.9], [4, 0, 0.5]],
    [[9, 7.15, 10.9], [-4, 0, -0.5]],
    [[16.7, 7.15, 4.6], [-4, 0, -2]],
    [[-16.7, 7.15, -4.6], [4, 0, 2]],
  ];
  for (const [position, target] of spotSpecs) {
    const light = new THREE.SpotLight(0xfff0d2, 0, 80, 0.9, 0.82, 1.75);
    light.position.set(...position);
    light.target.position.set(...target);
    scene.add(light, light.target);
    floodLights.push(light);
  }

  // ---------- helpers for custom geometry ----------
  function quadGeometry(points, uvs = [[0, 0], [1, 0], [1, 1], [0, 1]]) {
    const geometry = new THREE.BufferGeometry();
    const position = [];
    for (const p of points) position.push(p[0], p[1], p[2]);
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs.flat(), 2));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    geometry.computeVertexNormals();
    return geometry;
  }

  // ---------- floating island builder ----------
  function buildIsland({ rx, rz, depth, segments = 72, rocks = 17, plateau = true }) {
    const group = new THREE.Group();
    const rockTopY = -0.34;

    // top: radial grass grid, flat where the stadium sits, rolling off at the rim
    const rings = [0.24, 0.44, 0.62, 0.77, 0.88, 0.95, 1];
    const topPositions = [0, 0, 0];
    const topColors = [];
    const topUvs = [0.5, 0.5];
    const topIndices = [];
    const topColor = new THREE.Color();
    topColor.setHSL(0.285, 0.46, 0.34);
    topColors.push(topColor.r, topColor.g, topColor.b);
    for (let ri = 0; ri < rings.length; ri += 1) {
      const frac = rings[ri];
      for (let j = 0; j <= segments; j += 1) {
        const a = (j / segments) * TAU;
        const x = Math.cos(a) * rx * frac;
        const z = Math.sin(a) * rz * frac;
        const edge = Math.max(0, (frac - 0.9) / 0.1);
        const rim = edge * (0.16 + 0.1 * Math.sin(a * 7 + frac * 5));
        const y = plateau ? -rim : (1 - frac * frac) * 0.6 - rim * 0.4 + 0.12 * Math.sin(a * 3 + frac * 6) * frac;
        topPositions.push(x, y, z);
        const hue = 0.268 + 0.028 * (0.5 + 0.5 * Math.sin(a * 3 + frac * 9));
        const light = 0.30 + 0.09 * (0.5 + 0.5 * Math.sin(a * 5 - frac * 11)) - edge * 0.04;
        topColor.setHSL(hue, 0.44 + 0.08 * Math.sin(a * 2 + frac * 4), light);
        topColors.push(topColor.r, topColor.g, topColor.b);
        topUvs.push(x / (2 * rx) + 0.5, z / (2 * rz) + 0.5);
      }
    }
    for (let j = 0; j < segments; j += 1) topIndices.push(0, 1 + j + 1, 1 + j);
    for (let ri = 0; ri < rings.length - 1; ri += 1) {
      const rowA = 1 + ri * (segments + 1);
      const rowB = rowA + segments + 1;
      for (let j = 0; j < segments; j += 1) {
        const a0 = rowA + j;
        const a1 = rowA + j + 1;
        const b0 = rowB + j;
        const b1 = rowB + j + 1;
        topIndices.push(a0, a1, b1, a0, b1, b0);
      }
    }
    const topGeometry = new THREE.BufferGeometry();
    topGeometry.setAttribute('position', new THREE.Float32BufferAttribute(topPositions, 3));
    topGeometry.setAttribute('color', new THREE.Float32BufferAttribute(topColors, 3));
    topGeometry.setAttribute('uv', new THREE.Float32BufferAttribute(topUvs, 2));
    topGeometry.setIndex(topIndices);
    topGeometry.computeVertexNormals();
    const top = new THREE.Mesh(topGeometry, grassMaterial);
    top.receiveShadow = true;
    group.add(top);

    // rock underside: stacked rings narrowing to a point, faceted and coloured by strata
    const rockPositions = [];
    const rockColors = [];
    const rockPalette = ['#8e7963', '#77624f', '#6a5647', '#998169', '#5a4a3f', '#7f6a58'].map(hex => new THREE.Color(hex));
    const ringPoint = (t, a, j, last) => {
      const wobble = 1 + (0.065 * Math.sin(3 * a + 1.7 + t * 2.4) + 0.04 * Math.sin(5 * a - 2.1 * t + 0.4) + 0.028 * Math.sin(9 * a + 4.6 * t) + 0.018 * Math.sin(15 * a - 3.2 * t)) * (0.35 + 0.65 * t);
      const shrink = Math.max(0.018, 1 - 0.035 * t - 0.965 * Math.pow(t, 2.2));
      const radius = shrink * wobble * (1 + (last ? 0.03 * Math.sin(j * 2.1 + depth) : 0));
      const x = Math.cos(a) * rx * 1.012 * radius;
      const z = Math.sin(a) * rz * 1.012 * radius;
      const y = last ? rockTopY : rockTopY - depth * t + Math.sin(a * 3.2 + t * 6.5) * 0.22 * t;
      return [x, y, z];
    };
    for (let k = 0; k < rocks; k += 1) {
      const t0 = k / rocks;
      const t1 = (k + 1) / rocks;
      for (let j = 0; j < segments; j += 1) {
        const a0 = (j / segments) * TAU;
        const a1 = ((j + 1) / segments) * TAU;
        const p00 = ringPoint(t0, a0, j, k === 0);
        const p01 = ringPoint(t0, a1, j + 1, k === 0);
        const p10 = ringPoint(t1, a0, j, false);
        const p11 = ringPoint(t1, a1, j + 1, false);
        const pushTri = (p, q, r, tt, aa, kk) => {
          for (const point of [p, q, r]) rockPositions.push(point[0], point[1], point[2]);
          const band = Math.sin(kk * 1.37 + Math.sin(aa * 2.1) * 2.3 + aa * 3.1);
          const base = rockPalette[(kk + Math.floor((aa + Math.PI) * 2.2)) % rockPalette.length].clone();
          base.offsetHSL(0, 0, -0.02 + 0.055 * band - tt * 0.035);
          for (let v = 0; v < 3; v += 1) rockColors.push(base.r, base.g, base.b);
        };
        pushTri(p00, p01, p11, (t0 + t1) / 2, (a0 + a1) / 2, k);
        pushTri(p00, p11, p10, (t0 + t1) / 2, (a0 + a1) / 2, k);
      }
    }
    const rockGeometry = new THREE.BufferGeometry();
    rockGeometry.setAttribute('position', new THREE.Float32BufferAttribute(rockPositions, 3));
    rockGeometry.setAttribute('color', new THREE.Float32BufferAttribute(rockColors, 3));
    rockGeometry.computeVertexNormals();
    const rock = new THREE.Mesh(rockGeometry, rockMaterial);
    rock.receiveShadow = true;
    group.add(rock);

    // soil lip joining the turf edge to the rock
    const soilPositions = [];
    const soilColors = [];
    const soilPalette = ['#5e4a38', '#6d5945', '#514233'].map(hex => new THREE.Color(hex));
    for (let j = 0; j < segments; j += 1) {
      const a0 = (j / segments) * TAU;
      const a1 = ((j + 1) / segments) * TAU;
      const g0 = [Math.cos(a0) * rx, plateau ? -0.22 : 0.1, Math.sin(a0) * rz];
      const g1 = [Math.cos(a1) * rx, plateau ? -0.22 : 0.1, Math.sin(a1) * rz];
      const r0 = [Math.cos(a0) * rx * 1.018, rockTopY, Math.sin(a0) * rz * 1.018];
      const r1 = [Math.cos(a1) * rx * 1.018, rockTopY, Math.sin(a1) * rz * 1.018];
      const col = soilPalette[j % 3].clone();
      col.offsetHSL(0, 0, (vrand() - 0.5) * 0.05);
      for (const tri of [[g0, g1, r1], [g0, r1, r0]]) {
        for (const point of tri) {
          soilPositions.push(point[0], point[1], point[2]);
          soilColors.push(col.r, col.g, col.b);
        }
      }
    }
    const soilGeometry = new THREE.BufferGeometry();
    soilGeometry.setAttribute('position', new THREE.Float32BufferAttribute(soilPositions, 3));
    soilGeometry.setAttribute('color', new THREE.Float32BufferAttribute(soilColors, 3));
    soilGeometry.computeVertexNormals();
    group.add(new THREE.Mesh(soilGeometry, soilMaterial));

    return group;
  }

  // ---------- trees, boulders, clouds ----------
  const treeGeometry = {
    trunk: new THREE.CylinderGeometry(0.12, 0.2, 1.35, 7),
    leaf: new THREE.ConeGeometry(1.05, 1.5, 8),
  };
  function makeTree(scale = 1) {
    const tree = new THREE.Group();
    const trunk = new THREE.Mesh(treeGeometry.trunk, treeTrunkMaterial);
    trunk.position.y = 0.65;
    trunk.castShadow = true;
    tree.add(trunk);
    const offsets = [[1.45, 1.0, 0], [2.25, 0.78, 1], [2.98, 0.55, 2]];
    for (let i = 0; i < offsets.length; i += 1) {
      const [y, s, m] = offsets[i];
      const leaf = new THREE.Mesh(treeGeometry.leaf, treeLeafMaterials[m]);
      leaf.position.y = y;
      leaf.scale.setScalar(s);
      leaf.rotation.y = i * 0.7;
      leaf.castShadow = true;
      tree.add(leaf);
    }
    tree.scale.setScalar(scale);
    return tree;
  }

  function nearby(x, z, points, distance) {
    return points.some(p => Math.hypot(p.x - x, p.z - z) < distance);
  }
  function inStadiumFootprint(x, z) {
    const inMain = Math.abs(x) < 23.2 && Math.abs(z) < 21.5;
    const inEnds = Math.abs(x) < 27.2 && Math.abs(z) < 11.7;
    return inMain || inEnds;
  }

  const cloudLayer = new THREE.Group();
  scene.add(cloudLayer);
  const cloudBall = new THREE.SphereGeometry(1, 18, 12);
  function makeCloudCluster(x, y, z, r) {
    const cluster = new THREE.Group();
    cluster.position.set(x, y, z);
    cluster.userData = { baseX: x, baseZ: z, phase: rr(0, TAU), drift: rr(0.08, 0.22) };
    const count = 5 + ((vrand() * 3) | 0);
    for (let i = 0; i < count; i += 1) {
      const blob = new THREE.Mesh(cloudBall, cloudMaterial);
      const edge = i === 0 ? 0 : rr(-0.62, 0.62) * r;
      const s = (i === 0 ? 0.62 : rr(0.36, 0.68)) * r;
      blob.position.set(edge, i === 0 ? 0 : rr(-0.18, 0.26) * r * 0.5, rr(-0.28, 0.28) * r);
      blob.scale.set(s, s * rr(0.34, 0.5), s * rr(0.72, 1.0));
      blob.rotation.y = rr(0, TAU);
      cluster.add(blob);
    }
    cloudLayer.add(cluster);
    return cluster;
  }
  {
    const clusters = [
      [-25, -12.2, 18, 8.5], [15, -13.6, 23, 9.5], [31, -9.2, 5, 7.2], [-32, -8.2, -4, 8.0],
      [0, -15.4, 7, 10.5], [-13, -14.2, 27, 7.2], [27, -13.0, 19, 6.6], [39, -4.2, 9, 7.4],
      [-43, 2.0, -18, 9.5], [41, 5.2, -27, 8.2], [-29, 11.0, -47, 12.5], [31, 15.0, -53, 14.0],
      [5, 21.0, -69, 16.0], [-45, -4.0, 13, 7.2], [-20, -14.0, -34, 12.0], [25, -16.0, -30, 12.0],
    ];
    for (const c of clusters) makeCloudCluster(...c);
  }

  // ---------- island + rim life ----------
  const island = buildIsland({ rx: 30.6, rz: 25.2, depth: 16.2 });
  scene.add(island);

  const waterfallAngle = 1.72;
  const waterfallX = Math.cos(waterfallAngle) * 30.6 * 0.992;
  const waterfallZ = Math.sin(waterfallAngle) * 25.2 * 0.992;
  const pondX = waterfallX * 0.955;
  const pondZ = waterfallZ * 0.955;

  const decorPoints = [];
  const treeSpots = [];
  for (let attempt = 0; attempt < 500 && treeSpots.length < 18; attempt += 1) {
    const a = vrand() * TAU;
    const frac = rr(0.84, 0.955);
    const x = Math.cos(a) * 30.6 * frac;
    const z = Math.sin(a) * 25.2 * frac;
    if (inStadiumFootprint(x, z) || Math.hypot(x - pondX, z - pondZ) < 4.2) continue;
    if (nearby(x, z, treeSpots, 2.4) || nearby(x, z, decorPoints, 2.2)) continue;
    treeSpots.push({ x, z });
    const tree = makeTree(rr(0.72, 1.28));
    tree.position.set(x, -0.12, z);
    tree.rotation.y = vrand() * TAU;
    island.add(tree);
  }

  // a handful of boulders and lamp posts make the rim feel lived-in
  const boulderGeometry = new THREE.DodecahedronGeometry(1, 0);
  const boulderSpots = [];
  for (let attempt = 0; attempt < 220 && boulderSpots.length < 11; attempt += 1) {
    const a = vrand() * TAU;
    const frac = rr(0.8, 0.93);
    const x = Math.cos(a) * 30.6 * frac;
    const z = Math.sin(a) * 25.2 * frac;
    if (inStadiumFootprint(x, z) || Math.hypot(x - pondX, z - pondZ) < 3.5) continue;
    if (nearby(x, z, boulderSpots, 3.2) || nearby(x, z, treeSpots, 2.0)) continue;
    boulderSpots.push({ x, z });
    const boulder = new THREE.Mesh(boulderGeometry, boulderMaterial);
    const s = rr(0.45, 0.95);
    boulder.position.set(x, -0.12, z);
    boulder.scale.set(s * rr(0.8, 1.3), s * rr(0.6, 1.0), s * rr(0.8, 1.3));
    boulder.rotation.set(vrand() * TAU, vrand() * TAU, vrand() * TAU);
    boulder.castShadow = true;
    island.add(boulder);
  }

  const lampSpots = [];
  for (let attempt = 0; attempt < 220 && lampSpots.length < 8; attempt += 1) {
    const a = vrand() * TAU + 0.3;
    const frac = rr(0.88, 0.955);
    const x = Math.cos(a) * 30.6 * frac;
    const z = Math.sin(a) * 25.2 * frac;
    if (inStadiumFootprint(x, z) || Math.hypot(x - pondX, z - pondZ) < 4) continue;
    if (nearby(x, z, lampSpots, 7) || nearby(x, z, treeSpots, 1.6)) continue;
    lampSpots.push({ x, z });
    const lamp = new THREE.Group();
    lamp.position.set(x, -0.1, z);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.085, 2.5, 8), darkMetalMaterial);
    pole.position.y = 1.25;
    pole.castShadow = true;
    const cap = new THREE.Mesh(new THREE.ConeGeometry(0.28, 0.22, 8), darkMetalMaterial);
    cap.position.y = 2.72;
    const globe = new THREE.Mesh(new THREE.SphereGeometry(0.17, 14, 10), poleLampMaterial);
    globe.position.y = 2.53;
    const halo = new THREE.Sprite(lampGlowMaterial);
    halo.position.set(0, 2.53, 0);
    halo.scale.set(2.2, 2.2, 1);
    halo.userData.isLampGlow = true;
    lamp.add(pole, globe, cap, halo);
    island.add(lamp);
    decorPoints.push({ x, z });
  }

  // pond + waterfall on the front-right rim
  const pondGeometry = new THREE.CircleGeometry(1.55, 28);
  const pond = new THREE.Mesh(pondGeometry, netWaterMaterial);
  pond.rotation.x = -Math.PI / 2;
  pond.scale.set(1, 1.45, 1);
  pond.position.set(pondX, 0.022, pondZ);
  island.add(pond);
  const rockStream = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.06, 0.55), netWaterMaterial);
  rockStream.position.set((pondX + waterfallX) / 2, 0.024, (pondZ + waterfallZ) / 2);
  rockStream.rotation.y = -waterfallAngle;
  island.add(rockStream);

  function makeWaterfallTexture() {
    const c = makeCanvas(128, 512);
    const g = c.getContext('2d');
    g.clearRect(0, 0, 128, 512);
    const grad = g.createLinearGradient(0, 0, 0, 512);
    grad.addColorStop(0, 'rgba(225,247,255,.95)');
    grad.addColorStop(0.12, 'rgba(190,232,255,.85)');
    grad.addColorStop(0.7, 'rgba(167,220,255,.62)');
    grad.addColorStop(1, 'rgba(225,246,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 512);
    for (let i = 0; i < 26; i += 1) {
      const x = rr(4, 124);
      const w = rr(2, 9);
      const top = rr(-40, 240);
      const len = rr(90, 260);
      const streak = g.createLinearGradient(0, top, 0, top + len);
      streak.addColorStop(0, 'rgba(255,255,255,0)');
      streak.addColorStop(0.35, `rgba(255,255,255,${rr(0.18, 0.55)})`);
      streak.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = streak;
      g.fillRect(x, top, w, len);
    }
    const texture = canvasTexture(c);
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    return texture;
  }
  const waterfallTexture = makeWaterfallTexture();
  waterfallMaterial.map = waterfallTexture;
  waterfallMaterial.needsUpdate = true;
  const waterfall = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 13.0), waterfallMaterial);
  waterfall.position.set(waterfallX, -6.55, waterfallZ);
  waterfall.rotation.y = 0.62;
  scene.add(waterfall);
  const waterfallMist = new THREE.Sprite(new THREE.SpriteMaterial({ map: mistTexture, color: 0xd8efff, transparent: true, opacity: 0.55, depthWrite: false, toneMapped: false }));
  waterfallMist.position.set(waterfallX, -12.2, waterfallZ);
  waterfallMist.scale.set(8.5, 4.2, 1);
  scene.add(waterfallMist);

  // small satellite islets in the foreground / around the main rock
  const islets = [
    { x: -29.5, y: 4.2, z: -10.5, rx: 3.4, rz: 2.6, depth: 4.8, tree: 0.62 },
    { x: 31.2, y: 2.3, z: 14.2, rx: 2.8, rz: 2.2, depth: 4.0, tree: 0.55 },
    { x: -15.0, y: -7.4, z: 27.2, rx: 3.2, rz: 2.5, depth: 4.2, tree: 0.58 },
    { x: 8.8, y: -9.8, z: 29.5, rx: 2.5, rz: 2.1, depth: 3.6, tree: 0.48 },
  ];
  for (const spec of islets) {
    const islet = buildIsland({ rx: spec.rx, rz: spec.rz, depth: spec.depth, segments: 28, rocks: 7, plateau: false });
    islet.position.set(spec.x, spec.y, spec.z);
    islet.rotation.y = rr(-0.4, 0.4);
    const tree = makeTree(spec.tree);
    tree.position.set(spec.rx * 0.1, 0.55, -spec.rz * 0.08);
    islet.add(tree);
    scene.add(islet);
  }

  // ---------- stadium ----------
  const stadium = new THREE.Group();
  scene.add(stadium);

  // pitch + runoff
  const runoff = new THREE.Mesh(new THREE.PlaneGeometry(34.5, 22.5), runoffMaterial);
  runoff.rotation.x = -Math.PI / 2;
  runoff.position.y = 0.012;
  runoff.receiveShadow = true;
  stadium.add(runoff);
  const pitch = new THREE.Mesh(new THREE.PlaneGeometry(PITCH_W, PITCH_D), pitchMaterial);
  pitch.rotation.x = -Math.PI / 2;
  pitch.position.y = GROUND;
  pitch.receiveShadow = true;
  stadium.add(pitch);

  // LED perimeter boards
  function makeBoardTexture() {
    const c = makeCanvas(2048, 64);
    const g = c.getContext('2d');
    g.fillStyle = '#07101c';
    g.fillRect(0, 0, 2048, 64);
    let x = 0;
    let i = 0;
    while (x < 2048) {
      const w = i % 3 === 0 ? 270 : i % 3 === 1 ? 150 : 190;
      g.fillStyle = i % 3 === 0 ? '#13233d' : i % 3 === 1 ? '#d3aa58' : '#0e1c31';
      g.fillRect(x + 3, 3, w - 6, 58);
      if (i % 3 === 0) {
        g.fillStyle = '#e8c981';
        g.font = '700 34px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
        g.textAlign = 'left';
        g.textBaseline = 'middle';
        g.fillText('SHENHUA', x + 20, 34);
        g.fillStyle = 'rgba(255,255,255,.55)';
        g.font = '600 16px "Helvetica Neue", Arial, sans-serif';
        g.fillText('SKY LEAGUE', x + 174, 36);
      } else if (i % 3 === 1) {
        g.fillStyle = '#0a1220';
        g.font = '800 30px "Arial Narrow", Arial, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText('★', x + w / 2, 35);
      } else {
        g.fillStyle = '#f1e5c2';
        g.font = '600 24px "Arial Narrow", Arial, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText('2 0 2 6', x + w / 2, 35);
      }
      x += w;
      i += 1;
    }
    return canvasTexture(c);
  }
  const boardTexture = makeBoardTexture();
  const boardMaterial = new THREE.MeshBasicMaterial({ map: boardTexture, toneMapped: false, side: THREE.DoubleSide });
  function addBoard(length, x, z, rotY) {
    const texture = boardTexture.clone();
    texture.wrapS = THREE.RepeatWrapping;
    texture.repeat.x = length / 34;
    texture.needsUpdate = true;
    const material = boardMaterial.clone();
    material.map = texture;
    const board = new THREE.Mesh(new THREE.PlaneGeometry(length, 0.66), material);
    board.position.set(x, 0.34, z);
    board.rotation.y = rotY;
    stadium.add(board);
  }
  addBoard(30.6, 0, -9.9, 0);
  addBoard(30.6, 0, 9.9, Math.PI);
  addBoard(18.6, 15.85, 0, -Math.PI / 2);
  addBoard(18.6, -15.85, 0, Math.PI / 2);

  // corner flags
  const flagPoleGeometry = new THREE.CylinderGeometry(0.026, 0.026, 1.0, 6);
  const flagGeometry = new THREE.PlaneGeometry(0.36, 0.22);
  const flagMaterial = meshMat(0xe8c15a, { side: THREE.DoubleSide });
  for (const [fx, fz] of [[-15.32, -9.32], [15.32, -9.32], [15.32, 9.32], [-15.32, 9.32]]) {
    const pole = new THREE.Mesh(flagPoleGeometry, whitePostMaterial);
    pole.position.set(fx, 0.5, fz);
    const flag = new THREE.Mesh(flagGeometry, flagMaterial);
    flag.position.set(fx + 0.19, 0.88, fz);
    stadium.add(pole, flag);
  }

  // goals with frame, sloping net and back supports
  function addGoal(side) {
    const goal = new THREE.Group();
    goal.position.set(side * PITCH_W / 2, GROUND, 0);
    const postGeometry = new THREE.CylinderGeometry(0.066, 0.066, GOAL_H, 12);
    for (const z of [-GOAL_HALF, GOAL_HALF]) {
      const post = new THREE.Mesh(postGeometry, whitePostMaterial);
      post.position.set(0, GOAL_H / 2, z);
      post.castShadow = true;
      goal.add(post);
    }
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.066, 0.066, GOAL_HALF * 2 + 0.132, 12), whitePostMaterial);
    bar.rotation.x = Math.PI / 2;
    bar.position.y = GOAL_H;
    bar.castShadow = true;
    goal.add(bar);
    const backX = side * GOAL_DEPTH;
    const backH = GOAL_H * 0.78;
    for (const z of [-GOAL_HALF, GOAL_HALF]) {
      const support = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, backH, 8), whitePostMaterial);
      support.position.set(backX, backH / 2, z);
      goal.add(support);
    }
    const backBar = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, GOAL_HALF * 2, 8), whitePostMaterial);
    backBar.rotation.x = Math.PI / 2;
    backBar.position.set(backX, backH, 0);
    goal.add(backBar);
    const addNet = (points) => {
      const net = new THREE.Mesh(quadGeometry(points), netMaterial);
      goal.add(net);
    };
    addNet([[0, GOAL_H, -GOAL_HALF], [backX, backH, -GOAL_HALF], [backX, backH, GOAL_HALF], [0, GOAL_H, GOAL_HALF]]);
    addNet([[backX, 0.06, -GOAL_HALF], [backX, 0.06, GOAL_HALF], [backX, backH, GOAL_HALF], [backX, backH, -GOAL_HALF]]);
    addNet([[0, 0.06, -GOAL_HALF], [backX, 0.06, -GOAL_HALF], [backX, backH, -GOAL_HALF], [0, GOAL_H, -GOAL_HALF]]);
    addNet([[0, 0.06, GOAL_HALF], [backX, 0.06, GOAL_HALF], [backX, backH, GOAL_HALF], [0, GOAL_H, GOAL_HALF]]);
    stadium.add(goal);
  }
  addGoal(1);
  addGoal(-1);

  // ---- stands ----
  const ROWS = 9;
  const ROW_D = 0.86;
  const ROW_H = 0.46;
  const STAND_BASE = 0.22;
  const STAND_FRONT_Z = 11.0;
  const STAND_FRONT_X = 16.8;
  const crowdColors = ['#254dab', '#2f5ec7', '#e8ecf4', '#d3d9e4', '#c94a3d', '#e3b75a', '#4b5d7d', '#7f8da8', '#2f5ec7', '#e8ecf4'];
  const skinColors = ['#f0c6a0', '#d9a67b', '#bb8058', '#8f5e40', '#e7b78e', '#c89168'];
  const hairColors = ['#201914', '#2c2118', '#4b301f', '#12100d', '#7a5836', '#3a2b22'];
  const fanBodyGeometry = new THREE.CapsuleGeometry(0.115, 0.22, 2, 6);
  const fanHeadGeometry = new THREE.SphereGeometry(0.098, 8, 6);
  const fanBodyMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff });
  const fanHeadMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff });
  const seatGeometry = new THREE.BoxGeometry(1, 0.1, 0.4);

  function aislePositions(len) {
    const positions = [];
    for (let x = -len / 2 + 5.5; x < len / 2 - 2; x += 6.4) positions.push(x);
    return positions;
  }

  function addCrowd(stand, len) {
    const spots = [];
    const aisles = aislePositions(len);
    for (let r = 0; r < ROWS; r += 1) {
      const topY = STAND_BASE + (r + 1) * ROW_H;
      const z = 0.24 + (r + 0.5) * ROW_D + 0.17;
      for (let x = -len / 2 + 0.75; x < len / 2 - 0.75; x += 0.5) {
        if (aisles.some(a => Math.abs(x - a) < 0.52)) continue;
        if (vrand() < 0.2) continue;
        spots.push({ x: x + rr(-0.07, 0.07), y: topY + 0.1 + 0.22, z: z + rr(-0.04, 0.04), shirt: pick(crowdColors), skin: pick(skinColors), head: pick(hairColors), scale: rr(0.9, 1.08) });
      }
    }
    const bodies = new THREE.InstancedMesh(fanBodyGeometry, fanBodyMaterial, spots.length);
    const heads = new THREE.InstancedMesh(fanHeadGeometry, fanHeadMaterial, spots.length);
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    for (let i = 0; i < spots.length; i += 1) {
      const s = spots[i];
      dummy.position.set(s.x, s.y, s.z);
      dummy.scale.setScalar(s.scale);
      dummy.rotation.set(0, rr(-0.18, 0.18), 0);
      dummy.updateMatrix();
      bodies.setMatrixAt(i, dummy.matrix);
      bodies.setColorAt(i, color.set(s.shirt));
      dummy.position.set(s.x, s.y + 0.345 * s.scale, s.z);
      dummy.scale.setScalar(s.scale);
      dummy.rotation.set(0, 0, 0);
      dummy.updateMatrix();
      heads.setMatrixAt(i, dummy.matrix);
      heads.setColorAt(i, color.set(s.skin));
      // hair cap
      dummy.position.set(s.x, s.y + 0.39 * s.scale, s.z - 0.012);
      dummy.scale.set(1.0 * s.scale, 0.6 * s.scale, 1.0 * s.scale);
      dummy.updateMatrix();
    }
    bodies.instanceMatrix.needsUpdate = true;
    heads.instanceMatrix.needsUpdate = true;
    if (bodies.instanceColor) bodies.instanceColor.needsUpdate = true;
    if (heads.instanceColor) heads.instanceColor.needsUpdate = true;
    bodies.frustumCulled = false;
    heads.frustumCulled = false;
    stand.add(bodies, heads);
  }

  function addRoof(stand, len) {
    const profile = [[0.55, 6.85], [1.9, 7.1], [3.8, 7.5], [5.8, 7.9], [7.6, 8.25], [9.1, 8.55]];
    const topPositions = [];
    const topIndices = [];
    const underPositions = [];
    for (let i = 0; i < profile.length; i += 1) {
      const [z, y] = profile[i];
      topPositions.push(-len / 2, y, z, len / 2, y, z);
      underPositions.push(-len / 2, y - 0.15, z, len / 2, y - 0.15, z);
      if (i < profile.length - 1) {
        const base = i * 2;
        // facing upward: -len/2 -> back, len/2 -> front
        topIndices.push(base, base + 2, base + 3, base, base + 3, base + 1);
      }
    }
    const topGeometry = new THREE.BufferGeometry();
    topGeometry.setAttribute('position', new THREE.Float32BufferAttribute(topPositions, 3));
    topGeometry.setIndex(topIndices);
    topGeometry.computeVertexNormals();
    const top = new THREE.Mesh(topGeometry, roofTopMaterial);
    top.castShadow = true;
    stand.add(top);
    const underGeometry = new THREE.BufferGeometry();
    underGeometry.setAttribute('position', new THREE.Float32BufferAttribute(underPositions, 3));
    underGeometry.setIndex(topIndices);
    underGeometry.computeVertexNormals();
    stand.add(new THREE.Mesh(underGeometry, roofUnderMaterial));
    // fascia lip
    const lip = new THREE.Mesh(new THREE.BoxGeometry(len, 0.34, 0.17), roofTopMaterial);
    lip.position.set(0, 6.76, 0.5);
    lip.castShadow = true;
    stand.add(lip);
    // strips of warm light under the canopy
    for (const [z, y] of [[1.8, 7.05], [4.2, 7.58], [6.7, 8.03]]) {
      const strip = new THREE.Mesh(new THREE.BoxGeometry(len - 3.6, 0.065, 0.17), stripMaterial);
      strip.position.set(0, y - 0.22, z);
      stand.add(strip);
    }
    // facade at the back with ribs and glazing
    const facade = new THREE.Mesh(new THREE.BoxGeometry(len, 8.7, 0.44), facadeMaterial);
    facade.position.set(0, 4.35, 8.95);
    facade.castShadow = true;
    stand.add(facade);
    for (let x = -len / 2 + 1.4; x <= len / 2 - 1.4; x += 2.8) {
      const rib = new THREE.Mesh(new THREE.BoxGeometry(0.16, 8.74, 0.18), ribMaterial);
      rib.position.set(x, 4.37, 9.22);
      stand.add(rib);
    }
    const bays = Math.floor((len - 4) / 2.8);
    const bayStart = -((bays - 1) * 2.8) / 2;
    for (let i = 0; i < bays; i += 1) {
      const windowMesh = new THREE.Mesh(new THREE.BoxGeometry(1.75, 2.25, 0.05), glassMaterial);
      windowMesh.position.set(bayStart + i * 2.8, 5.85, 9.2);
      stand.add(windowMesh);
      const lower = new THREE.Mesh(new THREE.BoxGeometry(1.75, 1.15, 0.05), glassMaterial);
      lower.position.set(bayStart + i * 2.8, 2.0, 9.2);
      stand.add(lower);
    }
    // floodlight flares on the front lip (only visible at night)
    for (const x of [-len * 0.27, 0, len * 0.27]) {
      const flare = new THREE.Sprite(goalGlowMaterial);
      flare.position.set(x, 6.96, 0.52);
      flare.scale.set(3.8, 2.2, 1);
      stand.add(flare);
    }
  }

  function buildStand({ length, rotationY, position, key }) {
    const stand = new THREE.Group();
    stand.position.set(...position);
    stand.rotation.y = rotationY;
    stadium.add(stand);
    const aisles = aislePositions(length);
    const blocks = [];
    for (let x = -length / 2; x < length / 2 - 0.01;) {
      const next = aisles.find(a => a > x + 0.2) ?? length / 2;
      const end = Math.min(next - 0.35, length / 2);
      blocks.push([x + (x === -length / 2 ? 0 : 0.35), end]);
      x = next;
    }
    for (let r = 0; r < ROWS; r += 1) {
      const topY = STAND_BASE + (r + 1) * ROW_H;
      const z = 0.24 + (r + 0.5) * ROW_D;
      const step = new THREE.Mesh(new THREE.BoxGeometry(length, topY, ROW_D + 0.04), concreteMaterial);
      step.position.set(0, topY / 2, z);
      step.receiveShadow = true;
      stand.add(step);
      // seat rows are split into blocks so the aisle cuts stay visible
      blocks.forEach(([a, b], bi) => {
        if (b - a < 0.4) return;
        const seat = new THREE.Mesh(seatGeometry, bi % 2 ? seatWhiteMaterial : seatBlueMaterial);
        seat.scale.x = b - a;
        seat.position.set((a + b) / 2, topY + 0.05, z + 0.13);
        stand.add(seat);
      });
      for (const a of aisles) {
        const aisle = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.048, ROW_D - 0.06), aisleMaterial);
        aisle.position.set(a, topY + 0.026, z);
        stand.add(aisle);
      }
    }
    // front wall
    const front = new THREE.Mesh(new THREE.BoxGeometry(length, 0.62, 0.22), facadeMaterial);
    front.position.set(0, 0.31, 0.17);
    stand.add(front);
    const frontLight = new THREE.Mesh(new THREE.BoxGeometry(length - 1.6, 0.07, 0.05), stripMaterial);
    frontLight.position.set(0, 0.55, 0.295);
    stand.add(frontLight);
    addRoof(stand, length);
    addCrowd(stand, length);
    return stand;
  }

  buildStand({ length: 44.4, rotationY: Math.PI, position: [0, 0, -STAND_FRONT_Z], key: 'north' });
  buildStand({ length: 44.4, rotationY: 0, position: [0, 0, STAND_FRONT_Z], key: 'south' });
  buildStand({ length: 21.2, rotationY: Math.PI / 2, position: [STAND_FRONT_X, 0, 0], key: 'east' });
  buildStand({ length: 21.2, rotationY: -Math.PI / 2, position: [-STAND_FRONT_X, 0, 0], key: 'west' });

  // ---------- scoreboard ----------
  const scoreCanvas = makeCanvas(768, 384);
  const scoreCtx = scoreCanvas.getContext('2d');
  const scoreTexture = canvasTexture(scoreCanvas);
  const scoreboard = new THREE.Group();
  scoreboard.position.set(0, 10.5, -19.15);
  const scoreScreen = new THREE.Mesh(new THREE.PlaneGeometry(5.2, 2.6), new THREE.MeshBasicMaterial({ map: scoreTexture, toneMapped: false }));
  scoreScreen.position.z = 0.16;
  const scoreHousing = new THREE.Mesh(new THREE.BoxGeometry(5.62, 2.98, 0.3), darkMetalMaterial);
  scoreHousing.position.z = -0.02;
  scoreHousing.castShadow = true;
  const scoreGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture, color: 0xffd889, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }));
  scoreGlow.position.set(0, 0, -0.35);
  scoreGlow.scale.set(11.5, 6.8, 1);
  scoreboard.add(scoreGlow, scoreHousing, scoreScreen);
  for (const x of [-1.7, 1.7]) {
    const support = new THREE.Mesh(new THREE.BoxGeometry(0.16, 1.2, 0.16), darkMetalMaterial);
    support.position.set(x, -1.95, 0);
    scoreboard.add(support);
  }
  scene.add(scoreboard);

  function drawScoreboard(final) {
    const g = scoreCtx;
    const W = 768;
    const H = 384;
    const grad = g.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, final ? '#17160f' : '#071221');
    grad.addColorStop(1, '#030812');
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);
    g.strokeStyle = final ? 'rgba(233,200,106,.75)' : 'rgba(126,158,196,.42)';
    g.lineWidth = 5;
    g.strokeRect(6, 6, W - 12, H - 12);
    // header
    g.fillStyle = final ? '#e9c86a' : '#d8b36a';
    g.font = '700 24px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(final ? 'FULL TIME' : 'S K Y   L E A G U E', W / 2, 48);
    // team badges
    g.fillStyle = '#2d5bd0';
    g.fillRect(58, 122, 74, 74);
    g.fillStyle = '#d42539';
    g.fillRect(W - 132, 122, 74, 74);
    g.fillStyle = '#fff';
    g.font = '800 28px "Arial Narrow", Arial, sans-serif';
    g.fillText('BLU', 95, 160);
    g.fillText('RED', W - 95, 160);
    // score
    g.font = '800 142px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    g.fillStyle = '#f7f2e1';
    g.fillText(String(state.score.blue), W / 2 - 78, 158);
    g.fillText(String(state.score.red), W / 2 + 78, 158);
    g.fillStyle = 'rgba(247,242,225,.48)';
    g.fillText(':', W / 2, 147);
    // clock / result
    g.font = final ? '700 34px "Arial Narrow", Arial, sans-serif' : '600 28px ui-monospace, Menlo, monospace';
    g.fillStyle = final ? '#e9c86a' : 'rgba(233,200,106,.92)';
    if (final) g.fillText(final ? 'SHENHUA  IS  CHAMPION' : '', W / 2, 312);
    else {
      const secs = Math.min(MATCH, Math.floor(state.t));
      g.fillText(`00:${String(secs).padStart(2, '0')}`, W / 2, 312);
    }
    g.fillStyle = 'rgba(255,255,255,.16)';
    g.fillRect(216, 346, 336, 2);
    scoreTexture.needsUpdate = true;
  }

  // ---------- ball, trophy and confetti ----------
  const ballMesh = new THREE.Mesh(new THREE.SphereGeometry(0.22, 32, 24), ballMaterial);
  ballMesh.castShadow = true;
  ballMesh.position.y = GROUND + 0.22;
  scene.add(ballMesh);

  const trophy = new THREE.Group();
  {
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.18, 0.06, 20), goldMaterial);
    base.position.y = 0.03;
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.048, 0.2, 14), goldMaterial);
    stem.position.y = 0.15;
    const cupPoints = [
      new THREE.Vector2(0.048, 0.24), new THREE.Vector2(0.1, 0.28), new THREE.Vector2(0.16, 0.38),
      new THREE.Vector2(0.19, 0.5), new THREE.Vector2(0.185, 0.58), new THREE.Vector2(0.165, 0.58),
    ];
    const cup = new THREE.Mesh(new THREE.LatheGeometry(cupPoints, 28), goldMaterial);
    cup.position.y = 0.04;
    const handleGeometry = new THREE.TorusGeometry(0.105, 0.022, 8, 18, Math.PI * 1.25);
    for (const side of [-1, 1]) {
      const handle = new THREE.Mesh(handleGeometry, goldMaterial);
      handle.position.set(side * 0.17, 0.5, 0);
      handle.rotation.z = side > 0 ? -0.45 : Math.PI + 0.45;
      handle.scale.set(0.86, 1.15, 0.75);
      trophy.add(handle);
    }
    trophy.add(base, stem, cup);
    trophy.traverse(object => { if (object.isMesh) object.castShadow = true; });
    trophy.visible = false;
    scene.add(trophy);
  }

  const CONFETTI_MAX = 260;
  const confetti = new THREE.InstancedMesh(
    new THREE.PlaneGeometry(0.24, 0.11),
    new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, toneMapped: false }),
    CONFETTI_MAX,
  );
  confetti.frustumCulled = false;
  confetti.count = 0;
  scene.add(confetti);
  const confettiPieces = [];
  const confettiPalette = ['#e9c86a', '#fff4d8', '#4a7ce8', '#e7edf7', '#d8474b'];
  const dummyMatrix = new THREE.Object3D();

  function spawnConfetti() {
    if (confettiPieces.length >= CONFETTI_MAX) return;
    confettiPieces.push({
      x: rr(-8, 8), y: rr(12.5, 16), z: rr(-7, 7),
      vx: rr(-2.6, 2.6), vy: rr(-4.6, -2.5), vz: rr(-2.0, 2.0),
      rx: rr(0, TAU), ry: rr(0, TAU), rz: rr(0, TAU),
      sx: rr(-5, 5), sy: rr(-4, 4), sz: rr(-5, 5),
      color: pick(confettiPalette), life: rr(3.8, 6.2), age: 0,
    });
  }
  function updateConfetti(dt) {
    if (dt > 0) {
      for (let i = confettiPieces.length - 1; i >= 0; i -= 1) {
        const p = confettiPieces[i];
        p.age += dt;
        p.vy -= 2.1 * dt;
        p.x += p.vx * dt;
        p.z += p.vz * dt;
        p.y += p.vy * dt;
        p.rx += p.sx * dt;
        p.ry += p.sy * dt;
        p.rz += p.sz * dt;
        if (p.age > p.life || p.y < -14) confettiPieces.splice(i, 1);
      }
    }
    const count = Math.min(CONFETTI_MAX, confettiPieces.length);
    confetti.count = count;
    const color = new THREE.Color();
    for (let i = 0; i < count; i += 1) {
      const p = confettiPieces[i];
      dummyMatrix.position.set(p.x, p.y, p.z);
      dummyMatrix.rotation.set(p.rx, p.ry, p.rz);
      const fade = clamp((p.life - p.age) * 1.5, 0, 1);
      dummyMatrix.scale.setScalar(fade);
      dummyMatrix.updateMatrix();
      confetti.setMatrixAt(i, dummyMatrix.matrix);
      confetti.setColorAt(i, color.set(p.color));
    }
    confetti.instanceMatrix.needsUpdate = true;
    if (confetti.instanceColor) confetti.instanceColor.needsUpdate = true;
  }

  // ---------- players ----------
  const PLAYER_SCALE = 1.03;
  const limbGeometry = {
    thigh: new THREE.CapsuleGeometry(0.061, 0.33, 3, 8),
    shortsLeg: new THREE.CapsuleGeometry(0.084, 0.09, 3, 8),
    calf: new THREE.CapsuleGeometry(0.052, 0.26, 3, 8),
    sockBand: new THREE.CylinderGeometry(0.056, 0.056, 0.034, 10),
    boot: new THREE.SphereGeometry(0.09, 14, 10),
    sole: new THREE.BoxGeometry(0.105, 0.026, 0.23),
    upperArm: new THREE.CapsuleGeometry(0.05, 0.2, 3, 8),
    sleeve: new THREE.CapsuleGeometry(0.077, 0.055, 3, 8),
    forearm: new THREE.CapsuleGeometry(0.043, 0.22, 3, 8),
    hand: new THREE.SphereGeometry(0.056, 12, 10),
    glove: new THREE.SphereGeometry(0.072, 12, 10),
    torso: new THREE.CapsuleGeometry(0.175, 0.38, 5, 14),
    head: new THREE.SphereGeometry(0.155, 24, 18),
    hair: new THREE.SphereGeometry(0.161, 24, 14, 0, TAU, 0, Math.PI * 0.56),
    nose: new THREE.SphereGeometry(0.03, 10, 8),
    ear: new THREE.SphereGeometry(0.031, 8, 8),
    eye: new THREE.SphereGeometry(0.016, 8, 6),
    mouth: new THREE.BoxGeometry(0.055, 0.007, 0.012),
    neck: new THREE.CylinderGeometry(0.06, 0.07, 0.12, 10),
    collar: new THREE.TorusGeometry(0.096, 0.022, 6, 16),
    armband: new THREE.TorusGeometry(0.079, 0.019, 6, 14),
  };
  const heightScale = [1.0, 1.02, 0.98, 1.01, 1.03, 1.0, 1.01, 0.99, 1.04, 1.0];
  const kits = {
    blue: { shirt: 0x1f4fd0, trim: 0xf4f6fa, shorts: 0xf0f3f7, socks: 0x1f4fd0, sockBand: 0xffffff, boots: 0xf4f1e6, sole: 0x2a2c31, gk: false },
    red: { shirt: 0xd2253a, trim: 0xf5efe4, shorts: 0x191b23, socks: 0xd2253a, sockBand: 0xffffff, boots: 0xf1eee3, sole: 0x23252a, gk: false },
    blueGk: { shirt: 0xf0c531, trim: 0x1c1e24, shorts: 0x1b1d23, socks: 0xf0c531, sockBand: 0x1b1d23, boots: 0x2a2c31, sole: 0x16181c, gk: true },
    redGk: { shirt: 0x1fc9a6, trim: 0x10262a, shorts: 0x141d20, socks: 0x1fc9a6, sockBand: 0x10262a, boots: 0x2a2c31, sole: 0x16181c, gk: true },
  };
  const bootColors = [[0xf4f1e6, 0x2a2c31], [0xf4f1e6, 0x2a2c31], [0xe8c15a, 0x29251a], [0x1f2228, 0xd7dbe0], [0x3d6ee8, 0xf2f2f2]];
  const playerViews = new Map();

  function makeNumberMaterial(number) {
    const c = makeCanvas(128, 128);
    const g = c.getContext('2d');
    g.clearRect(0, 0, 128, 128);
    g.font = '900 94px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.strokeStyle = 'rgba(0,0,0,.24)';
    g.lineWidth = 8;
    g.strokeText(String(number), 64, 70);
    g.fillStyle = '#f8f7f1';
    g.fillText(String(number), 64, 70);
    const texture = canvasTexture(c);
    return new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, toneMapped: false, side: THREE.DoubleSide });
  }

  function createPlayerView(team, slot) {
    const role = ['gk', 'df', 'df', 'mf', 'fw'][slot];
    const kit = kits[role === 'gk' ? (team === 'blue' ? 'blueGk' : 'redGk') : team];
    const skinMat = std(pick(skinColors), { roughness: 0.72 });
    const hairMat = std(pick(hairColors), { roughness: 0.92 });
    const shirtMat = std(kit.shirt, { roughness: 0.78 });
    const trimMat = std(kit.trim, { roughness: 0.75 });
    const shortsMat = std(kit.shorts, { roughness: 0.82 });
    const socksMat = std(kit.socks, { roughness: 0.86 });
    const bootChoice = pick(bootColors);
    const bootMat = std(kit.gk ? kit.boots : bootChoice[0], { roughness: 0.58 });
    const soleMat = std(kit.gk ? kit.sole : bootChoice[1], { roughness: 0.7 });
    const gloveMat = std(0xf4f5f2, { roughness: 0.68 });
    const darkMat = std(0x1a1513, { roughness: 0.85 });
    const goldMat = std(0xe7c260, { roughness: 0.3, metalness: 0.75 });

    const root = new THREE.Group();
    const model = new THREE.Group();
    model.scale.setScalar(PLAYER_SCALE * heightScale[(slot + (team === 'blue' ? 0 : 5)) % heightScale.length]);
    root.add(model);
    const tilt = new THREE.Group();
    model.add(tilt);

    // torso and hips
    const hips = new THREE.Mesh(new THREE.SphereGeometry(0.195, 18, 12), shortsMat);
    hips.position.y = 0.95;
    hips.scale.set(1.02, 0.66, 0.74);
    hips.castShadow = true;
    tilt.add(hips);
    const torso = new THREE.Mesh(limbGeometry.torso, shirtMat);
    torso.position.y = 1.26;
    torso.scale.set(1.03, 1, 0.72);
    torso.castShadow = true;
    tilt.add(torso);
    const collar = new THREE.Mesh(limbGeometry.collar, trimMat);
    collar.position.set(0, 1.602, 0.004);
    collar.rotation.x = Math.PI / 2;
    collar.scale.set(1, 0.82, 1);
    tilt.add(collar);
    const number = team === 'blue' ? slot + 1 : slot + 6;
    const numberMat = makeNumberMaterial(number);
    const frontNumber = new THREE.Mesh(new THREE.PlaneGeometry(0.22, 0.22), numberMat);
    frontNumber.position.set(0, 1.31, 0.132);
    const backNumber = new THREE.Mesh(new THREE.PlaneGeometry(0.24, 0.24), numberMat);
    backNumber.position.set(0, 1.32, -0.133);
    backNumber.rotation.y = Math.PI;
    tilt.add(frontNumber, backNumber);
    // chest badge
    const badge = new THREE.Mesh(new THREE.CircleGeometry(0.036, 14), team === 'blue' ? trimMat : goldMat);
    badge.position.set(-0.1, 1.47, 0.121);
    badge.rotation.y = -0.2;
    tilt.add(badge);

    // head
    const neck = new THREE.Mesh(limbGeometry.neck, skinMat);
    neck.position.y = 1.66;
    neck.castShadow = true;
    tilt.add(neck);
    const head = new THREE.Mesh(limbGeometry.head, skinMat);
    head.position.y = 1.805;
    head.scale.set(0.92, 1.06, 0.96);
    head.castShadow = true;
    tilt.add(head);
    const hair = new THREE.Mesh(limbGeometry.hair, hairMat);
    hair.position.y = 1.83;
    const hairStyle = (slot + (team === 'blue' ? 0 : 2)) % 4;
    hair.rotation.x = hairStyle === 1 ? -0.08 : -0.25;
    hair.scale.set(0.93, hairStyle === 2 ? 0.9 : 1.0, 0.97);
    hair.castShadow = true;
    tilt.add(hair);
    // small face details
    const nose = new THREE.Mesh(limbGeometry.nose, skinMat);
    nose.position.set(0, 1.79, 0.154);
    nose.scale.set(0.82, 1, 1.18);
    tilt.add(nose);
    for (const side of [-1, 1]) {
      const ear = new THREE.Mesh(limbGeometry.ear, skinMat);
      ear.position.set(side * 0.146, 1.805, 0);
      ear.scale.set(0.55, 1, 0.8);
      tilt.add(ear);
      const eye = new THREE.Mesh(limbGeometry.eye, darkMat);
      eye.position.set(side * 0.052, 1.835, 0.139);
      eye.scale.set(1, 0.85, 0.55);
      tilt.add(eye);
      const brow = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.009, 0.012), hairMat);
      brow.position.set(side * 0.052, 1.866, 0.144);
      brow.rotation.z = side * -0.08;
      tilt.add(brow);
    }
    const mouth = new THREE.Mesh(limbGeometry.mouth, darkMat);
    mouth.position.set(0, 1.748, 0.149);
    tilt.add(mouth);

    // legs
    function makeLeg(side) {
      const hip = new THREE.Group();
      hip.position.set(side * 0.094, 0.91, 0);
      const thigh = new THREE.Mesh(limbGeometry.thigh, skinMat);
      thigh.position.y = -0.225;
      thigh.castShadow = true;
      hip.add(thigh);
      const shortsLeg = new THREE.Mesh(limbGeometry.shortsLeg, shortsMat);
      shortsLeg.position.y = -0.075;
      shortsLeg.castShadow = true;
      hip.add(shortsLeg);
      const knee = new THREE.Group();
      knee.position.y = -0.44;
      hip.add(knee);
      const calf = new THREE.Mesh(limbGeometry.calf, socksMat);
      calf.position.y = -0.205;
      calf.castShadow = true;
      knee.add(calf);
      const sockBand = new THREE.Mesh(limbGeometry.sockBand, trimMat);
      sockBand.position.y = -0.07;
      knee.add(sockBand);
      const foot = new THREE.Group();
      foot.position.set(0, -0.405, 0.045);
      knee.add(foot);
      const boot = new THREE.Mesh(limbGeometry.boot, bootMat);
      boot.position.y = -0.014;
      boot.scale.set(0.74, 0.56, 1.45);
      boot.castShadow = true;
      foot.add(boot);
      const sole = new THREE.Mesh(limbGeometry.sole, soleMat);
      sole.position.set(0, -0.052, 0.025);
      sole.scale.set(0.98, 1, 0.95);
      foot.add(sole);
      tilt.add(hip);
      return { hip, knee, foot, side };
    }
    const legL = makeLeg(-1);
    const legR = makeLeg(1);

    // arms
    function makeArm(side) {
      const shoulder = new THREE.Group();
      shoulder.position.set(side * 0.235, 1.515, 0);
      const sleeve = new THREE.Mesh(limbGeometry.sleeve, shirtMat);
      sleeve.position.y = -0.055;
      sleeve.castShadow = true;
      shoulder.add(sleeve);
      const upper = new THREE.Mesh(limbGeometry.upperArm, skinMat);
      upper.position.y = -0.145;
      upper.castShadow = true;
      shoulder.add(upper);
      if (team === 'blue' && role === 'mf') {
        const band = new THREE.Mesh(limbGeometry.armband, goldMat);
        band.position.y = -0.086;
        band.rotation.x = Math.PI / 2;
        shoulder.add(band);
      }
      const elbow = new THREE.Group();
      elbow.position.y = -0.275;
      shoulder.add(elbow);
      const isKeeper = kit.gk;
      const forearmMat = isKeeper ? shirtMat : skinMat;
      const forearm = new THREE.Mesh(limbGeometry.forearm, forearmMat);
      forearm.position.y = -0.145;
      forearm.castShadow = true;
      elbow.add(forearm);
      const hand = new THREE.Mesh(isKeeper ? limbGeometry.glove : limbGeometry.hand, isKeeper ? gloveMat : skinMat);
      hand.position.y = -0.315;
      hand.castShadow = true;
      elbow.add(hand);
      tilt.add(shoulder);
      return { shoulder, elbow, side };
    }
    const armL = makeArm(-1);
    const armR = makeArm(1);

    scene.add(root);
    root.traverse(object => {
      if (object.isMesh) {
        object.castShadow = !(object.material && object.material.transparent);
        object.receiveShadow = false;
      }
    });
    return { key: `${team}-${slot}`, team, slot, role, root, model, tilt, legL, legR, armL, armR, head, rootYaw: 0 };
  }

  for (const team of ['blue', 'red']) {
    for (let slot = 0; slot < 5; slot += 1) {
      const view = createPlayerView(team, slot);
      playerViews.set(view.key, view);
    }
  }

  // ---------- match logic ----------
  const MATCH = 10;
  const CELEBRATION = 5;
  const GOALS = [
    { t: 2.8, team: 'blue' },
    { t: 5.8, team: 'red' },
    { t: 8.6, team: 'blue' },
  ];
  const FORMATION = [
    { role: 'gk', x: 2.2, y: 13 },
    { role: 'df', x: 10.5, y: 8 },
    { role: 'df', x: 10.5, y: 18 },
    { role: 'mf', x: 18, y: 10 },
    { role: 'fw', x: 25, y: 16 },
  ];
  const state = {
    t: 0,
    phase: 'play',
    score: { blue: 0, red: 0 },
    ball: { x: PW / 2, y: PH / 2, z: 0, vx: 0, vy: 0, vz: 0 },
    holder: null,
    players: [],
    goalFlash: 0,
    pending: [],
    celebration: 0,
    trophy: 0,
    kickoffAt: 0,
    kickoffTeam: 'blue',
    noPickup: 0,
    shotWindow: 0,
    scriptedTeam: null,
    captain: null,
    winner: null,
  };

  function makePlayer(team, slot) {
    const f = FORMATION[slot];
    const x = team === 'blue' ? f.x : PW - f.x;
    const p = {
      team, slot, role: f.role, x, y: f.y, hx: x, hy: f.y,
      speed: f.role === 'gk' ? 4.8 : 6.1 + rand() * 0.7,
      anim: rand() * 6, pose: 'run', guilt: 0, jump: 0, decision: 0, diveDir: 1,
      targetYaw: team === 'blue' ? Math.PI / 2 : -Math.PI / 2,
      wx: toWX(x), wz: toWZ(f.y), moveSpeed: 0, kickT: 0, kickPower: 1,
    };
    return p;
  }

  function bindPlayers() {
    for (const p of state.players) {
      const view = playerViews.get(`${p.team}-${p.slot}`);
      if (!view) continue;
      view.p = p;
      view.root.position.set(p.wx, GROUND, p.wz);
      view.root.rotation.y = p.targetYaw;
      view.rootYaw = p.targetYaw;
    }
  }

  function resetMatch() {
    state.t = 0;
    state.phase = 'play';
    state.score.blue = 0;
    state.score.red = 0;
    state.players = [];
    for (const team of ['blue', 'red']) {
      for (let i = 0; i < FORMATION.length; i += 1) state.players.push(makePlayer(team, i));
    }
    state.pending = GOALS.map(goal => ({ ...goal, done: false }));
    state.holder = state.players.find(p => p.team === 'blue' && p.role === 'mf');
    state.ball = { x: PW / 2, y: PH / 2, z: 0, vx: 0, vy: 0, vz: 0 };
    state.goalFlash = 0;
    state.celebration = 0;
    state.trophy = 0;
    state.kickoffAt = 0;
    state.noPickup = 0;
    state.shotWindow = 0;
    state.captain = null;
    state.winner = null;
    confettiPieces.length = 0;
    confetti.count = 0;
    bindPlayers();
  }

  function nearestToBall(team) {
    let best = null;
    let bestD = Infinity;
    for (const p of state.players) {
      if (team && p.team !== team) continue;
      const d = Math.hypot(p.x - state.ball.x, p.y - state.ball.y);
      if (d < bestD) { bestD = d; best = p; }
    }
    return best;
  }

  function markKick(p, power = 1) {
    if (!p) return;
    p.kickT = 0.44;
    p.kickPower = power;
    p.anim = 0;
  }

  function shootScripted(team) {
    const dir = team === 'blue' ? 1 : -1;
    const goalX = team === 'blue' ? PW : 0;
    const bx = goalX - dir * (7.5 + rand() * 3);
    const by = 6.5 + rand() * 13;
    const targetY = 11.9 + rand() * 2.2;
    const shooter = nearestToBall(team);
    if (shooter) {
      shooter.x = bx - dir * 0.9;
      shooter.y = by;
      shooter.wx = toWX(shooter.x);
      shooter.wz = toWZ(shooter.y);
      shooter.pose = 'run';
      shooter.moveSpeed = 0;
      shooter.targetYaw = dir > 0 ? Math.PI / 2 : -Math.PI / 2;
      markKick(shooter, 1.15);
    }
    const d = Math.hypot(goalX - bx, targetY - by) || 1;
    const speed = 16;
    state.ball.x = bx;
    state.ball.y = by;
    state.ball.z = 0.25;
    state.ball.vx = ((goalX - bx) / d) * speed;
    state.ball.vy = ((targetY - by) / d) * speed;
    state.ball.vz = 2.4;
    state.holder = null;
    state.noPickup = 1.6;
    state.shotWindow = 1.3;
    state.scriptedTeam = team;
    const gk = state.players.find(p => p.team !== team && p.role === 'gk');
    if (gk) {
      gk.guilt = 1.8;
      gk.pose = 'dive';
      gk.diveDir = rand() < 0.5 ? -1 : 1;
    }
  }

  function scoreGoal(team) {
    state.score[team] += 1;
    state.goalFlash = 1;
    state.kickoffAt = state.t + 1.1;
    state.kickoffTeam = team === 'blue' ? 'red' : 'blue';
    state.holder = null;
    for (const p of state.players) if (p.team === team) p.jump = 1;
  }

  function kickoff(team) {
    state.ball = { x: PW / 2, y: PH / 2, z: 0, vx: 0, vy: 0, vz: 0 };
    for (const p of state.players) {
      const f = FORMATION[p.slot];
      p.x = p.hx = p.team === 'blue' ? f.x : PW - f.x;
      p.y = p.hy = f.y;
      p.pose = 'run';
      p.jump = 0;
      p.guilt = 0;
      p.decision = 0;
      p.kickT = 0;
      p.moveSpeed = 0;
      p.wx = toWX(p.x);
      p.wz = toWZ(p.y);
    }
    const taker = state.players.find(p => p.team === team && p.role === 'mf')
      || state.players.find(p => p.team === team && p.role === 'fw');
    if (taker) {
      taker.x = PW / 2 - (team === 'blue' ? 1.1 : -1.1);
      taker.y = PH / 2;
      taker.wx = toWX(taker.x);
      taker.wz = toWZ(taker.y);
      state.holder = taker;
    }
  }

  function stepPlay(dt) {
    state.t += dt;
    for (const ev of state.pending) {
      if (!ev.done && state.t >= ev.t) {
        ev.done = true;
        shootScripted(ev.team);
      }
    }
    if (state.kickoffAt && state.t >= state.kickoffAt) {
      state.kickoffAt = 0;
      kickoff(state.kickoffTeam);
    }

    const ball = state.ball;
    const live = !state.kickoffAt;

    const byTeam = { blue: [], red: [] };
    for (const p of state.players) byTeam[p.team].push(p);
    for (const team of ['blue', 'red']) {
      byTeam[team].sort((a, b) => Math.hypot(a.x - ball.x, a.y - ball.y) - Math.hypot(b.x - ball.x, b.y - ball.y));
    }

    for (const p of state.players) {
      if (p.kickT > 0) p.kickT = Math.max(0, p.kickT - dt);
      const prevWX = p.wx;
      const prevWZ = p.wz;
      if (p.guilt > 0) {
        p.guilt -= dt;
        p.pose = 'dive';
        p.anim += dt * 4;
        p.moveSpeed = 0;
        continue;
      }
      const dir = p.team === 'blue' ? 1 : -1;
      const ownGoal = p.team === 'blue' ? 0 : PW;
      const rank = byTeam[p.team].indexOf(p);
      let tx = p.hx;
      let ty = p.hy;
      if (p.jump > 0) {
        p.jump = Math.max(0, p.jump - dt * 1.5);
        p.pose = p.jump > 0 ? 'celebrate' : 'run';
      } else if (p === state.holder) {
        tx = clamp(p.x + dir * 8, 3, PW - 3);
        ty = clamp(p.y + Math.sin(state.t * 1.6 + p.slot) * 3, 4, PH - 4);
        p.pose = 'run';
      } else if (p.role === 'gk') {
        tx = ownGoal === 0 ? 1.5 : PW - 1.5;
        ty = clamp(ball.y * 0.45 + PH / 2 * 0.55, 9.5, 16.5);
        p.pose = 'run';
      } else if (state.holder && state.holder.team === p.team) {
        const h = state.holder;
        tx = clamp(h.x + dir * (rank === 0 ? 5 : 7), 4, PW - 4);
        ty = clamp(h.y + (p.slot - 2) * 6, 4, PH - 4);
        p.pose = 'run';
      } else if (state.holder) {
        const h = state.holder;
        if (rank === 0) {
          tx = h.x;
          ty = h.y;
          p.pose = 'run';
        } else if (rank === 1) {
          tx = h.x + (ownGoal - h.x) * 0.35;
          ty = h.y + (PH / 2 - h.y) * 0.3;
          p.pose = 'run';
        } else {
          tx = p.hx + (ball.x - p.hx) * 0.18;
          ty = p.hy + (ball.y - p.hy) * 0.3;
          p.pose = 'run';
        }
      } else if (rank === 0) {
        tx = ball.x;
        ty = ball.y;
        p.pose = 'run';
      } else {
        tx = p.hx + (ball.x - p.hx) * 0.12;
        ty = p.hy + (ball.y - p.hy) * 0.25;
        p.pose = 'run';
      }
      const dx = tx - p.x;
      const dy = ty - p.y;
      const len = Math.hypot(dx, dy) || 1;
      const step = Math.min(len, p.speed * dt);
      p.x += (dx / len) * step;
      p.y += (dy / len) * step;
      p.anim += step * 2.4 + dt * 0.6;
      const nwx = toWX(p.x);
      const nwz = toWZ(p.y);
      const mdx = nwx - prevWX;
      const mdz = nwz - prevWZ;
      const moved = Math.hypot(mdx, mdz);
      p.moveSpeed = dt > 0 ? moved / dt : 0;
      if (moved > 0.002) p.targetYaw = Math.atan2(mdx, mdz);
      p.wx = nwx;
      p.wz = nwz;
      if (p === state.holder) {
        ball.x = p.x + (p.team === 'blue' ? 0.6 : -0.6);
        ball.y = p.y;
        ball.z = 0.2;
      }
    }

    if (!state.holder && ball.z < 0.9 && live && !(state.noPickup > 0)) {
      const near = nearestToBall(null);
      if (near && Math.hypot(near.x - ball.x, near.y - ball.y) < 0.9) {
        state.holder = near;
        near.decision = 0;
      }
    }
    if (state.holder) {
      for (const p of state.players) {
        if (p.team === state.holder.team || p.guilt > 0) continue;
        if (Math.hypot(p.x - state.holder.x, p.y - state.holder.y) < 0.85 && rand() < dt * 1.1) {
          state.holder = p;
          p.decision = 0;
          break;
        }
      }
    }
    if (state.holder) {
      const h = state.holder;
      const goalX = h.team === 'blue' ? PW : 0;
      const range = Math.abs(goalX - h.x);
      h.decision += dt;
      if (range < 8.5 && h.decision > 0.6 && h.role !== 'gk') {
        const foeGk = state.players.find(p => p.team !== h.team && p.role === 'gk');
        const aimY = foeGk ? clamp(foeGk.y + (rand() - 0.5) * 2, 11.5, 14.5) : PH / 2;
        const d = Math.hypot(goalX - h.x, aimY - h.y) || 1;
        state.ball.vx = ((goalX - h.x) / d) * 13;
        state.ball.vy = ((aimY - h.y) / d) * 13;
        state.ball.vz = 0.8;
        state.holder = null;
        h.pose = 'run';
        h.targetYaw = h.team === 'blue' ? Math.PI / 2 : -Math.PI / 2;
        markKick(h, 1.0);
        h.decision = 0;
        const gk = state.players.find(p => p.team !== h.team && p.role === 'gk');
        if (gk) { gk.guilt = 0.9; gk.diveDir = rand() < 0.5 ? -1 : 1; gk.pose = 'dive'; }
      } else if (h.decision > 1.6) {
        const mates = state.players
          .filter(p => p.team === h.team && p !== h && p.role !== 'gk')
          .sort((a, b) => b.x * (h.team === 'blue' ? 1 : -1) - a.x * (h.team === 'blue' ? 1 : -1));
        const mate = mates[0];
        if (mate) {
          const d = Math.hypot(mate.x - h.x, mate.y - h.y) || 1;
          state.ball.vx = ((mate.x - h.x) / d) * 18;
          state.ball.vy = ((mate.y - h.y) / d) * 18;
          state.ball.vz = 0.9;
          state.holder = null;
          h.pose = 'run';
          markKick(h, 0.75);
          h.decision = 0;
        }
      }
    }
    if (!state.holder) {
      ball.x += ball.vx * dt;
      ball.y += ball.vy * dt;
      ball.z = Math.max(0, ball.z + ball.vz * dt);
      ball.vz -= 6.5 * dt;
      const air = ball.z > 0.05 ? 0.15 : 2.4;
      const f = Math.exp(-air * dt);
      ball.vx *= f;
      ball.vy *= f;
      if (ball.z <= 0.02) {
        ball.z = 0;
        ball.vz = 0;
      }
      if (!state.kickoffAt && ball.z < 2.2 && ball.y > 10.8 && ball.y < 15.2) {
        const atGoal = ball.x > PW - 0.3 ? 'blue' : ball.x < 0.3 ? 'red' : null;
        if (atGoal) {
          if (state.shotWindow > 0 && state.scriptedTeam === atGoal) scoreGoal(atGoal);
          else {
            ball.x = atGoal === 'blue' ? PW - 1.7 : 1.7;
            ball.vx = atGoal === 'blue' ? -1.6 : 1.6;
            ball.vy *= 0.3;
            ball.vz = 1;
          }
        }
      }
      if (ball.x < -1.5 || ball.x > PW + 1.5 || ball.y < -1.5 || ball.y > PH + 1.5) {
        ball.x = clamp(ball.x, 2, PW - 2);
        ball.y = clamp(ball.y, 2, PH - 2);
        ball.vx = ball.vy = ball.vz = 0;
        ball.z = 0;
        const taker = nearestToBall(null);
        state.holder = taker;
        if (taker) taker.decision = 0;
      }
    }
    if (state.goalFlash > 0) state.goalFlash = Math.max(0, state.goalFlash - dt * 1.3);
    if (state.shotWindow > 0) state.shotWindow = Math.max(0, state.shotWindow - dt);
    if (state.noPickup > 0) state.noPickup = Math.max(0, state.noPickup - dt);
    if (state.t >= MATCH) startCelebration();
  }

  function startCelebration() {
    state.phase = 'celebrate';
    state.celebration = 0;
    state.holder = null;
    state.winner = 'blue';
    let best = null;
    for (const p of state.players) {
      if (p.team !== 'blue' || p.role === 'gk') continue;
      const d = Math.hypot(p.x - PW / 2, p.y - PH / 2);
      if (!best || d < best.d) best = { p, d };
    }
    state.captain = best ? best.p : null;
    if (state.captain) {
      state.captain.x = PW / 2;
      state.captain.y = PH / 2 + 1.4;
      state.captain.wx = toWX(state.captain.x);
      state.captain.wz = toWZ(state.captain.y);
      state.captain.pose = 'trophy';
      state.captain.moveSpeed = 0;
      state.captain.kickT = 0;
    }
    state.kickoffAt = 0;
  }

  function stepCelebration(dt) {
    state.celebration += dt;
    state.trophy = Math.min(1, state.trophy + dt * 0.9);
    const cap = state.captain;
    if (cap) {
      cap.anim += dt * 3;
      cap.pose = 'trophy';
      cap.moveSpeed = 0;
    }
    const others = state.players.filter(p => p.team === 'blue' && p !== cap);
    let i = 0;
    for (const p of others) {
      const ang = -Math.PI / 2 + (i / others.length) * TAU;
      i += 1;
      const tx = PW / 2 + Math.cos(ang) * 5;
      const ty = PH / 2 + Math.sin(ang) * 5;
      const prevWX = p.wx;
      const prevWZ = p.wz;
      const dx = tx - p.x;
      const dy = ty - p.y;
      const len = Math.hypot(dx, dy) || 1;
      const step = Math.min(len, 3.4 * dt);
      p.x += (dx / len) * step;
      p.y += (dy / len) * step;
      p.wx = toWX(p.x);
      p.wz = toWZ(p.y);
      const moved = Math.hypot(p.wx - prevWX, p.wz - prevWZ);
      if (moved > 0.002) p.targetYaw = Math.atan2(p.wx - prevWX, p.wz - prevWZ);
      p.moveSpeed = dt > 0 ? moved / dt : 0;
      p.anim += dt * 4;
      p.pose = 'celebrate';
      p.jump = Math.max(0, Math.sin(state.celebration * 4 + i)) * 0.22;
      p.kickT = Math.max(0, p.kickT - dt);
    }
    for (const p of state.players) {
      if (p.team === 'blue') continue;
      const prevWX = p.wx;
      const prevWZ = p.wz;
      const tx = Math.max(0.8, p.x - 3 * dt);
      const ty = p.y + (p.hy - p.y) * dt;
      p.x = tx;
      p.y = ty;
      p.wx = toWX(p.x);
      p.wz = toWZ(p.y);
      const moved = Math.hypot(p.wx - prevWX, p.wz - prevWZ);
      if (moved > 0.002) p.targetYaw = Math.atan2(p.wx - prevWX, p.wz - prevWZ);
      p.moveSpeed = dt > 0 ? moved / dt : 0;
      p.anim += dt * 6.2;
      p.pose = 'walk';
      p.jump = 0;
      p.guilt = 0;
      p.kickT = Math.max(0, p.kickT - dt);
    }
    if (state.celebration < 4.6) {
      for (let n = 0; n < 3; n += 1) spawnConfetti();
    }
    if (state.celebration > CELEBRATION) resetMatch();
  }

  // ---------- player, ball and trophy animation ----------
  function updateActors(dt, time) {
    const ball = state.ball;
    const ballX = toWX(ball.x);
    const ballZ = toWZ(ball.y);
    ballMesh.position.set(ballX, GROUND + 0.22 + ball.z * 0.62, ballZ);
    const speed = Math.hypot(ball.vx * SX, ball.vy * SZ);
    if (!state.holder && speed > 0.02 && dt > 0) {
      const axis = new THREE.Vector3(ball.vy * SZ, 0, -ball.vx * SX).normalize();
      ballMesh.rotateOnWorldAxis(axis, (speed * dt) / 0.22);
    }

    for (const view of playerViews.values()) {
      const p = view.p;
      if (!p) continue;
      const { root, model, tilt, legL, legR, armL, armR } = view;
      const wx = toWX(p.x);
      const wz = toWZ(p.y);
      const moving = p.moveSpeed > 0.25;
      let yaw = p.targetYaw;
      if (state.phase === 'celebrate') {
        if (p === state.captain) {
          yaw = Math.atan2(camera.position.x - wx, camera.position.z - wz);
        } else if (p.team === 'blue' && state.captain) {
          yaw = Math.atan2(toWX(state.captain.x) - wx, toWZ(state.captain.y) - wz);
        }
      } else if (!moving && p.role !== 'gk' && p.pose !== 'dive') {
        yaw = Math.atan2(ballX - wx, ballZ - wz);
      }
      if (p.kickT > 0 && state.phase !== 'celebrate') yaw = p.team === 'blue' ? Math.PI / 2 : -Math.PI / 2;
      if (dt > 0) view.rootYaw = lerpAngle(view.rootYaw, yaw, 1 - Math.exp(-12 * dt));
      root.position.set(wx, GROUND, wz);
      root.rotation.y = view.rootYaw;

      const jumpY = Math.max(0, p.jump) * (state.phase === 'celebrate' ? 0.78 : 0.7);
      model.position.y = jumpY;

      // reset the pose each frame, then layer the current action on top
      tilt.rotation.set(0, 0, 0);
      tilt.position.set(0, 0, 0);
      view.head.rotation.set(0, 0, 0);
      legL.hip.rotation.set(0, 0, 0);
      legR.hip.rotation.set(0, 0, 0);
      legL.knee.rotation.set(0, 0, 0);
      legR.knee.rotation.set(0, 0, 0);
      legL.foot.rotation.set(0, 0, 0);
      legR.foot.rotation.set(0, 0, 0);
      armL.shoulder.rotation.set(0, 0, armL.side * -0.13);
      armR.shoulder.rotation.set(0, 0, armR.side * 0.13);
      armL.elbow.rotation.set(-0.22, 0, 0);
      armR.elbow.rotation.set(-0.22, 0, 0);

      const phase = p.anim * 1.06;
      const idle = Math.sin(time * 1.8 + p.slot * 1.7 + (p.team === 'blue' ? 0 : 2)) * 0.5 + 0.5;
      tilt.position.y = 0.006 * idle;

      if (p.pose === 'dive') {
        const dir = p.diveDir || 1;
        tilt.rotation.z = -dir * 1.12;
        tilt.position.y = 0.38;
        model.position.y = Math.max(jumpY, 0.08);
        armL.shoulder.rotation.set(-Math.PI * 0.85, 0, -0.25);
        armR.shoulder.rotation.set(-Math.PI * 0.85, 0, 0.25);
        armL.elbow.rotation.x = -0.15;
        armR.elbow.rotation.x = -0.15;
        legL.hip.rotation.x = 0.2;
        legR.hip.rotation.x = -0.12;
        legL.knee.rotation.x = 0.25;
        legR.knee.rotation.x = 0.2;
        view.head.rotation.z = dir * 0.2;
      } else if (p.pose === 'trophy') {
        armL.shoulder.rotation.set(Math.PI - 0.12, 0, -0.1);
        armR.shoulder.rotation.set(Math.PI - 0.12, 0, 0.1);
        armL.elbow.rotation.x = -0.5;
        armR.elbow.rotation.x = -0.5;
        legL.hip.rotation.x = Math.sin(phase) * 0.12;
        legR.hip.rotation.x = -Math.sin(phase) * 0.12;
        legL.knee.rotation.x = 0.08;
        legR.knee.rotation.x = 0.08;
        tilt.rotation.x = 0.03 * Math.sin(phase * 0.5);
      } else if (p.pose === 'celebrate') {
        const bounce = Math.abs(Math.sin(phase * 0.85));
        armL.shoulder.rotation.set(Math.PI - 0.18 - bounce * 0.12, 0, -0.28);
        armR.shoulder.rotation.set(Math.PI - 0.18 - bounce * 0.12, 0, 0.28);
        armL.elbow.rotation.x = -0.28 - bounce * 0.2;
        armR.elbow.rotation.x = -0.28 - bounce * 0.2;
        legL.hip.rotation.x = Math.sin(phase * 0.85) * 0.32;
        legR.hip.rotation.x = -Math.sin(phase * 0.85) * 0.32;
        legL.knee.rotation.x = 0.18 + Math.max(0, -Math.sin(phase * 0.85)) * 0.55;
        legR.knee.rotation.x = 0.18 + Math.max(0, Math.sin(phase * 0.85)) * 0.55;
        tilt.rotation.x = 0.05;
      } else {
        // run / walk, with the legs and arms paired diagonally
        const run = p.pose === 'walk' ? 0.5 : moving ? 1 : 0;
        const swing = Math.sin(phase) * (p.pose === 'walk' ? 0.5 : 0.82) * run;
        const bendL = Math.max(0, -Math.sin(phase)) * (p.pose === 'walk' ? 0.5 : 1.12) * run;
        const bendR = Math.max(0, Math.sin(phase)) * (p.pose === 'walk' ? 0.5 : 1.12) * run;
        legL.hip.rotation.x = swing;
        legR.hip.rotation.x = -swing;
        legL.knee.rotation.x = 0.08 + bendL;
        legR.knee.rotation.x = 0.08 + bendR;
        legL.foot.rotation.x = -0.12 - bendL * 0.25;
        legR.foot.rotation.x = -0.12 - bendR * 0.25;
        armL.shoulder.rotation.x = -swing * 0.82;
        armR.shoulder.rotation.x = swing * 0.82;
        armL.elbow.rotation.x = -0.3 - run * 0.8;
        armR.elbow.rotation.x = -0.3 - run * 0.8;
        tilt.rotation.x = run * 0.1 + (p.pose === 'walk' ? 0.03 : 0);
        tilt.position.y = 0.006 * idle + Math.abs(Math.sin(phase)) * 0.045 * run;
        model.position.y = jumpY;
        if (run === 0) {
          armL.elbow.rotation.x = -0.25 - idle * 0.05;
          armR.elbow.rotation.x = -0.25 - idle * 0.05;
          legL.knee.rotation.x = 0.06;
          legR.knee.rotation.x = 0.06;
        }
      }

      // a kick is a short overlay so it survives the AI resetting the pose
      if (p.kickT > 0) {
        const k = 1 - p.kickT / 0.44;
        const power = p.kickPower || 1;
        const strike = Math.sin(Math.PI * Math.pow(clamp(k, 0, 1), 0.78));
        const windup = Math.sin(Math.PI * clamp(k * 1.7, 0, 1));
        legR.hip.rotation.x = (0.5 * windup - 1.25 * strike) * power;
        legR.knee.rotation.x = 0.28 + Math.max(0, 0.55 * windup - 0.95 * strike) * power;
        legL.hip.rotation.x = -0.14 * strike;
        legL.knee.rotation.x = 0.1 + 0.2 * strike;
        armL.shoulder.rotation.x = -0.5 * strike;
        armR.shoulder.rotation.x = 0.55 * strike;
        armL.shoulder.rotation.z = -0.24;
        armR.shoulder.rotation.z = 0.24;
        armL.elbow.rotation.x = -0.35;
        armR.elbow.rotation.x = -0.35;
        tilt.rotation.x += 0.12 * strike;
        view.head.rotation.x = 0.14 * strike;
      }
    }

    // trophy follows the captain, held above the raised hands
    if (state.phase === 'celebrate' && state.captain) {
      const cap = state.captain;
      const bounce = Math.sin(state.celebration * 4) * 0.06;
      trophy.visible = state.trophy > 0.03;
      trophy.position.set(toWX(cap.x), GROUND + 2.1 + Math.max(0, cap.jump) * 0.78 + bounce, toWZ(cap.y));
      trophy.rotation.y = viewYaw(cap);
      trophy.scale.setScalar(0.92 + state.trophy * 0.08);
    } else {
      trophy.visible = false;
    }
  }

  function viewYaw(player) {
    const view = playerViews.get(`${player.team}-${player.slot}`);
    return view ? view.rootYaw : 0;
  }

  // ---------- day / night environment ----------
  const DAY = {
    skyTop: new THREE.Color('#2f7fda'),
    skyHorizon: new THREE.Color('#ffe7c5'),
    skyBottom: new THREE.Color('#a9d6ff'),
    skyLow: new THREE.Color('#8fc8ff'),
    fog: new THREE.Color('#d5e8ff'),
    hemiSky: new THREE.Color('#e8f4ff'),
    hemiGround: new THREE.Color('#6e8058'),
    sunLight: new THREE.Color('#fff3da'),
    cloud: new THREE.Color('#ffffff'),
    cloudEmissive: new THREE.Color('#000000'),
    sunCore: new THREE.Color('#fff7e0'),
    sunHalo: new THREE.Color('#ffedc0'),
    strip: new THREE.Color('#e6c98d'),
    glass: new THREE.Color('#27456f'),
    lamp: new THREE.Color('#fff4d2'),
    waterfall: new THREE.Color('#dff3ff'),
    mist: new THREE.Color('#d8efff'),
  };
  const NIGHT = {
    skyTop: new THREE.Color('#020617'),
    skyHorizon: new THREE.Color('#1b3765'),
    skyBottom: new THREE.Color('#0a1a3a'),
    skyLow: new THREE.Color('#0e2650'),
    fog: new THREE.Color('#0a1834'),
    hemiSky: new THREE.Color('#2b4a86'),
    hemiGround: new THREE.Color('#161a2a'),
    sunLight: new THREE.Color('#97b6ff'),
    cloud: new THREE.Color('#93a4c8'),
    cloudEmissive: new THREE.Color('#1d3668'),
    sunCore: new THREE.Color('#e9f1ff'),
    sunHalo: new THREE.Color('#c8dcff'),
    strip: new THREE.Color('#ffe6aa'),
    glass: new THREE.Color('#ffd58a'),
    lamp: new THREE.Color('#ffe0a0'),
    waterfall: new THREE.Color('#a8d5ff'),
    mist: new THREE.Color('#8bb8ee'),
  };
  const _mixColor = new THREE.Color();
  function mixColor(target, day, night, t) {
    return target.copy(night).lerp(day, t);
  }
  function setEnvironment(t, animate) {
    const night = 1 - t;
    // sky gradient canvas
    const grad = skyCtx.createLinearGradient(0, 0, 0, 256);
    mixColor(_mixColor, DAY.skyTop, NIGHT.skyTop, t);
    grad.addColorStop(0, `#${_mixColor.getHexString()}`);
    mixColor(_mixColor, DAY.skyHorizon, NIGHT.skyHorizon, t);
    grad.addColorStop(0.5, `#${_mixColor.getHexString()}`);
    mixColor(_mixColor, DAY.skyLow, NIGHT.skyLow, t);
    grad.addColorStop(0.56, `#${_mixColor.getHexString()}`);
    mixColor(_mixColor, DAY.skyBottom, NIGHT.skyBottom, t);
    grad.addColorStop(1, `#${_mixColor.getHexString()}`);
    skyCtx.fillStyle = grad;
    skyCtx.fillRect(0, 0, 8, 256);
    skyTexture.needsUpdate = true;

    mixColor(scene.fog.color, DAY.fog, NIGHT.fog, t);
    scene.fog.near = lerp(76, 92, t);
    scene.fog.far = lerp(270, 330, t);

    mixColor(hemiLight.color, DAY.hemiSky, NIGHT.hemiSky, t);
    mixColor(hemiLight.groundColor, DAY.hemiGround, NIGHT.hemiGround, t);
    hemiLight.intensity = lerp(0.58, 1.0, t);
    mixColor(sunLight.color, DAY.sunLight, NIGHT.sunLight, t);
    sunLight.intensity = lerp(0.9, 2.8, t);

    for (const light of floodLights) light.intensity = night * 430;

    mixColor(cloudMaterial.color, DAY.cloud, NIGHT.cloud, t);
    mixColor(cloudMaterial.emissive, DAY.cloudEmissive, NIGHT.cloudEmissive, t);
    cloudMaterial.emissiveIntensity = night * 0.58;

    mixColor(stripMaterial.color, DAY.strip, NIGHT.strip, t);
    mixColor(glassMaterial.color, DAY.glass, NIGHT.glass, t);
    mixColor(poleLampMaterial.color, DAY.lamp, NIGHT.lamp, t);
    mixColor(waterfallMaterial.color, DAY.waterfall, NIGHT.waterfall, t);
    mixColor(waterfallMist.material.color, DAY.mist, NIGHT.mist, t);
    mixColor(pond.material.color, new THREE.Color('#3d9ce0'), new THREE.Color('#255f96'), t);

    mixColor(sunCore.material.color, DAY.sunCore, NIGHT.sunCore, t);
    mixColor(sunHalo.material.color, DAY.sunHalo, NIGHT.sunHalo, t);
    sunCore.scale.setScalar(lerp(0.55, 0.85, t));
    sunHalo.scale.setScalar(lerp(14, 22, t));
    sunHalo.material.opacity = lerp(0.85, 0.96, t);
    starMaterial.opacity = night * 0.95;
    stars.visible = night > 0.02;

    goalGlowMaterial.opacity = night * 0.85;
    lampGlowMaterial.opacity = night * 0.68;
    scoreGlow.material.opacity = night * 0.42;
    waterfallMist.material.opacity = lerp(0.3, 0.55, t);
    renderer.toneMappingExposure = lerp(0.98, 1.05, t);
    renderer.shadowMap.needsUpdate = animate;
  }

  // ---------- theme + loop ----------
  const rootEl = document.documentElement;
  const isDark = () => {
    const mode = rootEl.dataset.theme;
    if (mode === 'dark') return true;
    if (mode === 'light') return false;
    return matchMedia('(prefers-color-scheme: dark)').matches;
  };
  let themeTarget = isDark() ? 0 : 1;
  let themeMix = themeTarget;
  let running = false;
  let raf = 0;
  let last = 0;
  let clock = 0;
  let ceremonyZoom = 0;
  let onScreen = false;
  let staticDrawn = false;
  let lastHudKey = '';
  let scoreKey = '';

  function resize() {
    const w = Math.max(1, stack.clientWidth);
    const h = Math.max(1, stack.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    fitCamera();
    if (!running) drawFrame(0, false);
  }

  function renderScene() {
    camTarget.copy(CAM_TARGET).lerp(CEREMONY_TARGET, ceremonyZoom);
    if (!reduce.matches) {
      const sway = Math.sin(clock * 0.21) * 0.022;
      const lift = Math.sin(clock * 0.17 + 1.3) * 0.012;
      const az = CAM.az + sway;
      const el = CAM.el + lift;
      const distance = fitFor(camera.aspect || 2) * (1 - ceremonyZoom * 0.22);
      camera.position.set(
        camTarget.x + Math.sin(az) * Math.cos(el) * distance,
        camTarget.y + Math.sin(el) * distance,
        camTarget.z + Math.cos(az) * Math.cos(el) * distance,
      );
      camera.lookAt(camTarget);
    } else {
      camera.position.copy(camTarget).addScaledVector(camDir, fitFor(camera.aspect || 2));
      camera.lookAt(camTarget);
    }
    renderer.render(scene, camera);
  }

  function updateHudAndScreen() {
    const secs = Math.min(MATCH, Math.floor(state.t));
    const clockText = state.phase === 'celebrate' ? 'FULL TIME' : `00:${String(secs).padStart(2, '0')}`;
    const key = `${state.score.blue}-${state.score.red}-${clockText}`;
    if (key !== lastHudKey) {
      lastHudKey = key;
      if (slide) slide.toggleAttribute('data-final', state.phase === 'celebrate');
      if (hud.blue) hud.blue.textContent = String(state.score.blue);
      if (hud.red) hud.red.textContent = String(state.score.red);
      if (hud.clock) hud.clock.textContent = clockText;
      if (hud.state) {
        hud.state.textContent = state.phase === 'celebrate' ? 'BLUE WINS' : 'LIVE';
        hud.state.classList.toggle('is-final', state.phase === 'celebrate');
      }
    }
    const final = state.phase === 'celebrate';
    const sKey = `${state.score.blue}-${state.score.red}-${final ? 'F' : secs}`;
    if (sKey !== scoreKey) {
      scoreKey = sKey;
      drawScoreboard(final);
    }
  }

  function drawFrame(dt, advance = true) {
    if (advance) {
      if (state.phase === 'play') stepPlay(dt); else stepCelebration(dt);
      clock += dt;
    }
    updateActors(dt, clock);
    updateConfetti(dt);
    if (dt > 0) {
      const wantZoom = state.phase === 'celebrate' ? 1 : 0;
      ceremonyZoom += (wantZoom - ceremonyZoom) * (1 - Math.exp(-dt * 2.6));
    }
    waterfallTexture.offset.y = (waterfallTexture.offset.y - dt * 0.55) % 1;
    if (dt > 0) {
      cloudLayer.children.forEach((cloud, index) => {
        const data = cloud.userData;
        cloud.position.x = data.baseX + Math.sin(clock * 0.045 + data.phase) * 1.8 + data.drift * Math.sin(clock * 0.03 + index);
        cloud.position.z = data.baseZ + Math.cos(clock * 0.036 + data.phase) * 0.8;
      });
    }
    if (Math.abs(themeMix - themeTarget) > 0.001) {
      const ease = 1 - Math.exp(-dt * 4.2);
      themeMix += (themeTarget - themeMix) * ease;
      if (Math.abs(themeMix - themeTarget) < 0.003) themeMix = themeTarget;
    }
    setEnvironment(themeMix, dt > 0);
    updateHudAndScreen();
    renderScene();
  }

  function tick(now) {
    if (!running) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000 || 0.016));
    last = now;
    drawFrame(dt, true);
    raf = requestAnimationFrame(tick);
  }

  function start() {
    if (reduce.matches) {
      if (!staticDrawn) {
        staticDrawn = true;
        resetMatch();
        for (let i = 0; i < 60; i += 1) {
          if (state.phase === 'play') stepPlay(0.2); else stepCelebration(0.2);
        }
        themeMix = themeTarget;
        clock = 0;
        setEnvironment(themeMix, false);
        drawFrame(0, false);
      }
      return;
    }
    if (running) return;
    running = true;
    last = performance.now();
    raf = requestAnimationFrame(tick);
  }

  function stop() {
    running = false;
    cancelAnimationFrame(raf);
  }

  function syncRunning() {
    if (onScreen && !document.hidden && !reduce.matches) start();
    else stop();
    if (reduce.matches && onScreen) start();
  }

  function onThemeChange() {
    themeTarget = isDark() ? 0 : 1;
    if (!running) {
      themeMix = themeTarget;
      if (reduce.matches) {
        staticDrawn = false;
        if (onScreen) start();
      } else {
        drawFrame(0, false);
      }
    }
  }

  // Wire up input, observers and animation.
  const observer = new MutationObserver(onThemeChange);
  observer.observe(rootEl, { attributes: true, attributeFilter: ['data-theme'] });
  if (reduce.addEventListener) {
    reduce.addEventListener('change', () => {
      if (reduce.matches) {
        stop();
        staticDrawn = false;
        start();
      } else {
        staticDrawn = false;
        resetMatch();
        syncRunning();
      }
    });
  }

  const stage = stack;
  fitCamera();
  resize();
  resetMatch();
  updateActors(0, 0);
  updateHudAndScreen();
  drawFrame(0, false);

  if ('ResizeObserver' in window) new ResizeObserver(() => resize()).observe(stack);
  else window.addEventListener('resize', resize);

  if ('IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting;
      if (onScreen && !running && !reduce.matches) {
        last = performance.now();
        start();
      } else {
        syncRunning();
      }
    }, { threshold: 0.1 }).observe(stage);
  } else {
    onScreen = true;
    syncRunning();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop(); else syncRunning();
  });
}
