// visuals.js: the "Realism" layer for the viewer.
//
// createVisuals(ctx) returns a controller:
//   setEnabled(on) / isEnabled()  turn Realism on or off. Off restores the renderer and key light
//                                 to the state they were in before Realism was turned on.
//   render(dt)                    call once per frame in place of renderer.render(scene, camera).
//   setSize()                     call after the canvas size or pixel ratio changes.
//   refresh()                     optional. Forces a rescan of items on the next frame.
//   getQualityTier()              0 = full quality; higher numbers mean the adaptive tier stepped down.
//   dispose()
//
// ctx = {
//   renderer, scene, camera, controls, contentRoot, dirLight,
//   getItems: () => items array, getItemWorldBox: (item, outBox) => Box3,
//   maxEffectPixelRatio?: number   // default 1. Raise it for sharper output on a strong GPU.
// }
//
// What Realism adds
//   camera look     AgX filmic tone mapping (rolls highlights off instead of clipping), animated sensor
//                   grain in shadows, lateral chromatic aberration and barrel distortion toward the edges,
//                   a little micro-contrast, a soft vignette, and near-neutral saturation.
//   light bleed     UnrealBloomPass: glow that spills off bright areas
//   light edges     gentle edge brightening on bright/dark boundaries
//   god rays        screen-space radial blur from the key light's direction (approximate)
//   shadows         PCF shadow map from the key light for mesh content, plus soft contact shadows
//                   under each item, since splats cast no shadow map
//   reflections     room-environment reflections on PBR (MeshStandardMaterial) meshes
//   slight fog      screen-space haze that grows with distance from the focus point
//   depth blur      blur that grows with distance from the orbit target
//
// Performance
//   Effects render at no more than maxEffectPixelRatio (default 1). This is the main fix for crashes on
//   high-DPI screens, where full-size multisampled float buffers plus bloom and god rays overloaded the GPU.
//   If frames stay slow, Realism steps down through quality tiers (smaller effect buffers, fewer god-ray
//   samples, no depth blur). It stays at the lower tier until it is turned off and on again.
//   In WebXR it draws the scene directly, so the headset pays only for tone mapping and materials.
//
// Limits
//   * Depth blur and haze use screen-space distance from the orbit target, not real depth.
//   * Splats get post effects, blob shadows and haze. They get no shadow maps or environment reflections.
//   * Realism does not do auto exposure, auto white balance, motion blur, SSAO, SSR or TAA. Those need
//     depth, normal or velocity buffers, which Gaussian splats do not provide, and they cost more than a
//     headset frame budget allows.
//   * In WebXR, Realism skips the composer and shadow maps. Both eyes get the same tone mapping and
//     materials, but not the post grade.
//   * If the GPU context is lost, Realism pauses and rebuilds its buffers when the context returns.
//     If a render error happens, Realism turns itself off and logs the error.

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const VERT = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// AgX is neutral and rolls highlights off. Fall back to ACES on older three.js builds.
const TONE_MAPPING = THREE.AgXToneMapping ?? THREE.ACESFilmicToneMapping;

const DEFAULT_MAX_EFFECT_PR = 1;
const FRAME_TARGET_MS = 1000 / 60;
const OVERLOAD_MS = 22;          // smoothed frame time above this counts as overloaded
const OVERLOAD_SECONDS = 1.5;    // how long it must stay overloaded before stepping down a tier
const SETTLE_SECONDS = 1.5;      // ignore frame times right after enabling or changing tiers (shader compiles)
const SHADOW_MAP_SIZE = 1024;
const BLUR_AMOUNT = 0.8;
const BLOB_TEX_SIZE = 128;
const BLOB_MAX_SPAN = 2.5;       // skip contact shadows under room-scale splats

// Quality tiers. Tier 0 is full quality. Each step makes the effects cheaper.
const TIERS = [
  { scale: 1.0,  godRays: true,  blur: true  },
  { scale: 0.75, godRays: true,  blur: true  },
  { scale: 0.6,  godRays: false, blur: true  },
  { scale: 0.5,  godRays: false, blur: false }
];

// Radial light-shaft blur toward the sun's screen position. Samples bright pixels only.
const GodRaysShader = {
  uniforms: {
    tDiffuse: { value: null },
    sunUV: { value: new THREE.Vector2(0.5, 0.5) },
    intensity: { value: 0.0 },
    density: { value: 0.95 },
    decay: { value: 0.94 },
    weight: { value: 0.31 },
    threshold: { value: 0.6 }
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

// Camera look, depth blur, haze, and grain. Runs after tone mapping, on display-referred pixels.
const RealismGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    resolution: { value: new THREE.Vector2(1, 1) },
    focusUV: { value: new THREE.Vector2(0.5, 0.5) },
    focusRadius: { value: 0.22 },
    blurAmount: { value: BLUR_AMOUNT },
    edgeAmount: { value: 0.2 },
    hazeAmount: { value: 0.10 },
    hazeColor: { value: new THREE.Color(0.55, 0.62, 0.72) },
    vignette: { value: 0.2 },
    contrast: { value: 1.03 },
    saturation: { value: 1.0 },
    grain: { value: 0.025 },
    chroma: { value: 0.0015 },
    distortion: { value: 0.03 },
    micro: { value: 0.2 },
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
    uniform float time;
    uniform vec3 hazeColor;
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

      // Lens: subtle barrel distortion.
      vec2 uv = clamp(0.5 + c * (1.0 + distortion * r2), 0.0, 1.0);

      // Depth-style blur: strength rises with distance from the focus point.
      float dist = length((vUv - focusUV) * aspectVec);
      float k = smoothstep(focusRadius, focusRadius + 0.5, dist) * blurAmount;

      // Lateral chromatic aberration: only on the sharp part of the image, stronger toward the edges.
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

      // Micro-contrast: a little fine-detail lift, removed where the blur is active.
      float fine = (1.0 - k) * micro;
      if (fine > 0.001) {
        vec3 around = texture2D(tDiffuse, uv + vec2( px.x,  px.y)).rgb
                    + texture2D(tDiffuse, uv + vec2(-px.x,  px.y)).rgb
                    + texture2D(tDiffuse, uv + vec2( px.x, -px.y)).rgb
                    + texture2D(tDiffuse, uv + vec2(-px.x, -px.y)).rgb;
        col += (sharp - around * 0.25) * fine;
      }

      // Light edges: gentle rim where bright areas meet darker ones.
      float hx = luma(texture2D(tDiffuse, uv + vec2(2.0 * px.x, 0.0)).rgb)
               - luma(texture2D(tDiffuse, uv - vec2(2.0 * px.x, 0.0)).rgb);
      float hy = luma(texture2D(tDiffuse, uv + vec2(0.0, 2.0 * px.y)).rgb)
               - luma(texture2D(tDiffuse, uv - vec2(0.0, 2.0 * px.y)).rgb);
      float edge = clamp(length(vec2(hx, hy)) * 2.5, 0.0, 1.0);
      col += vec3(1.0, 0.97, 0.92) * edge * edgeAmount * smoothstep(0.25, 1.0, luma(col)) * 0.5;

      // Slight haze that grows with distance from focus.
      float haze = hazeAmount * smoothstep(0.15, 1.1, dist);
      col = mix(col, hazeColor, haze);

      // Contrast and saturation (kept near neutral).
      col = (col - 0.5) * contrast + 0.5;
      float g = luma(col);
      col = mix(vec3(g), col, saturation);

      // Sensor grain: stronger in shadows, re-rolled every frame so it reads as noise, not a texture.
      float n = hash12(gl_FragCoord.xy + vec2(fract(time * 0.61) * 97.0, fract(time * 0.37) * 53.0)) - 0.5;
      col += n * grain * (1.0 - smoothstep(0.25, 0.95, g));

      // Soft vignette.
      vec2 v = vUv - 0.5;
      col *= 1.0 - vignette * dot(v, v) * 2.0;

      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `
};

export function createVisuals(ctx) {
  const { renderer, scene, camera, controls, contentRoot, dirLight } = ctx;
  const maxEffectPR = ctx.maxEffectPixelRatio ?? DEFAULT_MAX_EFFECT_PR;
  const canvas = renderer.domElement;

  let enabled = false;
  let composer = null;
  let bloom = null;
  let godRays = null;
  let grade = null;
  let envTex = null;
  let blobTex = null;

  let tier = 0;
  let timeSec = 0;
  let frameMs = FRAME_TARGET_MS;
  let overloadTime = 0;
  let settle = 0;
  let wasInXR = false;
  let contextLost = false;
  let saved = null;          // renderer and light state from before Realism was turned on
  let addedTarget = false;

  const blobGroup = new THREE.Group();
  blobGroup.visible = false;
  scene.add(blobGroup);
  const blobs = new Map();       // item -> blob mesh
  const matBackup = new Map();   // material -> original envMap state
  const meshBackup = new Map();  // mesh -> original shadow flags

  // Key light direction, from the scene origin toward the light.
  const lightDir = dirLight.position.clone().normalize();

  const tmpBox = new THREE.Box3();
  const fitBox = new THREE.Box3();
  const tmpA = new THREE.Vector3();
  const tmpB = new THREE.Vector3();
  const tmpSize = new THREE.Vector2();

  let lastItems = [];
  let blobTimer = 0;
  let shadowOn = false;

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

  function setShadowMaps(on) {
    if (shadowOn === on) return;
    shadowOn = on;
    renderer.shadowMap.enabled = on;
    renderer.shadowMap.needsUpdate = true;
    dirLight.castShadow = on;
  }

  // Fit the key light's shadow frustum around the content so shadow resolution is not wasted.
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
  }

  // Shadow flags and environment reflections on mesh content. Restores originals when off.
  function applyMaterialState(on) {
    if (on && !envTex) {
      const pmrem = new THREE.PMREMGenerator(renderer);
      envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
      pmrem.dispose();
    }
    contentRoot.traverse((node) => {
      if (!node.isMesh) return;
      if (on) {
        if (!meshBackup.has(node)) {
          meshBackup.set(node, { cast: node.castShadow, receive: node.receiveShadow });
        }
        node.castShadow = true;
        node.receiveShadow = true;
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
            matBackup.set(mat, { envMap: mat.envMap, envMapIntensity: mat.envMapIntensity });
          }
          if (!mat.envMap) {
            mat.envMap = envTex;
            mat.envMapIntensity = 1.1;
            mat.needsUpdate = true;
          }
        } else if (matBackup.has(mat)) {
          const b = matBackup.get(mat);
          mat.envMap = b.envMap;
          mat.envMapIntensity = b.envMapIntensity;
          mat.needsUpdate = true;
          matBackup.delete(mat);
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
      m.raycast = () => {}; // clicks and gizmo picking go through to the item
      blobGroup.add(m);
      blobs.set(item, m);
    }
    return m;
  }

  // Soft contact shadow under each item's footprint. Splats cast no shadow map, so this is their shadow.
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
      const m = getBlob(item);
      m.visible = true;
      m.position.set(
        (tmpBox.min.x + tmpBox.max.x) * 0.5,
        tmpBox.min.y + 0.004,
        (tmpBox.min.z + tmpBox.max.z) * 0.5
      );
      m.scale.set(sx, sz, 1);
    }
  }

  // Effects render at the device pixel ratio, capped, then scaled by the current quality tier.
  function effectPixelRatio() {
    const base = Math.min(renderer.getPixelRatio(), maxEffectPR);
    return Math.max(0.5, base * TIERS[tier].scale);
  }

  function applyTierUniforms() {
    if (!grade) return;
    grade.uniforms.blurAmount.value = TIERS[tier].blur ? BLUR_AMOUNT : 0;
  }

  function ensureComposer() {
    if (composer) return;
    const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
    composer = new EffectComposer(renderer, rt);
    composer.addPass(new RenderPass(scene, camera));
    bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.3, 0.5, 0.85); // light bleed
    composer.addPass(bloom);
    godRays = new ShaderPass(GodRaysShader);
    composer.addPass(godRays);
    composer.addPass(new OutputPass()); // tone mapping and sRGB encode
    grade = new ShaderPass(RealismGradeShader); // camera look, on display-referred pixels
    composer.addPass(grade);
    applyTierUniforms();
    setSize();
  }

  function dropComposer() {
    try {
      composer?.dispose();
      bloom?.dispose();
      godRays?.material?.dispose();
      grade?.material?.dispose();
    } catch {
      // The GPU context may already be gone. Nothing else to free.
    }
    composer = null;
    bloom = null;
    godRays = null;
    grade = null;
  }

  function setSize() {
    if (!composer) return;
    const pr = effectPixelRatio();
    renderer.getSize(tmpSize); // CSS pixels
    composer.setPixelRatio(pr);
    composer.setSize(tmpSize.x, tmpSize.y);
    grade.uniforms.resolution.value.set(tmpSize.x * pr, tmpSize.y * pr);
  }

  // Per-frame screen-space parameters: focus point (orbit target) and sun position for god rays.
  function updateScreenUniforms() {
    tmpA.copy(controls.target).project(camera);
    grade.uniforms.focusUV.value.set(tmpA.x * 0.5 + 0.5, tmpA.y * 0.5 + 0.5);

    camera.getWorldDirection(tmpB);
    const facing = lightDir.dot(tmpB); // > 0: the key light's source is in front of the camera
    if (TIERS[tier].godRays && facing > 0.05) {
      tmpA.copy(camera.position).addScaledVector(lightDir, 1000).project(camera);
      godRays.uniforms.sunUV.value.set(tmpA.x * 0.5 + 0.5, tmpA.y * 0.5 + 0.5);
      const off = Math.max(Math.abs(tmpA.x), Math.abs(tmpA.y));
      const t = THREE.MathUtils.clamp((off - 1.2) / 1.8, 0, 1);
      const amount = 0.32 * (1 - t * t * (3 - 2 * t));
      godRays.uniforms.intensity.value = amount;
      godRays.enabled = amount > 0.001;
    } else {
      godRays.enabled = false;
    }
  }

  // Detect item adds and removals (also catches clears) without changes in the viewer code.
  function pollItems(dt) {
    blobTimer -= dt;
    const list = items();
    const changed = itemsChanged(list);
    if (changed) {
      lastItems = list.slice();
      applyMaterialState(true);
      fitShadowToContent();
    }
    if (changed || blobTimer <= 0) {
      blobTimer = 0.25;
      refreshBlobs();
    }
  }

  // Step down one tier if frames stay slow. Never steps back up on its own, which avoids oscillation.
  function setTier(next) {
    const t = Math.min(TIERS.length - 1, Math.max(0, next));
    if (t === tier) return;
    tier = t;
    applyTierUniforms();
    setSize();
    settle = SETTLE_SECONDS;
    frameMs = FRAME_TARGET_MS;
    overloadTime = 0;
  }

  function adaptQuality(dt) {
    // Ignore long gaps (tab switches, debugger pauses).
    if (!(dt > 0) || dt > 0.25) return;
    frameMs += (dt * 1000 - frameMs) * 0.1;
    if (frameMs > OVERLOAD_MS) {
      overloadTime += dt;
      if (overloadTime > OVERLOAD_SECONDS) setTier(tier + 1);
    } else {
      overloadTime = Math.max(0, overloadTime - dt);
    }
  }

  function captureRenderer() {
    if (saved) return;
    saved = {
      toneMapping: renderer.toneMapping,
      exposure: renderer.toneMappingExposure,
      shadowEnabled: renderer.shadowMap.enabled,
      shadowType: renderer.shadowMap.type,
      castShadow: dirLight.castShadow,
      mapW: dirLight.shadow.mapSize.x,
      mapH: dirLight.shadow.mapSize.y,
      bias: dirLight.shadow.bias,
      normalBias: dirLight.shadow.normalBias,
      lightPos: dirLight.position.clone(),
      targetPos: dirLight.target.position.clone()
    };
  }

  function restoreRenderer() {
    if (!saved) return;
    renderer.toneMapping = saved.toneMapping;
    renderer.toneMappingExposure = saved.exposure;
    renderer.shadowMap.type = saved.shadowType;
    renderer.shadowMap.enabled = saved.shadowEnabled;
    renderer.shadowMap.needsUpdate = true;
    dirLight.castShadow = saved.castShadow;
    dirLight.shadow.mapSize.set(saved.mapW, saved.mapH);
    dirLight.shadow.bias = saved.bias;
    dirLight.shadow.normalBias = saved.normalBias;
    dirLight.position.copy(saved.lightPos);
    dirLight.target.position.copy(saved.targetPos);
    dirLight.target.updateMatrixWorld();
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
      if (!dirLight.target.parent) {
        scene.add(dirLight.target);
        addedTarget = true;
      }
      renderer.toneMapping = TONE_MAPPING;
      renderer.toneMappingExposure = 1.0;
      renderer.shadowMap.type = THREE.PCFShadowMap;
      dirLight.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
      dirLight.shadow.bias = -0.0004;
      dirLight.shadow.normalBias = 0.02;

      tier = 0;
      frameMs = FRAME_TARGET_MS;
      overloadTime = 0;
      settle = SETTLE_SECONDS;

      lastItems = items().slice();
      applyMaterialState(true);
      fitShadowToContent();
      setShadowMaps(true);
      blobGroup.visible = true;
      blobTimer = 0;
      refreshBlobs();
    } else {
      dropComposer();
      setShadowMaps(false);
      applyMaterialState(false);
      blobGroup.visible = false;
      restoreRenderer();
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
    }
    pollItems(dt);
    setShadowMaps(!inXR);
    if (inXR) {
      renderer.render(scene, camera);
      return;
    }

    timeSec += dt;
    if (settle > 0) settle -= dt;
    else adaptQuality(dt);

    try {
      ensureComposer();
      updateScreenUniforms();
      grade.uniforms.time.value = timeSec;
      composer.render(dt);
    } catch (err) {
      console.error('[visuals] Realism turned off after a render error:', err);
      dropComposer();
      try {
        setEnabled(false);
      } catch {
        // Keep going: the direct render below still draws the scene.
      }
      renderer.render(scene, camera);
    }
  }

  function refresh() {
    lastItems = [];
  }

  function onContextLost(e) {
    e.preventDefault(); // allow the browser to restore the context
    contextLost = true;
    dropComposer();
  }

  function onContextRestored() {
    contextLost = false;
    if (!enabled) return;
    // The environment texture lived on the old GPU context. Rebuild it and re-apply materials.
    envTex?.dispose();
    envTex = null;
    applyMaterialState(false);
    applyMaterialState(true);
  }

  canvas.addEventListener('webglcontextlost', onContextLost, false);
  canvas.addEventListener('webglcontextrestored', onContextRestored, false);

  function dispose() {
    setEnabled(false);
    canvas.removeEventListener('webglcontextlost', onContextLost);
    canvas.removeEventListener('webglcontextrestored', onContextRestored);
    dropComposer();
    for (const m of blobs.values()) {
      m.geometry.dispose();
      m.material.dispose();
    }
    blobs.clear();
    blobTex?.dispose();
    blobTex = null;
    envTex?.dispose();
    envTex = null;
    blobGroup.removeFromParent();
  }

  return {
    setEnabled,
    isEnabled: () => enabled,
    getQualityTier: () => tier,
    setSize,
    render,
    refresh,
    dispose
  };
}
