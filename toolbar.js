import * as THREE from 'three';

/**
 * Floating WebXR Toolbar + Spatial Interactions (VR/AR)
 * - Floating CanvasTexture HUD (toggle with Y / X / Menu, or Pin to World)
 * - Trigger + Joystick: Freeze (0x), Slow-Mo, Speed Up, Reverse (-2x .. +2x)
 * - Scope Toggle: Selected Character vs Whole Scene
 * - Grab & Drag Characters with Splat Collisions & Scene Boundary Clamping
 * - Two-Hand Resize: Two Triggers, Two Pinches (Hand Tracking), or Two Grips
 * - Select Character & Cycle / Add Animations from VR
 */
export function createVRToolbar(ctx) {
  const {
    scene,
    renderer,
    xrRig,
    getItems,
    getSelected,
    selectItem,
    cycleSelectedCharacter,
    cycleSelectedClip,
    triggerAddAnimForSelected,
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
  // 1. Controllers & Hand Joint Tracking
  // ------------------------------------------------------------------
  const controllers = [renderer.xr.getController(0), renderer.xr.getController(1)];
  const selectState = [false, false];
  const prevToggleBtn = [false, false];
  const rayLines = [];

  const rayGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, 0, -4.0)
  ]);

  controllers.forEach((ctrl, idx) => {
    const mat = new THREE.LineBasicMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.65 });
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

  // ------------------------------------------------------------------
  // 2. Floating 3D CanvasTexture Panel (Zero DOM overhead)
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

  const PANEL_W = 0.64;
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
    // Row 1: Character Selection
    { id: 'prevChar', x: 24,  y: 74,  w: 84,  h: 54, label: '< Char',   color: '#1e293b' },
    { id: 'nextChar', x: 116, y: 74,  w: 84,  h: 54, label: 'Char >',   color: '#1e293b' },
    { id: 'scope',    x: 618, y: 74,  w: 224, h: 54, label: 'Scope',    color: '#312e81' },
    { id: 'pin',      x: 852, y: 74,  w: 148, h: 54, label: 'Pin HUD',  color: '#1e293b' },

    // Row 2: Time Controls (Freeze / Slow-Mo / Reverse)
    { id: 't_rev1',   x: 24,  y: 196, w: 120, h: 64, label: '<< -1x',   color: '#3b0764' },
    { id: 't_revh',   x: 152, y: 196, w: 120, h: 64, label: '< -0.5x',  color: '#3b0764' },
    { id: 't_freeze', x: 280, y: 196, w: 170, h: 64, label: '|| FREEZE',color: '#7f1d1d' },
    { id: 't_slowq',  x: 458, y: 196, w: 120, h: 64, label: '0.25x',    color: '#1e3a8a' },
    { id: 't_slowh',  x: 586, y: 196, w: 120, h: 64, label: '0.5x',     color: '#1e3a8a' },
    { id: 't_play',   x: 714, y: 196, w: 140, h: 64, label: '> 1.0x',   color: '#14532d' },
    { id: 't_fast',   x: 862, y: 196, w: 138, h: 64, label: '>> 2.0x',  color: '#1e3a8a' },

    // Row 3: Animation Selection & Loading
    { id: 'prevClip', x: 24,  y: 334, w: 96,  h: 58, label: '< Anim',   color: '#1e293b' },
    { id: 'nextClip', x: 128, y: 334, w: 96,  h: 58, label: 'Anim >',   color: '#1e293b' },
    { id: 'addAnim',  x: 740, y: 334, w: 260, h: 58, label: '+ Add Anim', color: '#2563eb' },

    // Row 4: Collisions / Placement / Exit
    { id: 'collide',  x: 24,  y: 432, w: 240, h: 68, label: 'Collide',  color: '#0f172a' },
    { id: 'center',   x: 278, y: 432, w: 230, h: 68, label: 'Center Char', color: '#1e293b' },
    { id: 'hide',     x: 522, y: 432, w: 230, h: 68, label: 'Hide HUD', color: '#1e293b' },
    { id: 'exit',     x: 766, y: 432, w: 234, h: 68, label: 'Exit VR',  color: '#7f1d1d' }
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

    // Panel Background
    g.clearRect(0, 0, CW, CH);
    roundRect(0, 0, CW, CH, 28);
    g.fillStyle = 'rgba(10, 14, 22, 0.94)';
    g.fill();
    g.lineWidth = 3;
    g.strokeStyle = 'rgba(96, 165, 250, 0.45)';
    g.stroke();

    // Header bar
    g.fillStyle = '#93c5fd';
    g.font = '700 22px system-ui, sans-serif';
    g.fillText('VR SCENE & ANIMATION TOOLBAR', 26, 44);

    g.fillStyle = '#94a3b8';
    g.font = '600 19px system-ui, sans-serif';
    g.textAlign = 'right';
    g.fillText(`Scale: ${sel ? sel.object.scale.x.toFixed(2) + 'x' : '--'}  |  Items: ${items.length}`, CW - 26, 44);
    g.textAlign = 'left';

    // Selected Character Readout
    roundRect(208, 74, 400, 54, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    g.fillStyle = sel ? '#f8fafc' : '#64748b';
    g.font = '600 21px system-ui, sans-serif';
    const selLabel = sel ? `[${sel.type}] ${sel.name}` : 'No Object Selected';
    g.fillText(selLabel.slice(0, 30), 224, 108);

    // Time Status Bar
    g.fillStyle = '#cbd5e1';
    g.font = '700 20px system-ui, sans-serif';
    const speedTxt = speed === 0 ? 'FROZEN (0.00x)' : `${speed.toFixed(2)}x`;
    g.fillText(`ANIM SPEED (${scope === 'all' ? 'WHOLE SCENE' : 'SELECTED CHAR'}):  ${speedTxt}`, 26, 178);

    // Clip Readout
    roundRect(234, 334, 496, 58, 12);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fill();
    const clipName = sel?.clips?.length
      ? `${sel.activeClipIdx + 1}/${sel.clips.length}: ${sel.clips[sel.activeClipIdx]?.name || ''}`
      : (sel?.type === 'SPLAT' ? 'Splat Environment (No Bone Clips)' : 'No Animation Loaded');
    g.fillStyle = sel?.clips?.length ? '#e2e8f0' : '#64748b';
    g.font = '600 20px system-ui, sans-serif';
    g.fillText(clipName.slice(0, 40), 250, 370);

    // Gesture hint
    g.fillStyle = '#64748b';
    g.font = '500 17px system-ui, sans-serif';
    g.fillText('Tip: Hold Trigger + Stick = Scrub Speed  |  Grip on Char = Drag  |  2 Pinches / 2 Triggers = Resize  |  Y = Toggle HUD', 26, 418);

    // Draw Interactive Buttons
    for (const b of buttons) {
      let label = b.label;
      let fill = b.color;
      let active = false;

      if (b.id === 'scope') {
        label = scope === 'all' ? 'Scope: ALL SCENE' : 'Scope: SELECTED';
        active = scope === 'all';
      } else if (b.id === 'pin') {
        label = pinnedInWorld ? 'Unpin HUD' : 'Pin HUD';
        active = pinnedInWorld;
      } else if (b.id === 'collide') {
        label = isCollisionsEnabled() ? 'Collisions: ON' : 'Collisions: OFF';
        active = isCollisionsEnabled();
      } else if (b.id === 't_freeze') {
        active = speed === 0;
      } else if (b.id === 't_play') {
        active = Math.abs(speed - 1.0) < 0.05;
      } else if (b.id === 't_rev1') {
        active = Math.abs(speed + 1.0) < 0.05;
      }

      if (active) fill = '#2563eb';
      if (hoveredBtnId === b.id) fill = '#3b82f6';

      roundRect(b.x, b.y, b.w, b.h, 12);
      g.fillStyle = fill;
      g.fill();
      g.lineWidth = hoveredBtnId === b.id ? 3 : 1.5;
      g.strokeStyle = hoveredBtnId === b.id ? '#ffffff' : 'rgba(255,255,255,0.22)';
      g.stroke();

      g.fillStyle = '#ffffff';
      g.font = '700 20px system-ui, sans-serif';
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
      case 'scope': setTimeScope(getTimeScope() === 'all' ? 'selected' : 'all'); break;
      case 'pin':
        pinnedInWorld = !pinnedInWorld;
        if (pinnedInWorld) {
          // Detach to world position right where it currently is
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
  // 3. Fast Ray Hit-Testing (Toolbar UI + Character Bounds)
  // ------------------------------------------------------------------
  const raycaster = new THREE.Raycaster();
  const tmpMat4 = new THREE.Matrix4();
  const tmpOrigin = new THREE.Vector3();
  const tmpDir = new THREE.Vector3();
  const tmpBox = new THREE.Box3();
  const tmpHit = new THREE.Vector3();

  function getControllerWorldRay(ctrlIdx, outRay) {
    const c = controllers[ctrlIdx];
    c.updateMatrixWorld(true);
    tmpMat4.identity().extractRotation(c.matrixWorld);
    tmpOrigin.setFromMatrixPosition(c.matrixWorld);
    tmpDir.set(0, 0, -1).applyMatrix4(tmpMat4).normalize();
    outRay.set(tmpOrigin, tmpDir);
    return outRay;
  }

  function testPanelHit(ctrlIdx) {
    if (!toolbarVisible || !panelMesh.visible) return null;
    getControllerWorldRay(ctrlIdx, raycaster.ray);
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

  function findCharacterHitByRay(ctrlIdx) {
    getControllerWorldRay(ctrlIdx, raycaster.ray);
    let bestItem = null;
    let bestDist = Infinity;
    for (const item of getItems()) {
      if (!item.object.visible) continue;
      if (!item.isCharacter) continue;
      getItemWorldBox(item, tmpBox);
      // Slightly generous hit box for easy VR grabbing
      tmpBox.expandByScalar(0.14);
      const hit = raycaster.ray.intersectBox(tmpBox, tmpHit);
      if (hit) {
        const d = raycaster.ray.origin.distanceTo(hit);
        if (d < bestDist) {
          bestDist = d;
          bestItem = { item, dist: d, point: hit.clone() };
        }
      }
    }
    return bestItem;
  }

  // ------------------------------------------------------------------
  // 4. Grab/Drag, Two-Hand Pinch/Trigger Resize & Trigger+Stick Time
  // ------------------------------------------------------------------
  let dragCtrlIdx = -1;
  let dragItem = null;
  let dragDist = 2.0;
  const dragOffset = new THREE.Vector3();

  let resizing = false;
  let resizeStartDist = 0.2;
  let resizeStartScale = 1.0;

  const handPos = [new THREE.Vector3(), new THREE.Vector3()];
  const handPinch = [false, false];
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
    // Selecting a character via Trigger also makes it the active selection
    if (!selectState[1 - ctrlIdx]) {
      const charHit = findCharacterHitByRay(ctrlIdx);
      if (charHit && charHit.item !== getSelected()) {
        selectItem(charHit.item);
      }
    }
  }

  function updateHandPositionsAndPinch(xrFrame) {
    const session = renderer.xr.getSession();
    const refSpace = renderer.xr.getReferenceSpace();
    handPinch[0] = false;
    handPinch[1] = false;

    for (let i = 0; i < 2; i++) {
      controllers[i].updateMatrixWorld(true);
      handPos[i].setFromMatrixPosition(controllers[i].matrixWorld);
    }

    if (!session || !xrFrame || !refSpace) return;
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

  function positionToolbar() {
    if (!toolbarVisible) {
      panelMesh.visible = false;
      return;
    }
    panelMesh.visible = true;
    if (pinnedInWorld) return;

    // Attach to Left Controller (index 0 or handedness left) inside xrRig local space
    const leftCtrl = controllers[0];
    panelMesh.position.copy(leftCtrl.position).add(new THREE.Vector3(0.05, 0.24, -0.06));
    const xrCam = renderer.xr.getCamera();
    panelMesh.lookAt(xrCam.getWorldPosition(p0));
  }

  const forward = new THREE.Vector3();
  const right = new THREE.Vector3();
  const xrHeadQuat = new THREE.Quaternion();
  const dragTargetPos = new THREE.Vector3();

  function update(dt, xrFrame) {
    const session = renderer.xr.getSession();
    if (!session) return;

    updateHandPositionsAndPinch(xrFrame);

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
      // Y / B / Menu button toggles floating toolbar visibility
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

    // 1) Hover highlight on Floating Toolbar
    let nextHover = null;
    for (let i = 1; i >= 0; i--) {
      const hit = testPanelHit(i);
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

    // 2) Two-Hand Resize (Two Triggers OR Two Hand Pinches OR Two Grips)
    const twoTriggersOrPinches = leftTrigger && rightTrigger;
    const twoGrips = leftGrip && rightGrip;
    const sel = getSelected();

    if ((twoTriggersOrPinches || twoGrips) && sel && !testPanelHit(0) && !testPanelHit(1)) {
      const curDist = Math.max(0.04, handPos[0].distanceTo(handPos[1]));
      if (!resizing) {
        resizing = true;
        dragCtrlIdx = -1;
        dragItem = null;
        resizeStartDist = curDist;
        resizeStartScale = sel.object.scale.x;
      } else {
        const nextScale = THREE.MathUtils.clamp(resizeStartScale * (curDist / resizeStartDist), 0.15, 8.0);
        sel.object.scale.setScalar(nextScale);
        if (sel.isCharacter) clampAndMoveItem(sel, sel.object.position, true);
        syncInspectorInputs();
        dirty = true;
      }
    } else {
      resizing = false;

      // 3) Single-Hand Grab & Drag Character (Grip on character, or Trigger-drag on character)
      const grips = [leftGrip, rightGrip];
      for (let i = 0; i < 2; i++) {
        if (grips[i] && !prevGrip[i] && dragCtrlIdx === -1) {
          const hit = findCharacterHitByRay(i);
          if (hit) {
            dragCtrlIdx = i;
            dragItem = hit.item;
            dragDist = Math.max(0.5, hit.dist);
            dragOffset.copy(dragItem.object.position).sub(hit.point);
            selectItem(dragItem);
          } else if (sel && sel.isCharacter) {
            // If pointing near/with grip while character is selected, grab selected at current distance
            const origin = handPos[i];
            dragCtrlIdx = i;
            dragItem = sel;
            dragDist = Math.max(0.8, origin.distanceTo(sel.object.position));
            dragOffset.set(0, 0, 0);
          }
        }
        if (!grips[i] && dragCtrlIdx === i) {
          dragCtrlIdx = -1;
          dragItem = null;
        }
        prevGrip[i] = grips[i];
      }

      if (dragCtrlIdx !== -1 && dragItem) {
        getControllerWorldRay(dragCtrlIdx, raycaster.ray);
        // Optional joystick push/pull distance while dragging
        const pull = dragCtrlIdx === 1 ? -rightAy : -leftAy;
        if (Math.abs(pull) > 0.15) {
          dragDist = THREE.MathUtils.clamp(dragDist + pull * 2.5 * dt, 0.5, 14.0);
        }
        dragTargetPos.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, dragDist).add(dragOffset);
        clampAndMoveItem(dragItem, dragTargetPos, true);
        syncInspectorInputs();
      }
    }

    // 4) Trigger + Joystick Time Control (Freeze / Slow-Mo / Reverse)
    // Active when holding EITHER trigger (and not clicking UI / not 2-hand resizing)
    let timeScrubbing = false;
    const usingLeftTime = leftTrigger && !rightTrigger && !testPanelHit(0);
    const usingRightTime = rightTrigger && !leftTrigger && !testPanelHit(1);

    if (usingLeftTime || usingRightTime) {
      const stickX = usingRightTime ? rightAx : leftAx;
      const stickY = usingRightTime ? -rightAy : -leftAy;
      const delta = Math.abs(stickX) > Math.abs(stickY) ? stickX : stickY;

      if (Math.abs(delta) > 0.14) {
        timeScrubbing = true;
        const cur = getActiveTimeScale();
        let next = cur + delta * 1.45 * dt;
        // Soft magnetic snap near 0.0 (Freeze) and 1.0 (Normal)
        if (Math.abs(next) < 0.07 && Math.abs(cur) >= 0.07) next = 0;
        setTimeScale(next);
      }
    }

    // 5) VR Locomotion (Left Stick Move, Right Stick Turn/Elevate) — disabled while scrubbing time or dragging
    if (!timeScrubbing && dragCtrlIdx === -1) {
      const xrCam = renderer.xr.getCamera();
      xrCam.getWorldQuaternion(xrHeadQuat);
      forward.set(0, 0, -1).applyQuaternion(xrHeadQuat);
      right.set(1, 0, 0).applyQuaternion(xrHeadQuat);
      right.y = 0;
      right.normalize();

      const sprint = (leftGrip || rightGrip) ? 2.5 : 1.0;
      let moveX = Math.abs(leftAx) > 0.12 ? leftAx : 0;
      let moveZ = Math.abs(leftAy) > 0.12 ? -leftAy : 0;
      let yaw = Math.abs(rightAx) > 0.15 ? -rightAx : 0;
      let moveY = Math.abs(rightAy) > 0.15 ? -rightAy : 0;

      if (moveX !== 0 || moveZ !== 0 || moveY !== 0) {
        const speed = 2.1 * sprint * dt;
        xrRig.position.addScaledVector(forward, moveZ * speed);
        xrRig.position.addScaledVector(right, moveX * speed);
        xrRig.position.y += moveY * speed;

        // Keep VR player comfortably inside scene bounds when collisions are ON
        if (isCollisionsEnabled()) {
          const b = getSceneBounds();
          xrRig.position.x = THREE.MathUtils.clamp(xrRig.position.x, b.min.x + 0.3, b.max.x - 0.3);
          xrRig.position.z = THREE.MathUtils.clamp(xrRig.position.z, b.min.z + 0.3, b.max.z - 0.3);
          xrRig.position.y = THREE.MathUtils.clamp(xrRig.position.y, b.min.y - 0.2, b.max.y);
        }
      }
      if (yaw !== 0) xrRig.rotation.y += yaw * 1.8 * dt;
    }

    // 6) Selection Floor Ring + Toolbar Redraw
    if (sel && sel.isCharacter && sel.object.visible) {
      selectionRing.visible = true;
      selectionRing.position.set(sel.object.position.x, sel.object.position.y + 0.015, sel.object.position.z);
      selectionRing.scale.setScalar(Math.max(0.5, sel.object.scale.x));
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
      dirty = true;
      redrawPanel();
    },
    onSessionEnd: () => {
      panelMesh.visible = false;
      selectionRing.visible = false;
      dragCtrlIdx = -1;
      dragItem = null;
      resizing = false;
    }
  };
}
