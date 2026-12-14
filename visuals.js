// visuals.js: the "Realism" layer for the viewer.
//
// createVisuals(ctx) returns a controller:
//   setEnabled(on) / isEnabled()  turn Realism on or off. Off restores the renderer, lights, fog and
//                                 object colors to the state they were in before Realism was turned on.
//   render(dt)                    call once per frame in place of renderer.render(scene, camera).
//   setLook(partial) / getLook()  shared intensity controls for desktop and headset (see DEFAULT_LOOK)
//   setSize()                     call after the canvas size or pixel ratio changes.
//   refresh()                     optional. Forces a rescan of items and the environment.
//   getStatus()                   what mode is running and what environment was detected (for debugging).
//   dispose()
//
// ctx = {
//   renderer, scene, camera, controls, contentRoot, dirLight,
//   getItems: () => items array, getItemWorldBox: (item, outBox) => Box3,
//   maxEffectPixelRatio?: number   // default 1. Desktop effect buffers never exceed this pixel ratio.
// }
//
// ENVIRONMENT MATCHING (desktop and headset)
//   The layer reads the environment once, and again when it changes, from the first source it can use:
//     1. scene.background as a 360 image, HDR, cube map or 360 video texture
//     2. a three.js Sky ("solar") mesh: sun position gives sun color, sky color and key-light direction
//     3. a big textured sphere used as a 360 viewer
//     4. scene.background as a plain color
//     5. the colors of environment-sized splats or GLB meshes (anything wider than 2.5 m)
//     6. the scene's own ambient/hemisphere lights
//   From that it drives: a hemisphere light (sky/ground color), the key light's color and direction,
//   a reflection map for PBR meshes, scene fog color, haze color, and a tint on small objects.
//   Objects narrower than 2.5 m count as "objects": they get the tint, soft contact shadows and
//   reflections. Splat objects are tinted through SplatMesh.recolor when that property exists.
//
// DESKTOP  (post-processing chain, effect buffers capped at maxEffectPixelRatio)
//   bloom, god rays, depth blur, light edges, haze, AgX filmic tone mapping, grain, vignette,
//   chromatic aberration, lens distortion, micro-contrast, shadows, reflections, fog.
//
// HEADSET  (WebXR cannot run a post-processing chain, so these are drawn without one)
//   * AgX tone mapping on the scene, the same curve the desktop output pass applies
//   * "lens" overlay on the camera, identical in both eyes: grain, vignette, haze veil tinted by the
//     environment, and a sun glow with light shafts when the environment has a real sun
//   * everything in the environment-matching list above
//   * shadow maps for mesh content, refreshed every third frame, and soft contact shadows for objects
//   Not possible in the headset: bloom from scene content, depth blur and light edges. Those need to
//   read the finished image.
//
// PERFORMANCE
//   Desktop: steps the effect resolution down if frames stay slow; never drops below 55 % scale.
//   Headset: the frame budget follows the session refresh rate. If frames stay slow it turns shadow maps
//   off, then the lens overlay. After a long calm stretch it steps quality back up.
//   Splat meshes are never put into the shadow pass (that doubled their draw cost).
//   If the GPU context is lost, Realism pauses and rebuilds. If the composer fails, it falls back to
//   the lens overlay instead of turning everything off.

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

// ---------------------------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------------------------
const TONE_MAPPING = THREE.AgXToneMapping ?? THREE.ACESFilmicToneMapping;
const DEFAULT_MAX_EFFECT_PR = 1;

const ENV_LIGHT = 0.6;          // strength of the environment hemisphere light
const OBJECT_TINT = 0.7;        // how far small objects move toward the environment's color (0 to 1)
const FOG_DENSITY = 0.03;       // FogExp2 density for mesh content (splats do not read scene fog)
const MAX_SPLAT_SAMPLES = 20000;
const MAX_MESH_SAMPLES = 400;

const SHADOW_MAP_SIZE = 1024;
const BLOB_TEX_SIZE = 128;
const BLOB_MAX_SPAN = 2.5;      // wider than this = environment, not an object

const FRAME_TARGET_MS = 1000 / 60;
const OVERLOAD_MS = 28;         // desktop: smoothed frame time above this counts as overloaded
const OVERLOAD_SECONDS = 2.5;
const XR_OVERLOAD_MARGIN = 1.1;  // headset: above 110 % of the refresh budget counts as overloaded
const XR_CALM_MARGIN = 1.02;     // headset: at or under 102 % of the budget counts as keeping up
const XR_RECOVER_SECONDS = 8;    // headset: keep up this long before quality steps back up
const XR_DEFAULT_HZ = 72;        // headset budget when the session does not report a frame rate
const XR_MAX_TIER = 2;
const XR_OVERLOAD_SECONDS = 2;
const SETTLE_SECONDS = 1.5;     // ignore frame times right after a change (shader compiles)

const TIERS = [
  { scale: 1.0,  godRays: true  },
  { scale: 0.85, godRays: true  },
  { scale: 0.7,  godRays: true  },
  { scale: 0.55, godRays: false }
];

// Shared look: one set of values drives the desktop post chain and the headset overlay.
// The defaults reproduce the existing desktop look exactly.
const DEFAULT_LOOK = {
  intensity: 1.0,  // master multiplier applied to every effect below
  bloom: 1.0,      // desktop light bleed
  sunGlow: 1.0,    // desktop god rays; headset sun glow and light shafts
  haze: 0.14,      // distance haze toward the environment color
  vignette: 0.32,
  grain: 0.06,
  contrast: 1.04,
  saturation: 1.0
};
const DESKTOP_BLOOM = 0.6;
// Headset overlay values that match the desktop look. The overlay blends differently, so each needs its own scale.
const HEADSET_MATCH = { haze: 0.05 / 0.14, vignette: 0.38 / 0.32, grain: 0.07 / 0.06 };

const VERT = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// ---------------------------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------------------------

// Desktop: radial light-shaft blur toward the sun's screen position. Samples bright pixels only.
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

// Desktop: camera look, depth blur, haze, light edges, grain. Runs after tone mapping.
const RealismGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    resolution: { value: new THREE.Vector2(1, 1) },
    focusUV: { value: new THREE.Vector2(0.5, 0.5) },
    focusRadius: { value: 0.2 },
    blurAmount: { value: 0.85 },
    edgeAmount: { value: 0.45 },
    hazeAmount: { value: 0.14 },
    hazeColor: { value: new THREE.Color(0.55, 0.62, 0.72) },
    tint: { value: new THREE.Color(1, 1, 1) },
    tintAmount: { value: 0.12 },
    vignette: { value: 0.32 },
    contrast: { value: 1.04 },
    saturation: { value: 1.0 },
    grain: { value: 0.06 },
    chroma: { value: 0.002 },
    distortion: { value: 0.04 },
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

      // Gentle color match toward the environment.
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

// Headset (and desktop fallback): an inside-out sphere around the camera. It does not read the scene.
// Everything is computed from the view direction, so both eyes get identical processing.
// Output is premultiplied: color adds light, alpha darkens or veils what is behind it.
const LensShader = {
  uniforms: {
    time: { value: 0 },
    vignette: { value: 0.38 },
    grain: { value: 0.07 },
    haze: { value: 0.05 },
    hazeColor: { value: new THREE.Color(0.55, 0.62, 0.72) },
    sunView: { value: new THREE.Vector3(0, 0, -1) },
    sunColor: { value: new THREE.Color(1.0, 0.92, 0.75) },
    sunAmount: { value: 0 }
  },
  vertexShader: `
    varying vec3 vDir;
    void main() {
      vDir = position;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: `
    uniform float time;
    uniform float vignette;
    uniform float grain;
    uniform float haze;
    uniform float sunAmount;
    uniform vec3 hazeColor;
    uniform vec3 sunView;
    uniform vec3 sunColor;
    varying vec3 vDir;

    float hash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }
    float h1(float x) { return fract(sin(x * 127.1) * 43758.5453); }
    float vnoise(float x) {
      float i = floor(x);
      float f = fract(x);
      f = f * f * (3.0 - 2.0 * f);
      return mix(h1(i), h1(i + 1.0), f);
    }

    void main() {
      vec3 d = normalize(vDir);
      float ang = acos(clamp(-d.z, -1.0, 1.0));

      // Haze veil, tinted by the environment.
      vec3 premul = hazeColor * haze;
      float a = haze;

      // Soft vignette, based on angle from straight ahead.
      float vig = smoothstep(0.5, 1.25, ang) * vignette;
      premul *= (1.0 - vig);
      a = a + vig * (1.0 - a);

      // Sensor grain: about 1.5 px cells, re-rolled 24 times a second like film.
      vec2 q = d.xy / max(-d.z, 0.25);
      float fr = floor(time * 24.0);
      float gn = hash12(floor(q * 500.0) + vec2(mod(fr * 7.31, 311.0), mod(fr * 3.17, 197.0))) - 0.5;
      float ga = max(-gn, 0.0) * grain;
      vec3 add = vec3(max(gn, 0.0) * grain);
      premul *= (1.0 - ga);
      a = a + ga * (1.0 - a);

      // Sun glow and light shafts (only when the environment has a real sun).
      if (sunAmount > 0.001) {
        float sd = dot(d, sunView);
        if (sd > 0.0) {
          vec3 upv = abs(sunView.y) > 0.95 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
          vec3 u = normalize(cross(sunView, upv));
          vec3 v = cross(sunView, u);
          float an = atan(dot(d, v), dot(d, u));
          float streak = 0.5 + 1.0 * vnoise(an * 7.0 + time * 0.04) * vnoise(an * 3.0 - time * 0.03);
          float glow = pow(sd, 90.0) * 1.1 + pow(sd, 10.0) * 0.30 * streak + pow(sd, 3.0) * 0.06;
          add += sunColor * glow * sunAmount;
        }
      }

      gl_FragColor = vec4(premul + add, clamp(a, 0.0, 0.85));
    }
  `
};

// ---------------------------------------------------------------------------------------------
// Environment analysis helpers (no scene access needed)
// ---------------------------------------------------------------------------------------------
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

// Reads a 128x64 linear-RGB grid from an equirectangular texture. Returns null if it cannot be read.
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
    return null; // tainted canvas, video not ready, or an unsupported source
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
  env.sky.copy(faceColor[2]);    // +Y
  env.ground.copy(faceColor[3]); // -Y
  env.lum = lumOf(env.ambient);
  env.sunConf = 0;
  return true;
}

// ---------------------------------------------------------------------------------------------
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

  let lens = null;
  let lensMat = null;
  let addedCamera = false;

  let envRT = null;
  let envTex = null;
  let envBuilt = null;
  let blobTex = null;
  const ownEnvMats = new Set();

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
  let xrCalm = 0;
  const look = { ...DEFAULT_LOOK };

  // Environment state: tgt = what was detected, cur = smoothed values actually applied.
  let tgt = makeEnv();
  const cur = makeEnv();
  let curInit = false;
  let lastBg = null;
  let envDirty = true;
  let envRetries = 0;
  let envTimer = 0;
  let hemi = null;
  let ownFog = null;
  const smallItems = new Set();
  const tintColor = new THREE.Color(1, 1, 1);
  const tintApplied = new THREE.Color(1, 1, 1);
  const nodeBackup = new Map();      // node with .recolor -> original recolor
  const matColorBackup = new Map();  // MeshBasicMaterial -> original color
  let objectTintKind = 'none';

  const blobGroup = new THREE.Group();
  blobGroup.visible = false;
  scene.add(blobGroup);
  const blobs = new Map();
  const matBackup = new Map();
  const meshBackup = new Map();

  const lightDir = dirLight.position.clone().normalize();

  const tmpBox = new THREE.Box3();
  const fitBox = new THREE.Box3();
  const tmpA = new THREE.Vector3();
  const tmpB = new THREE.Vector3();
  const tmpV = new THREE.Vector3();
  const tmpM = new THREE.Matrix4();
  const tmpSize = new THREE.Vector2();
  const cA = new THREE.Color();
  const cB = new THREE.Color();
  const white = new THREE.Color(1, 1, 1);

  let lastItems = [];
  let blobTimer = 0;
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

  // -------------------------------------------------------------------------------------------
  // Environment detection
  // -------------------------------------------------------------------------------------------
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
    } catch {
      // Unknown splat API: leave this node out of the analysis.
    }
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
      if (span <= BLOB_MAX_SPAN) continue; // objects do not define the environment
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
    if (!analyzeEquirect(found, env, false)) return false; // colors only: the sphere's orientation is unknown
    env.texture = null;
    return true;
  }

  function analyzeLights(env) {
    const amb = new THREE.Color(0, 0, 0);
    const sky = new THREE.Color(0, 0, 0);
    const gnd = new THREE.Color(0, 0, 0);
    let found = false;
    scene.traverse((n) => {
      if (n === hemi || n === dirLight) return;
      if (n.isAmbientLight) { amb.add(cA.copy(n.color).multiplyScalar(n.intensity)); found = true; }
      else if (n.isHemisphereLight) {
        sky.add(cA.copy(n.color).multiplyScalar(n.intensity));
        gnd.add(cA.copy(n.groundColor).multiplyScalar(n.intensity));
        found = true;
      }
    });
    if (!found) return false;
    peakNormalize(amb.lengthSq ? amb : amb, amb);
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
      if (!ok && bg && bg.isColor) {
        env.sky.copy(bg); env.ground.copy(bg); env.ambient.copy(bg);
        env.lum = lumOf(bg); env.sunConf = 0;
        ok = true; env.source = 'solid color';
      }
      if (!ok && analyzeEnvItems(env)) { ok = true; env.source = 'scene content'; }
      if (!ok && analyzeLights(env)) { ok = true; env.source = 'scene lights'; }
      env.valid = ok;
    } catch (err) {
      console.warn('[visuals] environment analysis failed:', err);
      env.valid = false;
    }
    return env;
  }

  // Reflection map: the real 360 image when there is one, else a gradient built from the detected colors.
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
      if (env.sunConf > 0.05) {
        const sp = Math.pow(Math.max(v.dot(env.sunDir), 0), 48) * 6 * env.sunConf;
        c.r += env.sun.r * sp; c.g += env.sun.g * sp; c.b += env.sun.b * sp;
      }
      col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    s.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
    return s;
  }

  function rebuildEnvMap(env) {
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
    if (!envRT || !envBuilt) return true;
    if (envBuilt.valid !== env.valid || envBuilt.tex !== env.texture) return true;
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

  // Smooths toward the detected environment and pushes it into lights, fog, tint and shader uniforms.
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

    if (valid) {
      const peak = Math.max(cur.sky.r, cur.sky.g, cur.sky.b, cur.ground.r, cur.ground.g, cur.ground.b, 1e-3);
      hemi.color.copy(cur.sky).multiplyScalar(1 / peak);
      hemi.groundColor.copy(cur.ground).multiplyScalar(1 / peak);
      hemi.intensity = Math.PI * ENV_LIGHT * THREE.MathUtils.clamp(0.35 + 1.4 * cur.lum, 0.35, 1);

      // Key light color follows the sun (or the ambient color when there is no sun).
      peakNormalize(cur.sunConf > 0.25 ? cur.sun : cur.ambient, cA);
      cB.copy(saved.dirColor).multiply(cA);
      dirLight.color.copy(saved.dirColor).lerp(cB, 0.6);

      // Key light direction follows the environment's sun when there is a confident one above the horizon.
      if (cur.sunConf > 0.4 && cur.sunDir.y > 0.05 && cur.sunDir.angleTo(lightDir) > 0.03) {
        lightDir.copy(cur.sunDir);
        fitShadowToContent();
      }

      // Objects: tint toward the environment color, and dim in dark environments.
      peakNormalize(cur.ambient, cA);
      const exposure = THREE.MathUtils.clamp(0.55 + cur.lum * 1.6, 0.6, 1);
      tintColor.copy(white).lerp(cA, OBJECT_TINT).multiplyScalar(exposure);
    } else {
      dirLight.color.copy(saved.dirColor);
      tintColor.copy(white);
    }
    setObjectTint(false);

    // Haze/fog color: the sky color, in display space for the overlay and grade, linear for scene fog.
    cA.copy(valid ? cur.sky : white).lerp(valid ? cur.ambient : white, 0.3);
    if (ownFog) ownFog.color.copy(valid ? cA : cB.setRGB(0.55, 0.62, 0.72));
    cB.copy(valid ? cA : cB.setRGB(0.3, 0.35, 0.45)).convertLinearToSRGB().lerp(white, 0.08);
    if (lensMat) lensMat.uniforms.hazeColor.value.copy(cB);
    if (grade) {
      grade.uniforms.hazeColor.value.copy(cB);
      peakNormalize(valid ? cur.ambient : white, grade.uniforms.tint.value);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Object tint
  // -------------------------------------------------------------------------------------------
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
          n.recolor.copy(tintApplied);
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

  // -------------------------------------------------------------------------------------------
  // Shadows, materials, contact shadows
  // -------------------------------------------------------------------------------------------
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
    if (inXR && want && xrFrame++ % 3 === 0) renderer.shadowMap.needsUpdate = true;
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

  // Shadow flags and reflections on mesh content. Splat meshes are skipped: putting them in the shadow
  // pass re-draws every splat with the wrong shader.
  function applyMaterialState(on) {
    if (on && !envTex) rebuildEnvMap(tgt);
    if (on) meshCount = 0;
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
          if (!matBackup.has(mat)) matBackup.set(mat, { envMap: mat.envMap, envMapIntensity: mat.envMapIntensity });
          if (!mat.envMap || ownEnvMats.has(mat)) {
            const needsCompile = !mat.envMap;
            mat.envMap = envTex;
            mat.envMapIntensity = 1.1;
            ownEnvMats.add(mat);
            if (needsCompile) mat.needsUpdate = true;
          }
        } else if (matBackup.has(mat)) {
          const b = matBackup.get(mat);
          mat.envMap = b.envMap;
          mat.envMapIntensity = b.envMapIntensity;
          mat.needsUpdate = true;
          matBackup.delete(mat);
          ownEnvMats.delete(mat);
        }
      }
    });
  }

  function getBlobTexture() {
    if (blobTex) return blobTex;
    const c = document.createElement('canvas');
    c.width = BLOB_TEX_SIZE;
    c.height = BLOB_TEX_SIZE;
    const g = c.getContext('2d');
    const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grd.addColorStop(0.0, 'rgba(0,0,0,0.95)');
    grd.addColorStop(0.45, 'rgba(0,0,0,0.55)');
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
        opacity: 0.6,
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
      const sx = Math.max(0.08, tmpBox.max.x - tmpBox.min.x) * 1.15;
      const sz = Math.max(0.08, tmpBox.max.z - tmpBox.min.z) * 1.15;
      if (sx > BLOB_MAX_SPAN || sz > BLOB_MAX_SPAN) {
        const m = blobs.get(item);
        if (m) m.visible = false;
        continue;
      }
      smallItems.add(item);
      const m = getBlob(item);
      m.visible = true;
      // Contact shadow is darker in bright environments and fainter in dark ones.
      m.material.opacity = THREE.MathUtils.clamp(0.35 + cur.lum * 1.2, 0.35, 0.7);
      m.position.set(
        (tmpBox.min.x + tmpBox.max.x) * 0.5,
        tmpBox.min.y + 0.004,
        (tmpBox.min.z + tmpBox.max.z) * 0.5
      );
      m.scale.set(sx, sz, 1);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Lens overlay (headset, and desktop fallback)
  // -------------------------------------------------------------------------------------------
  function ensureLens() {
    if (lens) return;
    lensMat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(LensShader.uniforms),
      vertexShader: LensShader.vertexShader,
      fragmentShader: LensShader.fragmentShader,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.BackSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
      toneMapped: false
    });
    lens = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 12), lensMat);
    lens.frustumCulled = false;
    lens.renderOrder = 10000;
    lens.raycast = () => {};
    lens.visible = false;
    camera.add(lens);
    if (!camera.parent) {
      scene.add(camera);
      addedCamera = true;
    }
    applyLook();
  }

  function updateLens() {
    ensureLens();
    lens.visible = true;
    lens.scale.setScalar(THREE.MathUtils.clamp(camera.far * 0.4, 2, 30));
    const u = lensMat.uniforms;
    u.time.value = timeSec;
    // Sun direction in camera space (identical for both eyes).
    camera.updateMatrixWorld();
    tmpM.copy(camera.matrixWorld).invert();
    const useSun = tgt.valid && cur.sunConf > 0.05 && (tgt.source === '360 image' || tgt.source === '360 video' || tgt.source === 'sky');
    if (useSun) {
      u.sunView.value.copy(cur.sunDir).transformDirection(tmpM);
      peakNormalize(cur.sun, u.sunColor.value);
      u.sunAmount.value = cur.sunConf * 0.8 * look.sunGlow * look.intensity;
    } else {
      u.sunAmount.value = 0;
    }
  }

  function hideLens() {
    if (lens) lens.visible = false;
  }

  function disposeLens() {
    if (!lens) return;
    camera.remove(lens);
    lens.geometry.dispose();
    lensMat.dispose();
    lens = null;
    lensMat = null;
    if (addedCamera) {
      scene.remove(camera);
      addedCamera = false;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Desktop composer
  // -------------------------------------------------------------------------------------------
  // Shared look. One set of values drives the desktop post chain and the headset overlay.
  function setLook(partial) {
    if (partial && typeof partial === 'object') {
      for (const k of Object.keys(DEFAULT_LOOK)) {
        const v = partial[k];
        if (typeof v === 'number' && Number.isFinite(v)) look[k] = THREE.MathUtils.clamp(v, 0, 2);
      }
    }
    applyLook();
  }

  function applyLook() {
    const k = look.intensity;
    if (grade) {
      const u = grade.uniforms;
      u.grain.value = look.grain * k;
      u.vignette.value = look.vignette * k;
      u.hazeAmount.value = look.haze * k;
      u.contrast.value = 1 + (look.contrast - 1) * k;
      u.saturation.value = 1 + (look.saturation - 1) * k;
    }
    if (bloom) bloom.strength = DESKTOP_BLOOM * look.bloom * k;
    if (lensMat) {
      const u = lensMat.uniforms;
      u.grain.value = look.grain * k * HEADSET_MATCH.grain;
      u.vignette.value = look.vignette * k * HEADSET_MATCH.vignette;
      u.haze.value = look.haze * k * HEADSET_MATCH.haze;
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
    bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.6, 0.6, 0.65); // light bleed
    composer.addPass(bloom);
    godRays = new ShaderPass(GodRaysShader);
    composer.addPass(godRays);
    composer.addPass(new OutputPass());
    grade = new ShaderPass(RealismGradeShader);
    composer.addPass(grade);
    setSize();
    applyLook();
  }

  function dropComposer() {
    try {
      composer?.dispose();
      bloom?.dispose();
      godRays?.material?.dispose();
      grade?.material?.dispose();
    } catch {
      // The GPU context may already be gone.
    }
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
      const amount = 0.4 * look.sunGlow * look.intensity * (1 - t * t * (3 - 2 * t));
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

  function xrBudgetMs() {
    const hz = renderer.xr.getSession?.()?.frameRate || XR_DEFAULT_HZ;
    return 1000 / hz;
  }

  function setXRTier(next) {
    xrTier = next;
    overloadTime = 0;
    xrCalm = 0;
    settle = SETTLE_SECONDS;
    frameMs = xrBudgetMs();
    console.info('[visuals] headset quality tier:', xrTier, ['full', 'shadow maps off', 'lens overlay off'][xrTier]);
  }

  function adaptXR(dt) {
    if (settle > 0) { settle -= dt; return; }
    if (!(dt > 0) || dt > 0.25) return;
    frameMs += (dt * 1000 - frameMs) * 0.1;
    const budget = xrBudgetMs();
    if (frameMs > budget * XR_OVERLOAD_MARGIN) {
      xrCalm = 0;
      overloadTime += dt;
      if (overloadTime > XR_OVERLOAD_SECONDS && xrTier < XR_MAX_TIER) setXRTier(xrTier + 1);
    } else if (frameMs < budget * XR_CALM_MARGIN && xrTier > 0) {
      overloadTime = 0;
      xrCalm += dt;
      if (xrCalm > XR_RECOVER_SECONDS) setXRTier(xrTier - 1);
    } else {
      overloadTime = Math.max(0, overloadTime - dt);
      xrCalm = 0;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Items
  // -------------------------------------------------------------------------------------------
  function pollItems(dt) {
    blobTimer -= dt;
    const list = items();
    const changed = itemsChanged(list);
    if (changed) {
      lastItems = list.slice();
      envDirty = true;
      envRetries = 0;
      applyMaterialState(true);
      fitShadowToContent();
    }
    if (changed || blobTimer <= 0) {
      blobTimer = 0.25;
      refreshBlobs();
    }
  }

  // -------------------------------------------------------------------------------------------
  // Enable / disable
  // -------------------------------------------------------------------------------------------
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
      renderer.shadowMap.type = THREE.PCFShadowMap;
      dirLight.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
      dirLight.shadow.bias = -0.0004;
      dirLight.shadow.normalBias = 0.02;
      lightDir.copy(saved.lightPos).sub(saved.targetPos).normalize();

      hemi = new THREE.HemisphereLight(0xffffff, 0x888888, 0);
      hemi.visible = false;
      scene.add(hemi);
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
      envDirty = false;
      envRetries = 0;
      envTimer = 1;

      lastItems = items().slice();
      commitEnv(analyzeEnvironment()); // before materials, so reflections start with the right map
      applyMaterialState(true);
      fitShadowToContent();
      blobGroup.visible = true;
      blobTimer = 0;
      refreshBlobs();
      applyEnvironment(0);
      setObjectTint(true);
    } else {
      dropComposer();
      hideLens();
      disposeLens();
      restoreTints();
      setShadowMaps(false);
      applyMaterialState(false);
      blobGroup.visible = false;
      if (hemi) {
        scene.remove(hemi);
        hemi.dispose?.();
        hemi = null;
      }
      restoreRenderer();
      setMode('off');
    }
  }

  // -------------------------------------------------------------------------------------------
  // Frame
  // -------------------------------------------------------------------------------------------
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
    }
    timeSec += dt;
    pollItems(dt);
    updateEnv(dt);
    updateShadowMode(inXR);

    // Headset, or desktop with a failed composer: lens overlay on a direct render.
    if (inXR || composerFailed) {
      if (inXR) adaptXR(dt);
      if (!inXR || xrTier < XR_MAX_TIER) updateLens(); else hideLens();
      setMode(inXR ? 'headset (lens overlay)' : 'direct (lens overlay)');
      // Same tone-mapping curve as the desktop output pass; restored right after the draw.
      const lensTM = renderer.toneMapping;
      const lensExp = renderer.toneMappingExposure;
      renderer.toneMapping = TONE_MAPPING;
      renderer.toneMappingExposure = 1.0;
      try {
        renderer.render(scene, camera);
      } finally {
        renderer.toneMapping = lensTM;
        renderer.toneMappingExposure = lensExp;
      }
      return;
    }

    hideLens();
    adaptDesktop(dt);
    const prevTM = renderer.toneMapping;
    const prevExp = renderer.toneMappingExposure;
    try {
      ensureComposer();
      updateScreenUniforms();
      grade.uniforms.time.value = timeSec;
      setMode('desktop (post-processing)');
      renderer.toneMapping = TONE_MAPPING; // only the final OutputPass reads this; scene materials render untouched
      renderer.toneMappingExposure = 1.0;
      composer.render(dt);
    } catch (err) {
      console.error('[visuals] post-processing failed, using the lens overlay instead:', err);
      composerFailed = true;
      dropComposer();
      renderer.toneMapping = prevTM;
      renderer.toneMappingExposure = prevExp;
      updateLens();
      renderer.render(scene, camera);
      return;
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
    envRT = null; // its GPU memory went with the context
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
      fog: !!ownFog,
      look: { ...look }
    };
  }

  function dispose() {
    setEnabled(false);
    canvas.removeEventListener('webglcontextlost', onContextLost);
    canvas.removeEventListener('webglcontextrestored', onContextRestored);
    dropComposer();
    disposeLens();
    for (const m of blobs.values()) {
      m.geometry.dispose();
      m.material.dispose();
    }
    blobs.clear();
    blobTex?.dispose();
    blobTex = null;
    envRT?.dispose();
    envRT = null;
    envTex = null;
    blobGroup.removeFromParent();
  }

  return {
    setEnabled,
    isEnabled: () => enabled,
    setLook,
    getLook: () => ({ ...look }),
    getStatus,
    setSize,
    render,
    refresh,
    dispose
  };
}
