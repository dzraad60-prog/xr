import * as THREE from 'three';

/**
 * Floating Fixed Mid-Air WebXR Toolbar + Spatial Interactions (VR/AR)
 * - Fixed world-space HUD summoned strictly in front of your headset via Button OR Left-Hand Open Palm
 * - Built-in 3D Drag Handle (grab with Controller Ray OR Bare-Hand Pinch to reposition HUD)
 * - Full Single-Controller fallback (works cleanly with only 1 controller connected)
 * - Edit Mode: OFF = locked; ON = 3D Pointed Anchor + 1-Trigger Move + 2-Trigger Resize & Rotate
 * - Two-Hand Bare Pinch: Pull = Walk Forward (rig-local, zero feedback loop); Spread = Resize Scene
 * - Right Controller Joystick: Walks Forward/Back & Turns
 * - IK Mode (next to Edit): Grab hands, elbows, knees, feet, head, hips via ik.js
 */
export function createVRToolbar(ctx) {
  const {
    scene,
    renderer,
    camera,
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
    flipSelectedOrScene,
    getItemWorldBox,
    getSceneBounds,
    syncInspectorInputs,
    exitVR
  } = ctx;

  // ------------------------------------------------------------------
  // 0. Exact Zero-Lag Viewer Pose Helper (XRFrame -> World Space)
  // ------------------------------------------------------------------
  const lastViewerPos = new THREE.Vector3();
  const lastViewerQuat = new THREE.Quaternion();
  let hasViewerPose = false;
  let pendingInitialSummon = false;

  const _vpMat = new THREE.Matrix4();
  const _vpPos = new THREE.Vector3();
  const _vpQuat = new THREE.Quaternion();
  const _vpScale = new THREE.Vector3();

  function refreshViewerPose(xrFrame) {
    const refSpace = renderer.xr.getReferenceSpace();
    if (xrFrame && refSpace) {
      const vp = xrFrame.getViewerPose(refSpace);
      if (vp && vp.transform) {
        xrRig.updateMatrixWorld(true);
        _vpMat.fromArray(vp.transform.matrix).premultiply(xrRig.matrixWorld);
        _vpMat.decompose(lastViewerPos, lastViewerQuat, _vpScale);
        hasViewerPose = true;
        return true;
      }
    }
    const xrCam = renderer.xr.getCamera();
    if (xrCam) {
      xrCam.updateMatrixWorld(true);
      xrCam.getWorldPosition(_vpPos);
      xrCam.getWorldQuaternion(_vpQuat);
      if (_vpPos.lengthSq() > 1e-6 || !hasViewerPose) {
        lastViewerPos.copy(_vpPos);
        lastViewerQuat.copy(_vpQuat);
      }
    } else if (camera) {
      camera.updateMatrixWorld(true);
      camera.getWorldPosition(lastViewerPos);
      camera.getWorldQuaternion(lastViewerQuat);
    }
    return hasViewerPose;
  }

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
  // 2. Fixed Mid-Air World-Space Panel + Grabbable 3D Drag Handle
  // ------------------------------------------------------------------
  const CW = 1024;
  const CH = 500;
  const panelCanvas = document.createElement('canvas');
  panelCanvas.width = CW;
  panelCanvas.height = CH;
  const g = panelCanvas.getContext('2d');

  const panelTex = new THREE.CanvasTexture(panelCanvas);
  panelTex.colorSpace = THREE.SRGBColorSpace;
  panelTex.minFilter = THREE.LinearFilter;

  const PANEL_W = 0.72;
  const PANEL_H = PANEL_W * (CH / CW);

  const panelGroup = new THREE.Group();
  panelGroup.visible = false;
  scene.add(panelGroup);

  const panelMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(PANEL_W, PANEL_H),
    new THREE.MeshBasicMaterial({ map: panelTex, transparent: true, opacity: 0.96, side: THREE.DoubleSide })
  );
  panelGroup.add(panelMesh);

  // Grabbable 3D Drag Handle Bar below the panel
  const HANDLE_W = 0.32;
  const HANDLE_H = 0.036;
  const HANDLE_D = 0.022;
  const dragHandleMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.88
  });
  const dragHandleMesh = new THREE.Mesh(
    new THREE.BoxGeometry(HANDLE_W, HANDLE_H, HANDLE_D),
    dragHandleMat
  );
  dragHandleMesh.position.set(0, -(PANEL_H * 0.5 + 0.034), 0.006);
  panelGroup.add(dragHandleMesh);

  // Subtle grip dots on the handle
  const gripStrip = new THREE.Mesh(
    new THREE.BoxGeometry(0.14, 0.008, 0.026),
    new THREE.MeshBasicMaterial({ color: 0xe0f2fe })
  );
  dragHandleMesh.add(gripStrip);

  let toolbarVisible = false;
  let dirty = true;
  let hoveredBtnId = null;
  let hoveredHandleBar = false;
  let lastPokePressTime = 0;

  // Panel drag state (controller ray OR bare-hand pinch)
  let panelDragMode = 'none'; // 'none' | 'ctrl' | 'pinch'
  let panelDragSlot = -1;
  let panelDragPinchSide = null;
  let panelDragDist = 0.74;
  const panelDragOffset = new THREE.Vector3();
  const smoothPanelPos = new THREE.Vector3();

  const buttons = [
    // Row 1: Character, Class, Edit, IK, LookAt
    { id: 'prevChar',   x: 24,  y: 58,  w: 74,  h: 52, label: '< Char',   color: '#1e293b' },
    { id: 'nextChar',   x: 104, y: 58,  w: 74,  h: 52, label: 'Char >',   color: '#1e293b' },
    { id: 'cls',        x: 424, y: 58,  w: 146, h: 52, label: 'Class',    color: '#1e293b' },
    { id: 'edit',       x: 578, y: 58,  w: 138, h: 52, label: 'Edit: OFF',color: '#451a03' },
    { id: 'ik',         x: 724, y: 58,  w: 132, h: 52, label: 'IK: OFF',  color: '#1e1b4b' },
    { id: 'lookat',     x: 864, y: 58,  w: 136, h: 52, label: 'LookAt',   color: '#064e3b' },

    // Row 2: Scope, Collide, Center, MP3, Voice, ResetScale
    { id: 'scope',      x: 24,  y: 122, w: 184, h: 50, label: 'Scope',    color: '#312e81' },
    { id: 'collide',    x: 216, y: 122, w: 170, h: 50, label: 'Collide',  color: '#0f172a' },
    { id: 'center',     x: 394, y: 122, w: 136, h: 50, label: 'Center',   color: '#1e293b' },
    { id: 'addAudio',   x: 538, y: 122, w: 136, h: 50, label: '+ MP3',    color: '#1e3a8a' },
    { id: 'playAudio',  x: 682, y: 122, w: 148, h: 50, label: 'Voice',    color: '#0f172a' },
    { id: 'resetScale', x: 838, y: 122, w: 162, h: 50, label: '1.0x Size',color: '#1e293b' },

    // Row 3: Time Controls
    { id: 't_rev1',     x: 24,  y: 218, w: 120, h: 60, label: '<< -1x',   color: '#3b0764' },
    { id: 't_revh',     x: 152, y: 218, w: 120, h: 60, label: '< -0.5x',  color: '#3b0764' },
    { id: 't_freeze',   x: 280, y: 218, w: 170, h: 60, label: '|| FREEZE',color: '#7f1d1d' },
    { id: 't_slowq',    x: 458, y: 218, w: 120, h: 60, label: '0.25x',    color: '#1e3a8a' },
    { id: 't_slowh',    x: 586, y: 218, w: 120, h: 60, label: '0.5x',     color: '#1e3a8a' },
    { id: 't_play',     x: 714, y: 218, w: 140, h: 60, label: '> 1.0x',   color: '#14532d' },
    { id: 't_fast',     x: 862, y: 218, w: 138, h: 60, label: '>> 2.0x',  color: '#1e3a8a' },

    // Row 4: Animation Selection, Flip Y & Add Anim
    { id: 'prevClip',   x: 24,  y: 310, w: 92,  h: 54, label: '< Anim',   color: '#1e293b' },
    { id: 'nextClip',   x: 122, y: 310, w: 92,  h: 54, label: 'Anim >',   color: '#1e293b' },
    { id: 'flip',       x: 610, y: 310, w: 128, h: 54, label: 'Flip Y',   color: '#334155' },
    { id: 'addAnim',    x: 746, y: 310, w: 254, h: 54, label: '+ Add Anim', color: '#2563eb' },

    // Row 5: Hide / Exit
    { id: 'hide',       x: 24,  y: 414, w: 476, h: 60, label: 'Hide HUD (Y / B / Palm)', color: '#1e293b' },
    { id: 'exit',       x: 524, y: 414, w: 476, h: 60, label: 'Exit VR',                  color: '#7f1d1d' }
  ];

  const _toPanel = new THREE.Vector3();

  function summonInFrontOfUser(toggleIfAlreadyNear = false, fromPalm = false) {
    refreshViewerPose(null);
    const camPos = lastViewerPos;
    const camFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(lastViewerQuat);
    camFwd.y = 0;
    if (camFwd.lengthSq() < 1e-5) camFwd.set(0, 0, -1);
    camFwd.normalize();

    if (toolbarVisible && panelGroup.visible) {
      _toPanel.subVectors(panelGroup.position, camPos);
      const d = _toPanel.length();
      const inFront = d > 0.05 ? (_toPanel.clone().divideScalar(d).dot(camFwd) > 0.45) : true;

      if (toggleIfAlreadyNear && d < 1.25 && inFront) {
        toolbarVisible = false;
        panelGroup.visible = false;
        return;
      }
      // If summoned from open palm and it's already comfortably right in front of you, don't jump it
      if (fromPalm && d < 1.20 && inFront) {
        return;
      }
    }

    toolbarVisible = true;
    panelGroup.visible = true;
    panelGroup.position.copy(camPos).addScaledVector(camFwd, 0.74);
    panelGroup.position.y = camPos.y - 0.08;
    panelGroup.up.set(0, 1, 0);
    panelGroup.lookAt(camPos.x, camPos.y - 0.02, camPos.z);
    smoothPanelPos.copy(panelGroup.position);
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
    g.font = '700 21px system-ui, sans-serif';
    g.fillText('VR FIXED TOOLBAR  (GRAB BOTTOM BAR TO MOVE)', 26, 38);

    g.fillStyle = '#94a3b8';
    g.font = '600 18px system-ui, sans-serif';
    g.textAlign = 'right';
    const sceneScale = getContentRoot ? getContentRoot().scale.x : 1.0;
    g.fillText(`Item: ${sel ? sel.object.scale.x.toFixed(2) + 'x' : '--'} | Scene: ${sceneScale.toFixed(2)}x | #${items.length}`, CW - 26, 38);
    g.textAlign = 'left';

    // Selected Readout (x: 186, w: 230)
    roundRect(186, 58, 230, 52, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    g.fillStyle = sel ? '#f8fafc' : '#64748b';
    g.font = '600 18px system-ui, sans-serif';
    const selLabel = sel ? sel.name : 'No Selection';
    g.fillText(selLabel.slice(0, 18), 198, 91);

    // Time Label
    g.fillStyle = '#cbd5e1';
    g.font = '700 19px system-ui, sans-serif';
    const speedTxt = speed === 0 ? 'FROZEN (0.00x)' : `${speed.toFixed(2)}x`;
    g.fillText(`ANIM SPEED (${scope === 'all' ? 'WHOLE SCENE' : 'SELECTED'}):  ${speedTxt}`, 26, 204);

    // Clip Readout (x: 222, w: 380)
    roundRect(222, 310, 380, 54, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    const clipName = sel?.clips?.length
      ? `${sel.activeClipIdx + 1}/${sel.clips.length}: ${sel.clips[sel.activeClipIdx]?.name || ''}`
      : (sel?.classification === 'scene' ? 'Static Scene' : 'No Animation Loaded');
    g.fillStyle = sel?.clips?.length ? '#e2e8f0' : '#64748b';
    g.font = '600 18px system-ui, sans-serif';
    g.fillText(clipName.slice(0, 30), 234, 344);

    // Hint bar
    g.fillStyle = '#94a3b8';
    g.font = '500 16px system-ui, sans-serif';
    const modeHint = editOn
      ? 'EDIT ON: Point Anchor + 1-Trig Move | 2-Trig Resize+Rot | 1-Ctrl Grip+Stick Rot/Scale'
      : ikOn
        ? 'IK ON: Grab Hands, Elbows, Knees, Feet, Head or Hips (Feet stay planted!)'
        : '2-Pinch Pull = Walk Forward | Right Stick = Walk | Left Open Palm = Summon HUD';
    g.fillText(modeHint, 26, 394);

    for (const b of buttons) {
      let label = b.label;
      let fill = b.color;
      let active = false;
      let activeHex = '#2563eb';

      if (b.id === 'cls') {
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
        else label = audioInfo.playing ? 'Pause MP3' : 'Play MP3';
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
      g.font = '700 18px system-ui, sans-serif';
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
      case 'flip': flipSelectedOrScene?.(); break;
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
        panelGroup.visible = false;
        break;
      case 'exit': exitVR(); break;
    }
    dirty = true;
  }

  // ------------------------------------------------------------------
  // 3. Stabilized Controller Rays + Finger Poke + Handle Bar Hit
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

  function testPanelHit(ctrlIdx) {
    if (!toolbarVisible || !panelGroup.visible) return null;
    getRawWorldRay(ctrlIdx, raycaster.ray);

    // Check 3D drag handle first
    const handleHits = raycaster.intersectObject(dragHandleMesh, false);
    if (handleHits.length) {
      return { btn: null, isHandle: true, dist: handleHits[0].distance, point: handleHits[0].point.clone() };
    }

    const hits = raycaster.intersectObject(panelMesh, false);
    if (!hits.length) return null;
    const uv = hits[0].uv;
    if (!uv) return null;
    const cx = uv.x * CW;
    const cy = (1 - uv.y) * CH;
    for (const b of buttons) {
      if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) {
        return { btn: b, isHandle: false, dist: hits[0].distance };
      }
    }
    return { btn: null, isHandle: false, dist: hits[0].distance };
  }

  const _localTip = new THREE.Vector3();
  function testFingerPokeOnPanel(worldTip) {
    if (!toolbarVisible || !panelGroup.visible || !worldTip) return null;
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
      if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) return b;
    }
    return null;
  }

  const _handleWorldPos = new THREE.Vector3();
  function isPointNearDragHandle(worldPos) {
    if (!toolbarVisible || !panelGroup.visible || !worldPos) return false;
    dragHandleMesh.getWorldPosition(_handleWorldPos);
    return worldPos.distanceTo(_handleWorldPos) < 0.16;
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
  // 4. Interaction State (Edit, IK, Two-Hand Pinch Walk/Resize, 1-Controller)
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

  // Bare two-hand pinch walk & resize state (in xrRig-local space!)
  let pinchGestureActive = false;
  const prevPinchMidLocal = new THREE.Vector3();
  let prevPinchSep = 0.2;
  let pinchMode = 'none'; // 'walk' | 'resize' | 'none'
  const _pinchWorldMid = new THREE.Vector3();
  const _pinchLocalMid = new THREE.Vector3();
  const _rigInvQuat = new THREE.Quaternion();
  const _camFwdLocal = new THREE.Vector3();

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

  function onSelectPress(ctrlIdx) {
    if (!renderer.xr.isPresenting) return;
    const uiHit = testPanelHit(ctrlIdx);
    if (uiHit) {
      if (uiHit.btn) handleButtonClick(uiHit.btn.id);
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
  const dragTargetPos = new THREE.Vector3();
  let activePointCtrl = 1;

  function update(dt, xrFrame) {
    const session = renderer.xr.getSession();
    if (!session) return;

    const gotPose = refreshViewerPose(xrFrame);
    if (pendingInitialSummon && gotPose) {
      pendingInitialSummon = false;
      summonInFrontOfUser(false, false);
    }

    updateSmoothedRay(0, dt);
    updateSmoothedRay(1, dt);
    updateControllerHandPositions(dt);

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
          summonInFrontOfUser(true, false);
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

    // 1) Hover & 3D Drag Handle Grabbing for the Fixed Mid-Air Toolbar
    let nextHover = null;
    hoveredHandleBar = false;
    const panelHitCtrl = [
      ctrlConnected[0] ? testPanelHit(0) : null,
      ctrlConnected[1] ? testPanelHit(1) : null
    ];

    for (let i = 1; i >= 0; i--) {
      if (!ctrlConnected[i]) continue;
      const hit = panelHitCtrl[i];
      if (hit) {
        if (hit.isHandle) hoveredHandleBar = true;
        nextHover = hit.btn?.id || null;
        rayLines[i].material.color.setHex(hit.isHandle ? 0xf59e0b : (hit.btn ? 0x22c55e : 0x60a5fa));
        break;
      } else {
        rayLines[i].material.color.setHex(0x60a5fa);
      }
    }

    // Start dragging the toolbar via Controller Ray (Trigger or Grip on Handle Bar)
    if (panelDragMode === 'none' && toolbarVisible && panelGroup.visible) {
      for (let i = 0; i < 2; i++) {
        if (!ctrlConnected[i]) continue;
        const wantPanelGrab = (triggers[i] || grips[i]) && !(prevTrigger[i] || prevGrip[i]);
        if (wantPanelGrab && panelHitCtrl[i]?.isHandle) {
          panelDragMode = 'ctrl';
          panelDragSlot = i;
          panelDragDist = THREE.MathUtils.clamp(panelHitCtrl[i].dist, 0.35, 3.0);
          panelDragOffset.copy(panelGroup.position).sub(panelHitCtrl[i].point);
          smoothPanelPos.copy(panelGroup.position);
          break;
        }
      }
    }

    // Start dragging the toolbar via Bare-Hand Pinch on Handle Bar
    if (panelDragMode === 'none' && toolbarVisible && panelGroup.visible) {
      const checkPinchHandle = (side, active, pinch, pos, tip) => {
        if (!active || !pinch) return false;
        const p = tip || pos;
        if (isPointNearDragHandle(p) || isPointNearDragHandle(pos)) {
          panelDragMode = 'pinch';
          panelDragPinchSide = side;
          panelDragOffset.copy(panelGroup.position).sub(pos);
          smoothPanelPos.copy(panelGroup.position);
          return true;
        }
        return false;
      };
      if (!checkPinchHandle('right', pinchInfo.rightHandTracked, pinchInfo.rightPinch, pinchInfo.rightPos, pinchInfo.rightIndexTip)) {
        checkPinchHandle('left', pinchInfo.leftHandTracked, pinchInfo.leftPinch, pinchInfo.leftPos, pinchInfo.leftIndexTip);
      }
    }

    // Update active toolbar drag
    if (panelDragMode === 'ctrl') {
      const i = panelDragSlot;
      if (!ctrlConnected[i] || (!triggers[i] && !grips[i]) || !panelGroup.visible) {
        panelDragMode = 'none';
        panelDragSlot = -1;
      } else {
        getSmoothedWorldRay(i, raycaster.ray);
        const pull = Math.abs(axY[i]) > 0.16 ? -axY[i] : 0;
        if (pull !== 0) panelDragDist = THREE.MathUtils.clamp(panelDragDist + pull * 1.6 * dt, 0.35, 3.0);
        tmpHit.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, panelDragDist).add(panelDragOffset);
        smoothPanelPos.lerp(tmpHit, 1 - Math.exp(-16 * dt));
        panelGroup.position.copy(smoothPanelPos);
        panelGroup.up.set(0, 1, 0);
        panelGroup.lookAt(lastViewerPos.x, lastViewerPos.y - 0.02, lastViewerPos.z);
      }
    } else if (panelDragMode === 'pinch') {
      const isLeft = panelDragPinchSide === 'left';
      const stillPinch = isLeft ? (pinchInfo.leftHandTracked && pinchInfo.leftPinch) : (pinchInfo.rightHandTracked && pinchInfo.rightPinch);
      const pPos = isLeft ? pinchInfo.leftPos : pinchInfo.rightPos;
      if (!stillPinch || !pPos || !panelGroup.visible) {
        panelDragMode = 'none';
        panelDragPinchSide = null;
      } else {
        tmpHit.copy(pPos).add(panelDragOffset);
        smoothPanelPos.lerp(tmpHit, 1 - Math.exp(-18 * dt));
        panelGroup.position.copy(smoothPanelPos);
        panelGroup.up.set(0, 1, 0);
        panelGroup.lookAt(lastViewerPos.x, lastViewerPos.y - 0.02, lastViewerPos.z);
      }
    }

    // Handle bar highlight color
    if (panelDragMode !== 'none') {
      dragHandleMat.color.setHex(0xf59e0b);
    } else if (hoveredHandleBar || isPointNearDragHandle(pinchInfo.rightIndexTip) || isPointNearDragHandle(pinchInfo.leftIndexTip)) {
      dragHandleMat.color.setHex(0x22c55e);
    } else {
      dragHandleMat.color.setHex(0x38bdf8);
    }

    // Bare hand direct index-finger poke on the fixed mid-air HUD
    if (panelDragMode === 'none' && !nextHover && toolbarVisible && panelGroup.visible) {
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
    // 2) TWO-HAND BARE PINCH GESTURE (Rig-Local Pull = Walk Forward | Spread = Resize)
    // ------------------------------------------------------------------
    const bothBarePinch = pinchInfo.leftHandTracked && pinchInfo.rightHandTracked &&
      pinchInfo.leftPinch && pinchInfo.rightPinch && !editOn && ikGrabCtrl === -1 && panelDragMode === 'none';

    if (bothBarePinch && pinchInfo.leftPos && pinchInfo.rightPos) {
      xrRig.updateMatrixWorld(true);
      _pinchWorldMid.copy(pinchInfo.leftPos).add(pinchInfo.rightPos).multiplyScalar(0.5);
      _pinchLocalMid.copy(_pinchWorldMid);
      xrRig.worldToLocal(_pinchLocalMid);
      const curSep = Math.max(0.04, pinchInfo.leftPos.distanceTo(pinchInfo.rightPos));

      if (!pinchGestureActive) {
        pinchGestureActive = true;
        prevPinchMidLocal.copy(_pinchLocalMid);
        prevPinchSep = curSep;
        pinchMode = 'none';
      } else {
        // Compute headset forward in xrRig-local space AND world space
        forward.set(0, 0, -1).applyQuaternion(lastViewerQuat);
        forward.y = 0;
        if (forward.lengthSq() < 1e-5) forward.set(0, 0, -1);
        forward.normalize();

        _rigInvQuat.copy(xrRig.quaternion).invert();
        _camFwdLocal.copy(forward).applyQuaternion(_rigInvQuat);
        _camFwdLocal.y = 0;
        if (_camFwdLocal.lengthSq() < 1e-5) _camFwdLocal.set(0, 0, -1);
        _camFwdLocal.normalize();

        const sepDelta = curSep - prevPinchSep;
        const localMove = tmpHit.copy(_pinchLocalMid).sub(prevPinchMidLocal);
        const pullAlongFwd = localMove.dot(_camFwdLocal);

        if (pinchMode === 'none') {
          if (Math.abs(sepDelta) > 0.032) {
            pinchMode = 'resize';
          } else if (Math.abs(pullAlongFwd) > 0.014) {
            pinchMode = 'walk';
          }
        }

        if (pinchMode === 'walk') {
          // Pulling hands toward your body (pullAlongFwd < 0) moves xrRig FORWARD!
          const stepDist = THREE.MathUtils.clamp(-pullAlongFwd * 3.6, -0.28, 0.28);
          xrRig.position.addScaledVector(forward, stepDist);
          prevPinchMidLocal.lerp(_pinchLocalMid, 0.45);
          prevPinchSep = THREE.MathUtils.lerp(prevPinchSep, curSep, 0.55);
        } else if (pinchMode === 'resize') {
          const root = getContentRoot?.();
          if (root) {
            const ratio = THREE.MathUtils.clamp(curSep / Math.max(0.04, prevPinchSep), 0.88, 1.14);
            const nextS = Math.max(0.005, root.scale.x * ratio);
            root.scale.setScalar(THREE.MathUtils.lerp(root.scale.x, nextS, 1 - Math.exp(-12 * dt)));
            dirty = true;
          }
          prevPinchSep = THREE.MathUtils.lerp(prevPinchSep, curSep, 0.55);
          prevPinchMidLocal.lerp(_pinchLocalMid, 0.55);
        }
      }
    } else {
      pinchGestureActive = false;
      pinchMode = 'none';
    }

    // ------------------------------------------------------------------
    // 3) EDIT MODE: Pointed Anchor + 1-Trigger Move + 2-Trigger Resize/Rotate
    // ------------------------------------------------------------------
    if (editOn && sel && panelDragMode === 'none') {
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
    if (ikOn && ikManager && !editOn && panelDragMode === 'none') {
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
    const busyManipulating = (dragCtrlIdx !== -1) || twoHandActive || (ikGrabCtrl !== -1) || (panelDragMode !== 'none');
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
    // 6) VR Locomotion (Right Joystick Walks! + Left Joystick + 1-Ctrl Fallback)
    // ------------------------------------------------------------------
    const singleCtrlEditing = (singleCtrlSlot !== -1 && editOn && grips[singleCtrlSlot]);
    if (!timeScrubbing && dragCtrlIdx === -1 && ikGrabCtrl === -1 && panelDragMode === 'none' && !singleCtrlEditing) {
      forward.set(0, 0, -1).applyQuaternion(lastViewerQuat);
      forward.y = 0;
      if (forward.lengthSq() < 1e-5) forward.set(0, 0, -1);
      forward.normalize();

      right.set(1, 0, 0).applyQuaternion(lastViewerQuat);
      right.y = 0;
      if (right.lengthSq() < 1e-5) right.set(1, 0, 0);
      right.normalize();

      let moveX = 0, moveZ = 0, moveY = 0, yaw = 0, sprint = 1.0;

      if (singleCtrlSlot !== -1) {
        // 1-Controller Mode: Stick walks fwd/back & turns; Grip+Stick strafes & elevates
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
        // Dual-Controller Mode:
        // - Left Stick: Strafe X + Walk Fwd/Back (or Left Grip + Left Stick Y = Fly Up/Down)
        // - Right Stick: Walk Fwd/Back (Y) + Turn Yaw (X)
        // - Right Grip: Sprint 2.4x
        sprint = grips[1] ? 2.4 : 1.0;
        const lx = Math.abs(axX[0]) > 0.12 ? axX[0] : 0;
        const ly = Math.abs(axY[0]) > 0.12 ? -axY[0] : 0;
        const rx = Math.abs(axX[1]) > 0.14 ? axX[1] : 0;
        const ry = Math.abs(axY[1]) > 0.12 ? -axY[1] : 0;

        moveX = lx;
        if (grips[0]) {
          moveY = ly;
          moveZ = ry;
        } else {
          moveZ = THREE.MathUtils.clamp(ly + ry, -1.2, 1.2);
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

    if (dirty && panelGroup.visible) redrawPanel();
  }

  return {
    update,
    summonInFrontOfUser,
    markDirty: () => { dirty = true; },
    onSessionStart: () => {
      rayInit[0] = rayInit[1] = false;
      handInit[0] = handInit[1] = false;
      hasViewerPose = false;
      pendingInitialSummon = true;
      panelDragMode = 'none';
      dirty = true;
      redrawPanel();
    },
    onSessionEnd: () => {
      toolbarVisible = false;
      panelGroup.visible = false;
      pendingInitialSummon = false;
      panelDragMode = 'none';
      selectionRing.visible = false;
      anchorGroup.visible = false;
      dragCtrlIdx = -1;
      dragItem = null;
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