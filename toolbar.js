import * as THREE from 'three';

/**
 * Floating WebXR Toolbar + Spatial Interactions (VR/AR)
 * - Edit Mode: OFF = locked (no move/resize/rotate); ON = 1-Trigger Move, 2-Trigger Resize+Rotate
 * - Pointed 3D Anchor Point visible in Edit Mode at the exact pointed location
 * - IK Mode (next to Edit): Grab character hands, elbows, head, hips via ik.js
 * - Anti-Shake Stabilizer: Adaptive EMA filtering + deadzones to prevent hand/rotation jitter
 * - Trigger + Joystick: Freeze (0x), Slow-Mo, Speed Up, Reverse (-2x .. +2x)
 * - Audio (MP3) binding & playback controls right from VR
 */
export function createVRToolbar(ctx) {
  const {
    scene,
    renderer,
    xrRig,
    ikManager,
    getContentRoot,
    getItems,
    getSelected,
    selectItem,
    cycleSelectedCharacter,
    cycleSelectedClip,
    triggerAddAnimForSelected,
    triggerAddAudioForSelected,
    toggleSelectedAudio,
    getSelectedAudioInfo,
    getEditMode,
    setEditMode,
    getTimeScope,
    setTimeScope,
    getActiveTimeScale,
    setTimeScale,
    isCollisionsEnabled,
    setCollisionsEnabled,
    clampAndMoveItem,
    snapItemToCenter,
    getItemWorldBox,
    getSceneBounds,
    syncInspectorInputs,
    exitVR
  } = ctx;

  // ------------------------------------------------------------------
  // 1. Controllers, Hand Tracking & Stabilized Poses
  // ------------------------------------------------------------------
  const controllers = [renderer.xr.getController(0), renderer.xr.getController(1)];
  const selectState = [false, false];
  const prevToggleBtn = [false, false];
  const rayLines = [];

  const rayGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, 0, -4.5)
  ]);

  controllers.forEach((ctrl, idx) => {
    const mat = new THREE.LineBasicMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.7 });
    const line = new THREE.Line(rayGeo, mat);
    ctrl.add(line);
    xrRig.add(ctrl);
    rayLines.push(line);

    ctrl.addEventListener('selectstart', () => {
      selectState[idx] = true;
      onSelectPress(idx);
    });
    ctrl.addEventListener('selectend', () => {
      selectState[idx] = false;
    });
  });

  // Ground Selection Ring under active character
  const ringGeo = new THREE.RingGeometry(0.36, 0.42, 40);
  ringGeo.rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.85,
    depthTest: true
  });
  const selectionRing = new THREE.Mesh(ringGeo, ringMat);
  selectionRing.visible = false;
  scene.add(selectionRing);

  // Edit-Mode 3D Pointed Anchor Marker (appears directly where you point!)
  const anchorGroup = new THREE.Group();
  anchorGroup.visible = false;
  const anchorCore = new THREE.Mesh(
    new THREE.SphereGeometry(0.032, 16, 16),
    new THREE.MeshBasicMaterial({ color: 0xf59e0b, depthTest: false, transparent: true, opacity: 0.95 })
  );
  const anchorHalo = new THREE.Mesh(
    new THREE.RingGeometry(0.055, 0.075, 32),
    new THREE.MeshBasicMaterial({ color: 0xfef08a, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.9 })
  );
  anchorHalo.rotation.x = -Math.PI / 2;
  const anchorStem = new THREE.Mesh(
    new THREE.CylinderGeometry(0.004, 0.004, 0.14, 8),
    new THREE.MeshBasicMaterial({ color: 0xf59e0b, depthTest: false, transparent: true, opacity: 0.85 })
  );
  anchorStem.position.y = 0.07;
  anchorCore.renderOrder = 999;
  anchorHalo.renderOrder = 999;
  anchorStem.renderOrder = 999;
  anchorGroup.add(anchorCore, anchorHalo, anchorStem);
  scene.add(anchorGroup);

  // ------------------------------------------------------------------
  // 2. Floating 3D CanvasTexture Panel
  // ------------------------------------------------------------------
  const CW = 1024;
  const CH = 512;
  const panelCanvas = document.createElement('canvas');
  panelCanvas.width = CW;
  panelCanvas.height = CH;
  const g = panelCanvas.getContext('2d');

  const panelTex = new THREE.CanvasTexture(panelCanvas);
  panelTex.colorSpace = THREE.SRGBColorSpace;
  panelTex.minFilter = THREE.LinearFilter;

  const PANEL_W = 0.66;
  const PANEL_H = PANEL_W * (CH / CW);
  const panelMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(PANEL_W, PANEL_H),
    new THREE.MeshBasicMaterial({ map: panelTex, transparent: true, opacity: 0.96, side: THREE.DoubleSide })
  );
  panelMesh.visible = false;
  xrRig.add(panelMesh);

  let toolbarVisible = true;
  let pinnedInWorld = false;
  let dirty = true;
  let hoveredBtnId = null;

  const buttons = [
    // Row 1: Character + Edit Mode + IK Mode + LookAt
    { id: 'prevChar',  x: 24,  y: 60,  w: 84,  h: 54, label: '< Char',   color: '#1e293b' },
    { id: 'nextChar',  x: 114, y: 60,  w: 84,  h: 54, label: 'Char >',   color: '#1e293b' },
    { id: 'edit',      x: 516, y: 60,  w: 164, h: 54, label: 'Edit: OFF',color: '#451a03' },
    { id: 'ik',        x: 688, y: 60,  w: 148, h: 54, label: 'IK: OFF',  color: '#1e1b4b' },
    { id: 'lookat',    x: 844, y: 60,  w: 156, h: 54, label: 'LookAt',   color: '#064e3b' },

    // Row 2: Scope, Collisions, Center, MP3 Audio, Pin
    { id: 'scope',     x: 24,  y: 128, w: 204, h: 52, label: 'Scope',    color: '#312e81' },
    { id: 'collide',   x: 236, y: 128, w: 186, h: 52, label: 'Collide',  color: '#0f172a' },
    { id: 'center',    x: 430, y: 128, w: 146, h: 52, label: 'Center',   color: '#1e293b' },
    { id: 'addAudio',  x: 584, y: 128, w: 138, h: 52, label: '+ MP3',    color: '#1e3a8a' },
    { id: 'playAudio', x: 730, y: 128, w: 126, h: 52, label: 'Voice',    color: '#0f172a' },
    { id: 'pin',       x: 864, y: 128, w: 136, h: 52, label: 'Pin HUD',  color: '#1e293b' },

    // Row 3: Time Controls
    { id: 't_rev1',    x: 24,  y: 228, w: 120, h: 62, label: '<< -1x',   color: '#3b0764' },
    { id: 't_revh',    x: 152, y: 228, w: 120, h: 62, label: '< -0.5x',  color: '#3b0764' },
    { id: 't_freeze',  x: 280, y: 228, w: 170, h: 62, label: '|| FREEZE',color: '#7f1d1d' },
    { id: 't_slowq',   x: 458, y: 228, w: 120, h: 62, label: '0.25x',    color: '#1e3a8a' },
    { id: 't_slowh',   x: 586, y: 228, w: 120, h: 62, label: '0.5x',     color: '#1e3a8a' },
    { id: 't_play',    x: 714, y: 228, w: 140, h: 62, label: '> 1.0x',   color: '#14532d' },
    { id: 't_fast',    x: 862, y: 228, w: 138, h: 62, label: '>> 2.0x',  color: '#1e3a8a' },

    // Row 4: Animation Selection & Loading
    { id: 'prevClip',  x: 24,  y: 324, w: 96,  h: 56, label: '< Anim',   color: '#1e293b' },
    { id: 'nextClip',  x: 128, y: 324, w: 96,  h: 56, label: 'Anim >',   color: '#1e293b' },
    { id: 'addAnim',   x: 740, y: 324, w: 260, h: 56, label: '+ Add Anim', color: '#2563eb' },

    // Row 5: Hide / Exit
    { id: 'hide',      x: 24,  y: 426, w: 476, h: 62, label: 'Hide HUD (Y / B)', color: '#1e293b' },
    { id: 'exit',      x: 524, y: 426, w: 476, h: 62, label: 'Exit VR',          color: '#7f1d1d' }
  ];

  function roundRect(x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }

  function redrawPanel() {
    dirty = false;
    const sel = getSelected();
    const items = getItems();
    const scope = getTimeScope();
    const speed = getActiveTimeScale();
    const editOn = getEditMode();
    const ikOn = ikManager?.isIKMode() || false;
    const lookOn = ikManager?.isLookAtEnabled() ?? true;
    const audioInfo = getSelectedAudioInfo ? getSelectedAudioInfo() : null;

    g.clearRect(0, 0, CW, CH);
    roundRect(0, 0, CW, CH, 26);
    g.fillStyle = 'rgba(10, 14, 22, 0.94)';
    g.fill();
    g.lineWidth = 3;
    g.strokeStyle = editOn ? 'rgba(245, 158, 11, 0.65)' : (ikOn ? 'rgba(56, 189, 248, 0.65)' : 'rgba(96, 165, 250, 0.45)');
    g.stroke();

    // Header
    g.fillStyle = '#93c5fd';
    g.font = '700 21px system-ui, sans-serif';
    g.fillText('VR SCENE, EDIT & IK TOOLBAR', 26, 40);

    g.fillStyle = '#94a3b8';
    g.font = '600 18px system-ui, sans-serif';
    g.textAlign = 'right';
    g.fillText(`Scale: ${sel ? sel.object.scale.x.toFixed(2) + 'x' : '--'}  |  Items: ${items.length}`, CW - 26, 40);
    g.textAlign = 'left';

    // Selected Readout (between nextChar and edit)
    roundRect(206, 60, 300, 54, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    g.fillStyle = sel ? '#f8fafc' : '#64748b';
    g.font = '600 19px system-ui, sans-serif';
    const selLabel = sel ? `[${sel.type}] ${sel.name}` : 'No Selection';
    g.fillText(selLabel.slice(0, 22), 218, 94);

    // Time Label
    g.fillStyle = '#cbd5e1';
    g.font = '700 19px system-ui, sans-serif';
    const speedTxt = speed === 0 ? 'FROZEN (0.00x)' : `${speed.toFixed(2)}x`;
    g.fillText(`ANIM SPEED (${scope === 'all' ? 'WHOLE SCENE' : 'SELECTED'}):  ${speedTxt}`, 26, 212);

    // Clip Readout
    roundRect(234, 324, 496, 56, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    const clipName = sel?.clips?.length
      ? `${sel.activeClipIdx + 1}/${sel.clips.length}: ${sel.clips[sel.activeClipIdx]?.name || ''}`
      : (sel?.type === 'SPLAT' ? 'Splat Environment (No Clips)' : 'No Animation Loaded');
    g.fillStyle = sel?.clips?.length ? '#e2e8f0' : '#64748b';
    g.font = '600 19px system-ui, sans-serif';
    g.fillText(clipName.slice(0, 38), 248, 358);

    // Hint bar
    g.fillStyle = '#94a3b8';
    g.font = '500 16px system-ui, sans-serif';
    const modeHint = editOn
      ? 'EDIT ON: Point Anchor + 1 Trigger = Move  |  2 Triggers = Resize & Rotate'
      : ikOn
        ? 'IK ON: Trigger/Grip on Hand, Elbow, Head or Hip to Pose & Push'
        : 'LOCKED: Turn Edit ON to move/resize/rotate, or IK ON to rig body parts';
    g.fillText(modeHint, 26, 408);

    for (const b of buttons) {
      let label = b.label;
      let fill = b.color;
      let active = false;
      let activeHex = '#2563eb';

      if (b.id === 'edit') {
        label = editOn ? 'Edit: ON' : 'Edit: OFF';
        active = editOn;
        activeHex = '#d97706';
      } else if (b.id === 'ik') {
        label = ikOn ? 'IK: ON' : 'IK: OFF';
        active = ikOn;
        activeHex = '#0284c7';
      } else if (b.id === 'lookat') {
        label = lookOn ? 'LookAt: ON' : 'LookAt: OFF';
        active = lookOn;
        activeHex = '#15803d';
      } else if (b.id === 'scope') {
        label = scope === 'all' ? 'Scope: ALL' : 'Scope: SELECTED';
        active = scope === 'all';
      } else if (b.id === 'pin') {
        label = pinnedInWorld ? 'Unpin HUD' : 'Pin HUD';
        active = pinnedInWorld;
      } else if (b.id === 'collide') {
        label = isCollisionsEnabled() ? 'Collide: ON' : 'Collide: OFF';
        active = isCollisionsEnabled();
      } else if (b.id === 'playAudio') {
        if (!audioInfo) label = 'No MP3';
        else label = audioInfo.playing ? '🔊 Pause' : '▶ Play MP3';
        active = !!(audioInfo && audioInfo.playing);
        activeHex = '#15803d';
      } else if (b.id === 't_freeze') {
        active = speed === 0;
      } else if (b.id === 't_play') {
        active = Math.abs(speed - 1.0) < 0.05;
      } else if (b.id === 't_rev1') {
        active = Math.abs(speed + 1.0) < 0.05;
      }

      if (active) fill = activeHex;
      if (hoveredBtnId === b.id) fill = '#3b82f6';

      roundRect(b.x, b.y, b.w, b.h, 12);
      g.fillStyle = fill;
      g.fill();
      g.lineWidth = hoveredBtnId === b.id ? 3 : 1.5;
      g.strokeStyle = hoveredBtnId === b.id ? '#ffffff' : 'rgba(255,255,255,0.22)';
      g.stroke();

      g.fillStyle = '#ffffff';
      g.font = '700 19px system-ui, sans-serif';
      g.textAlign = 'center';
      g.fillText(label, b.x + b.w / 2, b.y + b.h / 2 + 7);
      g.textAlign = 'left';
    }

    panelTex.needsUpdate = true;
  }

  function handleButtonClick(id) {
    switch (id) {
      case 'prevChar': cycleSelectedCharacter(-1); break;
      case 'nextChar': cycleSelectedCharacter(1); break;
      case 'edit': {
        const next = !getEditMode();
        setEditMode(next);
        if (next && ikManager?.isIKMode()) ikManager.setIKMode(false);
        break;
      }
      case 'ik': {
        if (ikManager) {
          const next = !ikManager.isIKMode();
          ikManager.setIKMode(next);
          if (next && getEditMode()) setEditMode(false);
        }
        break;
      }
      case 'lookat':
        if (ikManager) ikManager.setLookAtEnabled(!ikManager.isLookAtEnabled());
        break;
      case 'scope': setTimeScope(getTimeScope() === 'all' ? 'selected' : 'all'); break;
      case 'pin':
        pinnedInWorld = !pinnedInWorld;
        if (pinnedInWorld) {
          panelMesh.updateMatrixWorld(true);
          const wp = panelMesh.getWorldPosition(new THREE.Vector3());
          const wq = panelMesh.getWorldQuaternion(new THREE.Quaternion());
          scene.add(panelMesh);
          panelMesh.position.copy(wp);
          panelMesh.quaternion.copy(wq);
        } else {
          xrRig.add(panelMesh);
        }
        break;
      case 't_rev1': setTimeScale(-1.0); break;
      case 't_revh': setTimeScale(-0.5); break;
      case 't_freeze': setTimeScale(getActiveTimeScale() === 0 ? 1.0 : 0.0); break;
      case 't_slowq': setTimeScale(0.25); break;
      case 't_slowh': setTimeScale(0.5); break;
      case 't_play': setTimeScale(1.0); break;
      case 't_fast': setTimeScale(2.0); break;
      case 'prevClip': cycleSelectedClip(-1); break;
      case 'nextClip': cycleSelectedClip(1); break;
      case 'addAnim': triggerAddAnimForSelected(); break;
      case 'addAudio': triggerAddAudioForSelected?.(); break;
      case 'playAudio': toggleSelectedAudio?.(); break;
      case 'collide': setCollisionsEnabled(!isCollisionsEnabled()); break;
      case 'center':
        if (getSelected()) {
          snapItemToCenter(getSelected());
          syncInspectorInputs();
        }
        break;
      case 'hide':
        toolbarVisible = false;
        panelMesh.visible = false;
        break;
      case 'exit': exitVR(); break;
    }
    dirty = true;
  }

  // ------------------------------------------------------------------
  // 3. Stabilized Controller Rays + Pointed Anchor Raycasting
  // ------------------------------------------------------------------
  const raycaster = new THREE.Raycaster();
  const tmpMat4 = new THREE.Matrix4();
  const rawOrigin = new THREE.Vector3();
  const rawDir = new THREE.Vector3();
  const smoothOrigins = [new THREE.Vector3(), new THREE.Vector3()];
  const smoothDirs = [new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 0, -1)];
  const rayInit = [false, false];

  const tmpBox = new THREE.Box3();
  const tmpHit = new THREE.Vector3();
  const floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

  function updateSmoothedRay(ctrlIdx, dt) {
    const c = controllers[ctrlIdx];
    c.updateMatrixWorld(true);
    tmpMat4.identity().extractRotation(c.matrixWorld);
    rawOrigin.setFromMatrixPosition(c.matrixWorld);
    rawDir.set(0, 0, -1).applyMatrix4(tmpMat4).normalize();

    if (!rayInit[ctrlIdx]) {
      smoothOrigins[ctrlIdx].copy(rawOrigin);
      smoothDirs[ctrlIdx].copy(rawDir);
      rayInit[ctrlIdx] = true;
      return;
    }

    // Adaptive One-Euro-style low-pass filter to eliminate wrist shake
    const angDelta = smoothDirs[ctrlIdx].angleTo(rawDir);
    const posDelta = smoothOrigins[ctrlIdx].distanceTo(rawOrigin);
    if (angDelta < 0.0035 && posDelta < 0.002) {
      // Micro-tremor deadzone: heavily damp
      const aSlow = 1 - Math.exp(-3.5 * dt);
      smoothOrigins[ctrlIdx].lerp(rawOrigin, aSlow);
      smoothDirs[ctrlIdx].lerp(rawDir, aSlow).normalize();
    } else {
      // Deliberate movement: smooth & responsive without dizziness
      const cutoff = angDelta > 0.06 ? 24 : 13;
      const a = 1 - Math.exp(-cutoff * dt);
      smoothOrigins[ctrlIdx].lerp(rawOrigin, a);
      smoothDirs[ctrlIdx].lerp(rawDir, a).normalize();
    }
  }

  function getSmoothedWorldRay(ctrlIdx, outRay) {
    outRay.set(smoothOrigins[ctrlIdx], smoothDirs[ctrlIdx]);
    return outRay;
  }

  function getRawWorldRay(ctrlIdx, outRay) {
    const c = controllers[ctrlIdx];
    c.updateMatrixWorld(true);
    tmpMat4.identity().extractRotation(c.matrixWorld);
    rawOrigin.setFromMatrixPosition(c.matrixWorld);
    rawDir.set(0, 0, -1).applyMatrix4(tmpMat4).normalize();
    outRay.set(rawOrigin, rawDir);
    return outRay;
  }

  function testPanelHit(ctrlIdx) {
    if (!toolbarVisible || !panelMesh.visible) return null;
    getRawWorldRay(ctrlIdx, raycaster.ray);
    const hits = raycaster.intersectObject(panelMesh, false);
    if (!hits.length) return null;
    const uv = hits[0].uv;
    if (!uv) return null;
    const cx = uv.x * CW;
    const cy = (1 - uv.y) * CH;
    for (const b of buttons) {
      if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) {
        return { btn: b, dist: hits[0].distance };
      }
    }
    return { btn: null, dist: hits[0].distance };
  }

  // Finds exact 3D Anchor Point on meshes, splat boxes, or floor where ray points
  function findPointedAnchor(ctrlIdx) {
    getSmoothedWorldRay(ctrlIdx, raycaster.ray);
    let bestHit = null; // { item, dist, point }

    // 1) Check visible items bounding boxes & mesh surfaces
    for (const item of getItems()) {
      if (!item.object.visible) continue;

      // Exact mesh hit for GLB/PLY
      if (item.type === 'GLB' || item.type === 'PLY') {
        const hits = raycaster.intersectObject(item.object, true);
        if (hits.length > 0) {
          const h = hits[0];
          if (!bestHit || h.distance < bestHit.dist) {
            bestHit = { item, dist: h.distance, point: h.point.clone() };
          }
          continue;
        }
      }

      // Bounding box hit for VSPLAT / SPLAT
      getItemWorldBox(item, tmpBox);
      if (item.isCharacter) tmpBox.expandByScalar(0.10);
      const boxHit = raycaster.ray.intersectBox(tmpBox, tmpHit);
      if (boxHit) {
        const d = raycaster.ray.origin.distanceTo(boxHit);
        // Prefer characters slightly over giant surrounding room splats if aiming directly at them
        const isCharBonus = item.isCharacter ? 0.85 : 1.0;
        if (!bestHit || (d * isCharBonus) < bestHit.dist) {
          bestHit = { item, dist: d, point: boxHit.clone() };
        }
      }
    }

    if (bestHit) return bestHit;

    // 2) Fallback: intersect ground floor plane right where you point
    const bounds = getSceneBounds();
    floorPlane.constant = -bounds.min.y;
    if (raycaster.ray.intersectPlane(floorPlane, tmpHit)) {
      const d = raycaster.ray.origin.distanceTo(tmpHit);
      if (d > 0.2 && d < 60) {
        return { item: getSelected(), dist: d, point: tmpHit.clone() };
      }
    }

    // 3) Sky/Air fallback at comfortable distance along ray
    const airPt = raycaster.ray.origin.clone().addScaledVector(raycaster.ray.direction, 3.0);
    return { item: getSelected(), dist: 3.0, point: airPt };
  }

  // ------------------------------------------------------------------
  // 4. Interaction State (Edit Mode vs IK Mode + Anti-Shake Filter)
  // ------------------------------------------------------------------
  let dragCtrlIdx = -1;
  let dragItem = null;
  let dragDist = 2.0;
  const dragOffset = new THREE.Vector3();
  const smoothDragPos = new THREE.Vector3();
  let dragPosInit = false;

  let twoHandActive = false;
  let twoHandStartDist = 0.2;
  let twoHandStartScale = 1.0;
  let twoHandStartAngle = 0;
  let twoHandStartRotY = 0;
  let smoothTargetScale = 1.0;
  let smoothTargetRotY = 0;

  let ikGrabCtrl = -1;
  let ikGrabHandle = null;
  let ikGrabDist = 1.5;
  let ikDirectHand = false;
  const smoothIkTarget = new THREE.Vector3();

  const handPos = [new THREE.Vector3(), new THREE.Vector3()];
  const smoothHandPos = [new THREE.Vector3(), new THREE.Vector3()];
  const handInit = [false, false];
  const handPinch = [false, false];
  const prevTrigger = [false, false];
  const prevGrip = [false, false];
  const p0 = new THREE.Vector3();
  const p1 = new THREE.Vector3();

  function onSelectPress(ctrlIdx) {
    if (!renderer.xr.isPresenting) return;
    const uiHit = testPanelHit(ctrlIdx);
    if (uiHit) {
      if (uiHit.btn) handleButtonClick(uiHit.btn.id);
      return;
    }

    // Selecting an object when pointing at it (unless IK mode is grabbing a limb)
    if (!ikManager?.isIKMode() && !selectState[1 - ctrlIdx]) {
      const hit = findPointedAnchor(ctrlIdx);
      if (hit?.item && hit.item !== getSelected() && hit.item.isCharacter) {
        selectItem(hit.item);
      }
    }
  }

  function updateHandPositionsAndPinch(xrFrame, dt) {
    const session = renderer.xr.getSession();
    const refSpace = renderer.xr.getReferenceSpace();
    handPinch[0] = false;
    handPinch[1] = false;

    for (let i = 0; i < 2; i++) {
      controllers[i].updateMatrixWorld(true);
      handPos[i].setFromMatrixPosition(controllers[i].matrixWorld);
    }

    if (session && xrFrame && refSpace) {
      let idx = 0;
      for (const src of session.inputSources) {
        const slot = src.handedness === 'left' ? 0 : src.handedness === 'right' ? 1 : idx;
        idx++;
        if (src.hand && slot < 2) {
          const thumb = src.hand.get('thumb-tip');
          const index = src.hand.get('index-finger-tip');
          if (thumb && index) {
            const tp = xrFrame.getJointPose(thumb, refSpace);
            const ip = xrFrame.getJointPose(index, refSpace);
            if (tp && ip) {
              p0.set(tp.transform.position.x, tp.transform.position.y, tp.transform.position.z);
              p1.set(ip.transform.position.x, ip.transform.position.y, ip.transform.position.z);
              handPos[slot].copy(p0).lerp(p1, 0.5).applyMatrix4(xrRig.matrixWorld);
              if (p0.distanceTo(p1) < 0.028) handPinch[slot] = true;
            }
          }
        }
      }
    }

    // Stabilize hand positions to eliminate micro-jitter during 2-trigger scale/rotate
    const alpha = 1 - Math.exp(-16 * dt);
    for (let i = 0; i < 2; i++) {
      if (!handInit[i]) {
        smoothHandPos[i].copy(handPos[i]);
        handInit[i] = true;
      } else {
        const d = smoothHandPos[i].distanceTo(handPos[i]);
        if (d > 0.002) {
          smoothHandPos[i].lerp(handPos[i], alpha);
        } else {
          smoothHandPos[i].lerp(handPos[i], alpha * 0.25);
        }
      }
    }
  }

  function positionToolbar() {
    if (!toolbarVisible) {
      panelMesh.visible = false;
      return;
    }
    panelMesh.visible = true;
    if (pinnedInWorld) return;

    const leftCtrl = controllers[0];
    panelMesh.position.copy(leftCtrl.position).add(new THREE.Vector3(0.05, 0.24, -0.06));
    const xrCam = renderer.xr.getCamera();
    panelMesh.lookAt(xrCam.getWorldPosition(p0));
  }

  const forward = new THREE.Vector3();
  const right = new THREE.Vector3();
  const xrHeadQuat = new THREE.Quaternion();
  const dragTargetPos = new THREE.Vector3();
  let activePointCtrl = 1; // Preferred controller for anchor preview

  function update(dt, xrFrame) {
    const session = renderer.xr.getSession();
    if (!session) return;

    updateSmoothedRay(0, dt);
    updateSmoothedRay(1, dt);
    updateHandPositionsAndPinch(xrFrame, dt);

    let leftTrigger = selectState[0] || handPinch[0];
    let rightTrigger = selectState[1] || handPinch[1];
    let leftGrip = false;
    let rightGrip = false;
    let leftAx = 0, leftAy = 0, rightAx = 0, rightAy = 0;

    let srcIdx = 0;
    for (const src of session.inputSources) {
      const gp = src.gamepad;
      const hand = src.handedness === 'left' ? 0 : src.handedness === 'right' ? 1 : srcIdx;
      srcIdx++;
      if (!gp) continue;

      const trig = gp.buttons?.[0]?.pressed || (gp.buttons?.[0]?.value > 0.65);
      const grip = gp.buttons?.[1]?.pressed || (gp.buttons?.[1]?.value > 0.65);
      const toggleBtn = !!(gp.buttons?.[5]?.pressed || gp.buttons?.[3]?.pressed);
      if (toggleBtn && !prevToggleBtn[hand]) {
        toolbarVisible = !toolbarVisible;
        dirty = true;
      }
      prevToggleBtn[hand] = toggleBtn;

      const axX = gp.axes[2] ?? gp.axes[0] ?? 0;
      const axY = gp.axes[3] ?? gp.axes[1] ?? 0;

      if (hand === 0) {
        if (trig) leftTrigger = true;
        leftGrip = grip;
        leftAx = axX;
        leftAy = axY;
      } else {
        if (trig) rightTrigger = true;
        rightGrip = grip;
        rightAx = axX;
        rightAy = axY;
      }
    }

    const triggers = [leftTrigger, rightTrigger];
    const grips = [leftGrip, rightGrip];

    // Track most recently pressed controller for anchor ray
    if (triggers[0] && !prevTrigger[0]) activePointCtrl = 0;
    if (triggers[1] && !prevTrigger[1]) activePointCtrl = 1;

    // 1) Hover highlight on Floating Toolbar
    let nextHover = null;
    const panelHitCtrl = [testPanelHit(0), testPanelHit(1)];
    for (let i = 1; i >= 0; i--) {
      const hit = panelHitCtrl[i];
      if (hit) {
        nextHover = hit.btn?.id || null;
        rayLines[i].material.color.setHex(hit.btn ? 0x22c55e : 0x60a5fa);
        break;
      } else {
        rayLines[i].material.color.setHex(0x60a5fa);
      }
    }
    if (nextHover !== hoveredBtnId) {
      hoveredBtnId = nextHover;
      dirty = true;
    }

    const editOn = getEditMode();
    const ikOn = ikManager?.isIKMode() || false;
    const sel = getSelected();

    // ------------------------------------------------------------------
    // 2) EDIT MODE: Anchor Point + 1-Trigger Move + 2-Trigger Resize/Rotate
    //    (When Edit Mode is OFF: ZERO moving, resizing, or rotating!)
    // ------------------------------------------------------------------
    if (editOn && sel) {
      const twoTriggers = (leftTrigger && rightTrigger) && !panelHitCtrl[0] && !panelHitCtrl[1];

      if (twoTriggers) {
        // Two Triggers: Resize (distance ratio) + Rotate Y (stabilized horizontal hand angle)
        const curDist = Math.max(0.04, smoothHandPos[0].distanceTo(smoothHandPos[1]));
        const dx = smoothHandPos[1].x - smoothHandPos[0].x;
        const dz = smoothHandPos[1].z - smoothHandPos[0].z;
        const curAngle = Math.atan2(-dz, dx);

        if (!twoHandActive) {
          twoHandActive = true;
          dragCtrlIdx = -1;
          dragItem = null;
          dragPosInit = false;
          twoHandStartDist = curDist;
          twoHandStartScale = sel.object.scale.x;
          twoHandStartAngle = curAngle;
          twoHandStartRotY = sel.object.rotation.y;
          smoothTargetScale = twoHandStartScale;
          smoothTargetRotY = twoHandStartRotY;
        } else {
          // Unlimited scale (only min floor > 0.001 to prevent zero division)
          const rawScale = Math.max(0.001, twoHandStartScale * (curDist / twoHandStartDist));

          // Shortest signed angle difference with deadzone to eliminate shake
          let angleDiff = curAngle - twoHandStartAngle;
          while (angleDiff > Math.PI) angleDiff -= Math.PI * 2;
          while (angleDiff < -Math.PI) angleDiff += Math.PI * 2;

          const rawRotY = Math.abs(angleDiff) < 0.008 ? twoHandStartRotY : (twoHandStartRotY + angleDiff);

          const smoothK = 1 - Math.exp(-12 * dt);
          smoothTargetScale = THREE.MathUtils.lerp(smoothTargetScale, rawScale, smoothK);
          smoothTargetRotY = THREE.MathUtils.lerp(smoothTargetRotY, rawRotY, smoothK);

          sel.object.scale.setScalar(smoothTargetScale);
          sel.object.rotation.y = smoothTargetRotY;

          if (sel.isCharacter) clampAndMoveItem(sel, sel.object.position, true);
          syncInspectorInputs();
          dirty = true;
        }
        anchorGroup.visible = false;
      } else {
        twoHandActive = false;

        // Show Pointed Anchor Point on active controller
        const previewIdx = (!panelHitCtrl[activePointCtrl]) ? activePointCtrl : (1 - activePointCtrl);
        if (!panelHitCtrl[previewIdx] && dragCtrlIdx === -1) {
          const anchorHit = findPointedAnchor(previewIdx);
          if (anchorHit) {
            anchorGroup.visible = true;
            anchorGroup.position.copy(anchorHit.point);
            const s = THREE.MathUtils.clamp(anchorHit.dist * 0.22, 0.35, 3.2);
            anchorGroup.scale.setScalar(s);
          } else {
            anchorGroup.visible = false;
          }
        } else if (dragCtrlIdx === -1) {
          anchorGroup.visible = false;
        }

        // Single Trigger Move (in Edit Mode)
        for (let i = 0; i < 2; i++) {
          const activePress = triggers[i] && !prevTrigger[i] && !panelHitCtrl[i] && !triggers[1 - i];
          if (activePress && dragCtrlIdx === -1) {
            const hit = findPointedAnchor(i);
            const targetItem = (hit?.item) || sel;
            if (targetItem) {
              if (targetItem !== sel) selectItem(targetItem);
              dragCtrlIdx = i;
              dragItem = targetItem;
              dragDist = Math.max(0.4, hit ? hit.dist : 2.5);
              const grabPt = hit ? hit.point : targetItem.object.position;
              // Offset from pointed anchor to object origin so model moves naturally from where you pointed!
              dragOffset.copy(targetItem.object.position).sub(grabPt);
              smoothDragPos.copy(targetItem.object.position);
              dragPosInit = true;
            }
          }
          if (!triggers[i] && dragCtrlIdx === i) {
            dragCtrlIdx = -1;
            dragItem = null;
            dragPosInit = false;
          }
        }

        if (dragCtrlIdx !== -1 && dragItem) {
          getSmoothedWorldRay(dragCtrlIdx, raycaster.ray);
          const pull = dragCtrlIdx === 1 ? -rightAy : -leftAy;
          if (Math.abs(pull) > 0.16) {
            dragDist = Math.max(0.4, dragDist + pull * 3.0 * dt);
          }

          dragTargetPos.copy(raycaster.ray.origin)
            .addScaledVector(raycaster.ray.direction, dragDist)
            .add(dragOffset);

          // Stabilized exponential smoothing on dragged position
          if (!dragPosInit) {
            smoothDragPos.copy(dragTargetPos);
            dragPosInit = true;
          } else {
            const k = 1 - Math.exp(-14 * dt);
            smoothDragPos.lerp(dragTargetPos, k);
          }

          // Keep anchor visual pinned to grabbed spot on model while moving
          anchorGroup.visible = true;
          anchorGroup.position.copy(smoothDragPos).sub(dragOffset);

          clampAndMoveItem(dragItem, smoothDragPos, true);
          syncInspectorInputs();
        }
      }
    } else {
      twoHandActive = false;
      dragCtrlIdx = -1;
      dragItem = null;
      dragPosInit = false;
      anchorGroup.visible = false;
    }

    // ------------------------------------------------------------------
    // 3) IK MODE: Grab Hands, Elbows, Head, Hips with realistic physics
    // ------------------------------------------------------------------
    if (ikOn && ikManager && !editOn) {
      // Hover detection on IK handles
      let hoveredHandle = null;
      if (ikGrabCtrl === -1) {
        for (let i = 1; i >= 0; i--) {
          if (panelHitCtrl[i]) continue;
          getSmoothedWorldRay(i, raycaster.ray);
          const h = ikManager.findGrabHandle(raycaster.ray, smoothHandPos[i]);
          if (h) {
            hoveredHandle = h.handle;
            rayLines[i].material.color.setHex(0x38bdf8);
            break;
          }
        }
      }
      ikManager.setHoveredHandle(hoveredHandle);

      // Grab start/move/end with either Trigger or Grip
      for (let i = 0; i < 2; i++) {
        const wantGrab = (triggers[i] || grips[i]) && !panelHitCtrl[i];
        const prevWant = prevTrigger[i] || prevGrip[i];
        if (wantGrab && !prevWant && ikGrabCtrl === -1) {
          getSmoothedWorldRay(i, raycaster.ray);
          const hit = ikManager.findGrabHandle(raycaster.ray, smoothHandPos[i]);
          if (hit) {
            ikGrabCtrl = i;
            ikGrabHandle = hit.handle;
            ikGrabDist = hit.dist;
            ikDirectHand = hit.directHand;
            smoothIkTarget.copy(hit.point);
            ikManager.beginGrab(ikGrabHandle, smoothIkTarget);
            if (hit.item && hit.item !== sel) selectItem(hit.item);
          }
        }
        if (!wantGrab && ikGrabCtrl === i) {
          ikManager.endGrab(ikGrabHandle);
          ikGrabCtrl = -1;
          ikGrabHandle = null;
        }
      }

      if (ikGrabCtrl !== -1 && ikGrabHandle) {
        if (ikDirectHand) {
          smoothIkTarget.lerp(smoothHandPos[ikGrabCtrl], 1 - Math.exp(-18 * dt));
        } else {
          getSmoothedWorldRay(ikGrabCtrl, raycaster.ray);
          const pull = ikGrabCtrl === 1 ? -rightAy : -leftAy;
          if (Math.abs(pull) > 0.16) {
            ikGrabDist = THREE.MathUtils.clamp(ikGrabDist + pull * 2.0 * dt, 0.25, 8.0);
          }
          tmpHit.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, ikGrabDist);
          smoothIkTarget.lerp(tmpHit, 1 - Math.exp(-16 * dt));
        }
        ikManager.moveGrab(ikGrabHandle, smoothIkTarget, dt);
      }
    } else if (ikGrabCtrl !== -1) {
      ikManager?.endGrab(ikGrabHandle);
      ikGrabCtrl = -1;
      ikGrabHandle = null;
    }

    prevTrigger[0] = triggers[0];
    prevTrigger[1] = triggers[1];
    prevGrip[0] = grips[0];
    prevGrip[1] = grips[1];

    // ------------------------------------------------------------------
    // 4) Trigger + Joystick Time Control (when not dragging/IK-grabbing/2-trigger)
    // ------------------------------------------------------------------
    let timeScrubbing = false;
    const busyManipulating = (dragCtrlIdx !== -1) || twoHandActive || (ikGrabCtrl !== -1);
    if (!busyManipulating) {
      const usingLeftTime = leftTrigger && !rightTrigger && !panelHitCtrl[0];
      const usingRightTime = rightTrigger && !leftTrigger && !panelHitCtrl[1];

      if (usingLeftTime || usingRightTime) {
        const stickX = usingRightTime ? rightAx : leftAx;
        const stickY = usingRightTime ? -rightAy : -leftAy;
        const delta = Math.abs(stickX) > Math.abs(stickY) ? stickX : stickY;

        if (Math.abs(delta) > 0.15) {
          timeScrubbing = true;
          const cur = getActiveTimeScale();
          let next = cur + delta * 1.45 * dt;
          if (Math.abs(next) < 0.07 && Math.abs(cur) >= 0.07) next = 0;
          setTimeScale(next);
        }
      }
    }

    // ------------------------------------------------------------------
    // 5) VR Locomotion (Left Stick Move, Right Stick Turn/Elevate)
    // ------------------------------------------------------------------
    if (!timeScrubbing && dragCtrlIdx === -1 && ikGrabCtrl === -1) {
      const xrCam = renderer.xr.getCamera();
      xrCam.getWorldQuaternion(xrHeadQuat);
      forward.set(0, 0, -1).applyQuaternion(xrHeadQuat);
      right.set(1, 0, 0).applyQuaternion(xrHeadQuat);
      right.y = 0;
      right.normalize();

      const sprint = (leftGrip || rightGrip) ? 2.5 : 1.0;
      const moveX = Math.abs(leftAx) > 0.12 ? leftAx : 0;
      const moveZ = Math.abs(leftAy) > 0.12 ? -leftAy : 0;
      const yaw = Math.abs(rightAx) > 0.15 ? -rightAx : 0;
      const moveY = Math.abs(rightAy) > 0.15 ? -rightAy : 0;

      if (moveX !== 0 || moveZ !== 0 || moveY !== 0) {
        const speed = 2.2 * sprint * dt;
        xrRig.position.addScaledVector(forward, moveZ * speed);
        xrRig.position.addScaledVector(right, moveX * speed);
        xrRig.position.y += moveY * speed;

        if (isCollisionsEnabled()) {
          const b = getSceneBounds();
          xrRig.position.x = THREE.MathUtils.clamp(xrRig.position.x, b.min.x + 0.3, b.max.x - 0.3);
          xrRig.position.z = THREE.MathUtils.clamp(xrRig.position.z, b.min.z + 0.3, b.max.z - 0.3);
          xrRig.position.y = Math.max(b.min.y - 0.25, xrRig.position.y);
        }
      }
      if (yaw !== 0) xrRig.rotation.y += yaw * 1.8 * dt;
    }

    // ------------------------------------------------------------------
    // 6) Selection Floor Ring + Toolbar Redraw
    // ------------------------------------------------------------------
    if (sel && sel.isCharacter && sel.object.visible) {
      selectionRing.visible = true;
      selectionRing.position.set(sel.object.position.x, sel.object.position.y + 0.015, sel.object.position.z);
      selectionRing.scale.setScalar(Math.max(0.1, sel.object.scale.x));
    } else {
      selectionRing.visible = false;
    }

    positionToolbar();
    if (dirty && panelMesh.visible) redrawPanel();
  }

  return {
    update,
    markDirty: () => { dirty = true; },
    onSessionStart: () => {
      toolbarVisible = true;
      rayInit[0] = rayInit[1] = false;
      handInit[0] = handInit[1] = false;
      dirty = true;
      redrawPanel();
    },
    onSessionEnd: () => {
      panelMesh.visible = false;
      selectionRing.visible = false;
      anchorGroup.visible = false;
      dragCtrlIdx = -1;
      dragItem = null;
      twoHandActive = false;
      if (ikGrabCtrl !== -1) {
        ikManager?.endGrab(ikGrabHandle);
        ikGrabCtrl = -1;
        ikGrabHandle = null;
      }
    }
  };
}