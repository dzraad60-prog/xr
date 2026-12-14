// visuals.js: the "Realism" layer for the viewer.
//
// createVisuals(ctx) returns a controller:
//   setEnabled(on) / isEnabled()  turn Realism on or off. Off = renderer.render exactly as before.
//   render(dt)                    call once per frame in place of renderer.render(scene, camera).
//   setSize()                     call after the canvas size or pixel ratio changes.
//   refresh()                     optional. Forces a rescan of items on the next frame.
//   dispose()
//
// ctx = {
//   renderer, scene, camera, controls, contentRoot, dirLight,
//   getItems: () => items array, getItemWorldBox: (item, outBox) => Box3
// }
//
// What Realism adds
//   light bleed        UnrealBloomPass: glow that spills off bright areas
//   light edges        edge brightening in the grade pass, on bright/dark boundaries
//   god rays           screen-space radial blur from the key light's direction (approximate)
//   realistic shadows  PCF soft shadow map from the key light for mesh content, plus soft
//                      contact ("blob") shadows under each item, since splats cast no shadow map
//   reflections        room-environment reflections on PBR (MeshStandardMaterial) meshes
//   slight fog         screen-space haze that grows with distance from the focus point
//   depth blur         blur that grows with distance from the orbit target
//
// Limits
//   * Depth blur and haze use screen-space distance from the orbit target, not real depth.
//     They work on splats and meshes alike, but do not follow true geometry depth.
//   * God rays are approximate: they streak from bright pixels toward the sun direction.
//   * Splats get post effects, blob shadows and haze. They do not get shadow maps or
//     environment reflections (Spark draws them with its own shader).
//   * In WebXR, Realism bypasses the composer and shadow maps to protect headset frame rate.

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

// Radial light-shaft blur toward the sun's screen position. Samples bright pixels only.
const GodRaysShader = {
  uniforms: {
    tDiffuse: { value: null },
    sunUV: { value: new THREE.Vector2(0.5, 0.5) },
    intensity: { value: 0.0 },
    density: { value: 0.95 },
    decay: { value: 0.94 },
    weight: { value: 0.22 },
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
    const int SAMPLES = 36;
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

// Depth-style blur, light edges, slight haze, and a gentle grade, in one pass.
const RealismGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    resolution: { value: new THREE.Vector2(1, 1) },
    focusUV: { value: new THREE.Vector2(0.5, 0.5) },
    focusRadius: { value: 0.22 },
    blurAmount: { value: 0.8 },
    edgeAmount: { value: 0.45 },
    hazeAmount: { value: 0.10 },
    hazeColor: { value: new THREE.Color(0.55, 0.62, 0.72) },
    vignette: { value: 0.22 },
    contrast: { value: 1.05 },
    saturation: { value: 1.04 }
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
    uniform vec3 hazeColor;
    varying vec2 vUv;

    float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

    void main() {
      vec2 px = 1.0 / resolution;
      vec2 aspectVec = vec2(resolution.x / resolution.y, 1.0);
      float dist = length((vUv - focusUV) * aspectVec);

      // Depth-style blur: strength rises with distance from the focus point.
      float k = smoothstep(focusRadius, focusRadius + 0.5, dist) * blurAmount;
      vec3 sharp = texture2D(tDiffuse, vUv).rgb;
      vec3 col = sharp;
      if (k > 0.001) {
        float radius = mix(1.0, 7.0, k);
        vec3 acc = sharp;
        for (int i = 0; i < 12; i++) {
          float a = float(i) * 2.3999632;
          float r = sqrt((float(i) + 1.0) / 12.0) * radius;
          acc += texture2D(tDiffuse, vUv + vec2(cos(a), sin(a)) * r * px).rgb;
        }
        col = mix(sharp, acc / 13.0, k);
      }

      // Light edges: rim light where bright areas meet darker ones.
      float hx = luma(texture2D(tDiffuse, vUv + vec2(2.0 * px.x, 0.0)).rgb)
               - luma(texture2D(tDiffuse, vUv - vec2(2.0 * px.x, 0.0)).rgb);
      float hy = luma(texture2D(tDiffuse, vUv + vec2(0.0, 2.0 * px.y)).rgb)
               - luma(texture2D(tDiffuse, vUv - vec2(0.0, 2.0 * px.y)).rgb);
      float edge = clamp(length(vec2(hx, hy)) * 2.5, 0.0, 1.0);
      col += vec3(1.0, 0.97, 0.92) * edge * edgeAmount * smoothstep(0.25, 1.0, luma(col)) * 0.5;

      // Slight fog: haze grows with distance from focus.
      float haze = hazeAmount * smoothstep(0.15, 1.1, dist);
      col = mix(col, hazeColor, haze);

      // Grade: contrast, saturation, vignette.
      col = (col - 0.5) * contrast + 0.5;
      float g = luma(col);
      col = mix(vec3(g), col, saturation);
      vec2 v = vUv - 0.5;
      col *= 1.0 - vignette * dot(v, v) * 2.0;

      gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
    }
  `
};

const BLOB_TEX_SIZE = 128;
const BLOB_MAX_SPAN = 2.5; // skip contact shadows under room-scale splats

export function createVisuals(ctx) {
  const { renderer, scene, camera, controls, contentRoot, dirLight } = ctx;

  let enabled = false;
  let composer = null;
  let bloom = null;
  let godRays = null;
  let grade = null;
  let envTex = null;
  let blobTex = null;

  const blobGroup = new THREE.Group();
  blobGroup.visible = false;
  scene.add(blobGroup);
  const blobs = new Map();       // item -> blob mesh
  const matBackup = new Map();   // material -> original envMap state
  const meshBackup = new Map();  // mesh -> original shadow flags

  // Key light direction, from the scene origin toward the light.
  const lightDir = dirLight.position.clone().normalize();
  if (!dirLight.target.parent) scene.add(dirLight.target);
  dirLight.shadow.mapSize.set(2048, 2048);
  dirLight.shadow.bias = -0.0004;
  dirLight.shadow.normalBias = 0.02;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const tmpBox = new THREE.Box3();
  const fitBox = new THREE.Box3();
  const tmpA = new THREE.Vector3();
  const tmpB = new THREE.Vector3();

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

  function ensureComposer() {
    if (composer) return;
    const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
    composer = new EffectComposer(renderer, rt);
    composer.addPass(new RenderPass(scene, camera));
    bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.34, 0.5, 0.82); // light bleed
    composer.addPass(bloom);
    godRays = new ShaderPass(GodRaysShader);
    composer.addPass(godRays);
    grade = new ShaderPass(RealismGradeShader);
    composer.addPass(grade);
    composer.addPass(new OutputPass());
    setSize();
  }

  function setSize() {
    if (!composer) return;
    const pr = renderer.getPixelRatio();
    const w = window.innerWidth;
    const h = window.innerHeight;
    composer.setPixelRatio(pr);
    composer.setSize(w, h);
    grade.uniforms.resolution.value.set(w * pr, h * pr);
  }

  // Per-frame screen-space parameters: focus point (orbit target) and sun position for god rays.
  function updateScreenUniforms() {
    tmpA.copy(controls.target).project(camera);
    grade.uniforms.focusUV.value.set(tmpA.x * 0.5 + 0.5, tmpA.y * 0.5 + 0.5);

    camera.getWorldDirection(tmpB);
    const facing = lightDir.dot(tmpB); // > 0: the key light's source is in front of the camera
    if (facing > 0.05) {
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

  function setEnabled(on) {
    on = !!on;
    if (on === enabled) return;
    enabled = on;
    if (on) {
      lastItems = items().slice();
      applyMaterialState(true);
      fitShadowToContent();
      setShadowMaps(true);
      blobGroup.visible = true;
      blobTimer = 0;
      refreshBlobs();
    } else {
      setShadowMaps(false);
      applyMaterialState(false);
      blobGroup.visible = false;
    }
  }

  function render(dt = 0) {
    if (!enabled) {
      renderer.render(scene, camera);
      return;
    }
    pollItems(dt);
    const inXR = renderer.xr.isPresenting;
    setShadowMaps(!inXR);
    if (inXR) {
      renderer.render(scene, camera);
      return;
    }
    ensureComposer();
    updateScreenUniforms();
    composer.render(dt);
  }

  function refresh() {
    lastItems = [];
  }

  function dispose() {
    setEnabled(false);
    composer?.dispose();
    for (const m of blobs.values()) {
      m.geometry.dispose();
      m.material.dispose();
    }
    blobs.clear();
    blobTex?.dispose();
    envTex?.dispose();
    blobGroup.removeFromParent();
  }

  return {
    setEnabled,
    isEnabled: () => enabled,
    setSize,
    render,
    refresh,
    dispose
  };
}
