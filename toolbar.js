import * as THREE from 'three';

/**
 * Floating Fixed Mid-Air WebXR Toolbar + Spatial Interactions (VR/AR)
 * - Starts HIDDEN in VR until you tap the circle on your left palm (or press Y/A/X/Stick)
 * - Right B / Left Thumbs-Up / Bottom Button = Instant VR <-> AR Switch
 * - Edit Mode: Always transforms the currently selected model (zero accidental room hijack!)
 * - IK Mode: Grab character IK handles (hands, elbows, knees, feet, head, hips)
 * - Anim Mode: Side trigger (Grip) = Play/Pause, Side trigger + Joystick = Reverse/Scrub Time
 * - Dynamic Scenes: Browse & load/unload scenes from loader.js right inside VR
 * - Unrestricted Free Walking inside scenes
 */
export function createVRToolbar(ctx) {
  const {
    scene,
    renderer,
    camera,
    xrRig,
    ikManager,
    handsSystem,
    dynamicLoader,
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
    getAnimMode,
    setAnimMode,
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
    getXRDisplayMode,
    onToggleXRMode,
    exitVR
  } = ctx;

  // ------------------------------------------------------------------
  // 0. Exact Zero-Lag Viewer Pose Helper (XRFrame -> World Space)
  // ------------------------------------------------------------------
  const lastViewerPos = new THREE.Vector3();
  const lastViewerQuat = new THREE.Quaternion();
  let hasViewerPose = false;
  let latestXrFrame = null;

  const _vpMat = new THREE.Matrix4();
  const _vpPos = new THREE.Vector3();
  const _vpQuat = new THREE.Quaternion();
  const _vpScale = new THREE.Vector3();

  function refreshViewerPose(xrFrame = latestXrFrame) {
    const refSpace = renderer.xr.getReferenceSpace();
    if (xrFrame && refSpace) {
      try {
        const vp = xrFrame.getViewerPose(refSpace);
        if (vp && vp.transform) {
          xrRig.updateMatrixWorld(true);
          _vpMat.fromArray(vp.transform.matrix).premultiply(xrRig.matrixWorld);
          _vpMat.decompose(lastViewerPos, lastViewerQuat, _vpScale);
          hasViewerPose = true;
          return true;
        }
      } catch {}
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
  const ctrlIsHand = [false, false];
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

    ctrl.addEventListener('connected', (e) => {
      ctrlIsHand[idx] = !!e.data?.hand;
      line.visible = !ctrlIsHand[idx];
    });
    ctrl.addEventListener('disconnected', () => {
      ctrlIsHand[idx] = false;
      selectState[idx] = false;
    });

    ctrl.addEventListener('selectstart', () => {
      if (ctrlIsHand[idx]) return;
      selectState[idx] = true;
      onSelectPress(idx);
    });
    ctrl.addEventListener('selectend', () => {
      selectState[idx] = false;
    });
  });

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
  const CH = 540;
  const panelCanvas = document.createElement('canvas');
  panelCanvas.width = CW;
  panelCanvas.height = CH;
  const g = panelCanvas.getContext('2d');

  const panelTex = new THREE.CanvasTexture(panelCanvas);
  panelTex.colorSpace = THREE.SRGBColorSpace;
  panelTex.minFilter = THREE.LinearFilter;

  const PANEL_W = 0.66;
  const PANEL_H = PANEL_W * (CH / CW);

  const panelGroup = new THREE.Group();
  panelGroup.visible = false;
  scene.add(panelGroup);

  const panelMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(PANEL_W, PANEL_H),
    new THREE.MeshBasicMaterial({ map: panelTex, transparent: true, opacity: 0.96, side: THREE.DoubleSide })
  );
  panelGroup.add(panelMesh);

  const HANDLE_W = 0.30;
  const HANDLE_H = 0.036;
  const HANDLE_D = 0.022;
  const dragHandleMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.90
  });
  const dragHandleMesh = new THREE.Mesh(
    new THREE.BoxGeometry(HANDLE_W, HANDLE_H, HANDLE_D),
    dragHandleMat
  );
  dragHandleMesh.position.set(0, -(PANEL_H * 0.5 + 0.032), 0.006);
  panelGroup.add(dragHandleMesh);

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
  let dynIdx = 0;

  let panelDragMode = 'none';
  let panelDragSlot = -1;
  let panelDragPinchSide = null;
  let panelDragDist = 0.56;
  const panelDragOffset = new THREE.Vector3();
  const smoothPanelPos = new THREE.Vector3();

  const buttons = [
    // Row 1: Selection, Class, Edit, IK, Anim, LookAt
    { id: 'prevChar',   x: 24,  y: 56,  w: 68,  h: 50, label: '< Obj',    color: '#1e293b' },
    { id: 'nextChar',   x: 98,  y: 56,  w: 68,  h: 50, label: 'Obj >',    color: '#1e293b' },
    { id: 'cls',        x: 362, y: 56,  w: 132, h: 50, label: 'Class',    color: '#1e293b' },
    { id: 'edit',       x: 500, y: 56,  w: 122, h: 50, label: 'Edit: OFF',color: '#451a03' },
    { id: 'ik',         x: 628, y: 56,  w: 112, h: 50, label: 'IK: OFF',  color: '#1e1b4b' },
    { id: 'anim',       x: 746, y: 56,  w: 126, h: 50, label: 'Anim: OFF',color: '#3b0764' },
    { id: 'lookat',     x: 878, y: 56,  w: 122, h: 50, label: 'Look: ON', color: '#064e3b' },

    // Row 2: Scope, Floor Snap, Center, MP3, Voice, ResetScale
    { id: 'scope',      x: 24,  y: 118, w: 180, h: 48, label: 'Scope',    color: '#312e81' },
    { id: 'collide',    x: 212, y: 118, w: 172, h: 48, label: 'FloorSnap',color: '#0f172a' },
    { id: 'center',     x: 392, y: 118, w: 130, h: 48, label: 'Center',   color: '#1e293b' },
    { id: 'addAudio',   x: 530, y: 118, w: 132, h: 48, label: '+ MP3',    color: '#1e3a8a' },
    { id: 'playAudio',  x: 670, y: 118, w: 150, h: 48, label: 'Voice',    color: '#0f172a' },
    { id: 'resetScale', x: 828, y: 118, w: 172, h: 48, label: '1.0x Size',color: '#1e293b' },

    // Row 3: Time Controls
    { id: 't_rev1',     x: 24,  y: 204, w: 120, h: 54, label: '<< -1x',   color: '#3b0764' },
    { id: 't_revh',     x: 152, y: 204, w: 120, h: 54, label: '< -0.5x',  color: '#3b0764' },
    { id: 't_freeze',   x: 280, y: 204, w: 170, h: 54, label: '|| FREEZE',color: '#7f1d1d' },
    { id: 't_slowq',    x: 458, y: 204, w: 120, h: 54, label: '0.25x',    color: '#1e3a8a' },
    { id: 't_slowh',    x: 586, y: 204, w: 120, h: 54, label: '0.5x',     color: '#1e3a8a' },
    { id: 't_play',     x: 714, y: 204, w: 140, h: 54, label: '> 1.0x',   color: '#14532d' },
    { id: 't_fast',     x: 862, y: 204, w: 138, h: 54, label: '>> 2.0x',  color: '#1e3a8a' },

    // Row 4: Animation Selection, Flip Y & Add Anim
    { id: 'prevClip',   x: 24,  y: 274, w: 92,  h: 50, label: '< Anim',   color: '#1e293b' },
    { id: 'nextClip',   x: 122, y: 274, w: 92,  h: 50, label: 'Anim >',   color: '#1e293b' },
    { id: 'flip',       x: 610, y: 274, w: 128, h: 50, label: 'Flip Y',   color: '#334155' },
    { id: 'addAnim',    x: 746, y: 274, w: 254, h: 50, label: '+ Add Anim', color: '#2563eb' },

    // Row 5: Dynamic Scenes (loader.js)
    { id: 'prevDyn',    x: 24,  y: 338, w: 92,  h: 50, label: '< Dyn',    color: '#1e293b' },
    { id: 'nextDyn',    x: 122, y: 338, w: 92,  h: 50, label: 'Dyn >',    color: '#1e293b' },
    { id: 'loadDyn',    x: 746, y: 338, w: 254, h: 50, label: 'Load Dynamic', color: '#4c1d95' },

    // Row 6: Hide / VR<->AR / Exit
    { id: 'hide',       x: 24,  y: 446, w: 356, h: 60, label: 'Hide HUD (Palm / Y)', color: '#1e293b' },
    { id: 'xrmode',     x: 392, y: 446, w: 280, h: 60, label: 'Switch VR / AR',     color: '#4c1d95' },
    { id: 'exit',       x: 684, y: 446, w: 316, h: 60, label: 'Exit XR',            color: '#7f1d1d' }
  ];

  const _toPanel = new THREE.Vector3();

  function summonInFrontOfUser(toggleIfVisible = false, onlyHideIfNear = false) {
    refreshViewerPose(latestXrFrame);
    const camPos = lastViewerPos;
    const camFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(lastViewerQuat);
    camFwd.y = 0;
    if (camFwd.lengthSq() < 1e-5) camFwd.set(0, 0, -1);
    camFwd.normalize();

    if (toggleIfVisible && toolbarVisible && panelGroup.visible) {
      if (!onlyHideIfNear) {
        toolbarVisible = false;
        panelGroup.visible = false;
        panelDragMode = 'none';
        return;
      }
      _toPanel.subVectors(panelGroup.position, camPos);
      const d = _toPanel.length();
      const inFront = d > 0.05 ? (_toPanel.clone().divideScalar(d).dot(camFwd) > 0.50) : true;
      if (d < 0.90 && inFront) {
        toolbarVisible = false;
        panelGroup.visible = false;
        panelDragMode = 'none';
        return;
      }
    }

    toolbarVisible = true;
    panelGroup.visible = true;
    panelGroup.position.copy(camPos).addScaledVector(camFwd, 0.56);
    panelGroup.position.y = camPos.y - 0.10;
    panelGroup.up.set(0, 1, 0);
    panelGroup.lookAt(camPos.x, camPos.y - 0.04, camPos.z);
    smoothPanelPos.copy(panelGroup.position);
    dirty = true;
    redrawPanel();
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
    const animOn = getAnimMode?.() || false;
    const lookOn = ikManager?.isLookAtEnabled() ?? true;
    const audioInfo = getSelectedAudioInfo ? getSelectedAudioInfo() : null;
    const xrMode = getXRDisplayMode ? getXRDisplayMode() : 'vr';
    const dynScenes = dynamicLoader?.getScenes?.() || [];
    const activeDynId = dynamicLoader?.getActiveId?.() || null;
    if (dynScenes.length > 0) dynIdx = ((dynIdx % dynScenes.length) + dynScenes.length) % dynScenes.length;
    const curDyn = dynScenes[dynIdx] || null;

    g.clearRect(0, 0, CW, CH);
    roundRect(0, 0, CW, CH, 26);
    g.fillStyle = 'rgba(10, 14, 22, 0.94)';
    g.fill();
    g.lineWidth = 3;
    g.strokeStyle = editOn
      ? 'rgba(245, 158, 11, 0.78)'
      : (animOn ? 'rgba(168, 85, 247, 0.78)' : (ikOn ? 'rgba(56, 189, 248, 0.78)' : 'rgba(96, 165, 250, 0.55)'));
    g.stroke();

    g.fillStyle = '#93c5fd';
    g.font = '700 20px system-ui, sans-serif';
    g.fillText('XR TOOLBAR  (GRAB BOTTOM BAR TO MOVE)', 26, 36);

    g.fillStyle = '#94a3b8';
    g.font = '600 18px system-ui, sans-serif';
    g.textAlign = 'right';
    const sceneScale = getContentRoot ? getContentRoot().scale.x : 1.0;
    g.fillText(`Item: ${sel ? sel.object.scale.x.toFixed(2) + 'x' : '--'} | Scene: ${sceneScale.toFixed(2)}x | #${items.length}`, CW - 26, 36);
    g.textAlign = 'left';

    // Selected Item box (Row 1)
    roundRect(172, 56, 184, 50, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    g.fillStyle = sel ? '#f8fafc' : '#64748b';
    g.font = '600 17px system-ui, sans-serif';
    const selLabel = sel ? sel.name : 'No Selection';
    g.fillText(selLabel.slice(0, 15), 182, 87);

    // Speed label
    g.fillStyle = '#cbd5e1';
    g.font = '700 18px system-ui, sans-serif';
    const speedTxt = speed === 0 ? 'FROZEN (0.00x)' : `${speed.toFixed(2)}x`;
    g.fillText(`ANIM SPEED (${scope === 'all' ? 'WHOLE SCENE' : 'SELECTED'}):  ${speedTxt}`, 26, 192);

    // Clip Name box (Row 4)
    roundRect(222, 274, 380, 50, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    const clipName = sel?.clips?.length
      ? `${sel.activeClipIdx + 1}/${sel.clips.length}: ${sel.clips[sel.activeClipIdx]?.name || ''}`
      : (sel?.classification === 'scene' ? 'Static Scene' : 'No Animation Loaded');
    g.fillStyle = sel?.clips?.length ? '#e2e8f0' : '#64748b';
    g.font = '600 17px system-ui, sans-serif';
    g.fillText(clipName.slice(0, 30), 234, 305);

    // Dynamic Scene box (Row 5)
    roundRect(222, 338, 516, 50, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    const dynText = curDyn
      ? `${dynIdx + 1}/${dynScenes.length}: ${curDyn.label}${curDyn.id === activeDynId ? ' [ACTIVE]' : ''}`
      : 'No Dynamic Scenes Registered';
    g.fillStyle = curDyn ? '#e2e8f0' : '#64748b';
    g.font = '600 17px system-ui, sans-serif';
    g.fillText(dynText.slice(0, 42), 234, 369);

    g.fillStyle = '#94a3b8';
    g.font = '500 16px system-ui, sans-serif';
    const modeHint = editOn
      ? 'EDIT ON: Transforms your SELECTED model only (1-Trig Move | 2-Trig Resize+Rot | Grip+Stick Rot/Scale)'
      : animOn
        ? 'ANIM ON: Side Trigger (Grip) / Left Pinch = Play/Pause | + Joystick / Move Left Hand = Reverse Time'
        : ikOn
          ? 'IK ON: Grab Hands, Elbows, Knees, Feet, Head or Hips'
          : 'Walk freely with Joystick | Touch/Grab Meshes | Right B or Left Thumbs-Up = VR<->AR';
    g.fillText(modeHint, 26, 422);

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
      } else if (b.id === 'anim') {
        label = animOn ? 'Anim: ON' : 'Anim: OFF';
        active = animOn;
        activeHex = '#9333ea';
      } else if (b.id === 'lookat') {
        label = lookOn ? 'Look: ON' : 'Look: OFF';
        active = lookOn;
        activeHex = '#15803d';
      } else if (b.id === 'scope') {
        label = scope === 'all' ? 'Scope: ALL' : 'Scope: SELECTED';
        active = scope === 'all';
      } else if (b.id === 'collide') {
        label = isCollisionsEnabled() ? 'Floor: ON' : 'Floor: OFF';
        active = isCollisionsEnabled();
      } else if (b.id === 'playAudio') {
        if (!audioInfo) label = 'No MP3';
        else label = audioInfo.playing ? 'Pause MP3' : 'Play MP3';
        active = !!(audioInfo && audioInfo.playing);
        activeHex = '#15803d';
      } else if (b.id === 'loadDyn') {
        const isLoaded = !!(curDyn && curDyn.id === activeDynId);
        label = isLoaded ? 'Unload Dyn' : 'Load Dynamic';
        active = isLoaded;
        activeHex = '#15803d';
      } else if (b.id === 'xrmode') {
        label = xrMode === 'ar' ? 'Mode: AR -> VR' : 'Mode: VR -> AR';
        active = xrMode === 'ar';
        activeHex = '#0f766e';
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
      g.font = '700 17px system-ui, sans-serif';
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
      case 'edit': setEditMode(!getEditMode()); break;
      case 'ik':
        if (ikManager) ikManager.setIKMode(!ikManager.isIKMode());
        break;
      case 'anim': setAnimMode?.(!getAnimMode?.()); break;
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
        if (!getEditMode()) break;
        const s = getSelected();
        if (s) s.object.scale.setScalar(1.0);
        syncInspectorInputs();
        break;
      }
      case 'prevDyn': {
        const list = dynamicLoader?.getScenes?.() || [];
        if (list.length) dynIdx = (dynIdx - 1 + list.length) % list.length;
        break;
      }
      case 'nextDyn': {
        const list = dynamicLoader?.getScenes?.() || [];
        if (list.length) dynIdx = (dynIdx + 1) % list.length;
        break;
      }
      case 'loadDyn': {
        const list = dynamicLoader?.getScenes?.() || [];
        const sc = list[dynIdx];
        if (sc) {
          if (dynamicLoader.getActiveId() === sc.id) dynamicLoader.unloadActive();
          else dynamicLoader.loadSceneById(sc.id);
        }
        break;
      }
      case 'xrmode':
        onToggleXRMode?.('vr_toolbar');
        break;
      case 'hide':
        toolbarVisible = false;
        panelGroup.visible = false;
        panelDragMode = 'none';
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
      const cutoff = angDelta > 0.06 ? 24 : 14;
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
        return { btn: b, isHandle: false, dist: hits[0].distance, point: hits[0].point.clone() };
      }
    }
    return { btn: null, isHandle: false, dist: hits[0].distance, point: hits[0].point.clone() };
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

  // Computes an anchor point specifically on the selected item in Edit Mode!
  function findAnchorOnSelected(ctrlIdx, sel) {
    getSmoothedWorldRay(ctrlIdx, raycaster.ray);
    if (sel.type === 'GLB' || sel.type === 'PLY') {
      const hits = raycaster.intersectObject(sel.object, true);
      if (hits.length > 0) {
        return { item: sel, dist: hits[0].distance, point: hits[0].point.clone() };
      }
    }
    getItemWorldBox(sel, tmpBox);
    if (sel.isCharacter || sel.classification === 'object') tmpBox.expandByScalar(0.10);
    const boxHit = raycaster.ray.intersectBox(tmpBox, tmpHit);
    if (boxHit) {
      return { item: sel, dist: raycaster.ray.origin.distanceTo(boxHit), point: boxHit.clone() };
    }
    // If ray doesn't intersect selected item's box (e.g., dragging from a distance), anchor at selected item's distance along ray
    const objPos = sel.object.getWorldPosition(tmpHit);
    const dist = THREE.MathUtils.clamp(raycaster.ray.origin.distanceTo(objPos), 0.5, 18.0);
    return { item: sel, dist, point: objPos.clone() };
  }

  function findNonScenePick(ctrlIdx) {
    getSmoothedWorldRay(ctrlIdx, raycaster.ray);
    let bestHit = null;
    for (const item of getItems()) {
      if (!item.object.visible || item.classification === 'scene') continue;
      if (item.type === 'GLB' || item.type === 'PLY') {
        const hits = raycaster.intersectObject(item.object, true);
        if (hits.length > 0 && (!bestHit || hits[0].distance < bestHit.dist)) {
          bestHit = { item, dist: hits[0].distance, point: hits[0].point.clone() };
          continue;
        }
      }
      getItemWorldBox(item, tmpBox);
      tmpBox.expandByScalar(0.06);
      const boxHit = raycaster.ray.intersectBox(tmpBox, tmpHit);
      if (boxHit) {
        const d = raycaster.ray.origin.distanceTo(boxHit);
        if (!bestHit || d < bestHit.dist) bestHit = { item, dist: d, point: boxHit.clone() };
      }
    }
    return bestHit;
  }

  // ------------------------------------------------------------------
  // 4. Interaction State (Edit Mode, IK Mode, Anim Mode)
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

  // Anim Mode controller side-trigger state
  let animGripUsedStick = [false, false];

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

    if (!getEditMode()) {
      getRawWorldRay(ctrlIdx, raycaster.ray);
      for (const it of getItems()) {
        if (it.splatEdits?.poke?.(raycaster.ray.origin, raycaster.ray.direction, 0.36)) break;
      }
      // Outside Edit Mode, tapping a character or object can select it without overriding with the room splat
      if (!ikManager?.isIKMode() && !selectState[1 - ctrlIdx]) {
        const hit = findNonScenePick(ctrlIdx);
        if (hit?.item && hit.item !== getSelected()) {
          selectItem(hit.item);
        }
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

    latestXrFrame = xrFrame || latestXrFrame;
    refreshViewerPose(latestXrFrame);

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
        // Right buttons[5] (B button) is reserved for VR <-> AR switching in hands.js!
        // Use Left Y (slot===0 && buttons[5]), A/X (buttons[4]), or Thumbstick click (buttons[3]) for HUD toggle.
        const toggleBtn = !!(
          gp.buttons?.[4]?.pressed ||
          gp.buttons?.[3]?.pressed ||
          (slot === 0 && gp.buttons?.[5]?.pressed)
        );
        if (toggleBtn && !prevToggleBtn[slot]) {
          summonInFrontOfUser(true, true);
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

    if (!getEditMode() && panelDragMode === 'none') {
      for (let i = 0; i < 2; i++) {
        if (ctrlConnected[i] && triggers[i] && !panelHitCtrl[i]) {
          getRawWorldRay(i, raycaster.ray);
          for (const it of getItems()) {
            it.splatEdits?.poke?.(raycaster.ray.origin, raycaster.ray.direction, 0.14);
          }
        }
      }
    }

    if (panelDragMode === 'none' && toolbarVisible && panelGroup.visible) {
      for (let i = 0; i < 2; i++) {
        if (!ctrlConnected[i]) continue;
        const wantPanelGrab = (triggers[i] || grips[i]) && !(prevTrigger[i] || prevGrip[i]);
        const hitP = panelHitCtrl[i];
        if (wantPanelGrab && hitP && (hitP.isHandle || !hitP.btn)) {
          panelDragMode = 'ctrl';
          panelDragSlot = i;
          panelDragDist = THREE.MathUtils.clamp(panelHitCtrl[i].dist, 0.30, 3.0);
          panelDragOffset.copy(panelGroup.position).sub(panelHitCtrl[i].point);
          smoothPanelPos.copy(panelGroup.position);
          break;
        }
      }
    }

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

    if (panelDragMode === 'ctrl') {
      const i = panelDragSlot;
      if (!ctrlConnected[i] || (!triggers[i] && !grips[i]) || !panelGroup.visible) {
        panelDragMode = 'none';
        panelDragSlot = -1;
      } else {
        getSmoothedWorldRay(i, raycaster.ray);
        const pull = Math.abs(axY[i]) > 0.16 ? -axY[i] : 0;
        if (pull !== 0) panelDragDist = THREE.MathUtils.clamp(panelDragDist + pull * 1.6 * dt, 0.30, 3.0);
        tmpHit.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, panelDragDist).add(panelDragOffset);
        smoothPanelPos.lerp(tmpHit, 1 - Math.exp(-16 * dt));
        panelGroup.position.copy(smoothPanelPos);
        panelGroup.up.set(0, 1, 0);
        panelGroup.lookAt(lastViewerPos.x, lastViewerPos.y - 0.04, lastViewerPos.z);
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
        panelGroup.lookAt(lastViewerPos.x, lastViewerPos.y - 0.04, lastViewerPos.z);
      }
    }

    if (panelDragMode !== 'none') {
      dragHandleMat.color.setHex(0xf59e0b);
    } else if (hoveredHandleBar || isPointNearDragHandle(pinchInfo.rightIndexTip) || isPointNearDragHandle(pinchInfo.leftIndexTip)) {
      dragHandleMat.color.setHex(0x22c55e);
    } else {
      dragHandleMat.color.setHex(0x38bdf8);
    }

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
    const animOn = getAnimMode?.() || false;
    const sel = getSelected();

    // ------------------------------------------------------------------
    // 2) EDIT MODE ONLY: Strictly transforms the SELECTED model!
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
          const smoothK = 1 - Math.exp(-14 * dt);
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
          const anchorHit = findAnchorOnSelected(previewIdx, sel);
          if (anchorHit) {
            anchorGroup.visible = true;
            anchorGroup.position.copy(anchorHit.point);
            anchorGroup.scale.setScalar(THREE.MathUtils.clamp(anchorHit.dist * 0.20, 0.35, 3.0));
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
            // NEVER override selectedItem in Edit Mode — drag the user's selected item!
            const hit = findAnchorOnSelected(i, sel);
            dragCtrlIdx = i;
            dragItem = sel;
            dragDist = Math.max(0.35, hit.dist);
            getSmoothedWorldRay(i, raycaster.ray);
            const rayPt = raycaster.ray.origin.clone().addScaledVector(raycaster.ray.direction, dragDist);
            dragOffset.copy(sel.object.position).sub(rayPt);
            smoothDragPos.copy(sel.object.position);
            dragPosInit = true;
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
            smoothDragPos.lerp(dragTargetPos, 1 - Math.exp(-16 * dt));
          }

          anchorGroup.visible = true;
          anchorGroup.position.copy(smoothDragPos);

          clampAndMoveItem(dragItem, smoothDragPos, true);
          syncInspectorInputs();
        }

        // Single-controller OR Grip + Stick quick Rotate / Scale on selected model
        for (let i = 0; i < 2; i++) {
          if (!ctrlConnected[i] || !grips[i]) continue;
          const sx = Math.abs(axX[i]) > 0.15 ? axX[i] : 0;
          const sy = Math.abs(axY[i]) > 0.15 ? -axY[i] : 0;
          if (sx !== 0) {
            sel.object.rotation.y -= sx * 1.9 * dt;
            syncInspectorInputs();
          }
          if (sy !== 0) {
            const nextScale = Math.max(0.0005, sel.object.scale.x * (1 + sy * 1.3 * dt));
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
    // 3) IK MODE: Ray or Direct-Hand Grab on Character IK Handles
    // ------------------------------------------------------------------
    if (ikOn && ikManager && !editOn && !animOn && panelDragMode === 'none') {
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

    // ------------------------------------------------------------------
    // 4) ANIMATION MODE (Controllers):
    //    - Side Trigger (Grip) tap -> Play / Pause animation
    //    - Side Trigger (Grip) + Joystick -> Reverse / Scrub time
    // ------------------------------------------------------------------
    let animScrubbing = false;
    if (animOn && panelDragMode === 'none') {
      for (let i = 0; i < 2; i++) {
        if (!ctrlConnected[i]) {
          animGripUsedStick[i] = false;
          continue;
        }
        if (grips[i] && !prevGrip[i]) {
          animGripUsedStick[i] = false;
        }
        if (grips[i]) {
          const delta = Math.abs(axX[i]) > Math.abs(axY[i]) ? axX[i] : -axY[i];
          if (Math.abs(delta) > 0.16) {
            animGripUsedStick[i] = true;
            animScrubbing = true;
            const cur = getActiveTimeScale();
            let next = cur + delta * 1.65 * dt;
            if (Math.abs(next) < 0.06 && Math.abs(cur) >= 0.06) next = 0;
            setTimeScale(next);
          }
        } else if (prevGrip[i] && !animGripUsedStick[i]) {
          // Quick tap of side trigger without stick movement toggles Play / Pause
          const cur = getActiveTimeScale();
          setTimeScale(cur === 0 ? 1.0 : 0.0);
        }
      }
    } else {
      animGripUsedStick[0] = animGripUsedStick[1] = false;
    }

    prevTrigger[0] = triggers[0];
    prevTrigger[1] = triggers[1];
    prevGrip[0] = grips[0];
    prevGrip[1] = grips[1];

    // ------------------------------------------------------------------
    // 5) Unrestricted Free Walking Inside & Around Any Scene
    // ------------------------------------------------------------------
    const busyManipulating = (dragCtrlIdx !== -1) || twoHandActive || (ikGrabCtrl !== -1) || (panelDragMode !== 'none') || animScrubbing;
    const editGripBusy = editOn && (grips[0] || grips[1]);
    const animGripBusy = animOn && (grips[0] || grips[1]);

    if (!busyManipulating && !editGripBusy && !animGripBusy) {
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
      }
      if (yaw !== 0) xrRig.rotation.y += yaw * 1.8 * dt;
    }

    // ------------------------------------------------------------------
    // 6) Selection Floor Ring + Fixed Mid-Air Toolbar Redraw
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
      latestXrFrame = null;
      toolbarVisible = false;
      panelGroup.visible = false;
      panelDragMode = 'none';
      dirty = true;
      redrawPanel();
    },
    onSessionEnd: () => {
      toolbarVisible = false;
      panelGroup.visible = false;
      latestXrFrame = null;
      panelDragMode = 'none';
      selectionRing.visible = false;
      anchorGroup.visible = false;
      dragCtrlIdx = -1;
      dragItem = null;
      twoHandActive = false;
      animGripUsedStick[0] = animGripUsedStick[1] = false;
      if (ikGrabCtrl !== -1) {
        ikManager?.endGrab(ikGrabHandle);
        ikGrabCtrl = -1;
        ikGrabHandle = null;
      }
    }
  };
}