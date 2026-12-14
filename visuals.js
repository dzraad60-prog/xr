import * as THREE from 'three';
import * as SPARK from '@sparkjsdev/spark';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

/**
 * Realism Visuals System (Switchable ON / OFF)
 * Effects for BOTH Gaussian Splats & 3D Meshes:
 * - Light Bleed & Glowing Light Edges (Desktop Bloom + SplatEdit + Rim Light)
 * - Volumetric God Rays & Floating Light Motes
 * - Realistic Shadows (PCFSoftShadowMap + Dynamic Floor Contact Shadows on Splats)
 * - Realistic Reflections & Materials (PMREM baked from Splat Scene + PBR tuning)
 * - Subtle Atmospheric Fog (Three.js FogExp2 + Splat Depth Tint)
 * - Optical Depth Blur (SparkRenderer focalDistance + apertureAngle)
 */
export function createVisualsSystem(ctx) {
  const {
    scene,
    renderer,
    camera,
    spark,
    contentRoot,
    hemiLight,
    dirLight,
    rimLight,
    getItems,
    getSelected,
    getFloorYAt,
    getSceneBounds,
    getControlsTarget,
    getExposure,
    onStateChanged
  } = ctx;

  let enabled = false;
  let envBakePending = false;
  let bakedEnvTex = null;
  let lastBakeTime = 0;
  let shadowFrameSkip = 0;

  const group = new THREE.Group();
  group.name = '__REALISM_VISUALS_GROUP__';
  group.visible = false;
  scene.add(group);

  // ------------------------------------------------------------------
  // 1. Desktop Post-Processing (Light Bleed + Light Edges Bloom)
  // ------------------------------------------------------------------
  let composer = null;
  let renderPass = null;
  let bloomPass = null;
  let outputPass = null;
  let composerW = 0;
  let composerH = 0;

  function ensureComposer() {
    const size = renderer.getSize(new THREE.Vector2());
    const dpr = renderer.getPixelRatio();
    const w = Math.max(2, Math.floor(size.x * dpr));
    const h = Math.max(2, Math.floor(size.y * dpr));

    if (!composer) {
      const rt = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: true,
        stencilBuffer: false
      });
      composer = new EffectComposer(renderer, rt);
      composer.setPixelRatio(1);
      composer.setSize(w, h);

      renderPass = new RenderPass(scene, camera);
      bloomPass = new UnrealBloomPass(
        new THREE.Vector2(Math.max(2, w >> 1), Math.max(2, h >> 1)),
        0.34, // light bleed strength
        0.62, // bloom radius
        0.80  // highlight threshold (catches bright edges & sky bleed)
      );
      outputPass = new OutputPass();

      composer.addPass(renderPass);
      composer.addPass(bloomPass);
      composer.addPass(outputPass);
      composerW = w;
      composerH = h;
    } else if (w !== composerW || h !== composerH) {
      composer.setSize(w, h);
      bloomPass.resolution.set(Math.max(2, w >> 1), Math.max(2, h >> 1));
      composerW = w;
      composerH = h;
    }
  }

  // ------------------------------------------------------------------
  // 2. Volumetric God Rays & Dust Motes (Depth-tested with Splats!)
  // ------------------------------------------------------------------
  const rayUniforms = {
    uTime: { value: 0 },
    uColor: { value: new THREE.Color(0xfff1d0) },
    uIntensity: { value: 0.12 }
  };

  const rayMat = new THREE.ShaderMaterial({
    uniforms: rayUniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    vertexShader: `
      varying vec2 vUv;
      varying vec3 vNormalV;
      varying vec3 vViewDir;
      void main() {
        vUv = uv;
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vNormalV = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform vec3 uColor;
      uniform float uIntensity;
      varying vec2 vUv;
      varying vec3 vNormalV;
      varying vec3 vViewDir;
      void main() {
        // Soft cone fade at top, bottom, and silhouette edges (no hard edges!)
        float edge = pow(abs(dot(normalize(vNormalV), normalize(vViewDir))), 2.2);
        float vertical = smoothstep(0.0, 0.28, vUv.y) * (1.0 - smoothstep(0.55, 1.0, vUv.y));
        float streak = 0.72 + 0.28 * sin(vUv.x * 18.85 + uTime * 0.45);
        float alpha = edge * vertical * streak * uIntensity;
        gl_FragColor = vec4(uColor * alpha, alpha);
      }
    `
  });

  const godRaysGroup = new THREE.Group();
  const rayConfigs = [
    { x: -1.6, z: -1.2, rTop: 0.35, rBot: 2.1, h: 9.0, rotZ: -0.26, rotX: 0.18 },
    { x:  1.4, z: -2.0, rTop: 0.45, rBot: 2.5, h: 9.5, rotZ: -0.24, rotX: 0.20 },
    { x:  0.2, z:  0.8, rTop: 0.30, rBot: 1.8, h: 8.5, rotZ: -0.25, rotX: 0.16 },
    { x: -0.4, z:  2.4, rTop: 0.40, rBot: 2.2, h: 9.0, rotZ: -0.27, rotX: 0.19 }
  ];
  for (const cfg of rayConfigs) {
    const geo = new THREE.CylinderGeometry(cfg.rTop, cfg.rBot, cfg.h, 24, 1, true);
    const mesh = new THREE.Mesh(geo, rayMat);
    mesh.position.set(cfg.x, 3.8, cfg.z);
    mesh.rotation.set(cfg.rotX, 0, cfg.rotZ);
    mesh.renderOrder = 5;
    godRaysGroup.add(mesh);
  }
  group.add(godRaysGroup);

  // Subtle floating dust motes illuminated in the god rays
  const MOTE_COUNT = 180;
  const moteGeo = new THREE.BufferGeometry();
  const motePos = new Float32Array(MOTE_COUNT * 3);
  const moteSeed = new Float32Array(MOTE_COUNT);
  for (let i = 0; i < MOTE_COUNT; i++) {
    motePos[i * 3] = (Math.random() - 0.5) * 9.0;
    motePos[i * 3 + 1] = 0.25 + Math.random() * 4.0;
    motePos[i * 3 + 2] = (Math.random() - 0.5) * 9.0;
    moteSeed[i] = Math.random() * 6.2831;
  }
  moteGeo.setAttribute('position', new THREE.BufferAttribute(motePos, 3));
  const moteMat = new THREE.PointsMaterial({
    color: 0xfff5dc,
    size: 0.022,
    transparent: true,
    opacity: 0.35,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
  const motePoints = new THREE.Points(moteGeo, moteMat);
  group.add(motePoints);

  // ------------------------------------------------------------------
  // 3. Global SplatEdit Lighting Bleed & Atmospheric Tint (Affects ALL Splats!)
  // ------------------------------------------------------------------
  let splatLightEdit = null;
  let splatLightSdf = null;
  let splatShadowTintEdit = null;
  let splatShadowTintSdf = null;

  function ensureSplatEdits() {
    if (splatLightEdit) return;
    try {
      const { SplatEdit, SplatEditSdf, SplatEditSdfType, SplatEditRgbaBlendMode } = SPARK;
      if (!SplatEdit || !SplatEditSdf || !SplatEditSdfType || !SplatEditRgbaBlendMode) return;

      // Subtle warm top-down light bleed across splat scenes & characters
      splatLightSdf = new SplatEditSdf({
        type: SplatEditSdfType.SPHERE,
        color: new THREE.Color(0xfff0d4),
        opacity: 0.14,
        radius: 6.5
      });
      splatLightSdf.position.set(1.5, 4.2, 1.5);

      splatLightEdit = new SplatEdit({
        rgbaBlendMode: SplatEditRgbaBlendMode.ADD_RGBA,
        softEdge: 5.5,
        sdfSmooth: 2.0,
        sdfs: [splatLightSdf]
      });
      splatLightEdit.visible = false;
      scene.add(splatLightEdit);

      // Soft cool atmospheric fill outside near field (gives depth & edge contrast on splats)
      splatShadowTintSdf = new SplatEditSdf({
        type: SplatEditSdfType.SPHERE,
        color: new THREE.Color(0xdbeafe),
        opacity: 0.88,
        radius: 5.2
      });
      splatShadowTintSdf.position.set(0, 1.5, 0);

      splatShadowTintEdit = new SplatEdit({
        rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY,
        softEdge: 4.5,
        sdfSmooth: 1.5,
        invert: true,
        sdfs: [splatShadowTintSdf]
      });
      splatShadowTintEdit.visible = false;
      scene.add(splatShadowTintEdit);
    } catch (err) {
      console.warn('[Visuals] SplatEdit lighting skipped:', err);
    }
  }

  // ------------------------------------------------------------------
  // 4. Contact Shadow Decals (Cast Realistic Shadows onto Splat Floors!)
  // ------------------------------------------------------------------
  function createContactShadowTexture() {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(64, 64, 4, 64, 64, 62);
    grad.addColorStop(0.0, 'rgba(0, 0, 0, 0.56)');
    grad.addColorStop(0.45, 'rgba(0, 0, 0, 0.28)');
    grad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  const contactShadowTex = createContactShadowTexture();
  const contactShadowGeo = new THREE.PlaneGeometry(1, 1);
  contactShadowGeo.rotateX(-Math.PI / 2);
  const contactShadowPool = [];
  const _boxTmp = new THREE.Box3();
  const _szTmp = new THREE.Vector3();
  const _ctrTmp = new THREE.Vector3();

  function getShadowDecal(idx) {
    while (contactShadowPool.length <= idx) {
      const mat = new THREE.MeshBasicMaterial({
        map: contactShadowTex,
        transparent: true,
        depthWrite: false,
        opacity: 0.72,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2
      });
      const m = new THREE.Mesh(contactShadowGeo, mat);
      m.renderOrder = 2;
      group.add(m);
      contactShadowPool.push(m);
    }
    return contactShadowPool[idx];
  }

  function updateContactShadows() {
    const items = getItems();
    let used = 0;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it.object.visible || it.classification === 'scene') continue;

      let cx = it.object.position.x;
      let cz = it.object.position.z;
      let bottomY = it.object.position.y;
      let radius = 0.45 * Math.max(0.2, it.object.scale.x);

      if (it.type !== 'VSPLAT') {
        it.object.updateMatrixWorld(true);
        _boxTmp.setFromObject(it.object);
        if (!_boxTmp.isEmpty()) {
          _boxTmp.getCenter(_ctrTmp);
          _boxTmp.getSize(_szTmp);
          cx = _ctrTmp.x;
          cz = _ctrTmp.z;
          bottomY = _boxTmp.min.y;
          radius = THREE.MathUtils.clamp(Math.max(_szTmp.x, _szTmp.z) * 0.75, 0.25, 2.2);
        }
      }

      const floorY = getFloorYAt ? getFloorYAt(cx, cz) : 0;
      const heightAbove = Math.max(0, bottomY - floorY);
      if (heightAbove > 3.0) continue;

      const decal = getShadowDecal(used++);
      const spread = radius * (1.0 + heightAbove * 0.45);
      // Slight sun offset matching dirLight (+x, +z)
      decal.position.set(cx - heightAbove * 0.14, floorY + 0.012, cz - heightAbove * 0.12);
      decal.scale.set(spread * 2.0, 1, spread * 2.0);
      decal.material.opacity = THREE.MathUtils.clamp(0.75 * Math.exp(-heightAbove * 0.85), 0.08, 0.75);
      decal.visible = true;
    }

    for (let k = used; k < contactShadowPool.length; k++) {
      contactShadowPool[k].visible = false;
    }
  }

  // ------------------------------------------------------------------
  // 5. Realistic Reflections & Materials + Shadow Casting on Meshes
  // ------------------------------------------------------------------
  function applyMaterialsAndShadows(on) {
    const items = getItems();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.type === 'VSPLAT') continue;
      it.object.traverse((node) => {
        if (!node.isMesh) return;
        if (on) {
          node.castShadow = it.classification !== 'scene';
          node.receiveShadow = true;
        } else {
          node.castShadow = false;
          node.receiveShadow = false;
        }

        const mats = Array.isArray(node.material) ? node.material : [node.material];
        for (const m of mats) {
          if (!m || !m.isMaterial) continue;
          if (on) {
            if (!m.userData._origRealism) {
              m.userData._origRealism = {
                envMapIntensity: m.envMapIntensity ?? 1.0,
                roughness: m.roughness,
                metalness: m.metalness
              };
            }
            if ('envMapIntensity' in m) {
              m.envMapIntensity = Math.max(1.25, m.userData._origRealism.envMapIntensity * 1.45);
            }
            if (typeof m.roughness === 'number' && !m.roughnessMap) {
              m.roughness = THREE.MathUtils.clamp(m.userData._origRealism.roughness * 0.86, 0.12, 0.92);
            }
            m.needsUpdate = true;
          } else if (m.userData._origRealism) {
            if ('envMapIntensity' in m) m.envMapIntensity = m.userData._origRealism.envMapIntensity;
            if (typeof m.roughness === 'number') m.roughness = m.userData._origRealism.roughness;
            m.needsUpdate = true;
          }
        }
      });
    }
  }

  async function bakeReflectionFromSplats() {
    if (!enabled || !spark || typeof spark.renderEnvMap !== 'function') return;
    const now = performance.now();
    if (now - lastBakeTime < 800) return;

    const items = getItems();
    const hasSplats = items.some((x) => x.splats > 0 && x.object.visible);
    if (!hasSplats) return;

    lastBakeTime = now;
    envBakePending = false;
    try {
      const bounds = getSceneBounds ? getSceneBounds() : null;
      const worldCenter = bounds
        ? bounds.getCenter(new THREE.Vector3())
        : new THREE.Vector3(0, 1.2, 0);
      worldCenter.y = Math.max(worldCenter.y, 1.1);

      const newEnv = await spark.renderEnvMap({ scene, worldCenter });
      if (newEnv && enabled) {
        if (bakedEnvTex && bakedEnvTex !== newEnv) {
          try { bakedEnvTex.dispose(); } catch {}
        }
        bakedEnvTex = newEnv;
        scene.environment = bakedEnvTex;
      }
    } catch (err) {
      console.warn('[Visuals] renderEnvMap fallback:', err);
    }
  }

  // ------------------------------------------------------------------
  // 6. Toggle Realism ON / OFF
  // ------------------------------------------------------------------
  const fogInstance = new THREE.FogExp2(0x0c111d, 0.015);
  const focusTargetTmp = new THREE.Vector3();

  function configureShadows(on) {
    renderer.shadowMap.enabled = !!on;
    if (on) {
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      renderer.shadowMap.autoUpdate = false;
      dirLight.castShadow = true;
      dirLight.shadow.mapSize.set(renderer.xr.isPresenting ? 1024 : 2048, renderer.xr.isPresenting ? 1024 : 2048);
      dirLight.shadow.camera.near = 0.5;
      dirLight.shadow.camera.far = 28;
      dirLight.shadow.camera.left = -7;
      dirLight.shadow.camera.right = 7;
      dirLight.shadow.camera.top = 7;
      dirLight.shadow.camera.bottom = -7;
      dirLight.shadow.bias = -0.0005;
      dirLight.shadow.normalBias = 0.018;
      dirLight.shadow.radius = 3.0;
      renderer.shadowMap.needsUpdate = true;
    } else {
      dirLight.castShadow = false;
      renderer.shadowMap.autoUpdate = true;
    }
  }

  function applyLightingProfile() {
    const exp = getExposure ? getExposure() : 0.8;
    if (enabled) {
      hemiLight.intensity = 0.36 * exp;
      dirLight.intensity = 1.05 * exp;
      rimLight.intensity = 0.88 * exp; // crisp glowing light edges
      rimLight.color.setHex(0xbfe3ff);
      scene.environmentIntensity = 0.72 * exp;
    } else {
      hemiLight.intensity = 0.32 * exp;
      dirLight.intensity = 0.78 * exp;
      rimLight.intensity = 0.26 * exp;
      rimLight.color.setHex(0x93c5fd);
      scene.environmentIntensity = 0.30 * exp;
    }
  }

  function setEnabled(v) {
    enabled = !!v;
    group.visible = enabled;

    ensureSplatEdits();
    if (splatLightEdit) splatLightEdit.visible = enabled;
    if (splatShadowTintEdit) splatShadowTintEdit.visible = enabled;

    scene.fog = enabled ? fogInstance : null;
    configureShadows(enabled);
    applyMaterialsAndShadows(enabled);
    applyLightingProfile();

    if (spark) {
      if (enabled) {
        spark.blurAmount = 0.34; // soft cinematic light bleed
        spark.apertureAngle = 0.0072; // subtle optical depth blur
        spark.focalDistance = 3.2;
      } else {
        spark.blurAmount = 0.28;
        spark.apertureAngle = 0.0;
        spark.focalDistance = 0.0;
      }
    }

    if (enabled) {
      envBakePending = true;
      bakeReflectionFromSplats();
    }
    onStateChanged?.(enabled);
  }

  function onSceneChanged() {
    if (!enabled) return;
    applyMaterialsAndShadows(true);
    envBakePending = true;
    renderer.shadowMap.needsUpdate = true;
  }

  function update(dt, elapsedSec) {
    if (!enabled) return;

    rayUniforms.uTime.value = elapsedSec;
    const exp = getExposure ? getExposure() : 0.8;
    rayUniforms.uIntensity.value = 0.11 * THREE.MathUtils.clamp(exp, 0.4, 1.3);

    // Subtle god ray drift + dust mote float
    const posAttr = moteGeo.attributes.position;
    for (let i = 0; i < MOTE_COUNT; i++) {
      const seed = moteSeed[i];
      let y = posAttr.getY(i) + dt * 0.07;
      if (y > 4.4) y = 0.25;
      posAttr.setY(i, y);
      posAttr.setX(i, posAttr.getX(i) + Math.sin(elapsedSec * 0.4 + seed) * dt * 0.04);
    }
    posAttr.needsUpdate = true;

    // Follow scene / selected target for god rays & directional shadow frustum
    const sel = getSelected?.();
    if (sel) focusTargetTmp.copy(sel.object.position);
    else if (getControlsTarget) focusTargetTmp.copy(getControlsTarget());
    else focusTargetTmp.set(0, 1.0, 0);

    godRaysGroup.position.set(focusTargetTmp.x * 0.5, 0, focusTargetTmp.z * 0.5);
    motePoints.position.set(focusTargetTmp.x * 0.5, 0, focusTargetTmp.z * 0.5);
    if (splatLightSdf) splatLightSdf.position.set(focusTargetTmp.x + 1.5, 4.2, focusTargetTmp.z + 1.5);
    if (splatShadowTintSdf) splatShadowTintSdf.position.set(focusTargetTmp.x, 1.4, focusTargetTmp.z);

    // Depth blur autofocus (tracks viewer distance to subject)
    if (spark) {
      const camPos = camera.getWorldPosition(new THREE.Vector3());
      const dist = sel
        ? camPos.distanceTo(focusTargetTmp)
        : (getControlsTarget ? camPos.distanceTo(getControlsTarget()) : 3.2);
      const targetFocal = THREE.MathUtils.clamp(dist, 0.7, 16.0);
      spark.focalDistance = THREE.MathUtils.lerp(spark.focalDistance || targetFocal, targetFocal, 1 - Math.exp(-6 * dt));
    }

    // Contact shadows under every character & rigid object (works on splat floors!)
    updateContactShadows();

    // Throttle WebGL shadow map re-renders (every 2nd frame) for smooth FPS
    if (renderer.shadowMap.enabled) {
      shadowFrameSkip = (shadowFrameSkip + 1) & 1;
      if (shadowFrameSkip === 0) renderer.shadowMap.needsUpdate = true;
    }

    if (envBakePending) {
      bakeReflectionFromSplats();
    }
  }

  function render() {
    const inXR = renderer.xr.isPresenting;
    if (!enabled || inXR) {
      renderer.render(scene, camera);
      return;
    }
    ensureComposer();
    composer.render();
  }

  function onResize() {
    if (composer && !renderer.xr.isPresenting) {
      ensureComposer();
    }
  }

  return {
    isEnabled: () => enabled,
    setEnabled,
    toggle: () => setEnabled(!enabled),
    applyLightingProfile,
    onSceneChanged,
    onResize,
    update,
    render
  };
}