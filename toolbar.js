import * as THREE from 'three';

/**
 * Floating Fixed Mid-Air WebXR Toolbar + Spatial Interactions (VR/AR)
 * - Fixed world-space HUD with a dedicated 3D Drag Handle to move it anywhere
 * - Guaranteed spawn right in front of viewer on XR start / Button / Left Palm Up
 * - Right Joystick Walks + Turns; Left Joystick Walks + Strafes; Full 1-Controller fallback
 * - Two-Hand Bare Pinch (xrRig-local): Pull = Walk Forward; Spread = Resize Scene
 * - Edit Mode: OFF = locked; ON = 3D Pointed Anchor + 1-Trigger Move + 2-Trigger Resize & Rotate
 * - IK Mode (next to Edit): Grab hands, elbows, knees, feet, head, hips via ik.js
 */
export function createVRToolbar(ctx) {
  const {
    scene,
    renderer,
    xrRig,
    ikManager,
    handsSystem,
    getContentRoot,
    getItems,
    getSelected,
    selectItem,
    cycleSelectedCharacter,
    cycleSelectedClass,
    cycleSelectedClip,
    triggerAddAnimForSelected,
    triggerAddAudioForSelected,
    toggleSelectedAudio,
    getSelectedAudioInfo,
    flipSelectedOrSceneY,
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
  // 1. Controllers & Visual Rays / Anchor / Selection Ring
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
    const mat = new THREE.LineBasicMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.72 });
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

  // Ground Selection Ring under active character/object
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

  // Edit-Mode 3D Pointed Anchor Marker
  const anchorGroup = new THREE.Group();
  anchorGroup.visible = false;
  const anchorCore = new THREE.Mesh(
    new THREE.SphereGeometry(0.030, 16, 16),
    new THREE.MeshBasicMaterial({ color: 0xf59e0b, depthTest: false, transparent: true, opacity: 0.95 })
  );
  const anchorHalo = new THREE.Mesh(
    new THREE.RingGeometry(0.052, 0.072, 32),
    new THREE.MeshBasicMaterial({ color: 0xfef08a, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.9 })
  );
  anchorHalo.rotation.x = -Math.PI / 2;
  const anchorStem = new THREE.Mesh(
    new THREE.CylinderGeometry(0.004, 0.004, 0.13, 8),
    new THREE.MeshBasicMaterial({ color: 0xf59e0b, depthTest: false, transparent: true, opacity: 0.85 })
  );
  anchorStem.position.y = 0.065;
  anchorCore.renderOrder = 999;
  anchorHalo.renderOrder = 999;
  anchorStem.renderOrder = 999;
  anchorGroup.add(anchorCore, anchorHalo, anchorStem);
  scene.add(anchorGroup);

  // ------------------------------------------------------------------
  // 2. Fixed Mid-Air World-Space Panel + 3D Drag Handle
  // ------------------------------------------------------------------
  const CW = 1024;
  const CH = 520;
  const panelCanvas = document.createElement('canvas');
  panelCanvas.width = CW;
  panelCanvas.height = CH;
  const g = panelCanvas.getContext('2d');

  const panelTex = new THREE.CanvasTexture(panelCanvas);
  panelTex.colorSpace = THREE.SRGBColorSpace;
  panelTex.minFilter = THREE.LinearFilter;

  const PANEL_W = 0.72;
  const PANEL_H = PANEL_W * (CH / CW);

  // Container holds both panelMesh and bottom 3D dragHandleMesh
  const hudGroup = new THREE.Group();
  hudGroup.visible = false;
  scene.add(hudGroup);

  const panelMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(PANEL_W, PANEL_H),
    new THREE.MeshBasicMaterial({ map: panelTex, transparent: true, opacity: 0.96, side: THREE.DoubleSide })
  );
  hudGroup.add(panelMesh);

  // Physical 3D Grab Handle Pill right under the HUD (easy to grab with hand/pinch or ray!)
  const dragHandleMat = new THREE.MeshBasicMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.88 });
  const dragHandleMesh = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.016, 0.24, 6, 12),
    dragHandleMat
  );
  dragHandleMesh.rotation.z = Math.PI / 2;
  dragHandleMesh.position.set(0, -PANEL_H * 0.5 - 0.032, 0.01);
  hudGroup.add(dragHandleMesh);

  let toolbarVisible = true;
  let needsInitialSummon = false;
  let xrFrameCounter = 0;
  let dirty = true;
  let hoveredBtnId = null;
  let lastPokePressTime = 0;

  let hudDragCtrl = -1; // -1 none, 0 left, 1 right
  let hudDragDist = 0.8;
  const hudDragOffset = new THREE.Vector3();

  const buttons = [
    // Top Drag Bar inside HUD
    { id: 'dragBar',    x: 24,  y: 12,  w: 976, h: 36, label: '=== DRAG BAR (Grab Here or Pill Below to Move HUD) ===', color: '#1e3a8a' },

    // Row 1: Character, Class, Edit, IK, LookAt
    { id: 'prevChar',   x: 24,  y: 86,  w: 74,  h: 50, label: '< Char',   color: '#1e293b' },
    { id: 'nextChar',   x: 104, y: 86,  w: 74,  h: 50, label: 'Char >',   color: '#1e293b' },
    { id: 'cls',        x: 424, y: 86,  w: 146, h: 50, label: 'Class',    color: '#1e293b' },
    { id: 'edit',       x: 578, y: 86,  w: 138, h: 50, label: 'Edit: OFF',color: '#451a03' },
    { id: 'ik',         x: 724, y: 86,  w: 132, h: 50, label: 'IK: OFF',  color: '#1e1b4b' },
    { id: 'lookat',     x: 864, y: 86,  w: 136, h: 50, label: 'LookAt',   color: '#064e3b' },

    // Row 2: Scope, Collide, Center, MP3, Voice, Flip Y
    { id: 'scope',      x: 24,  y: 148, w: 184, h: 48, label: 'Scope',    color: '#312e81' },
    { id: 'collide',    x: 216, y: 148, w: 170, h: 48, label: 'Collide',  color: '#0f172a' },
    { id: 'center',     x: 394, y: 148, w: 136, h: 48, label: 'Center',   color: '#1e293b' },
    { id: 'addAudio',   x: 538, y: 148, w: 136, h: 48, label: '+ MP3',    color: '#1e3a8a' },
    { id: 'playAudio',  x: 682, y: 148, w: 148, h: 48, label: 'Voice',    color: '#0f172a' },
    { id: 'flipY',      x: 838, y: 148, w: 162, h: 48, label: 'Flip Y',   color: '#334155' },

    // Row 3: Time Controls
    { id: 't_rev1',     x: 24,  y: 236, w: 120, h: 58, label: '<< -1x',   color: '#3b0764' },
    { id: 't_revh',     x: 152, y: 236, w: 120, h: 58, label: '< -0.5x',  color: '#3b0764' },
    { id: 't_freeze',   x: 280, y: 236, w: 170, h: 58, label: '|| FREEZE',color: '#7f1d1d' },
    { id: 't_slowq',    x: 458, y: 236, w: 120, h: 58, label: '0.25x',    color: '#1e3a8a' },
    { id: 't_slowh',    x: 586, y: 236, w: 120, h: 58, label: '0.5x',     color: '#1e3a8a' },
    { id: 't_play',     x: 714, y: 236, w: 140, h: 58, label: '> 1.0x',   color: '#14532d' },
    { id: 't_fast',     x: 862, y: 236, w: 138, h: 58, label: '>> 2.0x',  color: '#1e3a8a' },

    // Row 4: Animation Selection & Loading
    { id: 'prevClip',   x: 24,  y: 326, w: 96,  h: 52, label: '< Anim',   color: '#1e293b' },
    { id: 'nextClip',   x: 128, y: 326, w: 96,  h: 52, label: 'Anim >',   color: '#1e293b' },
    { id: 'addAnim',    x: 740, y: 326, w: 260, h: 52, label: '+ Add Anim', color: '#2563eb' },

    // Row 5: Reset Scale / Hide / Exit
    { id: 'resetScale', x: 24,  y: 426, w: 240, h: 60, label: '1.0x Scale',              color: '#1e293b' },
    { id: 'hide',       x: 276, y: 426, w: 416, h: 60, label: 'Hide HUD (Y / B / Palm)', color: '#1e293b' },
    { id: 'exit',       x: 704, y: 426, w: 296, h: 60, label: 'Exit VR',                 color: '#7f1d1d' }
  ];

  function summonInFrontOfUser(toggleIfAlreadyInFront = false) {
    const xrCam = renderer.xr.getCamera();
    if (!xrCam) return;
    xrCam.updateMatrixWorld(true);
    const camPos = xrCam.getWorldPosition(new THREE.Vector3());
    const camQuat = xrCam.getWorldQuaternion(new THREE.Quaternion());
    const camFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camQuat);
    const flatFwd = camFwd.clone().setY(0);
    if (flatFwd.lengthSq() < 1e-5) flatFwd.set(0, 0, -1);
    flatFwd.normalize();

    if (toggleIfAlreadyInFront && toolbarVisible && hudGroup.visible) {
      const toPanel = hudGroup.position.clone().sub(camPos);
      const dist = toPanel.length();
      const inFrontDot = dist > 0.05 ? toPanel.divideScalar(dist).dot(camFwd) : 0;
      if (dist < 1.9 && inFrontDot > 0.35) {
        toolbarVisible = false;
        hudGroup.visible = false;
        return;
      }
    }

    toolbarVisible = true;
    hudGroup.visible = true;
    hudGroup.position.copy(camPos).addScaledVector(flatFwd, 0.78);
    hudGroup.position.y = camPos.y - 0.12;
    hudGroup.up.set(0, 1, 0);
    hudGroup.lookAt(camPos.x, camPos.y - 0.04, camPos.z);
    dirty = true;
  }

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
    g.strokeStyle = editOn ? 'rgba(245, 158, 11, 0.75)' : (ikOn ? 'rgba(56, 189, 248, 0.75)' : 'rgba(96, 165, 250, 0.55)');
    g.stroke();

    // Header
    g.fillStyle = '#93c5fd';
    g.font = '700 19px system-ui, sans-serif';
    g.fillText('VR FIXED TOOLBAR  (EDIT / IK / HANDS / VOICE)', 26, 72);

    g.fillStyle = '#94a3b8';
    g.font = '600 17px system-ui, sans-serif';
    g.textAlign = 'right';
    const sceneScale = getContentRoot ? getContentRoot().scale.x : 1.0;
    g.fillText(`Item: ${sel ? sel.object.scale.x.toFixed(2) + 'x' : '--'} | Scene: ${sceneScale.toFixed(2)}x | #${items.length}`, CW - 26, 72);
    g.textAlign = 'left';

    // Selected Readout (x: 186, w: 230)
    roundRect(186, 86, 230, 50, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    g.fillStyle = sel ? '#f8fafc' : '#64748b';
    g.font = '600 18px system-ui, sans-serif';
    g.fillText((sel ? sel.name : 'No Selection').slice(0, 18), 198, 118);

    // Time Label
    g.fillStyle = '#cbd5e1';
    g.font = '700 18px system-ui, sans-serif';
    const speedTxt = speed === 0 ? 'FROZEN (0.00x)' : `${speed.toFixed(2)}x`;
    g.fillText(`ANIM SPEED (${scope === 'all' ? 'WHOLE SCENE' : 'SELECTED'}):  ${speedTxt}`, 26, 222);

    // Clip Readout
    roundRect(234, 326, 496, 52, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    const clipName = sel?.clips?.length
      ? `${sel.activeClipIdx + 1}/${sel.clips.length}: ${sel.clips[sel.activeClipIdx]?.name || ''}`
      : (sel?.classification === 'scene' ? 'Static Scene' : 'No Animation Loaded');
    g.fillStyle = sel?.clips?.length ? '#e2e8f0' : '#64748b';
    g.font = '600 18px system-ui, sans-serif';
    g.fillText(clipName.slice(0, 38), 248, 358);

    // Hint bar
    g.fillStyle = '#94a3b8';
    g.font = '500 15px system-ui, sans-serif';
    const modeHint = editOn
      ? 'EDIT ON: Point Anchor + 1-Trig Move | 2-Trig Resize+Rot | 1-Ctrl Grip+Stick Rot/Scale'
      : ikOn
        ? 'IK ON: Grab Hands, Elbows, Knees, Feet, Head or Hips (Anim stays prioritized!)'
        : 'R-Stick = Walk | 2-Pinch Pull = Walk Forward | 2-Pinch Spread = Resize | Left Palm = Summon';
    g.fillText(modeHint, 26, 406);

    for (const b of buttons) {
      let label = b.label;
      let fill = b.color;
      let active = false;
      let activeHex = '#2563eb';

      if (b.id === 'dragBar') {
        active = hudDragCtrl !== -1;
        activeHex = '#0284c7';
      } else if (b.id === 'cls') {
        const cls = sel?.classification || 'none';
        label = cls === 'character' ? 'Class: CHAR' : (cls === 'object' ? 'Class: OBJ' : (cls === 'scene' ? 'Class: SCENE' : 'Class: --'));
        active = cls !== 'none';
        activeHex = cls === 'character' ? '#0369a1' : (cls === 'object' ? '#b45309' : '#334155');
      } else if (b.id === 'edit') {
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

      roundRect(b.x, b.y, b.w, b.h, 11);
      g.fillStyle = fill;
      g.fill();
      g.lineWidth = hoveredBtnId === b.id ? 3 : 1.5;
      g.strokeStyle = hoveredBtnId === b.id ? '#ffffff' : 'rgba(255,255,255,0.22)';
      g.stroke();

      g.fillStyle = '#ffffff';
      g.font = b.id === 'dragBar' ? '700 15px system-ui, sans-serif' : '700 18px system-ui, sans-serif';
      g.textAlign = 'center';
      g.fillText(label, b.x + b.w / 2, b.y + b.h / 2 + 6);
      g.textAlign = 'left';
    }

    panelTex.needsUpdate = true;
  }

  function handleButtonClick(id) {
    switch (id) {
      case 'prevChar': cycleSelectedCharacter(-1); break;
      case 'nextChar': cycleSelectedCharacter(1); break;
      case 'cls': cycleSelectedClass?.(); break;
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
      case 'flipY': flipSelectedOrSceneY?.(); break;
      case 'collide': setCollisionsEnabled(!isCollisionsEnabled()); break;
      case 'center':
        if (getSelected()) {
          snapItemToCenter(getSelected());
          syncInspectorInputs();
        }
        break;
      case 'resetScale': {
        const root = getContentRoot?.();
        if (root) root.scale.setScalar(1.0);
        const s = getSelected();
        if (s) s.object.scale.setScalar(1.0);
        syncInspectorInputs();
        break;
      }
      case 'hide':
        toolbarVisible = false;
        hudGroup.visible = false;
        break;
      case 'exit': exitVR(); break;
    }
    dirty = true;
  }

  // ------------------------------------------------------------------
  // 3. Stabilized Controller Rays + Drag Handle Ray/Proximity + Anchor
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

    const angDelta = smoothDirs[ctrlIdx].angleTo(rawDir);
    const posDelta = smoothOrigins[ctrlIdx].distanceTo(rawOrigin);
    if (angDelta < 0.004 && posDelta < 0.0025) {
      const aSlow = 1 - Math.exp(-3.0 * dt);
      smoothOrigins[ctrlIdx].lerp(rawOrigin, aSlow);
      smoothDirs[ctrlIdx].lerp(rawDir, aSlow).normalize();
    } else {
      const cutoff = angDelta > 0.06 ? 22 : 12;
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

  function testPanelOrDragHit(ctrlIdx) {
    if (!toolbarVisible || !hudGroup.visible) return null;
    getRawWorldRay(ctrlIdx, raycaster.ray);

    // Check 3D drag pill first
    const pillHits = raycaster.intersectObject(dragHandleMesh, false);
    if (pillHits.length) {
      return { btn: { id: 'dragBar' }, dist: pillHits[0].distance, point: pillHits[0].point.clone(), isDrag: true };
    }

    const hits = raycaster.intersectObject(panelMesh, false);
    if (!hits.length) return null;
    const uv = hits[0].uv;
    if (!uv) return null;
    const cx = uv.x * CW;
    const cy = (1 - uv.y) * CH;
    for (const b of buttons) {
      if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) {
        return { btn: b, dist: hits[0].distance, point: hits[0].point.clone(), isDrag: b.id === 'dragBar' };
      }
    }
    return { btn: null, dist: hits[0].distance, point: hits[0].point.clone(), isDrag: false };
  }

  const _localTip = new THREE.Vector3();
  function testFingerPokeOnPanel(worldTip) {
    if (!toolbarVisible || !hudGroup.visible || !worldTip) return null;
    panelMesh.updateMatrixWorld(true);
    _localTip.copy(worldTip);
    panelMesh.worldToLocal(_localTip);
    if (Math.abs(_localTip.z) > 0.045) return null;
    const u = (_localTip.x / PANEL_W) + 0.5;
    const v = (_localTip.y / PANEL_H) + 0.5;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    const cx = u * CW;
    const cy = (1 - v) * CH;
    for (const b of buttons) {
      if (b.id === 'dragBar') continue;
      if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) return b;
    }
    return null;
  }

  function testDirectHandGrabDragPill(worldPos) {
    if (!toolbarVisible || !hudGroup.visible || !worldPos) return false;
    const pillWorld = dragHandleMesh.getWorldPosition(p0);
    return worldPos.distanceTo(pillWorld) < 0.14;
  }

  function findPointedAnchor(ctrlIdx) {
    getSmoothedWorldRay(ctrlIdx, raycaster.ray);
    let bestHit = null;

    for (const item of getItems()) {
      if (!item.object.visible) continue;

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

      getItemWorldBox(item, tmpBox);
      if (item.isCharacter || item.classification === 'object') tmpBox.expandByScalar(0.10);
      const boxHit = raycaster.ray.intersectBox(tmpBox, tmpHit);
      if (boxHit) {
        const d = raycaster.ray.origin.distanceTo(boxHit);
        const priority = (item.classification === 'scene') ? 1.0 : 0.82;
        if (!bestHit || (d * priority) < bestHit.dist) {
          bestHit = { item, dist: d, point: boxHit.clone() };
        }
      }
    }

    if (bestHit) return bestHit;

    const bounds = getSceneBounds();
    floorPlane.constant = -bounds.min.y;
    if (raycaster.ray.intersectPlane(floorPlane, tmpHit)) {
      const d = raycaster.ray.origin.distanceTo(tmpHit);
      if (d > 0.2 && d < 80) {
        return { item: getSelected(), dist: d, point: tmpHit.clone() };
      }
    }

    const airPt = raycaster.ray.origin.clone().addScaledVector(raycaster.ray.direction, 3.0);
    return { item: getSelected(), dist: 3.0, point: airPt };
  }

  // ------------------------------------------------------------------
  // 4. Interaction State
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

  // Bare two-hand pinch walk & resize (measured in xrRig-LOCAL space so moving xrRig never cancels pull!)
  let pinchGestureActive = false;
  const prevPinchLocalMid = new THREE.Vector3();
  let prevPinchSep = 0.2;
  let pinchMode = 'none'; // 'walk' | 'resize' | 'none'

  let ikGrabCtrl = -1;
  let ikGrabHandle = null;
  let ikGrabDist = 1.5;
  let ikDirectHand = false;
  const smoothIkTarget = new THREE.Vector3();

  const handPos = [new THREE.Vector3(), new THREE.Vector3()];
  const smoothHandPos = [new THREE.Vector3(), new THREE.Vector3()];
  const handInit = [false, false];
  const prevTrigger = [false, false];
  const prevGrip = [false, false];
  const p0 = new THREE.Vector3();
  const p1 = new THREE.Vector3();
  const _invRigMat = new THREE.Matrix4();
  const _localL = new THREE.Vector3();
  const _localR = new THREE.Vector3();
  const _localMid = new THREE.Vector3();

  function onSelectPress(ctrlIdx) {
    if (!renderer.xr.isPresenting) return;
    const uiHit = testPanelOrDragHit(ctrlIdx);
    if (uiHit) {
      if (uiHit.isDrag) {
        hudDragCtrl = ctrlIdx;
        hudDragDist = Math.max(0.3, uiHit.dist);
        hudDragOffset.copy(hudGroup.position).sub(uiHit.point);
        dirty = true;
      } else if (uiHit.btn) {
        handleButtonClick(uiHit.btn.id);
      }
      return;
    }

    if (!ikManager?.isIKMode() && !selectState[1 - ctrlIdx]) {
      const hit = findPointedAnchor(ctrlIdx);
      if (hit?.item && hit.item !== getSelected() && hit.item.classification !== 'scene') {
        selectItem(hit.item);
      }
    }
  }

  function updateControllerHandPositions(dt) {
    for (let i = 0; i < 2; i++) {
      controllers[i].updateMatrixWorld(true);
      handPos[i].setFromMatrixPosition(controllers[i].matrixWorld);
    }

    const alpha = 1 - Math.exp(-15 * dt);
    for (let i = 0; i < 2; i++) {
      if (!handInit[i]) {
        smoothHandPos[i].copy(handPos[i]);
        handInit[i] = true;
      } else {
        const d = smoothHandPos[i].distanceTo(handPos[i]);
        smoothHandPos[i].lerp(handPos[i], d > 0.002 ? alpha : alpha * 0.25);
      }
    }
  }

  const forward = new THREE.Vector3();
  const right = new THREE.Vector3();
  const xrHeadQuat = new THREE.Quaternion();
  const dragTargetPos = new THREE.Vector3();
  let activePointCtrl = 1;

  function update(dt, xrFrame) {
    const session = renderer.xr.getSession();
    if (!session) return;

    xrFrameCounter++;
    updateSmoothedRay(0, dt);
    updateSmoothedRay(1, dt);
    updateControllerHandPositions(dt);

    // Wait a couple of XR frames so head pose is valid before placing initial toolbar in front of eyes
    if (needsInitialSummon && xrFrameCounter >= 3) {
      needsInitialSummon = false;
      summonInFrontOfUser(false);
    }

    const pinchInfo = handsSystem?.getPinchState?.() || {
      leftPinch: false, rightPinch: false,
      leftHandTracked: false, rightHandTracked: false
    };

    let ctrlTrigger = [selectState[0], selectState[1]];
    let ctrlGrip = [false, false];
    let ctrlConnected = [false, false];
    let axX = [0, 0], axY = [0, 0];

    let srcIdx = 0;
    for (const src of session.inputSources) {
      const gp = src.gamepad;
      const slot = src.handedness === 'left' ? 0 : src.handedness === 'right' ? 1 : srcIdx;
      srcIdx++;
      if (slot > 1) continue;

      if (!src.hand && gp) {
        ctrlConnected[slot] = true;
        rayLines[slot].visible = true;

        const trig = gp.buttons?.[0]?.pressed || (gp.buttons?.[0]?.value > 0.65);
        const grip = gp.buttons?.[1]?.pressed || (gp.buttons?.[1]?.value > 0.65);
        const toggleBtn = !!(gp.buttons?.[4]?.pressed || gp.buttons?.[5]?.pressed || gp.buttons?.[3]?.pressed);
        if (toggleBtn && !prevToggleBtn[slot]) {
          summonInFrontOfUser(true);
        }
        prevToggleBtn[slot] = toggleBtn;

        if (trig) ctrlTrigger[slot] = true;
        ctrlGrip[slot] = grip;
        axX[slot] = gp.axes[2] ?? gp.axes[0] ?? 0;
        axY[slot] = gp.axes[3] ?? gp.axes[1] ?? 0;
      } else if (src.hand) {
        rayLines[slot].visible = false;
      }
    }

    const activeCtrlCount = (ctrlConnected[0] ? 1 : 0) + (ctrlConnected[1] ? 1 : 0);
    const singleCtrlSlot = activeCtrlCount === 1 ? (ctrlConnected[0] ? 0 : 1) : -1;
    if (singleCtrlSlot !== -1) activePointCtrl = singleCtrlSlot;

    const triggers = [
      ctrlTrigger[0] || (!ctrlConnected[0] && pinchInfo.leftPinch),
      ctrlTrigger[1] || (!ctrlConnected[1] && pinchInfo.rightPinch)
    ];
    const grips = [ctrlGrip[0], ctrlGrip[1]];

    if (triggers[0] && !prevTrigger[0]) activePointCtrl = 0;
    if (triggers[1] && !prevTrigger[1]) activePointCtrl = 1;

    // 1) Hover + HUD Drag Handle Logic (via Controller Ray OR Bare Hand Pinch on Pill)
    let nextHover = null;
    const panelHitCtrl = [
      ctrlConnected[0] ? testPanelOrDragHit(0) : null,
      ctrlConnected[1] ? testPanelOrDragHit(1) : null
    ];

    for (let i = 1; i >= 0; i--) {
      if (!ctrlConnected[i]) continue;
      const hit = panelHitCtrl[i];
      if (hit) {
        nextHover = hit.btn?.id || null;
        rayLines[i].material.color.setHex(hit.btn ? 0x22c55e : 0x60a5fa);
        break;
      } else {
        rayLines[i].material.color.setHex(0x60a5fa);
      }
    }

    // Bare hand pinch grab on 3D drag pill
    for (let i = 0; i < 2; i++) {
      const handPosBare = i === 0 ? pinchInfo.leftPos : pinchInfo.rightPos;
      if (!ctrlConnected[i] && triggers[i] && !prevTrigger[i] && hudDragCtrl === -1 && testDirectHandGrabDragPill(handPosBare)) {
        hudDragCtrl = i;
        hudDragDist = 0;
        hudDragOffset.copy(hudGroup.position).sub(handPosBare);
        dirty = true;
      }
      if (!triggers[i] && hudDragCtrl === i) {
        hudDragCtrl = -1;
        dirty = true;
      }
    }

    if (hudDragCtrl !== -1 && hudGroup.visible) {
      dragHandleMat.color.setHex(0x38bdf8);
      if (ctrlConnected[hudDragCtrl]) {
        getSmoothedWorldRay(hudDragCtrl, raycaster.ray);
        tmpHit.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, hudDragDist).add(hudDragOffset);
      } else {
        const hp = hudDragCtrl === 0 ? pinchInfo.leftPos : pinchInfo.rightPos;
        if (hp) tmpHit.copy(hp).add(hudDragOffset);
      }
      hudGroup.position.lerp(tmpHit, 1 - Math.exp(-16 * dt));
      const xrCam = renderer.xr.getCamera();
      const cp = xrCam.getWorldPosition(p0);
      hudGroup.up.set(0, 1, 0);
      hudGroup.lookAt(cp.x, hudGroup.position.y, cp.z);
    } else {
      dragHandleMat.color.setHex(nextHover === 'dragBar' ? 0x93c5fd : 0x60a5fa);
    }

    // Bare hand direct index-finger poke on buttons
    if (!nextHover && hudDragCtrl === -1 && toolbarVisible && hudGroup.visible) {
      const pokeBtn = testFingerPokeOnPanel(pinchInfo.rightIndexTip) || testFingerPokeOnPanel(pinchInfo.leftIndexTip);
      if (pokeBtn) {
        nextHover = pokeBtn.id;
        const nowMs = performance.now();
        if (nowMs - lastPokePressTime > 420) {
          lastPokePressTime = nowMs;
          handleButtonClick(pokeBtn.id);
        }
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
    // 2) TWO-HAND BARE PINCH GESTURE (xrRig-Local Walk Pull OR Scene Resize)
    // ------------------------------------------------------------------
    const bothBarePinch = pinchInfo.leftHandTracked && pinchInfo.rightHandTracked &&
      pinchInfo.leftPinch && pinchInfo.rightPinch && !editOn && !ikOn && hudDragCtrl === -1;

    if (bothBarePinch && pinchInfo.leftPos && pinchInfo.rightPos) {
      xrRig.updateMatrixWorld(true);
      _invRigMat.copy(xrRig.matrixWorld).invert();
      _localL.copy(pinchInfo.leftPos).applyMatrix4(_invRigMat);
      _localR.copy(pinchInfo.rightPos).applyMatrix4(_invRigMat);
      _localMid.copy(_localL).add(_localR).multiplyScalar(0.5);
      const curSep = Math.max(0.04, _localL.distanceTo(_localR));

      if (!pinchGestureActive) {
        pinchGestureActive = true;
        prevPinchLocalMid.copy(_localMid);
        prevPinchSep = curSep;
        pinchMode = 'none';
      } else {
        const xrCam = renderer.xr.getCamera();
        xrCam.getWorldQuaternion(xrHeadQuat);
        const rigQ = xrRig.getWorldQuaternion(new THREE.Quaternion());
        // Local head forward inside xrRig space
        const localHeadFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(rigQ.clone().invert().multiply(xrHeadQuat));
        localHeadFwd.y = 0;
        if (localHeadFwd.lengthSq() < 1e-5) localHeadFwd.set(0, 0, -1);
        localHeadFwd.normalize();

        // World head forward for moving xrRig
        forward.set(0, 0, -1).applyQuaternion(xrHeadQuat).setY(0);
        if (forward.lengthSq() < 1e-5) forward.set(0, 0, -1);
        forward.normalize();

        const sepDelta = curSep - prevPinchSep;
        const midMoveLocal = p1.copy(_localMid).sub(prevPinchLocalMid);
        const pullAlongFwd = midMoveLocal.dot(localHeadFwd);

        if (pinchMode === 'none') {
          if (Math.abs(sepDelta) > 0.032 && Math.abs(sepDelta) > Math.abs(pullAlongFwd) * 1.4) {
            pinchMode = 'resize';
          } else if (Math.abs(pullAlongFwd) > 0.015) {
            pinchMode = 'walk';
          }
        }

        if (pinchMode === 'walk') {
          // Pulling pinched hands toward yourself (pullAlongFwd < 0) moves you forward!
          const stepDist = THREE.MathUtils.clamp(-pullAlongFwd * 3.6, -0.30, 0.30);
          xrRig.position.addScaledVector(forward, stepDist);
          prevPinchLocalMid.lerp(_localMid, 0.6);
          prevPinchSep = THREE.MathUtils.lerp(prevPinchSep, curSep, 0.6);
        } else if (pinchMode === 'resize') {
          const root = getContentRoot?.();
          if (root) {
            const ratio = THREE.MathUtils.clamp(curSep / Math.max(0.04, prevPinchSep), 0.88, 1.14);
            const nextS = Math.max(0.005, root.scale.x * ratio);
            root.scale.setScalar(THREE.MathUtils.lerp(root.scale.x, nextS, 1 - Math.exp(-12 * dt)));
            dirty = true;
          }
          prevPinchSep = THREE.MathUtils.lerp(prevPinchSep, curSep, 0.6);
          prevPinchLocalMid.lerp(_localMid, 0.6);
        }
      }
    } else {
      pinchGestureActive = false;
      pinchMode = 'none';
    }

    // ------------------------------------------------------------------
    // 3) EDIT MODE: Pointed Anchor + 1-Trigger Move + 2-Trigger Resize/Rotate
    // ------------------------------------------------------------------
    if (editOn && sel && hudDragCtrl === -1) {
      const pos0 = ctrlConnected[0] ? smoothHandPos[0] : (pinchInfo.leftPos || smoothHandPos[0]);
      const pos1 = ctrlConnected[1] ? smoothHandPos[1] : (pinchInfo.rightPos || smoothHandPos[1]);
      const twoTriggers = triggers[0] && triggers[1] && !panelHitCtrl[0] && !panelHitCtrl[1];

      if (twoTriggers) {
        const curDist = Math.max(0.04, pos0.distanceTo(pos1));
        const dx = pos1.x - pos0.x;
        const dz = pos1.z - pos0.z;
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
          const rawScale = Math.max(0.0005, twoHandStartScale * (curDist / twoHandStartDist));
          let angleDiff = curAngle - twoHandStartAngle;
          while (angleDiff > Math.PI) angleDiff -= Math.PI * 2;
          while (angleDiff < -Math.PI) angleDiff += Math.PI * 2;

          const rawRotY = Math.abs(angleDiff) < 0.008 ? twoHandStartRotY : (twoHandStartRotY + angleDiff);
          const smoothK = 1 - Math.exp(-12 * dt);
          smoothTargetScale = THREE.MathUtils.lerp(smoothTargetScale, rawScale, smoothK);
          smoothTargetRotY = THREE.MathUtils.lerp(smoothTargetRotY, rawRotY, smoothK);

          sel.object.scale.setScalar(smoothTargetScale);
          sel.object.rotation.y = smoothTargetRotY;

          if (sel.classification === 'character') clampAndMoveItem(sel, sel.object.position, true);
          syncInspectorInputs();
          dirty = true;
        }
        anchorGroup.visible = false;
      } else {
        twoHandActive = false;

        const previewIdx = (ctrlConnected[activePointCtrl] && !panelHitCtrl[activePointCtrl])
          ? activePointCtrl
          : (ctrlConnected[1 - activePointCtrl] ? 1 - activePointCtrl : -1);

        if (previewIdx !== -1 && !panelHitCtrl[previewIdx] && dragCtrlIdx === -1) {
          const anchorHit = findPointedAnchor(previewIdx);
          if (anchorHit) {
            anchorGroup.visible = true;
            anchorGroup.position.copy(anchorHit.point);
            anchorGroup.scale.setScalar(THREE.MathUtils.clamp(anchorHit.dist * 0.22, 0.35, 3.2));
          } else {
            anchorGroup.visible = false;
          }
        } else if (dragCtrlIdx === -1) {
          anchorGroup.visible = false;
        }

        for (let i = 0; i < 2; i++) {
          if (!ctrlConnected[i]) continue;
          const activePress = triggers[i] && !prevTrigger[i] && !panelHitCtrl[i] && !triggers[1 - i];
          if (activePress && dragCtrlIdx === -1) {
            const hit = findPointedAnchor(i);
            const targetItem = hit?.item || sel;
            if (targetItem) {
              if (targetItem !== sel) selectItem(targetItem);
              dragCtrlIdx = i;
              dragItem = targetItem;
              dragDist = Math.max(0.35, hit ? hit.dist : 2.5);
              const grabPt = hit ? hit.point : targetItem.object.position;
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
          const pull = Math.abs(axY[dragCtrlIdx]) > 0.16 ? -axY[dragCtrlIdx] : 0;
          if (pull !== 0) dragDist = Math.max(0.35, dragDist + pull * 3.0 * dt);

          dragTargetPos.copy(raycaster.ray.origin)
            .addScaledVector(raycaster.ray.direction, dragDist)
            .add(dragOffset);

          if (!dragPosInit) {
            smoothDragPos.copy(dragTargetPos);
            dragPosInit = true;
          } else {
            smoothDragPos.lerp(dragTargetPos, 1 - Math.exp(-14 * dt));
          }

          anchorGroup.visible = true;
          anchorGroup.position.copy(smoothDragPos).sub(dragOffset);

          clampAndMoveItem(dragItem, smoothDragPos, true);
          syncInspectorInputs();
        }

        if (singleCtrlSlot !== -1 && grips[singleCtrlSlot]) {
          const sx = Math.abs(axX[singleCtrlSlot]) > 0.15 ? axX[singleCtrlSlot] : 0;
          const sy = Math.abs(axY[singleCtrlSlot]) > 0.15 ? -axY[singleCtrlSlot] : 0;
          if (sx !== 0) {
            sel.object.rotation.y -= sx * 1.8 * dt;
            syncInspectorInputs();
          }
          if (sy !== 0) {
            const nextScale = Math.max(0.0005, sel.object.scale.x * (1 + sy * 1.2 * dt));
            sel.object.scale.setScalar(nextScale);
            syncInspectorInputs();
            dirty = true;
          }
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
    // 4) IK MODE: Grab Hands, Elbows, Knees, Feet, Head, Hips
    // ------------------------------------------------------------------
    if (ikOn && ikManager && !editOn && hudDragCtrl === -1) {
      let hoveredHandle = null;
      if (ikGrabCtrl === -1) {
        for (let i = 1; i >= 0; i--) {
          if (!ctrlConnected[i] || panelHitCtrl[i]) continue;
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

      for (let i = 0; i < 2; i++) {
        if (!ctrlConnected[i]) continue;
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
          const pull = Math.abs(axY[ikGrabCtrl]) > 0.16 ? -axY[ikGrabCtrl] : 0;
          if (pull !== 0) ikGrabDist = THREE.MathUtils.clamp(ikGrabDist + pull * 2.0 * dt, 0.25, 8.0);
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
    // 5) Trigger + Joystick Time Control
    // ------------------------------------------------------------------
    let timeScrubbing = false;
    const busyManipulating = (dragCtrlIdx !== -1) || twoHandActive || (ikGrabCtrl !== -1) || (hudDragCtrl !== -1);
    if (!busyManipulating) {
      const using0 = ctrlConnected[0] && triggers[0] && !triggers[1] && !panelHitCtrl[0];
      const using1 = ctrlConnected[1] && triggers[1] && !triggers[0] && !panelHitCtrl[1];
      if (using0 || using1) {
        const sIdx = using1 ? 1 : 0;
        const delta = Math.abs(axX[sIdx]) > Math.abs(axY[sIdx]) ? axX[sIdx] : -axY[sIdx];
        if (Math.abs(delta) > 0.16) {
          timeScrubbing = true;
          const cur = getActiveTimeScale();
          let next = cur + delta * 1.45 * dt;
          if (Math.abs(next) < 0.07 && Math.abs(cur) >= 0.07) next = 0;
          setTimeScale(next);
        }
      }
    }

    // ------------------------------------------------------------------
    // 6) VR Locomotion: Right Stick Walks + Turns; Left Stick Walks + Strafes
    // ------------------------------------------------------------------
    const singleCtrlEditing = (singleCtrlSlot !== -1 && editOn && grips[singleCtrlSlot]);
    if (!timeScrubbing && dragCtrlIdx === -1 && ikGrabCtrl === -1 && hudDragCtrl === -1 && !singleCtrlEditing) {
      const xrCam = renderer.xr.getCamera();
      xrCam.getWorldQuaternion(xrHeadQuat);
      forward.set(0, 0, -1).applyQuaternion(xrHeadQuat);
      right.set(1, 0, 0).applyQuaternion(xrHeadQuat);
      right.y = 0;
      right.normalize();

      let moveX = 0, moveZ = 0, moveY = 0, yaw = 0, sprint = 1.0;

      if (singleCtrlSlot !== -1) {
        const sx = Math.abs(axX[singleCtrlSlot]) > 0.14 ? axX[singleCtrlSlot] : 0;
        const sy = Math.abs(axY[singleCtrlSlot]) > 0.14 ? -axY[singleCtrlSlot] : 0;
        if (grips[singleCtrlSlot]) {
          moveX = sx;
          moveY = sy;
        } else {
          moveZ = sy;
          yaw = -sx;
        }
      } else {
        sprint = (grips[0] || grips[1]) ? 2.5 : 1.0;
        // Left stick: walk fwd/back + strafe
        const lx = Math.abs(axX[0]) > 0.12 ? axX[0] : 0;
        const ly = Math.abs(axY[0]) > 0.12 ? -axY[0] : 0;
        // Right stick: ALSO walks fwd/back (or elevates when Grip held) + turns!
        const rx = Math.abs(axX[1]) > 0.14 ? axX[1] : 0;
        const ry = Math.abs(axY[1]) > 0.14 ? -axY[1] : 0;

        moveX = lx;
        if (grips[1]) {
          moveZ = ly;
          moveY = ry;
        } else {
          moveZ = Math.abs(ly) > Math.abs(ry) ? ly : ry;
        }
        yaw = -rx;
      }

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
    // 7) Selection Floor Ring + Fixed Mid-Air Toolbar Redraw
    // ------------------------------------------------------------------
    if (sel && sel.classification !== 'scene' && sel.object.visible) {
      selectionRing.visible = true;
      selectionRing.position.set(sel.object.position.x, sel.object.position.y + 0.015, sel.object.position.z);
      selectionRing.scale.setScalar(Math.max(0.1, sel.object.scale.x));
    } else {
      selectionRing.visible = false;
    }

    if (dirty && hudGroup.visible) redrawPanel();
  }

  return {
    update,
    summonInFrontOfUser,
    markDirty: () => { dirty = true; },
    onSessionStart: () => {
      rayInit[0] = rayInit[1] = false;
      handInit[0] = handInit[1] = false;
      xrFrameCounter = 0;
      needsInitialSummon = true;
      hudDragCtrl = -1;
      dirty = true;
      redrawPanel();
    },
    onSessionEnd: () => {
      hudGroup.visible = false;
      selectionRing.visible = false;
      anchorGroup.visible = false;
      dragCtrlIdx = -1;
      dragItem = null;
      hudDragCtrl = -1;
      twoHandActive = false;
      pinchGestureActive = false;
      if (ikGrabCtrl !== -1) {
        ikManager?.endGrab(ikGrabHandle);
        ikGrabCtrl = -1;
        ikGrabHandle = null;
      }
    }
  };
}