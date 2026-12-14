/**
 * loader.js — Dynamic Scene Loader (Splats / GLB + Three.js Paths, Water, Physics)
 *
 * Folder layout supported (local or GitHub repo):
 *   dynamics/rollercoaster/scene1.js   (+ assets inside dynamics/rollercoaster/)
 *   dynamics/flying/scene2.js          (+ assets inside dynamics/flying/)
 *
 * Each scene module can export:
 *   export async function loadScene(api) {
 *     // return { update(dt, elapsed) {}, dispose() {} }
 *   }
 */
export function createDynamicLoader(ctx) {
  const {
    THREE,
    scene,
    contentRoot,
    camera,
    xrRig,
    SparkRenderer,
    SplatMesh,
    getGLTFLoader,
    applySplatEdits,
    clearScene,
    frameObject,
    onToast,
    onStatus
  } = ctx;

  // Add new dynamic scene prototypes here anytime; they automatically appear in Desktop + VR toolbars.
  const DYNAMIC_SCENES = [
    {
      id: 'rollercoaster',
      label: 'Rollercoaster (Scene 1)',
      folder: 'dynamics/rollercoaster',
      entry: 'dynamics/rollercoaster/scene1.js',
      baseUrl: './dynamics/rollercoaster/',
      source: 'prototype'
    },
    {
      id: 'flying',
      label: 'Flying (Scene 2)',
      folder: 'dynamics/flying',
      entry: 'dynamics/flying/scene2.js',
      baseUrl: './dynamics/flying/',
      source: 'prototype'
    }
  ];

  let active = null; // { id, label, root, instance, elapsed, disposables }
  let loadingId = null;

  function getScenes() {
    return DYNAMIC_SCENES.slice();
  }

  function getActiveId() {
    return active ? active.id : null;
  }

  function getActiveScene() {
    return active;
  }

  function registerScene(def) {
    if (!def || !def.id || !def.entry) return;
    const idx = DYNAMIC_SCENES.findIndex((s) => s.id === def.id);
    if (idx >= 0) DYNAMIC_SCENES[idx] = { ...DYNAMIC_SCENES[idx], ...def };
    else DYNAMIC_SCENES.push(def);
  }

  function parseGitHubRepo(raw) {
    const s = String(raw || '').trim().replace(/\.git$/i, '');
    let m = s.match(/github\.com\/([^/\s]+)\/([^/\s#?]+)(?:\/tree\/([^/\s?#]+))?/i);
    if (m) return { owner: m[1], repo: m[2], branch: m[3] || 'main' };
    m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
    if (m) return { owner: m[1], repo: m[2], branch: 'main' };
    return null;
  }

  async function discoverFromGitHub(repoInput) {
    const parsed = parseGitHubRepo(repoInput);
    if (!parsed) throw new Error('Enter owner/repo or GitHub URL.');

    const { owner, repo, branch } = parsed;
    const apiBase = `https://api.github.com/repos/${owner}/${repo}/contents`;
    const headers = { Accept: 'application/vnd.github+json' };

    const dynRes = await fetch(`${apiBase}/dynamics?ref=${encodeURIComponent(branch)}`, { headers });
    if (!dynRes.ok) {
      throw new Error(`dynamics/ folder not found in ${owner}/${repo} (${branch}).`);
    }
    const folders = await dynRes.json();
    if (!Array.isArray(folders)) return [];

    const discovered = [];
    for (const dir of folders) {
      if (dir.type !== 'dir') continue;
      const subRes = await fetch(`${apiBase}/dynamics/${encodeURIComponent(dir.name)}?ref=${encodeURIComponent(branch)}`, { headers });
      if (!subRes.ok) continue;
      const files = await subRes.json();
      if (!Array.isArray(files)) continue;

      const scriptFile = files.find((f) => f.type === 'file' && /^scene.*\.js$/i.test(f.name))
        || files.find((f) => f.type === 'file' && f.name.toLowerCase() === 'index.js');

      const baseUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/dynamics/${encodeURIComponent(dir.name)}/`;
      const entry = scriptFile
        ? (scriptFile.download_url || `${baseUrl}${scriptFile.name}`)
        : `${baseUrl}scene.js`;

      const def = {
        id: dir.name,
        label: `${dir.name.charAt(0).toUpperCase() + dir.name.slice(1)}${scriptFile ? ` (${scriptFile.name})` : ''}`,
        folder: `dynamics/${dir.name}`,
        entry,
        baseUrl,
        source: 'github',
        hasScript: !!scriptFile
      };
      registerScene(def);
      discovered.push(def);
    }
    return discovered;
  }

  function disposeTree(root) {
    if (!root) return;
    root.traverse((obj) => {
      if (obj !== root && typeof obj.dispose === 'function') {
        try { obj.dispose(); } catch {}
      }
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (!m) continue;
          for (const v of Object.values(m)) {
            if (v && v.isTexture) v.dispose();
          }
          m.dispose();
        }
      }
    });
  }

  function unloadActive() {
    if (!active) return;
    const prev = active;
    active = null;
    try { prev.instance?.dispose?.(); } catch (e) { console.warn('[loader] dispose:', e); }
    for (const fn of prev.disposables) {
      try { fn(); } catch {}
    }
    if (prev.root?.parent) prev.root.parent.remove(prev.root);
    disposeTree(prev.root);
    onStatus?.('Dynamic scene unloaded');
  }

  function buildSceneApi(def, root, disposables) {
    const resolveAsset = (relOrUrl) => {
      if (!relOrUrl) return '';
      if (/^(https?:|blob:|data:|\/|\.\.?\/)/i.test(relOrUrl)) return relOrUrl;
      return `${def.baseUrl || `./${def.folder}/`}${relOrUrl.replace(/^\.\//, '')}`;
    };

    const loadSplat = async (relOrUrl, opts = {}) => {
      const url = resolveAsset(relOrUrl);
      const splat = new SplatMesh({ url, lod: opts.lod !== false });
      await splat.initialized;
      if (opts.flipX !== false) splat.rotation.x = Math.PI;
      root.add(splat);
      if (opts.edits !== false && applySplatEdits) {
        try {
          const edits = await applySplatEdits(splat, url.split('/').pop());
          if (edits?.waters?.length) edits.enableTouch(camera, document.getElementById('canvas'));
        } catch {}
      }
      return splat;
    };

    const loadGLB = async (relOrUrl) => {
      const url = resolveAsset(relOrUrl);
      const loader = getGLTFLoader();
      const gltf = await loader.loadAsync(url);
      root.add(gltf.scene);
      return gltf;
    };

    // Spline camera/rig path helper for rollercoaster / flying scenes
    const createCameraPath = (points, opts = {}) => {
      const curve = new THREE.CatmullRomCurve3(
        points.map((p) => (p instanceof THREE.Vector3 ? p : new THREE.Vector3(p[0], p[1], p[2]))),
        opts.closed !== false
      );
      const speed = opts.speed ?? 0.05;
      const heightOffset = opts.heightOffset ?? 0;
      const lookAhead = opts.lookAhead ?? 0.015;
      let u = 0;
      const pos = new THREE.Vector3();
      const ahead = new THREE.Vector3();
      const lookTarget = new THREE.Matrix4();
      const q = new THREE.Quaternion();
      const up = new THREE.Vector3(0, 1, 0);

      return {
        curve,
        reset: () => { u = 0; },
        step: (dt) => {
          u = (u + dt * speed) % 1;
          curve.getPointAt(u, pos);
          curve.getPointAt((u + lookAhead) % 1, ahead);
          pos.y += heightOffset;
          ahead.y += heightOffset;

          if (xrRig && window.navigator?.xr) {
            xrRig.position.copy(pos);
            if (opts.orientRig) {
              lookTarget.lookAt(pos, ahead, up);
              q.setFromRotationMatrix(lookTarget);
              xrRig.quaternion.copy(q);
            }
          }
          if (opts.driveDesktopCamera !== false) {
            camera.position.copy(pos);
            camera.lookAt(ahead);
          }
        }
      };
    };

    return {
      THREE,
      scene,
      contentRoot,
      root,
      camera,
      xrRig,
      SparkRenderer,
      SplatMesh,
      get gltfLoader() { return getGLTFLoader(); },
      applySplatEdits,
      resolveAsset,
      loadSplat,
      loadGLB,
      createCameraPath,
      onDispose: (fn) => { if (typeof fn === 'function') disposables.push(fn); },
      frame: () => frameObject?.(root)
    };
  }

  async function importSceneModule(def) {
    const entryUrl = /^https?:\/\//i.test(def.entry)
      ? def.entry
      : `./${def.entry.replace(/^\.\//, '')}`;

    // Fetch first so empty prototype files or 404s report cleanly instead of throwing opaque module errors
    const res = await fetch(entryUrl, { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`Prototype "${def.entry}" is not created yet (HTTP ${res.status}).`);
    }
    const code = (await res.text()).trim();
    if (!code) {
      throw new Error(`Prototype "${def.entry}" is currently empty — export loadScene(api) to activate.`);
    }

    if (/^https?:\/\//i.test(entryUrl)) {
      const blob = new Blob([code], { type: 'text/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      try {
        return await import(blobUrl);
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
    }
    return await import(/* @vite-ignore */ entryUrl);
  }

  async function loadSceneById(id) {
    const def = DYNAMIC_SCENES.find((s) => s.id === id);
    if (!def) {
      onToast?.(`Dynamic scene "${id}" not found.`, true);
      return false;
    }
    if (loadingId === id) return false;
    loadingId = id;
    onStatus?.(`Loading dynamic scene ${def.label}...`);

    try {
      const mod = await importSceneModule(def);
      const entryFn = mod.loadScene || mod.default;
      if (typeof entryFn !== 'function') {
        throw new Error(`"${def.entry}" must export async function loadScene(api).`);
      }

      unloadActive();
      clearScene?.();

      const root = new THREE.Group();
      root.name = `DYN_${def.id}`;
      contentRoot.add(root);

      const disposables = [];
      const api = buildSceneApi(def, root, disposables);
      const instance = await entryFn(api);

      active = {
        id: def.id,
        label: def.label,
        root,
        instance: instance || {},
        elapsed: 0,
        disposables
      };
      onStatus?.(`Dynamic: ${def.label}`);
      onToast?.(`Loaded dynamic scene: ${def.label}`);
      return true;
    } catch (err) {
      console.warn('[loader.js]', err);
      onStatus?.(`Prototype: ${def.folder}`);
      onToast?.(err.message, false);
      return false;
    } finally {
      loadingId = null;
    }
  }

  function update(dt) {
    if (!active || !active.instance) return;
    active.elapsed += dt;
    if (typeof active.instance.update === 'function') {
      try {
        active.instance.update(dt, active.elapsed);
      } catch (err) {
        console.error('[loader.js] update error:', err);
      }
    }
  }

  return {
    getScenes,
    getActiveId,
    getActiveScene,
    registerScene,
    discoverFromGitHub,
    loadSceneById,
    unloadActive,
    update
  };
}