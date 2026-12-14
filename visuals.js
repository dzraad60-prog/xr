import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const TONE_MAPPING = THREE.AgXToneMapping ?? THREE.ACESFilmicToneMapping;
const DEFAULT_MAX_EFFECT_PR = 1;

const ENV_LIGHT = 0.72;
const RIM_LIGHT = 0.36;
const OBJECT_TINT = 0.55;
const FOG_DENSITY = 0.016;
const MAX_SPLAT_SAMPLES = 20000;
const MAX_MESH_SAMPLES = 400;

const SHADOW_MAP_SIZE = 1024;
const BLOB_TEX_SIZE = 128;
const BLOB_MAX_SPAN = 4.0;

const FRAME_TARGET_MS = 1000 / 60;
const OVERLOAD_MS = 28;
const OVERLOAD_SECONDS = 2.5;
const XR_OVERLOAD_MS = 24;
const XR_OVERLOAD_SECONDS = 2.5;
const SETTLE_SECONDS = 1.5;

const TIERS = [
  { scale: 1.0,  godRays: true  },
  { scale: 0.85, godRays: true  },
  { scale: 0.7,  godRays: true  },
  { scale: 0.55, godRays: false }
];

const VERT = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const GodRaysShader = {
  uniforms: {
    tDiffuse: { value: null },
    sunUV: { value: new THREE.Vector2(0.5, 0.5) },
    intensity: { value: 0.0 },
    density: { value: 0.95 },
    decay: { value: 0.94 },
    weight: { value: 0.31 },
    threshold: { value: 0.55 }
  },
  vertexShader: VERT,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform vec2 sunUV;
    uniform float intensity;
    uniform float density;
    uniform float decay;
    uniform float weight;
    uniform float threshold;
    varying vec2 vUv;
    const int SAMPLES = 16;
    void main() {
      vec4 base = texture2D(tDiffuse, vUv);
      if (intensity <= 0.001) { gl_FragColor = base; return; }
      vec2 dStep = (vUv - sunUV) * (density / float(SAMPLES));
      vec2 coord = vUv;
      float illum = 1.0;
      vec3 acc = vec3(0.0);
      for (int i = 0; i < SAMPLES; i++) {
        coord -= dStep;
        vec3 s = texture2D(tDiffuse, coord).rgb;
        float lum = dot(s, vec3(0.2126, 0.7152, 0.0722));
        acc += s * max(lum - threshold, 0.0) * illum * weight;
        illum *= decay;
      }
      gl_FragColor = vec4(base.rgb + acc * intensity, base.a);
    }
  `
};

const RealismGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    resolution: { value: new THREE.Vector2(1, 1) },
    focusUV: { value: new THREE.Vector2(0.5, 0.5) },
    focusRadius: { value: 0.22 },
    blurAmount: { value: 0.75 },
    edgeAmount: { value: 0.45 },
    hazeAmount: { value: 0.10 },
    hazeColor: { value: new THREE.Color(0.55, 0.62, 0.72) },
    tint: { value: new THREE.Color(1, 1, 1) },
    tintAmount: { value: 0.12 },
    vignette: { value: 0.28 },
    contrast: { value: 1.05 },
    saturation: { value: 1.04 },
    grain: { value: 0.008 },
    chroma: { value: 0.0015 },
    distortion: { value: 0.03 },
    micro: { value: 0.25 },
    time: { value: 0.0 }
  },
  vertexShader: VERT,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform vec2 resolution;
    uniform vec2 focusUV;
    uniform float focusRadius;
    uniform float blurAmount;
    uniform float edgeAmount;
    uniform float hazeAmount;
    uniform float vignette;
    uniform float contrast;
    uniform float saturation;
    uniform float grain;
    uniform float chroma;
    uniform float distortion;
    uniform float micro;
    uniform float tintAmount;
    uniform float time;
    uniform vec3 hazeColor;
    uniform vec3 tint;
    varying vec2 vUv;

    float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

    float hash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    void main() {
      vec2 px = 1.0 / resolution;
      vec2 aspectVec = vec2(resolution.x / resolution.y, 1.0);
      vec2 c = vUv - 0.5;
      float r2 = dot(c, c);

      vec2 uv = clamp(0.5 + c * (1.0 + distortion * r2), 0.0, 1.0);

      float dist = length((vUv - focusUV) * aspectVec);
      float k = smoothstep(focusRadius, focusRadius + 0.5, dist) * blurAmount;

      vec2 ca = c * chroma * (1.0 - k) * (r2 * 4.0);
      vec3 sharp = vec3(
        texture2D(tDiffuse, uv + ca).r,
        texture2D(tDiffuse, uv).g,
        texture2D(tDiffuse, uv - ca).b
      );

      vec3 col = sharp;
      if (k > 0.001) {
        float radius = mix(1.0, 7.0, k);
        vec3 acc = sharp;
        for (int i = 0; i < 12; i++) {
          float a = float(i) * 2.3999632;
          float rr = sqrt((float(i) + 1.0) / 12.0) * radius;
          acc += texture2D(tDiffuse, uv + vec2(cos(a), sin(a)) * rr * px).rgb;
        }
        col = mix(sharp, acc / 13.0, k);
      }

      float fine = (1.0 - k) * micro;
      if (fine > 0.001) {
        vec3 around = texture2D(tDiffuse, uv + vec2( px.x,  px.y)).rgb
                    + texture2D(tDiffuse, uv + vec2(-px.x,  px.y)).rgb
                    + texture2D(tDiffuse, uv + vec2( px.x, -px.y)).rgb
                    + texture2D(tDiffuse, uv + vec2(-px.x, -px.y)).rgb;
        col += (sharp - around * 0.25) * fine;
      }

      float hx = luma(texture2D(tDiffuse, uv + vec2(2.0 * px.x, 0.0)).rgb)
               - luma(texture2D(tDiffuse, uv - vec2(2.0 * px.x, 0.0)).rgb);
      float hy = luma(texture2D(tDiffuse, uv + vec2(0.0, 2.0 * px.y)).rgb)
               - luma(texture2D(tDiffuse, uv - vec2(0.0, 2.0 * px.y)).rgb);
      float edge = clamp(length(vec2(hx, hy)) * 2.5, 0.0, 1.0);
      col += vec3(1.0, 0.97, 0.92) * edge * edgeAmount * smoothstep(0.25, 1.0, luma(col)) * 0.5;

      float haze = hazeAmount * smoothstep(0.15, 1.1, dist);
      col = mix(col, hazeColor, haze);
      col *= mix(vec3(1.0), tint, tintAmount);

      col = (col - 0.5) * contrast + 0.5;
      float g = luma(col);
      col = mix(vec3(g), col, saturation);

      float n = hash12(gl_FragCoord.xy + vec2(fract(time * 0.61) * 97.0, fract(time * 0.37) * 53.0)) - 0.5;
      col += n * grain * (1.0 - smoothstep(0.25, 0.95, g));

      vec2 v = vUv - 0.5;
      col *= 1.0 - vignette * dot(v, v) * 2.0;

      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `
};

// Grain-free WebXR optical lens atmosphere: subtle depth haze, color-matched rim tint, and soft vignette.
const XRAtmosphereShader = {
  uniforms: {
    vignetteAmount: { value: 0.26 },
    hazeAmount: { value: 0.045 },
    hazeColor: { value: new THREE.Color(0.55, 0.62, 0.72) },
    gradeColor: { value: new THREE.Color(1.0, 0.97, 0.92) },
    gradeAmount: { value: 0.04 }
  },
  vertexShader: `
    varying vec2 vNdc;
    void main() {
      vNdc = position.xy;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `,
  fragmentShader: `
    uniform float vignetteAmount;
    uniform float hazeAmount;
    uniform vec3 hazeColor;
    uniform vec3 gradeColor;
    uniform float gradeAmount;
    varying vec2 vNdc;

    void main() {
      float r = length(vNdc);

      float h = hazeAmount * smoothstep(0.25, 1.35, r);
      vec3 col = hazeColor;
      float a = h;

      float gaGrade = gradeAmount;
      float aGradeOut = a + gaGrade * (1.0 - a);
      if (aGradeOut > 1e-4) {
        col = (col * a * (1.0 - gaGrade) + gradeColor * gaGrade) / aGradeOut;
        a = aGradeOut;
      }

      float vig = smoothstep(0.55, 1.38, r) * vignetteAmount;
      float aOut = a + vig * (1.0 - a);
      if (aOut < 1e-4) discard;
      vec3 finalCol = (col * a * (1.0 - vig)) / aOut;
      gl_FragColor = vec4(finalCol, clamp(aOut, 0.0, 0.75));
    }
  `
};

// WebXR Additive Light Bleed + Volumetric God Rays Dome (renders natively in both eyes).
const XRSunGlowShader = {
  uniforms: {
    time: { value: 0 },
    sunWorld: { value: new THREE.Vector3(0.4, 0.8, 0.3).normalize() },
    sunColor: { value: new THREE.Color(1.0, 0.94, 0.82) },
    sunAmount: { value: 0 }
  },
  vertexShader: `
    varying vec3 vWorldDir;
    void main() {
      vWorldDir = position;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: `
    uniform float time;
    uniform float sunAmount;
    uniform vec3 sunWorld;
    uniform vec3 sunColor;
    varying vec3 vWorldDir;

    float h1(float x) { return fract(sin(x * 127.1) * 43758.5453); }
    float vnoise(float x) {
      float i = floor(x);
      float f = fract(x);
      f = f * f * (3.0 - 2.0 * f);
      return mix(h1(i), h1(i + 1.0), f);
    }

    void main() {
      if (sunAmount <= 0.001) discard;
      vec3 w = normalize(vWorldDir);
      float sd = max(dot(w, sunWorld), 0.0);
      if (sd <= 0.001) discard;

      // Wide atmospheric light bleed + optical Mie halo + solar core
      float bleed = pow(sd, 4.0) * 0.14 + pow(sd, 24.0) * 0.28 + pow(sd, 120.0) * 0.85;

      // Volumetric crepuscular god rays
      vec3 upv = abs(sunWorld.y) > 0.95 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
      vec3 u = normalize(cross(sunWorld, upv));
      vec3 v = cross(sunWorld, u);
      float an = atan(dot(w, v), dot(w, u));
      float ray1 = vnoise(an * 8.0 + time * 0.06);
      float ray2 = vnoise(an * 17.0 - time * 0.04);
      float rays = smoothstep(0.15, 0.95, ray1 * 0.65 + ray2 * 0.35);
      float godRayBand = pow(sd, 5.0) * rays * 0.34;

      gl_FragColor = vec4(sunColor * (bleed + godRayBand) * sunAmount, 1.0);
    }
  `
};

const s2l = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const lumOf = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

let analysisCanvas = null;
function getCtx2d(w, h) {
  if (!analysisCanvas) analysisCanvas = document.createElement('canvas');
  analysisCanvas.width = w;
  analysisCanvas.height = h;
  const g = analysisCanvas.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  return g;
}

function isEquirectMapping(tex) {
  return tex.mapping === THREE.EquirectangularReflectionMapping ||
         tex.mapping === THREE.EquirectangularRefractionMapping;
}

function isSplatLike(n) {
  return !!(
    n.isSplatMesh || n.packedSplats || n.numSplats !== undefined ||
    n.recolor?.isColor || typeof n.forEachSplat === 'function' ||
    /splat/i.test(n.constructor?.name || '')
  );
}

function makeEnv() {
  return {
    valid: false,
    source: 'none',
    texture: null,
    sky: new THREE.Color(0.5, 0.55, 0.65),
    ground: new THREE.Color(0.25, 0.25, 0.25),
    ambient: new THREE.Color(0.4, 0.4, 0.4),
    sun: new THREE.Color(1, 0.95, 0.85),
    sunDir: new THREE.Vector3(0.4, 0.8, 0.3).normalize(),
    sunConf: 0,
    lum: 0.4
  };
}

function readEquirectLinear(tex) {
  const img = tex.image;
  if (!img) return null;
  const W = 128;
  const H = 64;
  const out = new Float32Array(W * H * 3);
  const linearSource = tex.colorSpace === THREE.LinearSRGBColorSpace || tex.colorSpace === THREE.NoColorSpace;
  try {
    if (img.data && img.width && img.height) {
      const d = img.data;
      const iw = img.width;
      const ih = img.height;
      const ch = Math.max(3, Math.round(d.length / (iw * ih)));
      const half = d instanceof Uint16Array;
      const u8 = d instanceof Uint8Array || d instanceof Uint8ClampedArray;
      for (let y = 0; y < H; y++) {
        const sy = Math.min(ih - 1, Math.floor(((y + 0.5) / H) * ih));
        for (let x = 0; x < W; x++) {
          const sx = Math.min(iw - 1, Math.floor(((x + 0.5) / W) * iw));
          const i = (sy * iw + sx) * ch;
          const o = (y * W + x) * 3;
          for (let k = 0; k < 3; k++) {
            let v = d[i + k];
            if (half) v = THREE.DataUtils.fromHalfFloat(v);
            else if (u8) {
              v /= 255;
              if (!linearSource) v = s2l(v);
            }
            out[o + k] = v;
          }
        }
      }
      return { w: W, h: H, rgb: out };
    }
    const g = getCtx2d(W, H);
    g.drawImage(img, 0, 0, W, H);
    const px = g.getImageData(0, 0, W, H).data;
    for (let i = 0; i < W * H; i++) {
      const r = px[i * 4] / 255;
      const gg = px[i * 4 + 1] / 255;
      const b = px[i * 4 + 2] / 255;
      out[i * 3] = linearSource ? r : s2l(r);
      out[i * 3 + 1] = linearSource ? gg : s2l(gg);
      out[i * 3 + 2] = linearSource ? b : s2l(b);
    }
    return { w: W, h: H, rgb: out };
  } catch {
    return null;
  }
}

function analyzeEquirect(tex, env, findSun) {
  const px = readEquirectLinear(tex);
  if (!px) return false;
  const { w, h, rgb } = px;
  const firstRowIsTop = !!tex.flipY;
  const amb = [0, 0, 0];
  const sky = [0, 0, 0];
  const gnd = [0, 0, 0];
  let wa = 0;
  let ws = 0;
  let wg = 0;
  let peak = 0;
  let pLon = 0.5;
  let pLat = 0;
  let pr = 1;
  let pg = 1;
  let pb = 1;
  for (let y = 0; y < h; y++) {
    const row = firstRowIsTop ? y : h - 1 - y;
    const lat = (0.5 - (row + 0.5) / h) * Math.PI;
    const wl = Math.cos(lat);
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      const r = rgb[o];
      const g = rgb[o + 1];
      const b = rgb[o + 2];
      amb[0] += r * wl; amb[1] += g * wl; amb[2] += b * wl; wa += wl;
      if (lat > 0) { sky[0] += r * wl; sky[1] += g * wl; sky[2] += b * wl; ws += wl; }
      else { gnd[0] += r * wl; gnd[1] += g * wl; gnd[2] += b * wl; wg += wl; }
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (l > peak && lat > -0.1) { peak = l; pLon = (x + 0.5) / w; pLat = lat; pr = r; pg = g; pb = b; }
    }
  }
  if (wa <= 0) return false;
  env.ambient.setRGB(amb[0] / wa, amb[1] / wa, amb[2] / wa);
  if (ws > 0) env.sky.setRGB(sky[0] / ws, sky[1] / ws, sky[2] / ws); else env.sky.copy(env.ambient);
  if (wg > 0) env.ground.setRGB(gnd[0] / wg, gnd[1] / wg, gnd[2] / wg); else env.ground.copy(env.ambient).multiplyScalar(0.6);
  env.lum = lumOf(env.ambient);
  if (findSun) {
    const phi = (pLon - 0.5) * 2 * Math.PI;
    env.sunDir.set(Math.cos(phi) * Math.cos(pLat), Math.sin(pLat), Math.sin(phi) * Math.cos(pLat));
    env.sun.setRGB(pr, pg, pb);
    const ratio = peak / Math.max(env.lum, 1e-3);
    env.sunConf = THREE.MathUtils.clamp((ratio - 2.5) / 5, 0, 1);
  } else {
    env.sunConf = 0;
  }
  return true;
}

function analyzeCube(tex, env) {
  const faces = tex.image;
  if (!Array.isArray(faces) || faces.length < 6) return false;
  const faceColor = [];
  try {
    const g = getCtx2d(16, 16);
    for (let f = 0; f < 6; f++) {
      g.clearRect(0, 0, 16, 16);
      g.drawImage(faces[f], 0, 0, 16, 16);
      const d = g.getImageData(0, 0, 16, 16).data;
      let r = 0; let gg = 0; let b = 0;
      for (let i = 0; i < 256; i++) { r += s2l(d[i * 4] / 255); gg += s2l(d[i * 4 + 1] / 255); b += s2l(d[i * 4 + 2] / 255); }
      faceColor.push(new THREE.Color(r / 256, gg / 256, b / 256));
    }
  } catch {
    return false;
  }
  env.ambient.set(0, 0, 0);
  for (const c of faceColor) env.ambient.add(c);
  env.ambient.multiplyScalar(1 / 6);
  env.sky.copy(faceColor[2]);
  env.ground.copy(faceColor[3]);
  env.lum = lumOf(env.ambient);
  env.sunConf = 0;
  return true;
}

export function createVisuals(ctx) {
  const { renderer, scene, camera, controls, contentRoot, dirLight } = ctx;
  const maxEffectPR = ctx.maxEffectPixelRatio ?? DEFAULT_MAX_EFFECT_PR;
  const canvas = renderer.domElement;

  let enabled = false;
  let mode = 'off';
  let composer = null;
  let composerFailed = false;
  let bloom = null;
  let godRays = null;
  let grade = null;

  let xrOverlay = null;
  let xrOverlayMat = null;
  let sunSphere = null;
  let sunSphereMat = null;

  let envRT = null;
  let envTex = null;
  let envBuilt = null;
  let blobTex = null;
  let glowTex = null;
  const ownEnvMats = new Set();
  const glowEntries = [];

  let tier = 0;
  let xrTier = 0;
  let timeSec = 0;
  let frameMs = FRAME_TARGET_MS;
  let overloadTime = 0;
  let settle = 0;
  let wasInXR = false;
  let contextLost = false;
  let saved = null;
  let addedTarget = false;
  let meshCount = 0;
  let xrFrame = 0;

  let tgt = makeEnv();
  const cur = makeEnv();
  let curInit = false;
  let lastBg = null;
  let lastSceneEnv = null;
  let envDirty = true;
  let envRetries = 0;
  let envTimer = 0;
  let hemi = null;
  let rimFillLight = null;
  let ownFog = null;
  const smallItems = new Set();
  const tintColor = new THREE.Color(1, 1, 1);
  const tintApplied = new THREE.Color(1, 1, 1);
  const nodeBackup = new Map();
  const matColorBackup = new Map();
  let objectTintKind = 'none';

  const blobGroup = new THREE.Group();
  blobGroup.visible = false;
  scene.add(blobGroup);
  const blobs = new Map();
  const matBackup = new Map();
  const meshBackup = new Map();
  const texBackup = new Map();

  const lightDir = dirLight.position.clone().normalize();

  const tmpBox = new THREE.Box3();
  const fitBox = new THREE.Box3();
  const tmpA = new THREE.Vector3();
  const tmpB = new THREE.Vector3();
  const tmpV = new THREE.Vector3();
  const tmpSize = new THREE.Vector2();
  const cA = new THREE.Color();
  const cB = new THREE.Color();
  const white = new THREE.Color(1, 1, 1);

  let lastItems = [];
  let shadowOn = false;

  function setMode(next) {
    if (mode === next) return;
    mode = next;
    console.info('[visuals] mode:', mode);
  }

  function items() {
    return (ctx.getItems && ctx.getItems()) || [];
  }

  function safeItemBox(item, out) {
    try {
      ctx.getItemWorldBox(item, out);
      return !out.isEmpty();
    } catch {
      return false;
    }
  }

  function itemsChanged(list) {
    if (list.length !== lastItems.length) return true;
    for (let i = 0; i < list.length; i++) if (list[i] !== lastItems[i]) return true;
    return false;
  }

  function peakNormalize(src, out) {
    const m = Math.max(src.r, src.g, src.b, 1e-4);
    return out.copy(src).multiplyScalar(1 / m);
  }

  function accAdd(acc, r, g, b, w, t) {
    acc.amb[0] += r * w; acc.amb[1] += g * w; acc.amb[2] += b * w; acc.wa += w;
    if (t > 0.6) { acc.sky[0] += r * w; acc.sky[1] += g * w; acc.sky[2] += b * w; acc.ws += w; }
    else if (t < 0.3) { acc.gnd[0] += r * w; acc.gnd[1] += g * w; acc.gnd[2] += b * w; acc.wg += w; }
  }

  function sampleSplatNode(node, y0, h, acc) {
    const n = node.numSplats ?? node.packedSplats?.numSplats ?? 0;
    const stride = n ? Math.max(1, Math.floor(n / MAX_SPLAT_SAMPLES)) : 1;
    node.updateWorldMatrix(true, false);
    const m = node.matrixWorld;
    let taken = 0;
    try {
      node.forEachSplat((i, center, scales, quat, opacity, color) => {
        if (i % stride !== 0 || taken > MAX_SPLAT_SAMPLES * 2) return;
        if (!center || !color || typeof color.r !== 'number') return;
        const w = typeof opacity === 'number' ? opacity : 1;
        if (w < 0.1) return;
        tmpV.copy(center).applyMatrix4(m);
        accAdd(acc, s2l(color.r), s2l(color.g), s2l(color.b), w, (tmpV.y - y0) / h);
        taken++;
      });
    } catch {}
  }

  const texColorCache = new WeakMap();
  function textureAverage(tex) {
    if (texColorCache.has(tex)) return texColorCache.get(tex);
    let c = null;
    try {
      if (tex.image && !tex.image.data) {
        const g = getCtx2d(4, 4);
        g.drawImage(tex.image, 0, 0, 4, 4);
        const d = g.getImageData(0, 0, 4, 4).data;
        let r = 0; let gg = 0; let b = 0;
        for (let i = 0; i < 16; i++) { r += d[i * 4]; gg += d[i * 4 + 1]; b += d[i * 4 + 2]; }
        c = new THREE.Color(s2l(r / 16 / 255), s2l(gg / 16 / 255), s2l(b / 16 / 255));
      }
    } catch {
      c = null;
    }
    texColorCache.set(tex, c);
    return c;
  }

  function sampleMeshNode(node, y0, h, acc) {
    const mat = Array.isArray(node.material) ? node.material[0] : node.material;
    if (!mat || !mat.color) return;
    cA.copy(mat.color);
    if (mat.map) {
      const avg = textureAverage(mat.map);
      if (avg) cA.multiply(avg);
    }
    node.getWorldPosition(tmpV);
    accAdd(acc, cA.r, cA.g, cA.b, 1, (tmpV.y - y0) / h);
  }

  function analyzeEnvItems(env) {
    const acc = { amb: [0, 0, 0], sky: [0, 0, 0], gnd: [0, 0, 0], wa: 0, ws: 0, wg: 0 };
    for (const item of items()) {
      const obj = item.object;
      if (!obj || !safeItemBox(item, tmpBox)) continue;
      const span = Math.max(tmpBox.max.x - tmpBox.min.x, tmpBox.max.z - tmpBox.min.z);
      if (span <= BLOB_MAX_SPAN) continue;
      const y0 = tmpBox.min.y;
      const h = Math.max(1e-3, tmpBox.max.y - tmpBox.min.y);
      let meshes = 0;
      obj.traverse((node) => {
        if (typeof node.forEachSplat === 'function') sampleSplatNode(node, y0, h, acc);
        else if (node.isMesh && !isSplatLike(node) && meshes++ < MAX_MESH_SAMPLES) sampleMeshNode(node, y0, h, acc);
      });
    }
    if (acc.wa <= 0) return false;
    env.ambient.setRGB(acc.amb[0] / acc.wa, acc.amb[1] / acc.wa, acc.amb[2] / acc.wa);
    if (acc.ws > 0) env.sky.setRGB(acc.sky[0] / acc.ws, acc.sky[1] / acc.ws, acc.sky[2] / acc.ws);
    else env.sky.copy(env.ambient).multiplyScalar(1.1);
    if (acc.wg > 0) env.ground.setRGB(acc.gnd[0] / acc.wg, acc.gnd[1] / acc.wg, acc.gnd[2] / acc.wg);
    else env.ground.copy(env.ambient).multiplyScalar(0.6);
    env.lum = lumOf(env.ambient);
    env.sunConf = 0;
    return true;
  }

  function analyzeSkyMesh(env) {
    let sky = null;
    scene.traverse((n) => {
      if (!sky && n.isMesh && n.material?.uniforms?.sunPosition?.value) sky = n;
    });
    if (!sky) return false;
    env.sunDir.copy(sky.material.uniforms.sunPosition.value).normalize();
    const e = THREE.MathUtils.clamp(env.sunDir.y, -0.2, 1);
    const day = THREE.MathUtils.smoothstep(e, 0.0, 0.5);
    const bright = THREE.MathUtils.clamp(0.08 + e * 1.2, 0.04, 0.7);
    const low = new THREE.Color(1.0, 0.45, 0.2);
    const high = new THREE.Color(0.3, 0.52, 0.95);
    env.sky.copy(low).lerp(high, day).multiplyScalar(bright);
    env.ground.copy(env.sky).multiplyScalar(0.35);
    env.ambient.copy(env.sky).lerp(env.ground, 0.4);
    env.sun.copy(low).lerp(new THREE.Color(1, 0.95, 0.85), day);
    env.sunConf = e > 0 ? THREE.MathUtils.clamp(e * 4 + 0.3, 0, 1) : 0;
    env.lum = lumOf(env.ambient);
    return true;
  }

  function analyzePanoMesh(env) {
    let found = null;
    scene.traverse((n) => {
      if (found || !n.isMesh || n.geometry?.type !== 'SphereGeometry') return;
      const m = Array.isArray(n.material) ? n.material[0] : n.material;
      if (m?.map?.image && (m.side === THREE.BackSide || n.scale.x < 0)) found = m.map;
    });
    if (!found) return false;
    if (!analyzeEquirect(found, env, false)) return false;
    env.texture = null;
    return true;
  }

  function analyzeLights(env) {
    const amb = new THREE.Color(0, 0, 0);
    const sky = new THREE.Color(0, 0, 0);
    const gnd = new THREE.Color(0, 0, 0);
    let found = false;
    scene.traverse((n) => {
      if (n === hemi || n === dirLight || n === rimFillLight) return;
      if (n.isAmbientLight) { amb.add(cA.copy(n.color).multiplyScalar(n.intensity)); found = true; }
      else if (n.isHemisphereLight) {
        sky.add(cA.copy(n.color).multiplyScalar(n.intensity));
        gnd.add(cA.copy(n.groundColor).multiplyScalar(n.intensity));
        found = true;
      }
    });
    if (!found) return false;
    const base = Math.max(amb.r, amb.g, amb.b, sky.r, sky.g, sky.b, 1e-4);
    env.ambient.copy(amb).add(sky).add(gnd).multiplyScalar(0.5 / base);
    env.sky.copy(sky).add(amb).multiplyScalar(0.5 / base);
    env.ground.copy(gnd).add(amb).multiplyScalar(0.35 / base);
    env.lum = lumOf(env.ambient);
    env.sunConf = 0;
    return true;
  }

  function analyzeEnvironment() {
    const env = makeEnv();
    try {
      const bg = scene.background;
      let ok = false;
      if (bg && bg.isTexture) {
        ok = bg.isCubeTexture ? analyzeCube(bg, env) : analyzeEquirect(bg, env, true);
        if (ok) {
          env.source = bg.isCubeTexture ? 'cube map' : bg.isVideoTexture ? '360 video' : '360 image';
          env.texture = bg;
          if (!bg.isCubeTexture && scene.backgroundRotation?.isEuler) env.sunDir.applyEuler(scene.backgroundRotation);
        }
      }
      if (!ok && analyzeSkyMesh(env)) { ok = true; env.source = 'sky'; }
      if (!ok && analyzePanoMesh(env)) { ok = true; env.source = '360 sphere'; }
      if (!ok && analyzeEnvItems(env)) { ok = true; env.source = 'scene content'; }
      if (!ok && bg && bg.isColor) {
        env.sky.copy(bg); env.ground.copy(bg); env.ambient.copy(bg);
        env.lum = lumOf(bg); env.sunConf = 0;
        ok = true; env.source = 'solid color';
      }
      if (!ok && analyzeLights(env)) { ok = true; env.source = 'scene lights'; }
      env.valid = ok;
    } catch (err) {
      console.warn('[visuals] environment analysis failed:', err);
      env.valid = false;
    }
    return env;
  }

  function buildGradientEnvScene(env) {
    const s = new THREE.Scene();
    const geo = new THREE.SphereGeometry(10, 48, 24);
    const pos = geo.attributes.position;
    const col = new Float32Array(pos.count * 3);
    const c = new THREE.Color();
    const v = new THREE.Vector3();
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).normalize();
      const t = THREE.MathUtils.smoothstep(v.y, -0.25, 0.35);
      c.copy(env.ground).lerp(env.sky, t);
      const sunAmt = env.sunConf > 0.05 ? env.sunConf : 0.45;
      const sp = Math.pow(Math.max(v.dot(env.sunDir), 0), 48) * 6 * sunAmt;
      c.r += env.sun.r * sp; c.g += env.sun.g * sp; c.b += env.sun.b * sp;
      col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    s.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
    return s;
  }

  function rebuildEnvMap(env) {
    // Preserve the real 360° splat-baked reflection map (spark.renderEnvMap) when present
    if (scene.environment && (!env.valid || !env.texture)) {
      envRT?.dispose();
      envRT = null;
      envTex = scene.environment;
      for (const m of ownEnvMats) m.envMap = envTex;
      envBuilt = { tex: scene.environment, valid: env.valid, sky: env.sky.clone(), ground: env.ground.clone() };
      return;
    }

    const pmrem = new THREE.PMREMGenerator(renderer);
    let rt = null;
    try {
      const tex = env.texture;
      if (env.valid && tex && !tex.isVideoTexture && tex.isCubeTexture) rt = pmrem.fromCubemap(tex);
      else if (env.valid && tex && !tex.isVideoTexture && isEquirectMapping(tex)) rt = pmrem.fromEquirectangular(tex);
      else if (env.valid) {
        const s = buildGradientEnvScene(env);
        rt = pmrem.fromScene(s, 0.04);
        s.traverse((n) => { n.geometry?.dispose(); n.material?.dispose(); });
      } else {
        rt = pmrem.fromScene(new RoomEnvironment(), 0.04);
      }
    } catch (err) {
      console.warn('[visuals] reflection map build failed:', err);
    }
    pmrem.dispose();
    if (!rt) return;
    envRT?.dispose();
    envRT = rt;
    envTex = rt.texture;
    for (const m of ownEnvMats) m.envMap = envTex;
    envBuilt = { tex: env.texture, valid: env.valid, sky: env.sky.clone(), ground: env.ground.clone() };
  }

  function envMapStale(env) {
    if (scene.environment && !env.texture && envTex !== scene.environment) return true;
    if (!envTex || !envBuilt) return true;
    if (envBuilt.valid !== env.valid || (env.texture && envBuilt.tex !== env.texture)) return true;
    const d = Math.abs(env.sky.r - envBuilt.sky.r) + Math.abs(env.sky.g - envBuilt.sky.g) + Math.abs(env.sky.b - envBuilt.sky.b) +
              Math.abs(env.ground.r - envBuilt.ground.r) + Math.abs(env.ground.g - envBuilt.ground.g) + Math.abs(env.ground.b - envBuilt.ground.b);
    return d > 0.08;
  }

  function commitEnv(next) {
    tgt = next;
    if (envMapStale(next)) rebuildEnvMap(next);
  }

  function snapCur() {
    cur.sky.copy(tgt.sky); cur.ground.copy(tgt.ground); cur.ambient.copy(tgt.ambient);
    cur.sun.copy(tgt.sun); cur.sunDir.copy(tgt.sunDir); cur.sunConf = tgt.sunConf; cur.lum = tgt.lum;
    curInit = true;
  }

  function updateEnv(dt) {
    envTimer -= dt;
    const bg = scene.background;
    if (bg !== lastBg) { lastBg = bg; envDirty = true; envRetries = 0; }
    if (scene.environment !== lastSceneEnv) { lastSceneEnv = scene.environment; envDirty = true; }
    const live = tgt.valid && (tgt.source === 'sky' || !!bg?.isVideoTexture);
    const retry = !tgt.valid && envRetries < 8;
    if (envDirty || ((live || retry) && envTimer <= 0)) {
      envDirty = false;
      envTimer = live ? 1.5 : 1.0;
      if (retry) envRetries++;
      commitEnv(analyzeEnvironment());
    }
    applyEnvironment(dt);
  }

  function applyEnvironment(dt) {
    const valid = tgt.valid;
    if (valid) {
      if (!curInit) snapCur();
      else {
        const k = 1 - Math.exp(-Math.min(dt, 0.1) * 3);
        cur.sky.lerp(tgt.sky, k); cur.ground.lerp(tgt.ground, k); cur.ambient.lerp(tgt.ambient, k);
        cur.sun.lerp(tgt.sun, k); cur.sunDir.lerp(tgt.sunDir, k).normalize();
        cur.sunConf += (tgt.sunConf - cur.sunConf) * k;
        cur.lum += (tgt.lum - cur.lum) * k;
      }
    }
    if (hemi) hemi.visible = valid;
    if (rimFillLight) rimFillLight.visible = true;

    if (valid) {
      const peak = Math.max(cur.sky.r, cur.sky.g, cur.sky.b, cur.ground.r, cur.ground.g, cur.ground.b, 1e-3);
      hemi.color.copy(cur.sky).multiplyScalar(1 / peak);
      hemi.groundColor.copy(cur.ground).multiplyScalar(1 / peak);
      hemi.intensity = Math.PI * ENV_LIGHT * THREE.MathUtils.clamp(0.45 + 1.3 * cur.lum, 0.45, 1.05);

      if (rimFillLight) {
        rimFillLight.color.copy(cur.sky).lerp(white, 0.35);
        rimFillLight.intensity = RIM_LIGHT * THREE.MathUtils.clamp(0.5 + cur.lum, 0.45, 1.15);
        rimFillLight.position.copy(lightDir).multiplyScalar(-8).setY(4.5);
      }

      peakNormalize(cur.sunConf > 0.25 ? cur.sun : cur.ambient, cA);
      cB.copy(saved.dirColor).multiply(cA);
      dirLight.color.copy(saved.dirColor).lerp(cB, 0.6);

      if (cur.sunConf > 0.4 && cur.sunDir.y > 0.05 && cur.sunDir.angleTo(lightDir) > 0.03) {
        lightDir.copy(cur.sunDir);
        fitShadowToContent();
      }

      peakNormalize(cur.ambient, cA);
      const exposure = THREE.MathUtils.clamp(0.80 + cur.lum * 0.9, 0.80, 1.02);
      tintColor.copy(white).lerp(cA, OBJECT_TINT).multiplyScalar(exposure);
    } else {
      dirLight.color.copy(saved.dirColor);
      if (rimFillLight) {
        rimFillLight.color.setHex(0xdbeafe);
        rimFillLight.intensity = RIM_LIGHT;
      }
      tintColor.copy(white);
    }
    setObjectTint(false);

    cA.copy(valid ? cur.sky : white).lerp(valid ? cur.ambient : white, 0.3);
    if (ownFog) ownFog.color.copy(valid ? cA : cB.setRGB(0.55, 0.62, 0.72));
    cB.copy(valid ? cA : cB.setRGB(0.3, 0.35, 0.45)).convertLinearToSRGB().lerp(white, 0.08);
    if (xrOverlayMat) {
      xrOverlayMat.uniforms.hazeColor.value.copy(cB);
      peakNormalize(valid ? cur.ambient : white, cA);
      xrOverlayMat.uniforms.gradeColor.value.copy(cA).convertLinearToSRGB();
    }
    if (grade) {
      grade.uniforms.hazeColor.value.copy(cB);
      peakNormalize(valid ? cur.ambient : white, grade.uniforms.tint.value);
    }
  }

  function setObjectTint(force) {
    const diff = Math.abs(tintColor.r - tintApplied.r) + Math.abs(tintColor.g - tintApplied.g) + Math.abs(tintColor.b - tintApplied.b);
    if (!force && diff < 0.012) return;
    tintApplied.copy(tintColor);
    const live = new Set();
    let kind = 'none';
    for (const item of smallItems) {
      const obj = item.object;
      if (!obj) continue;
      let visited = 0;
      obj.traverse((n) => {
        if (++visited > 400) return;
        if (n.recolor && n.recolor.isColor) {
          if (!nodeBackup.has(n)) nodeBackup.set(n, n.recolor.clone());
          n.recolor.copy(nodeBackup.get(n)).multiply(tintApplied);
          if (typeof n.updateVersion === 'function') n.updateVersion();
          live.add(n);
          kind = 'splat recolor';
        } else if (n.isMesh && !isSplatLike(n)) {
          const ms = Array.isArray(n.material) ? n.material : [n.material];
          for (const m of ms) {
            if (!m || !m.isMeshBasicMaterial) continue;
            if (!matColorBackup.has(m)) matColorBackup.set(m, m.color.clone());
            m.color.copy(matColorBackup.get(m)).multiply(tintApplied);
            live.add(m);
            if (kind === 'none') kind = 'unlit materials';
          }
        }
      });
    }
    for (const [n, orig] of nodeBackup) {
      if (live.has(n)) continue;
      n.recolor.copy(orig);
      if (typeof n.updateVersion === 'function') n.updateVersion();
      nodeBackup.delete(n);
    }
    for (const [m, orig] of matColorBackup) {
      if (live.has(m)) continue;
      m.color.copy(orig);
      matColorBackup.delete(m);
    }
    objectTintKind = kind;
  }

  function restoreTints() {
    for (const [n, orig] of nodeBackup) {
      n.recolor.copy(orig);
      if (typeof n.updateVersion === 'function') n.updateVersion();
    }
    nodeBackup.clear();
    for (const [m, orig] of matColorBackup) m.color.copy(orig);
    matColorBackup.clear();
    tintApplied.copy(white);
    tintColor.copy(white);
    objectTintKind = 'none';
  }

  function setShadowMaps(on) {
    if (shadowOn === on) return;
    shadowOn = on;
    renderer.shadowMap.enabled = on;
    renderer.shadowMap.needsUpdate = true;
    dirLight.castShadow = on;
  }

  function updateShadowMode(inXR) {
    const want = meshCount > 0 && (!inXR || xrTier === 0);
    setShadowMaps(want);
    renderer.shadowMap.autoUpdate = !inXR;
    if (inXR && want && xrFrame++ % 2 === 0) renderer.shadowMap.needsUpdate = true;
  }

  function fitShadowToContent() {
    fitBox.makeEmpty();
    for (const it of items()) {
      if (safeItemBox(it, tmpBox)) fitBox.union(tmpBox);
    }
    if (fitBox.isEmpty()) fitBox.set(new THREE.Vector3(-2, 0, -2), new THREE.Vector3(2, 2, 2));
    const center = fitBox.getCenter(tmpA);
    const radius = Math.max(1.5, fitBox.getSize(tmpB).length() * 0.5);
    dirLight.target.position.copy(center);
    dirLight.target.updateMatrixWorld();
    dirLight.position.copy(center).addScaledVector(lightDir, radius * 3);
    const sc = dirLight.shadow.camera;
    sc.left = -radius;
    sc.right = radius;
    sc.top = radius;
    sc.bottom = -radius;
    sc.near = 0.5;
    sc.far = radius * 6;
    sc.updateProjectionMatrix();
    renderer.shadowMap.needsUpdate = true;
  }

  function getGlowTexture() {
    if (glowTex) return glowTex;
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const g = c.getContext('2d');
    const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grd.addColorStop(0.0, 'rgba(255,255,255,1.0)');
    grd.addColorStop(0.18, 'rgba(255,255,255,0.65)');
    grd.addColorStop(0.5, 'rgba(255,255,255,0.16)');
    grd.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, 128, 128);
    glowTex = new THREE.CanvasTexture(c);
    return glowTex;
  }

  function clearGlowSprites() {
    for (const entry of glowEntries) {
      entry.sprite.removeFromParent();
      entry.sprite.material.dispose();
    }
    glowEntries.length = 0;
  }

  function addGlowHalo(parent, localPos, color, scale, opacity) {
    const mat = new THREE.SpriteMaterial({
      map: getGlowTexture(),
      color: color.clone(),
      transparent: true,
      opacity,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      toneMapped: false
    });
    const sprite = new THREE.Sprite(mat);
    sprite.position.copy(localPos);
    sprite.scale.setScalar(scale);
    sprite.renderOrder = 2;
    sprite.raycast = () => {};
    parent.add(sprite);
    glowEntries.push({ sprite });
  }

  function applyMaterialState(on) {
    if (on && !envTex) rebuildEnvMap(tgt);
    if (on) meshCount = 0;
    clearGlowSprites();

    const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy?.() || 4);

    if (on) {
      scene.traverse((node) => {
        if ((node.isPointLight || node.isSpotLight) && node.intensity > 0.15) {
          addGlowHalo(node, tmpA.set(0, 0, 0), node.color, 0.75, Math.min(0.75, 0.35 * node.intensity));
        }
      });
    }

    contentRoot.traverse((node) => {
      if (!node.isMesh || isSplatLike(node)) return;
      if (on) {
        if (!meshBackup.has(node)) meshBackup.set(node, { cast: node.castShadow, receive: node.receiveShadow });
        const m0 = Array.isArray(node.material) ? node.material[0] : node.material;
        const custom = !!m0?.isShaderMaterial;
        node.castShadow = !custom;
        node.receiveShadow = !custom;
        if (!custom) meshCount++;
      } else if (meshBackup.has(node)) {
        const b = meshBackup.get(node);
        node.castShadow = b.cast;
        node.receiveShadow = b.receive;
        meshBackup.delete(node);
      }

      const mats = Array.isArray(node.material) ? node.material : [node.material];
      for (const mat of mats) {
        if (!mat || !mat.isMeshStandardMaterial) continue;
        if (on) {
          if (!matBackup.has(mat)) {
            matBackup.set(mat, {
              envMap: mat.envMap,
              envMapIntensity: mat.envMapIntensity,
              roughness: mat.roughness,
              aoMapIntensity: mat.aoMapIntensity,
              normalScale: mat.normalScale ? mat.normalScale.clone() : null,
              clearcoat: mat.clearcoat,
              clearcoatRoughness: mat.clearcoatRoughness,
              specularIntensity: mat.specularIntensity
            });
          }
          if (!mat.envMap || ownEnvMats.has(mat)) {
            const needsCompile = !mat.envMap;
            mat.envMap = envTex;
            mat.envMapIntensity = 1.45;
            ownEnvMats.add(mat);
            if (needsCompile) mat.needsUpdate = true;
          } else {
            mat.envMapIntensity = Math.max(mat.envMapIntensity ?? 1.0, 1.35);
          }

          if (mat.normalScale && !mat.normalScale.equals(tmpSize.set(0, 0))) {
            const bNS = matBackup.get(mat).normalScale;
            if (bNS) mat.normalScale.set(Math.min(2.0, bNS.x * 1.35), Math.min(2.0, bNS.y * 1.35));
          }
          if (mat.aoMap) {
            mat.aoMapIntensity = Math.min(1.8, (matBackup.get(mat).aoMapIntensity ?? 1.0) * 1.25);
          }
          if (!mat.roughnessMap && mat.roughness > 0.78) {
            mat.roughness = 0.72;
          }
          if (mat.isMeshPhysicalMaterial) {
            mat.specularIntensity = Math.max(mat.specularIntensity ?? 1.0, 1.15);
            if (mat.metalness > 0.35 || mat.roughness < 0.35) {
              mat.clearcoat = Math.max(mat.clearcoat ?? 0, 0.25);
              mat.clearcoatRoughness = Math.min(mat.clearcoatRoughness ?? 0.3, 0.22);
            }
          }

          // Sharpen material maps for grazing angles in VR
          const maps = [mat.map, mat.normalMap, mat.roughnessMap, mat.metalnessMap, mat.emissiveMap];
          for (const tex of maps) {
            if (tex && tex.isTexture) {
              if (!texBackup.has(tex)) texBackup.set(tex, tex.anisotropy);
              if (tex.anisotropy < maxAniso) {
                tex.anisotropy = maxAniso;
                tex.needsUpdate = true;
              }
            }
          }

          // Additive light bleed on bright emissive materials
          if (mat.emissive && mat.emissiveIntensity > 0.35 && lumOf(mat.emissive) > 0.18 && node.geometry) {
            if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
            const c = node.geometry.boundingBox.getCenter(tmpA);
            const sz = node.geometry.boundingBox.getSize(tmpB).length();
            addGlowHalo(node, c, mat.emissive, THREE.MathUtils.clamp(sz * 0.9, 0.28, 1.8), 0.55);
          }
        } else {
          if (matBackup.has(mat)) {
            const b = matBackup.get(mat);
            mat.envMap = b.envMap;
            mat.envMapIntensity = b.envMapIntensity;
            mat.roughness = b.roughness;
            mat.aoMapIntensity = b.aoMapIntensity;
            if (b.normalScale && mat.normalScale) mat.normalScale.copy(b.normalScale);
            if (mat.isMeshPhysicalMaterial) {
              if (b.clearcoat !== undefined) mat.clearcoat = b.clearcoat;
              if (b.clearcoatRoughness !== undefined) mat.clearcoatRoughness = b.clearcoatRoughness;
              if (b.specularIntensity !== undefined) mat.specularIntensity = b.specularIntensity;
            }
            mat.needsUpdate = true;
            matBackup.delete(mat);
            ownEnvMats.delete(mat);
          }
        }
      }
    });

    if (!on) {
      for (const [tex, origAniso] of texBackup) {
        tex.anisotropy = origAniso;
        tex.needsUpdate = true;
      }
      texBackup.clear();
    }
  }

  function getBlobTexture() {
    if (blobTex) return blobTex;
    const c = document.createElement('canvas');
    c.width = BLOB_TEX_SIZE;
    c.height = BLOB_TEX_SIZE;
    const g = c.getContext('2d');
    const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grd.addColorStop(0.0, 'rgba(0,0,0,0.92)');
    grd.addColorStop(0.45, 'rgba(0,0,0,0.48)');
    grd.addColorStop(1.0, 'rgba(0,0,0,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, BLOB_TEX_SIZE, BLOB_TEX_SIZE);
    blobTex = new THREE.CanvasTexture(c);
    return blobTex;
  }

  function getBlob(item) {
    let m = blobs.get(item);
    if (!m) {
      const mat = new THREE.MeshBasicMaterial({
        map: getBlobTexture(),
        color: 0x000000,
        transparent: true,
        opacity: 0.65,
        depthWrite: false
      });
      m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
      m.rotation.x = -Math.PI / 2;
      m.renderOrder = -1;
      m.raycast = () => {};
      blobGroup.add(m);
      blobs.set(item, m);
    }
    return m;
  }

  function refreshBlobs() {
    const list = items();
    const alive = new Set(list);
    for (const [item, mesh] of blobs) {
      if (!alive.has(item)) {
        blobGroup.remove(mesh);
        mesh.geometry.dispose();
        mesh.material.dispose();
        blobs.delete(item);
      }
    }
    smallItems.clear();
    for (const item of list) {
      const visible = item.object?.visible !== false;
      if (!visible || !safeItemBox(item, tmpBox)) {
        const m = blobs.get(item);
        if (m) m.visible = false;
        continue;
      }
      const sx = Math.max(0.10, tmpBox.max.x - tmpBox.min.x) * 1.25;
      const sz = Math.max(0.10, tmpBox.max.z - tmpBox.min.z) * 1.25;
      if (sx > BLOB_MAX_SPAN || sz > BLOB_MAX_SPAN || item.classification === 'scene') {
        const m = blobs.get(item);
        if (m) m.visible = false;
        continue;
      }
      smallItems.add(item);

      const cx = (tmpBox.min.x + tmpBox.max.x) * 0.5;
      const cz = (tmpBox.min.z + tmpBox.max.z) * 0.5;
      const floorY = ctx.getFloorYAt ? ctx.getFloorYAt(cx, cz) : tmpBox.min.y;
      const heightAboveFloor = Math.max(0, tmpBox.min.y - floorY);
      const heightFade = THREE.MathUtils.clamp(1.0 - heightAboveFloor / 2.2, 0.0, 1.0);

      const m = getBlob(item);
      m.visible = heightFade > 0.02;
      if (!m.visible) continue;

      const spread = 1.0 + heightAboveFloor * 0.45;
      const shift = Math.min(0.45, heightAboveFloor * 0.25);
      m.material.opacity = THREE.MathUtils.clamp(0.45 + cur.lum * 1.15, 0.45, 0.78) * heightFade;
      m.position.set(
        cx - lightDir.x * shift,
        floorY + 0.006,
        cz - lightDir.z * shift
      );
      m.scale.set(sx * spread, sz * spread, 1);
    }
  }

  function ensureXROverlay() {
    if (!xrOverlay) {
      xrOverlayMat = new THREE.ShaderMaterial({
        uniforms: THREE.UniformsUtils.clone(XRAtmosphereShader.uniforms),
        vertexShader: XRAtmosphereShader.vertexShader,
        fragmentShader: XRAtmosphereShader.fragmentShader,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.CustomBlending,
        blendEquation: THREE.AddEquation,
        blendSrc: THREE.SrcAlphaFactor,
        blendDst: THREE.OneMinusSrcAlphaFactor,
        blendEquationAlpha: THREE.AddEquation,
        blendSrcAlpha: THREE.ZeroFactor,
        blendDstAlpha: THREE.OneFactor,
        toneMapped: false
      });
      xrOverlay = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), xrOverlayMat);
      xrOverlay.frustumCulled = false;
      xrOverlay.renderOrder = 10000;
      xrOverlay.raycast = () => {};
      xrOverlay.visible = false;
      scene.add(xrOverlay);
    }

    if (!sunSphere) {
      sunSphereMat = new THREE.ShaderMaterial({
        uniforms: THREE.UniformsUtils.clone(XRSunGlowShader.uniforms),
        vertexShader: XRSunGlowShader.vertexShader,
        fragmentShader: XRSunGlowShader.fragmentShader,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        side: THREE.BackSide,
        blending: THREE.AdditiveBlending,
        toneMapped: false
      });
      sunSphere = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 12), sunSphereMat);
      sunSphere.frustumCulled = false;
      sunSphere.renderOrder = 9999;
      sunSphere.raycast = () => {};
      sunSphere.visible = false;
      scene.add(sunSphere);
    }
  }

  function updateXROverlay() {
    ensureXROverlay();
    const inXR = renderer.xr.isPresenting;
    const isPassthrough = inXR && scene.background === null;

    xrOverlay.visible = !isPassthrough;
    if (xrOverlay.visible) {
      const u = xrOverlayMat.uniforms;
      u.vignetteAmount.value = 0.26;
      u.hazeAmount.value = 0.045;
      u.gradeAmount.value = 0.04;
    }

    sunSphere.visible = true;
    if (ctx.getViewerWorldPos) {
      sunSphere.position.copy(ctx.getViewerWorldPos());
    } else {
      const viewCamera = inXR ? renderer.xr.getCamera(camera) : camera;
      viewCamera.getWorldPosition(sunSphere.position);
    }
    sunSphere.scale.setScalar(THREE.MathUtils.clamp(camera.far * 0.4, 2, 30));

    const su = sunSphereMat.uniforms;
    su.time.value = timeSec;
    const dir = (tgt.valid && cur.sunConf > 0.05) ? cur.sunDir : lightDir;
    su.sunWorld.value.copy(dir).normalize();
    if (tgt.valid && cur.sunConf > 0.05) {
      peakNormalize(cur.sun, su.sunColor.value);
      su.sunAmount.value = (isPassthrough ? 0.28 : 0.85) * cur.sunConf;
    } else {
      su.sunColor.value.setRGB(1.0, 0.94, 0.82);
      su.sunAmount.value = isPassthrough ? 0.22 : 0.65;
    }
  }

  function hideXROverlay() {
    if (xrOverlay) xrOverlay.visible = false;
    if (sunSphere) sunSphere.visible = false;
  }

  function disposeXROverlay() {
    if (xrOverlay) {
      scene.remove(xrOverlay);
      xrOverlay.geometry.dispose();
      xrOverlayMat.dispose();
      xrOverlay = null;
      xrOverlayMat = null;
    }
    if (sunSphere) {
      scene.remove(sunSphere);
      sunSphere.geometry.dispose();
      sunSphereMat.dispose();
      sunSphere = null;
      sunSphereMat = null;
    }
  }

  function effectPixelRatio() {
    const base = Math.min(renderer.getPixelRatio(), maxEffectPR);
    return Math.max(0.5, base * TIERS[tier].scale);
  }

  function ensureComposer() {
    if (composer) return;
    const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
    composer = new EffectComposer(renderer, rt);
    composer.addPass(new RenderPass(scene, camera));
    bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.6, 0.6, 0.65);
    composer.addPass(bloom);
    godRays = new ShaderPass(GodRaysShader);
    composer.addPass(godRays);
    composer.addPass(new OutputPass());
    grade = new ShaderPass(RealismGradeShader);
    composer.addPass(grade);
    setSize();
  }

  function dropComposer() {
    try {
      composer?.dispose();
      bloom?.dispose();
      godRays?.material?.dispose();
      grade?.material?.dispose();
    } catch {}
    composer = null;
    bloom = null;
    godRays = null;
    grade = null;
  }

  function setSize() {
    if (!composer) return;
    const pr = effectPixelRatio();
    renderer.getSize(tmpSize);
    composer.setPixelRatio(pr);
    composer.setSize(tmpSize.x, tmpSize.y);
    grade.uniforms.resolution.value.set(tmpSize.x * pr, tmpSize.y * pr);
  }

  function updateScreenUniforms() {
    if (controls?.target) {
      tmpA.copy(controls.target).project(camera);
      grade.uniforms.focusUV.value.set(tmpA.x * 0.5 + 0.5, tmpA.y * 0.5 + 0.5);
    }
    camera.getWorldDirection(tmpB);
    const facing = lightDir.dot(tmpB);
    if (TIERS[tier].godRays && facing > 0.05) {
      tmpA.copy(camera.position).addScaledVector(lightDir, 1000).project(camera);
      godRays.uniforms.sunUV.value.set(tmpA.x * 0.5 + 0.5, tmpA.y * 0.5 + 0.5);
      const off = Math.max(Math.abs(tmpA.x), Math.abs(tmpA.y));
      const t = THREE.MathUtils.clamp((off - 1.2) / 1.8, 0, 1);
      const amount = 0.4 * (1 - t * t * (3 - 2 * t));
      godRays.uniforms.intensity.value = amount;
      godRays.enabled = amount > 0.001;
    } else {
      godRays.enabled = false;
    }
  }

  function setTier(next) {
    const t = Math.min(TIERS.length - 1, Math.max(0, next));
    if (t === tier) return;
    tier = t;
    setSize();
    settle = SETTLE_SECONDS;
    frameMs = FRAME_TARGET_MS;
    overloadTime = 0;
  }

  function adaptDesktop(dt) {
    if (settle > 0) { settle -= dt; return; }
    if (!(dt > 0) || dt > 0.25) return;
    frameMs += (dt * 1000 - frameMs) * 0.1;
    if (frameMs > OVERLOAD_MS) {
      overloadTime += dt;
      if (overloadTime > OVERLOAD_SECONDS) setTier(tier + 1);
    } else {
      overloadTime = Math.max(0, overloadTime - dt);
    }
  }

  function adaptXR(dt) {
    if (settle > 0) { settle -= dt; return; }
    if (!(dt > 0) || dt > 0.25) return;
    frameMs += (dt * 1000 - frameMs) * 0.1;
    if (frameMs > XR_OVERLOAD_MS) {
      overloadTime += dt;
      if (overloadTime > XR_OVERLOAD_SECONDS && xrTier < 1) {
        xrTier = 1;
        overloadTime = 0;
        settle = SETTLE_SECONDS;
        frameMs = 1000 / 72;
        console.info('[visuals] headset quality step: shadow maps off');
      }
    } else {
      overloadTime = Math.max(0, overloadTime - dt);
    }
  }

  function pollItems() {
    const list = items();
    if (itemsChanged(list)) {
      lastItems = list.slice();
      envDirty = true;
      envRetries = 0;
      applyMaterialState(true);
      fitShadowToContent();
    }
    refreshBlobs();
  }

  function captureRenderer() {
    if (saved) return;
    saved = {
      toneMapping: renderer.toneMapping,
      exposure: renderer.toneMappingExposure,
      shadowEnabled: renderer.shadowMap.enabled,
      shadowType: renderer.shadowMap.type,
      shadowAuto: renderer.shadowMap.autoUpdate,
      castShadow: dirLight.castShadow,
      mapW: dirLight.shadow.mapSize.x,
      mapH: dirLight.shadow.mapSize.y,
      shadowRadius: dirLight.shadow.radius,
      bias: dirLight.shadow.bias,
      normalBias: dirLight.shadow.normalBias,
      lightPos: dirLight.position.clone(),
      targetPos: dirLight.target.position.clone(),
      dirColor: dirLight.color.clone(),
      fog: scene.fog
    };
  }

  function restoreRenderer() {
    if (!saved) return;
    renderer.toneMapping = saved.toneMapping;
    renderer.toneMappingExposure = saved.exposure;
    renderer.shadowMap.type = saved.shadowType;
    renderer.shadowMap.enabled = saved.shadowEnabled;
    renderer.shadowMap.autoUpdate = saved.shadowAuto;
    renderer.shadowMap.needsUpdate = true;
    dirLight.castShadow = saved.castShadow;
    dirLight.shadow.mapSize.set(saved.mapW, saved.mapH);
    dirLight.shadow.radius = saved.shadowRadius;
    dirLight.shadow.bias = saved.bias;
    dirLight.shadow.normalBias = saved.normalBias;
    dirLight.position.copy(saved.lightPos);
    dirLight.target.position.copy(saved.targetPos);
    dirLight.target.updateMatrixWorld();
    dirLight.color.copy(saved.dirColor);
    if (ownFog && scene.fog === ownFog) scene.fog = saved.fog;
    ownFog = null;
    if (addedTarget) {
      scene.remove(dirLight.target);
      addedTarget = false;
    }
    shadowOn = false;
    saved = null;
  }

  function setEnabled(on) {
    on = !!on;
    if (on === enabled) return;
    enabled = on;
    if (on) {
      captureRenderer();
      composerFailed = false;
      if (!dirLight.target.parent) {
        scene.add(dirLight.target);
        addedTarget = true;
      }
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      dirLight.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
      dirLight.shadow.radius = 2.5;
      dirLight.shadow.bias = -0.0004;
      dirLight.shadow.normalBias = 0.02;
      lightDir.copy(saved.lightPos).sub(saved.targetPos).normalize();

      hemi = new THREE.HemisphereLight(0xffffff, 0x888888, 0);
      hemi.visible = false;
      scene.add(hemi);

      rimFillLight = new THREE.DirectionalLight(0xdbeafe, RIM_LIGHT);
      rimFillLight.position.copy(lightDir).multiplyScalar(-8).setY(4.5);
      scene.add(rimFillLight);

      if (!scene.fog) {
        ownFog = new THREE.FogExp2(0x8c9eb8, FOG_DENSITY);
        scene.fog = ownFog;
      }

      tier = 0;
      xrTier = 0;
      frameMs = FRAME_TARGET_MS;
      overloadTime = 0;
      settle = SETTLE_SECONDS;
      curInit = false;
      lastBg = scene.background;
      lastSceneEnv = scene.environment;
      envDirty = false;
      envRetries = 0;
      envTimer = 1;

      lastItems = items().slice();
      commitEnv(analyzeEnvironment());
      applyMaterialState(true);
      fitShadowToContent();
      blobGroup.visible = true;
      refreshBlobs();
      applyEnvironment(0);
      setObjectTint(true);
    } else {
      dropComposer();
      hideXROverlay();
      disposeXROverlay();
      clearGlowSprites();
      restoreTints();
      setShadowMaps(false);
      applyMaterialState(false);
      blobGroup.visible = false;
      if (hemi) {
        scene.remove(hemi);
        hemi.dispose?.();
        hemi = null;
      }
      if (rimFillLight) {
        scene.remove(rimFillLight);
        rimFillLight.dispose?.();
        rimFillLight = null;
      }
      restoreRenderer();
      setMode('off');
    }
  }

  function render(dt = 0) {
    if (!enabled) {
      renderer.render(scene, camera);
      return;
    }
    if (contextLost) return;

    const inXR = renderer.xr.isPresenting;
    if (inXR !== wasInXR) {
      wasInXR = inXR;
      settle = SETTLE_SECONDS;
      frameMs = FRAME_TARGET_MS;
      overloadTime = 0;
      xrTier = 0;
    }
    timeSec += dt;
    pollItems();
    updateEnv(dt);
    updateShadowMode(inXR);

    if (inXR || composerFailed) {
      if (inXR) adaptXR(dt);
      updateXROverlay();
      setMode(inXR ? 'headset (light bleed + god rays + PBR + shadows)' : 'direct (light bleed + god rays + PBR + shadows)');
      const prevTM = renderer.toneMapping;
      const prevExp = renderer.toneMappingExposure;
      renderer.toneMapping = TONE_MAPPING;
      renderer.toneMappingExposure = 1.12;
      try {
        renderer.render(scene, camera);
      } finally {
        renderer.toneMapping = prevTM;
        renderer.toneMappingExposure = prevExp;
      }
      return;
    }

    hideXROverlay();
    adaptDesktop(dt);
    const prevTM = renderer.toneMapping;
    const prevExp = renderer.toneMappingExposure;
    try {
      ensureComposer();
      updateScreenUniforms();
      grade.uniforms.time.value = timeSec;
      setMode('desktop (post-processing)');
      renderer.toneMapping = TONE_MAPPING;
      renderer.toneMappingExposure = 1.0;
      composer.render(dt);
    } catch (err) {
      console.error('[visuals] post-processing failed, falling back to WebXR realism:', err);
      composerFailed = true;
      dropComposer();
      renderer.toneMapping = TONE_MAPPING;
      renderer.toneMappingExposure = 1.12;
      updateXROverlay();
      renderer.render(scene, camera);
    } finally {
      renderer.toneMapping = prevTM;
      renderer.toneMappingExposure = prevExp;
    }
  }

  function refresh() {
    lastItems = [];
    envDirty = true;
    envRetries = 0;
  }

  function onContextLost(e) {
    e.preventDefault();
    contextLost = true;
    dropComposer();
  }

  function onContextRestored() {
    contextLost = false;
    if (!enabled) return;
    envRT = null;
    envTex = null;
    envBuilt = null;
    applyMaterialState(false);
    applyMaterialState(true);
  }

  canvas.addEventListener('webglcontextlost', onContextLost, false);
  canvas.addEventListener('webglcontextrestored', onContextRestored, false);

  function getStatus() {
    return {
      enabled,
      mode,
      desktopTier: tier,
      headsetTier: xrTier,
      environment: { detected: tgt.valid, source: tgt.source, sunConfidence: Number(cur.sunConf.toFixed(2)) },
      objectTint: objectTintKind,
      objectsTinted: smallItems.size,
      shadowCastingMeshes: meshCount,
      glowHalos: glowEntries.length,
      fog: !!ownFog
    };
  }

  function dispose() {
    setEnabled(false);
    canvas.removeEventListener('webglcontextlost', onContextLost);
    canvas.removeEventListener('webglcontextrestored', onContextRestored);
    dropComposer();
    disposeXROverlay();
    clearGlowSprites();
    for (const m of blobs.values()) {
      m.geometry.dispose();
      m.material.dispose();
    }
    blobs.clear();
    blobTex?.dispose();
    blobTex = null;
    glowTex?.dispose();
    glowTex = null;
    envRT?.dispose();
    envRT = null;
    envTex = null;
    blobGroup.removeFromParent();
  }

  return {
    setEnabled,
    isEnabled: () => enabled,
    getStatus,
    setSize,
    render,
    refresh,
    dispose
  };
}