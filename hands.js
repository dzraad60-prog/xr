import * as THREE from 'three';

/**
 * WebXR Hand Tracking, Auto-Calibrated Rigged Arms (.glb),
 * Swept Hand/Finger Collisions, Rigid-Body Grab/Squeeze/Throw,
 * Left-Palm HUD Summon & Realistic Character Capsule Touch (VSPLAT + GLB)
 */
export function createHandsSystem(ctx) {
  const {
    scene,
    renderer,
    xrRig,
    ikManager,
    gltfLoader,
    getGLTFLoader,
    getItems,
    getFloorYAt,
    clampAndMoveItem,
    syncInspectorInputs,
    getEditMode,
    onToast,
    onSummonToolbar
  } = ctx;

  let internalGltfLoader = gltfLoader || null;
  async function resolveGltfLoader() {
    if (internalGltfLoader) return internalGltfLoader;
    if (typeof getGLTFLoader === 'function') {
      internalGltfLoader = getGLTFLoader();
      return internalGltfLoader;
    }
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    internalGltfLoader = new GLTFLoader();
    return internalGltfLoader;
  }

  // ------------------------------------------------------------------
  // 0. Exact Zero-Lag Viewer Head Pose (XRFrame -> World Space)
  // ------------------------------------------------------------------
  const headPoseWorld = {
    pos: new THREE.Vector3(),
    quat: new THREE.Quaternion(),
    valid: false
  };
  const _vpMat = new THREE.Matrix4();
  const _vpScale = new THREE.Vector3();

  function refreshViewerHeadPose(xrFrame) {
    const refSpace = renderer.xr.getReferenceSpace();
    if (xrFrame && refSpace) {
      const vp = xrFrame.getViewerPose(refSpace);
      if (vp && vp.transform) {
        xrRig.updateMatrixWorld(true);
        _vpMat.fromArray(vp.transform.matrix).premultiply(xrRig.matrixWorld);
        _vpMat.decompose(headPoseWorld.pos, headPoseWorld.quat, _vpScale);
        headPoseWorld.valid = true;
        return;
      }
    }
    const xrCam = renderer.xr.getCamera();
    if (xrCam) {
      xrCam.updateMatrixWorld(true);
      xrCam.getWorldPosition(headPoseWorld.pos);
      xrCam.getWorldQuaternion(headPoseWorld.quat);
      if (headPoseWorld.pos.lengthSq() > 1e-6) headPoseWorld.valid = true;
    }
  }

  // ------------------------------------------------------------------
  // 1. WebXR Joint Maps & Procedural Fallback Visuals
  // ------------------------------------------------------------------
  const XR_JOINT_NAMES = [
    'wrist',
    'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
    'index-finger-metacarpal', 'index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate', 'index-finger-phalanx-distal', 'index-finger-tip',
    'middle-finger-metacarpal', 'middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate', 'middle-finger-phalanx-distal', 'middle-finger-tip',
    'ring-finger-metacarpal', 'ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate', 'ring-finger-phalanx-distal', 'ring-finger-tip',
    'pinky-finger-metacarpal', 'pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate', 'pinky-finger-phalanx-distal', 'pinky-finger-tip'
  ];

  const XR_CHAINS_4 = {
    thumb:  ['thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip'],
    index:  ['index-finger-metacarpal', 'index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate', 'index-finger-phalanx-distal', 'index-finger-tip'],
    middle: ['middle-finger-metacarpal', 'middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate', 'middle-finger-phalanx-distal', 'middle-finger-tip'],
    ring:   ['ring-finger-metacarpal', 'ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate', 'ring-finger-phalanx-distal', 'ring-finger-tip'],
    pinky:  ['pinky-finger-metacarpal', 'pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate', 'pinky-finger-phalanx-distal', 'pinky-finger-tip']
  };

  function makeHandSlot() {
    return {
      active: false,
      wristPos: new THREE.Vector3(),
      wristQuat: new THREE.Quaternion(),
      joints: new Map(),
      pinching: false
    };
  }
  const handSlots = { left: makeHandSlot(), right: makeHandSlot() };

  // Fallback joint spheres (shown when no arms.glb is loaded and bare hands are tracked)
  const procHandGroup = new THREE.Group();
  scene.add(procHandGroup);
  const jointGeo = new THREE.SphereGeometry(0.0065, 8, 8);
  const procVisuals = { left: new Map(), right: new Map() };
  for (const side of ['left', 'right']) {
    const mat = new THREE.MeshBasicMaterial({
      color: side === 'left' ? 0x38bdf8 : 0x60a5fa,
      transparent: true,
      opacity: 0.72
    });
    for (const jn of XR_JOINT_NAMES) {
      const m = new THREE.Mesh(jointGeo, mat);
      m.visible = false;
      if (jn === 'wrist') m.scale.setScalar(1.5);
      procHandGroup.add(m);
      procVisuals[side].set(jn, m);
    }
  }

  // Left-palm HUD summon feedback ring
  const palmRingMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.85,
    depthTest: false
  });
  const palmRingMesh = new THREE.Mesh(new THREE.RingGeometry(0.022, 0.032, 28), palmRingMat);
  palmRingMesh.visible = false;
  palmRingMesh.renderOrder = 998;
  scene.add(palmRingMesh);

  // Controller fallback touch state
  const ctrlTouchState = {
    left: { prevPos: new THREE.Vector3(), init: false, vel: new THREE.Vector3(), delta: new THREE.Vector3() },
    right: { prevPos: new THREE.Vector3(), init: false, vel: new THREE.Vector3(), delta: new THREE.Vector3() }
  };

  const armState = {
    enabled: true,
    loaded: false,
    loading: false,
    root: null,
    sideMeshes: { left: [], right: [] },
    rigs: { left: null, right: null },
    hasConnectedTorso: false,
    torsoShoulderLocalMid: new THREE.Vector3(0, 1.35, 0),
    bodyYaw: 0,
    yawInit: false,
    trackWatch: {
      left: { lastPos: new THREE.Vector3(), lastQuat: new THREE.Quaternion(), staleFrames: 0, lostFrames: 0 },
      right: { lastPos: new THREE.Vector3(), lastQuat: new THREE.Quaternion(), staleFrames: 0, lostFrames: 0 }
    },
    smoothRaw: {
      left: { init: false, pos: new THREE.Vector3(), quat: new THREE.Quaternion() },
      right: { init: false, pos: new THREE.Vector3(), quat: new THREE.Quaternion() }
    },
    smoothCurl: {
      left: { init: false, curl: 0, thumbIndexDist: 1 },
      right: { init: false, curl: 0, thumbIndexDist: 1 }
    },
    smoothFingers: { left: {}, right: {} },
    heldFingerAngles: { left: {}, right: {} },
    virtualWrist: { left: new THREE.Vector3(), right: new THREE.Vector3() },
    prevVirtualWrist: { left: new THREE.Vector3(), right: new THREE.Vector3() },
    prevWQuat: { left: new THREE.Quaternion(), right: new THREE.Quaternion() },
    virtualInit: { left: false, right: false },
    handVel: { left: new THREE.Vector3(), right: new THREE.Vector3() },
    handDelta: { left: new THREE.Vector3(), right: new THREE.Vector3() },
    prevRealWrist: { left: new THREE.Vector3(), right: new THREE.Vector3() },
    prevInit: { left: false, right: false },
    localPads: { left: null, right: null },
    fingerAngles: { left: {}, right: {} },
    fingerGuards: { left: [], right: [] },
    guardTTL: { left: 0, right: 0 },
    curlGrab: {
      left: {
        item: null, mode: 'power', relPos: new THREE.Vector3(), relQuat: new THREE.Quaternion(),
        grabOffset: new THREE.Vector3(), grabTime: 0, grabBlend: 0, releaseFrames: 0,
        lastReleasedItem: null, lastReleasedTime: 0, history: []
      },
      right: {
        item: null, mode: 'power', relPos: new THREE.Vector3(), relQuat: new THREE.Quaternion(),
        grabOffset: new THREE.Vector3(), grabTime: 0, grabBlend: 0, releaseFrames: 0,
        lastReleasedItem: null, lastReleasedTime: 0, history: []
      }
    },
    squeezedItems: new Map(),
    palmSummonTimer: 0,
    lastPalmSummonTime: 0
  };

  // ------------------------------------------------------------------
  // 2. Adaptive Micro-Jitter Filters
  // ------------------------------------------------------------------
  function adaptiveFilterAngle(prevVal, targetVal, dt, minHz = 15, maxHz = 72) {
    if (prevVal === undefined || !Number.isFinite(prevVal)) return targetVal;
    const diff = targetVal - prevVal;
    const speed = Math.abs(diff) / Math.max(0.004, dt);
    const hz = THREE.MathUtils.lerp(minHz, maxHz, THREE.MathUtils.clamp((speed - 0.12) / 3.2, 0, 1));
    const alpha = 1.0 - Math.exp(-Math.max(0.004, dt) * hz);
    return prevVal + diff * alpha;
  }

  function adaptiveFilterDir(prevDir, targetDir, dt, minHz = 16, maxHz = 76) {
    if (!prevDir || prevDir.lengthSq() < 1e-6) return targetDir.clone().normalize();
    const ang = prevDir.angleTo(targetDir);
    const speed = ang / Math.max(0.004, dt);
    const hz = THREE.MathUtils.lerp(minHz, maxHz, THREE.MathUtils.clamp((speed - 0.10) / 3.0, 0, 1));
    const alpha = 1.0 - Math.exp(-Math.max(0.004, dt) * hz);
    prevDir.lerp(targetDir, alpha);
    if (prevDir.lengthSq() < 1e-8) prevDir.copy(targetDir);
    return prevDir.normalize();
  }

  // ------------------------------------------------------------------
  // 3. WebXR Hand Joint Extraction (With Pinch Hysteresis)
  // ------------------------------------------------------------------
  const _jPos = new THREE.Vector3();
  const _jQuat = new THREE.Quaternion();
  const _rigQuat = new THREE.Quaternion();

  function refreshHandSlotsFromXR(xrFrame) {
    const prevPinch = { left: handSlots.left.pinching, right: handSlots.right.pinching };
    handSlots.left.active = false;
    handSlots.right.active = false;
    handSlots.left.pinching = false;
    handSlots.right.pinching = false;

    const session = renderer.xr.getSession();
    const refSpace = renderer.xr.getReferenceSpace();
    if (!session || !xrFrame || !refSpace) return;

    xrRig.updateMatrixWorld(true);
    xrRig.getWorldQuaternion(_rigQuat);

    for (const src of session.inputSources) {
      if (!src.hand) continue;
      const side = src.handedness === 'left' ? 'left' : (src.handedness === 'right' ? 'right' : null);
      if (!side) continue;

      const slot = handSlots[side];
      const wristJoint = src.hand.get('wrist');
      const indexTip = src.hand.get('index-finger-tip');
      const thumbTip = src.hand.get('thumb-tip');
      if (!wristJoint || !indexTip || !thumbTip) continue;

      const wp = xrFrame.getJointPose(wristJoint, refSpace);
      const ip = xrFrame.getJointPose(indexTip, refSpace);
      const tp = xrFrame.getJointPose(thumbTip, refSpace);
      if (!wp || !ip || !tp) continue;

      slot.active = true;
      for (const jName of XR_JOINT_NAMES) {
        const jObj = src.hand.get(jName);
        if (!jObj) continue;
        const pose = xrFrame.getJointPose(jObj, refSpace);
        if (!pose) continue;
        _jPos.set(pose.transform.position.x, pose.transform.position.y, pose.transform.position.z)
          .applyMatrix4(xrRig.matrixWorld);
        _jQuat.set(pose.transform.orientation.x, pose.transform.orientation.y, pose.transform.orientation.z, pose.transform.orientation.w)
          .premultiply(_rigQuat);

        let rec = slot.joints.get(jName);
        if (!rec) {
          rec = { pos: new THREE.Vector3(), quat: new THREE.Quaternion() };
          slot.joints.set(jName, rec);
        }
        rec.pos.copy(_jPos);
        rec.quat.copy(_jQuat);
      }

      const wRec = slot.joints.get('wrist');
      if (wRec) {
        slot.wristPos.copy(wRec.pos);
        slot.wristQuat.copy(wRec.quat);
      }

      const tRec = slot.joints.get('thumb-tip');
      const iRec = slot.joints.get('index-finger-tip');
      if (tRec && iRec) {
        const d = tRec.pos.distanceTo(iRec.pos);
        slot.pinching = prevPinch[side] ? (d < 0.052) : (d < 0.035);
      }
    }
  }

  function isHandActivelyTracked(side) {
    const slot = handSlots[side];
    if (!armState.enabled || !slot?.active) {
      armState.trackWatch[side].lostFrames++;
      armState.smoothRaw[side].init = false;
      armState.smoothCurl[side].init = false;
      return false;
    }
    const w = armState.trackWatch[side];
    const posDelta = slot.wristPos.distanceToSquared(w.lastPos);
    const quatDelta = 1.0 - Math.abs(slot.wristQuat.dot(w.lastQuat));
    w.lastPos.copy(slot.wristPos);
    w.lastQuat.copy(slot.wristQuat);

    if (posDelta < 1e-10 && quatDelta < 1e-9) w.staleFrames++;
    else w.staleFrames = 0;

    if (w.staleFrames > 10) {
      w.lostFrames++;
      armState.smoothRaw[side].init = false;
      armState.smoothCurl[side].init = false;
      return false;
    }
    w.lostFrames = 0;
    return true;
  }

  function updateFilteredWristPose(side, dt, outPos, outQuat) {
    const slot = handSlots[side];
    outPos.copy(slot.wristPos);
    outQuat.copy(slot.wristQuat);

    const sr = armState.smoothRaw[side];
    if (!sr.init) {
      sr.pos.copy(outPos);
      sr.quat.copy(outQuat);
      sr.init = true;
      return;
    }

    const dist = sr.pos.distanceTo(outPos);
    const ang = sr.quat.angleTo(outQuat);
    const speed = dist / Math.max(0.004, dt);
    const angSpeed = ang / Math.max(0.004, dt);

    const posHz = THREE.MathUtils.lerp(18, 92, THREE.MathUtils.clamp((speed - 0.014) / 0.24, 0, 1));
    const rotHz = THREE.MathUtils.lerp(16, 88, THREE.MathUtils.clamp((angSpeed - 0.18) / 2.6, 0, 1));
    const aPos = 1.0 - Math.exp(-Math.max(0.004, dt) * posHz);
    const aRot = 1.0 - Math.exp(-Math.max(0.004, dt) * rotHz);

    sr.pos.lerp(outPos, aPos);
    sr.quat.slerp(outQuat, aRot);
    outPos.copy(sr.pos);
    outQuat.copy(sr.quat);
  }

  // ------------------------------------------------------------------
  // 4. Lightweight Surface Collider for Rigid-Body 'object' Items
  // ------------------------------------------------------------------
  const _cBox = new THREE.Box3();
  const _cBoxPt = new THREE.Vector3();
  const _cWPos = new THREE.Vector3();
  const _cLocalPt = new THREE.Vector3();
  const _cInvMat = new THREE.Matrix4();

  function buildItemCollider(item) {
    const obj = item.object;
    obj.updateMatrixWorld(true);
    _cBox.setFromObject(obj);
    const sz = new THREE.Vector3();
    _cBox.getSize(sz);
    const broadR = _cBox.isEmpty() ? 0.18 : Math.max(0.06, sz.length() * 0.5);
    const mass = THREE.MathUtils.clamp(0.4 + sz.x * sz.y * sz.z * 14, 0.35, 16.0);

    const meshParts = [];
    obj.traverse((m) => {
      if (m.isMesh && m.geometry) {
        if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
        if (m.geometry.boundingBox && !m.geometry.boundingBox.isEmpty()) {
          meshParts.push({ mesh: m, localBox: m.geometry.boundingBox.clone() });
        }
      }
    });

    item._handCollider = { broadR, mass, meshParts, ts: performance.now() };
    if (item.physics) item.physics.mass = mass;
    return item._handCollider;
  }

  function getItemCollider(item) {
    if (!item._handCollider || performance.now() - item._handCollider.ts > 1500) {
      return buildItemCollider(item);
    }
    return item._handCollider;
  }

  function invalidateItemCollider(item) {
    if (item) item._handCollider = null;
  }

  function getObjectMinY(item) {
    item.object.updateMatrixWorld(true);
    _cBox.setFromObject(item.object);
    return _cBox.isEmpty() ? item.object.position.y : _cBox.min.y;
  }

  function getObjectWorldCenter(item, out) {
    item.object.updateMatrixWorld(true);
    _cBox.setFromObject(item.object);
    return _cBox.isEmpty() ? item.object.getWorldPosition(out) : _cBox.getCenter(out);
  }

  function testObjectContactFast(probePtW, probeRadius, item, outHit) {
    const col = getItemCollider(item);
    if (col.meshParts.length > 0) {
      let bestPen = 0;
      for (let i = 0; i < col.meshParts.length; i++) {
        const part = col.meshParts[i];
        part.mesh.updateMatrixWorld(true);
        _cInvMat.copy(part.mesh.matrixWorld).invert();
        _cLocalPt.copy(probePtW).applyMatrix4(_cInvMat);

        const sx = part.mesh.matrixWorld.elements[0] ** 2 + part.mesh.matrixWorld.elements[1] ** 2 + part.mesh.matrixWorld.elements[2] ** 2;
        const avgScale = Math.max(0.01, Math.sqrt(sx));
        const localR = probeRadius / avgScale;

        part.localBox.clampPoint(_cLocalPt, _cBoxPt);
        const dSq = _cLocalPt.distanceToSquared(_cBoxPt);
        if (dSq < localR * localR) {
          const d = Math.sqrt(dSq);
          const pen = (localR - d) * avgScale;
          if (pen > bestPen) {
            bestPen = pen;
            outHit.point.copy(_cBoxPt).applyMatrix4(part.mesh.matrixWorld);
            if (d > 1e-5) {
              outHit.normal.subVectors(_cLocalPt, _cBoxPt).divideScalar(d)
                .transformDirection(part.mesh.matrixWorld).normalize();
            } else {
              outHit.normal.set(0, 1, 0);
            }
            outHit.pen = pen;
          }
        }
      }
      return bestPen > 0;
    }

    _cBox.setFromObject(item.object);
    if (_cBox.isEmpty()) return false;
    _cBox.clampPoint(probePtW, _cBoxPt);
    const dSq = probePtW.distanceToSquared(_cBoxPt);
    if (dSq >= probeRadius * probeRadius) return false;
    const d = Math.sqrt(dSq);
    outHit.point.copy(_cBoxPt);
    if (d > 1e-5) outHit.normal.subVectors(probePtW, _cBoxPt).divideScalar(d);
    else outHit.normal.set(0, 1, 0);
    outHit.pen = probeRadius - d;
    return true;
  }

  function getRigidObjectItems() {
    return getItems().filter((it) => it.object.visible && it.classification === 'object');
  }

  // ------------------------------------------------------------------
  // 5. Rigid-Body Spin, Torque, Gravity & Throw Physics ('object' class)
  // ------------------------------------------------------------------
  const hitTmp = { point: new THREE.Vector3(), normal: new THREE.Vector3(), pen: 0, item: null };
  const tmpCenter = new THREE.Vector3();
  const tmpTorque = new THREE.Vector3();
  const tmpRotQ = new THREE.Quaternion();
  const tmpAxis = new THREE.Vector3();

  function addObjectSpin(item, contactPtW, deltaVel) {
    if (!item?.physics) return;
    const col = getItemCollider(item);
    const R = THREE.MathUtils.clamp(col.broadR * 0.72, 0.04, 0.65);
    getObjectWorldCenter(item, tmpCenter);
    const r = contactPtW.clone().sub(tmpCenter);
    if (r.lengthSq() < (R * 0.14) ** 2) return;

    tmpTorque.crossVectors(r, deltaVel);
    const invInertia = 1.0 / (0.65 * R * R);
    tmpTorque.multiplyScalar(invInertia);
    if (tmpTorque.lengthSq() < 1e-4) return;

    item.physics.angVel.addScaledVector(tmpTorque, 0.58);
    if (item.physics.angVel.length() > 12) item.physics.angVel.setLength(12);
  }

  function stepObjectPhysics(dt) {
    const objItems = getRigidObjectItems();
    for (let i = 0; i < objItems.length; i++) {
      const item = objItems[i];
      if (!item.physics) {
        item.physics = { vel: new THREE.Vector3(), angVel: new THREE.Vector3(), gravity: true, enabled: true, mass: 1.5 };
      }
      if (item.isHeld) continue;

      const p = item.physics;
      const floorY = getFloorYAt ? getFloorYAt(item.object.position.x, item.object.position.z) : 0;

      if (p.angVel.lengthSq() > 0.0004) {
        const speed = p.angVel.length();
        tmpAxis.copy(p.angVel).divideScalar(speed);
        tmpRotQ.setFromAxisAngle(tmpAxis, speed * dt);
        item.object.quaternion.premultiply(tmpRotQ).normalize();
        item.object.updateMatrixWorld(true);
      }

      const minY = getObjectMinY(item);
      if (minY > floorY + 0.004 || p.vel.y > 0.02 || p.vel.x * p.vel.x + p.vel.z * p.vel.z > 0.0005) {
        p.vel.y -= 9.81 * dt;
        item.object.position.addScaledVector(p.vel, dt);
        const newMinY = getObjectMinY(item);
        if (newMinY < floorY) {
          item.object.position.y += (floorY - newMinY);
          if (p.vel.y < -0.6) p.vel.y = -p.vel.y * 0.28;
          else p.vel.y = 0;
          p.vel.x *= Math.exp(-dt * 7.5);
          p.vel.z *= Math.exp(-dt * 7.5);
          p.angVel.multiplyScalar(Math.exp(-dt * 9.0));
        } else {
          p.vel.multiplyScalar(Math.exp(-dt * 0.4));
          p.angVel.multiplyScalar(Math.exp(-dt * 1.8));
        }
        clampAndMoveItem(item, item.object.position, false);
        syncInspectorInputs();
      } else {
        p.vel.set(0, 0, 0);
        p.angVel.multiplyScalar(Math.exp(-dt * 8.0));
      }
    }
  }

  function applyContactPhysics(item, hit, vHand, handDelta, compliance, dt, gentleGrab = false) {
    if (item.isHeld) return hit.pen;
    const intoObj = hit.normal.clone().negate();
    const effCompliance = gentleGrab ? Math.min(compliance, 0.38) : compliance;
    const pushAmt = hit.pen * effCompliance;
    item.object.position.addScaledVector(intoObj, pushAmt);

    const floorY = getFloorYAt ? getFloorYAt(item.object.position.x, item.object.position.z) : 0;
    const minY = getObjectMinY(item);
    let resisted = 0;
    if (minY < floorY) {
      const lift = floorY - minY;
      item.object.position.y += lift;
      resisted = Math.max(0, lift * hit.normal.y);
    }

    const backToHand = hit.pen * (1.0 - effCompliance) + resisted;
    const p = item.physics;
    if (p) {
      const vHandInto = vHand.dot(intoObj);
      const vObjInto = p.vel.dot(intoObj);
      if (vHandInto > vObjInto) {
        const dv = Math.min(8.5, (vHandInto - vObjInto) * Math.min(1.0, effCompliance * (gentleGrab ? 0.45 : 1.12)));
        if (dv > 0.004) {
          p.vel.addScaledVector(intoObj, dv);
          addObjectSpin(item, hit.point, intoObj.clone().multiplyScalar(dv));
        }
      }
      if (intoObj.y > 0.35 && vHand.y >= p.vel.y - 0.25) {
        const grip = THREE.MathUtils.clamp((intoObj.y - 0.30) * 1.4, 0, 1);
        const tangentDelta = handDelta.clone().addScaledVector(intoObj, -handDelta.dot(intoObj));
        if (tangentDelta.lengthSq() > 1e-9) {
          item.object.position.addScaledVector(tangentDelta, grip * effCompliance * 0.90);
        }
      }
    }
    return backToHand;
  }

  function applyThrowVelocityFromHistory(item, history) {
    if (!item?.physics || !history || history.length < 2) return;
    const now = performance.now();
    const recent = history.filter((h) => now - h.t < 115);
    const pts = recent.length >= 2 ? recent : history.slice(-2);

    let bestVel = new THREE.Vector3();
    let bestLenSq = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const dtSeg = Math.max(0.014, (pts[pts.length - 1].t - pts[i].t) * 0.001);
      const v = pts[pts.length - 1].p.clone().sub(pts[i].p).divideScalar(dtSeg);
      if (v.lengthSq() > bestLenSq) {
        bestLenSq = v.lengthSq();
        bestVel = v;
      }
    }
    if (bestVel.length() > 14.0) bestVel.setLength(14.0);
    if (bestVel.lengthSq() > 0.03) item.physics.vel.copy(bestVel);

    const first = pts[0], last = pts[pts.length - 1];
    const spanT = Math.max(0.016, (last.t - first.t) * 0.001);
    if (last.q && first.q) {
      const dq = last.q.clone().multiply(first.q.clone().invert());
      if (dq.w < 0) dq.set(-dq.x, -dq.y, -dq.z, -dq.w);
      const angle = 2 * Math.acos(THREE.MathUtils.clamp(dq.w, -1, 1));
      if (angle > 0.015) {
        const s = Math.sqrt(Math.max(1e-8, 1 - dq.w * dq.w));
        item.physics.angVel.set(dq.x / s, dq.y / s, dq.z / s).multiplyScalar(Math.min(10, angle / spanT));
      }
    }
  }

  function releaseCurlGrab(side, withThrow = true) {
    const g = armState.curlGrab[side];
    const item = g.item;
    armState.heldFingerAngles[side] = {};
    if (!item) return;

    g.item = null;
    g.releaseFrames = 0;
    g.grabBlend = 0;
    g.lastReleasedItem = item;
    g.lastReleasedTime = performance.now();
    g.grabOffset.set(0, 0, 0);
    item.isHeld = false;
    item.heldBy = null;

    if (withThrow) applyThrowVelocityFromHistory(item, g.history);
    g.history.length = 0;
  }

  function releaseSqueezedItem(item, withThrow = false) {
    const rec = armState.squeezedItems.get(item);
    if (!rec) return;
    armState.squeezedItems.delete(item);
    if (item.heldBy === 'vr_arm_squeeze') {
      item.isHeld = false;
      item.heldBy = null;
    }
    if (withThrow) applyThrowVelocityFromHistory(item, rec.history);
  }

  // ------------------------------------------------------------------
  // 6. Curl Analysis & Anatomical Left-Palm HUD Summon
  // ------------------------------------------------------------------
  const _palmV1 = new THREE.Vector3();
  const _palmV2 = new THREE.Vector3();
  const _palmNormal = new THREE.Vector3();
  const _toHead = new THREE.Vector3();

  function computeAngleCurl(slot, wristPos, wristQuat) {
    const palmFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(wristQuat);
    const palmDown = new THREE.Vector3(0, -1, 0).applyQuaternion(wristQuat);
    const palmCenter = wristPos.clone().addScaledVector(palmFwd, 0.062).addScaledVector(palmDown, 0.015);

    // Anatomical palm normal using metacarpals (works reliably across all WebXR runtimes)
    const jW = slot.joints.get('wrist');
    const jIdxM = slot.joints.get('index-finger-metacarpal');
    const jPnkM = slot.joints.get('pinky-finger-metacarpal');
    const jMidM = slot.joints.get('middle-finger-metacarpal');
    if (jW && jIdxM && jPnkM) {
      _palmV1.subVectors(jIdxM.pos, jW.pos);
      _palmV2.subVectors(jPnkM.pos, jW.pos);
      _palmNormal.crossVectors(_palmV1, _palmV2);
      if (_palmNormal.lengthSq() > 1e-6) {
        _palmNormal.normalize();
        if (jMidM) palmCenter.copy(jMidM.pos);
      } else {
        _palmNormal.copy(palmDown);
      }
    } else {
      _palmNormal.copy(palmDown);
    }

    let sum = 0, cnt = 0;
    const vPalm = new THREE.Vector3(), vFing = new THREE.Vector3();

    for (const fName of ['index', 'middle', 'ring']) {
      const jm = slot.joints.get(fName + '-finger-metacarpal') || slot.joints.get('wrist');
      const jp = slot.joints.get(fName + '-finger-phalanx-proximal');
      const jt = slot.joints.get(fName + '-finger-tip');
      if (!jm || !jp || !jt) continue;
      vPalm.subVectors(jp.pos, jm.pos).normalize();
      vFing.subVectors(jt.pos, jp.pos).normalize();
      sum += THREE.MathUtils.clamp((0.86 - vPalm.dot(vFing)) / 1.12, 0, 1);
      cnt++;
    }

    let thumbIndexDist = 1.0;
    const jThumb = slot.joints.get('thumb-tip');
    const jIndex = slot.joints.get('index-finger-tip');
    if (jThumb && jIndex) thumbIndexDist = jThumb.pos.distanceTo(jIndex.pos);

    return {
      curl: cnt ? sum / cnt : 0,
      thumbIndexDist,
      palmCenter,
      palmFwd,
      palmDown,
      palmNormal: _palmNormal.clone()
    };
  }

  function checkLeftPalmSummon(leftPose, dt) {
    if (!leftPose || !headPoseWorld.valid || armState.curlGrab.left.item) {
      armState.palmSummonTimer = 0;
      palmRingMesh.visible = false;
      return;
    }

    _toHead.subVectors(headPoseWorld.pos, leftPose.palmCenter);
    const dist = _toHead.length();
    if (dist < 0.14 || dist > 0.95) {
      armState.palmSummonTimer = 0;
      palmRingMesh.visible = false;
      return;
    }
    _toHead.divideScalar(dist);

    // Check anatomical left palm normal (or fallback palmDown) facing toward your eyes
    const normalDot = Math.max(leftPose.palmNormal.dot(_toHead), leftPose.palmDown.dot(_toHead));
    const palmFacingHead = normalDot > 0.48;
    const handIsOpen = leftPose.curl < 0.24 && leftPose.thumbIndexDist > 0.040;

    if (palmFacingHead && handIsOpen) {
      armState.palmSummonTimer += dt;
      const prog = THREE.MathUtils.clamp(armState.palmSummonTimer / 0.25, 0, 1);

      palmRingMesh.visible = true;
      palmRingMesh.position.copy(leftPose.palmCenter).addScaledVector(_toHead, 0.025);
      palmRingMesh.lookAt(headPoseWorld.pos);
      palmRingMesh.scale.setScalar(0.75 + prog * 0.45);
      palmRingMat.color.setHex(prog > 0.85 ? 0x22c55e : 0x38bdf8);

      const now = performance.now();
      if (armState.palmSummonTimer >= 0.25 && now - armState.lastPalmSummonTime > 1200) {
        armState.lastPalmSummonTime = now;
        armState.palmSummonTimer = 0;
        onSummonToolbar?.();
      }
    } else {
      armState.palmSummonTimer = Math.max(0, armState.palmSummonTimer - dt * 2.5);
      palmRingMesh.visible = false;
    }
  }

  // ------------------------------------------------------------------
  // 7. Swept Hand & Controller Collision (Rigid Objects + Characters)
  // ------------------------------------------------------------------
  function buildHandProbeSet(qW, guards) {
    const palmFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(qW);
    const palmDown = new THREE.Vector3(0, -1, 0).applyQuaternion(qW);
    const palmSide = new THREE.Vector3(1, 0, 0).applyQuaternion(qW);

    const probes = [
      { off: palmFwd.clone().multiplyScalar(-0.18), r: 0.026, isForearm: true },
      { off: palmFwd.clone().multiplyScalar(-0.11), r: 0.023, isForearm: true },
      { off: new THREE.Vector3(0, 0, 0), r: 0.024, isForearm: false },
      { off: palmFwd.clone().multiplyScalar(0.048).addScaledVector(palmDown, 0.008), r: 0.024, isForearm: false },
      { off: palmFwd.clone().multiplyScalar(0.045).addScaledVector(palmSide, 0.028).addScaledVector(palmDown, 0.006), r: 0.018, isForearm: false },
      { off: palmFwd.clone().multiplyScalar(0.045).addScaledVector(palmSide, -0.028).addScaledVector(palmDown, 0.006), r: 0.018, isForearm: false },
      { off: palmFwd.clone().multiplyScalar(0.082), r: 0.017, isForearm: false }
    ];

    if (guards && guards.length) {
      for (let i = 0; i < guards.length; i++) {
        probes.push({ off: guards[i].localOffset.clone().applyQuaternion(qW), r: guards[i].r, isForearm: false });
      }
    }
    return probes;
  }

  const _capClosest = new THREE.Vector3();
  const _capDiff = new THREE.Vector3();
  const _segVec = new THREE.Vector3();
  const _ptVec = new THREE.Vector3();
  function closestOnSeg(p, a, b, out) {
    _segVec.subVectors(b, a);
    const l2 = _segVec.lengthSq();
    if (l2 < 1e-8) return out.copy(a);
    return out.copy(a).addScaledVector(_segVec, THREE.MathUtils.clamp(_ptVec.subVectors(p, a).dot(_segVec) / l2, 0, 1));
  }

  function gatherCharacterCapsules() {
    if (!ikManager?.getCharacterBodyCapsules) return [];
    const caps = [];
    for (const item of getItems()) {
      if (item.classification === 'character' && item.object.visible) {
        const c = ikManager.getCharacterBodyCapsules(item);
        for (let k = 0; k < c.length; k++) caps.push(c[k]);
      }
    }
    return caps;
  }

  function resolveSweptHandObstacles(side, prevVW, vW, prevQW, qW, objectCandidates, charCapsules, guards, vHand, handDelta, subDt, gentleGrab) {
    const probesCurr = buildHandProbeSet(qW, guards);
    const probeW = new THREE.Vector3();
    const contacts = new Map();
    const floorY = getFloorYAt ? getFloorYAt(vW.x, vW.z) : 0;

    for (let iter = 0; iter < 2; iter++) {
      for (let pi = 0; pi < probesCurr.length; pi++) {
        probeW.copy(vW).add(probesCurr[pi].off);
        if (probeW.y < floorY + probesCurr[pi].r) {
          vW.y += (floorY + probesCurr[pi].r) - probeW.y;
        }
      }

      if (charCapsules.length > 0 && !getEditMode()) {
        for (let ci = 0; ci < charCapsules.length; ci++) {
          const cap = charCapsules[ci];
          for (let pi = 2; pi < probesCurr.length; pi++) {
            const hp = probesCurr[pi];
            probeW.copy(vW).add(hp.off);
            closestOnSeg(probeW, cap.a, cap.b, _capClosest);
            _capDiff.subVectors(probeW, _capClosest);
            const needR = cap.r + hp.r + 0.012;
            const dSq = _capDiff.lengthSq();
            if (dSq < needR * needR && dSq > 1e-8) {
              const d = Math.sqrt(dSq);
              const pen = needR - d;
              const nrm = _capDiff.divideScalar(d);
              ikManager.collideVRHandWithCharacter(cap.item, cap.part, _capClosest, vHand, handDelta, subDt, nrm, pen);
              vW.addScaledVector(nrm, Math.min(0.028, pen * 0.72));
            }
          }
        }
      }

      for (let ei = 0; ei < objectCandidates.length; ei++) {
        const item = objectCandidates[ei];
        const col = getItemCollider(item);
        item.object.getWorldPosition(_cWPos);
        const maxReach = col.broadR + 0.35;
        if (vW.distanceToSquared(_cWPos) > maxReach * maxReach) continue;

        const compliance = THREE.MathUtils.clamp(1.6 / (1.6 + col.mass), 0.10, 0.90);
        for (let pi = 0; pi < probesCurr.length; pi++) {
          const hp = probesCurr[pi];
          probeW.copy(vW).add(hp.off);
          if (testObjectContactFast(probeW, hp.r, item, hitTmp)) {
            if (!hp.isForearm) {
              const prev = contacts.get(item);
              if (!prev || hitTmp.pen > prev.pen) {
                contacts.set(item, { point: hitTmp.point.clone(), normal: hitTmp.normal.clone(), pen: hitTmp.pen });
              }
            }
            const backToHand = applyContactPhysics(item, hitTmp, vHand, iter === 0 ? handDelta : zeroVecTmp, compliance, subDt, gentleGrab);
            vW.addScaledVector(hitTmp.normal, Math.min(0.032, backToHand * (gentleGrab ? 0.45 : 0.85) + 0.0001));
          }
        }
      }
    }
    return contacts;
  }

  // Controller touch against character capsules (using real XR inputSource handedness & grip poses!)
  const _ctrlWorldPos = new THREE.Vector3();
  const _ctrlMat = new THREE.Matrix4();

  function stepControllerCharacterTouch(xrFrame, leftHandActive, rightHandActive, dt) {
    if (getEditMode() || !ikManager?.getCharacterBodyCapsules) return;
    const session = renderer.xr.getSession();
    const refSpace = renderer.xr.getReferenceSpace();
    if (!session || !xrFrame || !refSpace) return;

    const charCapsules = gatherCharacterCapsules();
    if (!charCapsules.length) return;

    xrRig.updateMatrixWorld(true);

    for (const src of session.inputSources) {
      if (src.hand) continue;
      const side = src.handedness === 'left' ? 'left' : (src.handedness === 'right' ? 'right' : null);
      if (!side) continue;
      if ((side === 'left' && leftHandActive) || (side === 'right' && rightHandActive)) {
        ctrlTouchState[side].init = false;
        continue;
      }

      const space = src.gripSpace || src.targetRaySpace;
      if (!space) continue;
      const pose = xrFrame.getPose(space, refSpace);
      if (!pose) continue;

      _ctrlMat.fromArray(pose.transform.matrix).premultiply(xrRig.matrixWorld);
      _ctrlWorldPos.setFromMatrixPosition(_ctrlMat);

      const st = ctrlTouchState[side];
      if (!st.init) {
        st.prevPos.copy(_ctrlWorldPos);
        st.vel.set(0, 0, 0);
        st.delta.set(0, 0, 0);
        st.init = true;
        continue;
      }
      st.delta.subVectors(_ctrlWorldPos, st.prevPos);
      st.vel.copy(st.delta).divideScalar(Math.max(0.005, dt));
      if (st.vel.lengthSq() > 100) st.vel.setLength(10);
      st.prevPos.copy(_ctrlWorldPos);

      for (let ci = 0; ci < charCapsules.length; ci++) {
        const cap = charCapsules[ci];
        closestOnSeg(_ctrlWorldPos, cap.a, cap.b, _capClosest);
        _capDiff.subVectors(_ctrlWorldPos, _capClosest);
        const needR = cap.r + 0.080;
        const dSq = _capDiff.lengthSq();
        if (dSq < needR * needR && dSq > 1e-8) {
          const d = Math.sqrt(dSq);
          const pen = needR - d;
          const nrm = _capDiff.divideScalar(d);
          ikManager.collideVRHandWithCharacter(cap.item, cap.part, _capClosest, st.vel, st.delta, dt, nrm, pen);
        }
      }
    }
  }

  function findClosestHandToObjectHit(vW, qW, guards, item, extraRadius) {
    const probes = buildHandProbeSet(qW, guards);
    const probeW = new THREE.Vector3();
    let bestPen = 0, bestHit = null;
    for (let pi = 3; pi < probes.length; pi++) {
      probeW.copy(vW).add(probes[pi].off);
      if (testObjectContactFast(probeW, probes[pi].r + extraRadius, item, hitTmp)) {
        if (hitTmp.pen > bestPen) {
          bestPen = hitTmp.pen;
          bestHit = { point: hitTmp.point.clone(), normal: hitTmp.normal.clone(), pen: hitTmp.pen };
        }
      }
    }
    return bestHit;
  }

  function extractTwistAroundAxis(dq, axis) {
    const proj = dq.x * axis.x + dq.y * axis.y + dq.z * axis.z;
    const len = Math.hypot(proj, dq.w);
    if (len < 1e-8) return 0;
    let ang = 2 * Math.atan2(proj / len, dq.w / len);
    while (ang > Math.PI) ang -= Math.PI * 2;
    while (ang < -Math.PI) ang += Math.PI * 2;
    return ang;
  }

  function clampWristTether(vW, realW, maxDist) {
    const diff = vW.clone().sub(realW);
    const dSq = diff.lengthSq();
    if (dSq > maxDist * maxDist) {
      diff.multiplyScalar(maxDist / Math.sqrt(dSq));
      vW.copy(realW).add(diff);
    }
  }

  const zeroVecTmp = new THREE.Vector3();

  function stepPhysicsHands(leftActive, rightActive, dt) {
    const realPose = {};
    for (const [side, active] of [['left', leftActive], ['right', rightActive]]) {
      const slot = handSlots[side];
      if (!active) {
        if (armState.curlGrab[side].item && armState.trackWatch[side].lostFrames > 6) releaseCurlGrab(side, false);
        armState.prevInit[side] = false;
        armState.virtualInit[side] = false;
        armState.fingerGuards[side].length = 0;
        armState.guardTTL[side] = 0;
        armState.localPads[side] = null;
        armState.handDelta[side].set(0, 0, 0);
        if (armState.rigs[side]) armState.rigs[side].hasPrevForeRoll = false;
        continue;
      }

      const wPos = new THREE.Vector3(), wQuat = new THREE.Quaternion();
      updateFilteredWristPose(side, dt, wPos, wQuat);

      if (!armState.prevInit[side]) {
        armState.prevRealWrist[side].copy(wPos);
        armState.handVel[side].set(0, 0, 0);
        armState.handDelta[side].set(0, 0, 0);
        armState.prevInit[side] = true;
      } else {
        armState.handDelta[side].subVectors(wPos, armState.prevRealWrist[side]);
        armState.handVel[side].copy(armState.handDelta[side]).divideScalar(Math.max(0.005, dt));
        if (armState.handVel[side].lengthSq() > 144) armState.handVel[side].setLength(12);
        armState.prevRealWrist[side].copy(wPos);
      }

      if (!armState.virtualInit[side]) {
        armState.virtualWrist[side].copy(wPos);
        armState.prevVirtualWrist[side].copy(wPos);
        armState.prevWQuat[side].copy(wQuat);
        armState.virtualInit[side] = true;
      } else {
        armState.prevVirtualWrist[side].copy(armState.virtualWrist[side]);
      }

      const rawCurl = computeAngleCurl(slot, armState.virtualWrist[side], wQuat);
      const sc = armState.smoothCurl[side];
      if (!sc.init) {
        sc.curl = rawCurl.curl;
        sc.thumbIndexDist = rawCurl.thumbIndexDist;
        sc.init = true;
      } else {
        const aC = 1.0 - Math.exp(-Math.max(0.004, dt) * 26.0);
        sc.curl += (rawCurl.curl - sc.curl) * aC;
        sc.thumbIndexDist += (rawCurl.thumbIndexDist - sc.thumbIndexDist) * aC;
      }

      realPose[side] = {
        slot, wPos, wQuat, vWrist: armState.virtualWrist[side],
        palmCenter: rawCurl.palmCenter, palmFwd: rawCurl.palmFwd,
        palmDown: rawCurl.palmDown, palmNormal: rawCurl.palmNormal,
        curl: sc.curl, thumbIndexDist: sc.thumbIndexDist
      };
    }

    if (realPose.left) checkLeftPalmSummon(realPose.left, dt);
    else palmRingMesh.visible = false;

    const objItems = getRigidObjectItems();
    const charCapsules = gatherCharacterCapsules();
    const inEdit = getEditMode?.() || false;

    // 1) Active One-Hand Grab ('object' class)
    for (const side of ['left', 'right']) {
      const g = armState.curlGrab[side];
      const rp = realPose[side];
      if (!g.item) continue;
      if (!rp || g.item.classification !== 'object' || !g.item.object.parent) {
        releaseCurlGrab(side, false);
        continue;
      }

      const isPinching = rp.slot.pinching || rp.thumbIndexDist < 0.038;
      let shouldRelease = false;
      if (g.mode === 'pinch') {
        if (!rp.slot.pinching && rp.thumbIndexDist > 0.070 && rp.curl < 0.16) shouldRelease = true;
      } else {
        if (rp.curl < 0.08 && !isPinching) shouldRelease = true;
      }

      if (shouldRelease) { releaseCurlGrab(side, true); continue; }

      g.grabBlend = Math.min(1.0, (g.grabBlend || 0) + dt * 16.0);
      g.grabOffset.multiplyScalar(Math.exp(-Math.max(0.004, dt) * 9.0));
      rp.vWrist.copy(rp.wPos).add(g.grabOffset);

      if (g.item.physics) {
        g.item.physics.vel.set(0, 0, 0);
        g.item.physics.angVel.set(0, 0, 0);
      }

      const targetPos = g.relPos.clone().applyQuaternion(rp.wQuat).add(rp.vWrist);
      const targetQuat = rp.wQuat.clone().multiply(g.relQuat).normalize();
      const followAlpha = g.grabBlend < 1.0 ? (1.0 - Math.exp(-dt * 28.0)) : (1.0 - Math.exp(-dt * 54.0));
      g.item.object.position.lerp(targetPos, followAlpha);
      g.item.object.quaternion.slerp(targetQuat, followAlpha).normalize();
      g.item.object.updateMatrixWorld(true);

      const floorY = getFloorYAt ? getFloorYAt(g.item.object.position.x, g.item.object.position.z) : 0;
      const minY = getObjectMinY(g.item);
      if (minY < floorY) g.item.object.position.y += (floorY - minY);

      rp.palmCenter.copy(rp.vWrist).addScaledVector(rp.palmFwd, 0.062).addScaledVector(rp.palmDown, 0.015);
      g.history.push({ p: g.item.object.position.clone(), q: g.item.object.quaternion.clone(), t: performance.now() });
      if (g.history.length > 8) g.history.shift();
    }

    // 2) Active Two-Hand Squeeze / Cradle Hold ('object' class)
    const activeSqueezedNow = new Set();
    for (const [item, rec] of Array.from(armState.squeezedItems.entries())) {
      if (!item.object.parent || item.classification !== 'object' || !realPose.left || !realPose.right || item.heldBy !== 'vr_arm_squeeze') {
        releaseSqueezedItem(item, false);
        continue;
      }

      const rpL = realPose.left, rpR = realPose.right;
      const curSep = rpL.wPos.distanceTo(rpR.wPos);
      const nearL = findClosestHandToObjectHit(rpL.wPos, rpL.wQuat, armState.fingerGuards.left, item, 0.030);
      const nearR = findClosestHandToObjectHit(rpR.wPos, rpR.wQuat, armState.fingerGuards.right, item, 0.030);

      if (curSep > rec.restSep + 0.05 || !nearL || !nearR) {
        rec.releaseFrames++;
        if (rec.releaseFrames >= 4) { releaseSqueezedItem(item, true); continue; }
      } else rec.releaseFrames = 0;

      const rawAxis = rpR.wPos.clone().sub(rpL.wPos);
      if (rawAxis.lengthSq() > 1e-4) {
        rawAxis.normalize();
        const curAxis = adaptiveFilterDir(rec.prevAxis.clone(), rawAxis, dt, 18, 65);
        const dqAxis = new THREE.Quaternion().setFromUnitVectors(rec.prevAxis, curAxis);
        const dQL = rpL.wQuat.clone().multiply(rec.prevWristQL.clone().invert());
        const dQR = rpR.wQuat.clone().multiply(rec.prevWristQR.clone().invert());
        const roll = 0.5 * (extractTwistAroundAxis(dQL, curAxis) + extractTwistAroundAxis(dQR, curAxis));
        const dqRoll = new THREE.Quaternion().setFromAxisAngle(curAxis, roll);
        item.object.quaternion.premultiply(dqAxis).premultiply(dqRoll).normalize();
        rec.prevAxis.copy(curAxis);
      }
      rec.prevWristQL.copy(rpL.wQuat);
      rec.prevWristQR.copy(rpR.wQuat);

      const midReal = rpL.wPos.clone().add(rpR.wPos).multiplyScalar(0.5);
      const midLocalRot = rec.relL.clone().add(rec.relR).multiplyScalar(0.5).applyQuaternion(item.object.quaternion);
      item.object.position.copy(midReal).sub(midLocalRot);
      item.object.updateMatrixWorld(true);

      const lockedL = rec.relL.clone().applyQuaternion(item.object.quaternion).add(item.object.position);
      const lockedR = rec.relR.clone().applyQuaternion(item.object.quaternion).add(item.object.position);
      rpL.vWrist.copy(lockedL);
      rpR.vWrist.copy(lockedR);
      clampWristTether(rpL.vWrist, rpL.wPos, 0.18);
      clampWristTether(rpR.vWrist, rpR.wPos, 0.18);

      rec.history.push({ p: item.object.position.clone(), q: item.object.quaternion.clone(), t: performance.now() });
      if (rec.history.length > 8) rec.history.shift();
      activeSqueezedNow.add(item);
    }

    // 3) Unified Continuous Swept Hand Obstacles (Rigid Objects + Characters)
    const entContacts = new Map();
    const stepPrevPos = new THREE.Vector3();
    const stepPrevQ = new THREE.Quaternion();
    const stepCurrQ = new THREE.Quaternion();

    for (const side of ['left', 'right']) {
      const rp = realPose[side];
      if (!rp || armState.curlGrab[side].item) continue;

      const isClosingSlowly = (rp.curl > 0.14 && rp.curl < 0.72) || rp.slot.pinching || rp.thumbIndexDist < 0.046;
      const gentleGrab = isClosingSlowly && armState.handVel[side].lengthSq() < 0.35;
      const candidates = objItems.filter((it) => !it.isHeld && !activeSqueezedNow.has(it));

      const deltaToReal = rp.wPos.clone().sub(rp.vWrist);
      const distMove = deltaToReal.length();
      const angMove = armState.prevWQuat[side].angleTo(rp.wQuat);
      const steps = Math.max(1, Math.min(14, Math.ceil(Math.max(distMove, angMove * 0.14) / 0.008)));
      const subHandDelta = armState.handDelta[side].clone().divideScalar(steps);
      const subDt = dt / steps;

      stepCurrQ.copy(armState.prevWQuat[side]);
      for (let s = 0; s < steps; s++) {
        stepPrevPos.copy(rp.vWrist);
        stepPrevQ.copy(stepCurrQ);
        rp.vWrist.addScaledVector(deltaToReal, 1 / steps);
        stepCurrQ.slerpQuaternions(armState.prevWQuat[side], rp.wQuat, (s + 1) / steps);

        const stepContacts = resolveSweptHandObstacles(
          side, stepPrevPos, rp.vWrist, stepPrevQ, stepCurrQ,
          candidates, charCapsules, armState.fingerGuards[side], armState.handVel[side], subHandDelta, subDt, gentleGrab
        );

        for (const [it, hit] of stepContacts.entries()) {
          if (!entContacts.has(it)) entContacts.set(it, {});
          const prev = entContacts.get(it)[side];
          if (!prev || hit.pen > prev.pen) entContacts.get(it)[side] = hit;
        }
      }

      clampWristTether(rp.vWrist, rp.wPos, 0.16);
      rp.palmCenter.copy(rp.vWrist).addScaledVector(rp.palmFwd, 0.062).addScaledVector(rp.palmDown, 0.015);
    }

    // 4) Initiate Two-Hand Squeeze Hold on Rigid 'object' items
    if (!inEdit && realPose.left && realPose.right && !armState.curlGrab.left.item && !armState.curlGrab.right.item) {
      const rpL = realPose.left, rpR = realPose.right;
      const realSep = rpL.wPos.distanceTo(rpR.wPos);
      if (realSep > 0.03) {
        for (const item of objItems) {
          if (item.isHeld || armState.squeezedItems.has(item)) continue;
          const col = getItemCollider(item);
          item.object.getWorldPosition(_cWPos);
          if (rpL.vWrist.distanceToSquared(_cWPos) > (col.broadR + 0.25) ** 2) continue;
          if (rpR.vWrist.distanceToSquared(_cWPos) > (col.broadR + 0.25) ** 2) continue;

          const pair = entContacts.get(item);
          const cL = pair?.left || findClosestHandToObjectHit(rpL.vWrist, rpL.wQuat, armState.fingerGuards.left, item, 0.008);
          const cR = pair?.right || findClosestHandToObjectHit(rpR.vWrist, rpR.wQuat, armState.fingerGuards.right, item, 0.008);
          if (!cL || !cR) continue;

          const opposed = -cL.normal.dot(cR.normal) > 0.15;
          const dualLift = (-cL.normal.y > 0.28) && (-cR.normal.y > 0.28);
          if (!opposed && !dualLift) continue;

          const invEntQ = item.object.quaternion.clone().invert();
          const ax = rpR.wPos.clone().sub(rpL.wPos).normalize();
          armState.squeezedItems.set(item, {
            restSep: realSep,
            relL: rpL.vWrist.clone().sub(item.object.position).applyQuaternion(invEntQ),
            relR: rpR.vWrist.clone().sub(item.object.position).applyQuaternion(invEntQ),
            prevAxis: ax,
            prevWristQL: rpL.wQuat.clone(),
            prevWristQR: rpR.wQuat.clone(),
            releaseFrames: 0,
            history: [{ p: item.object.position.clone(), q: item.object.quaternion.clone(), t: performance.now() }]
          });
          item.isHeld = true;
          item.heldBy = 'vr_arm_squeeze';
          if (item.physics) { item.physics.vel.set(0, 0, 0); item.physics.angVel.set(0, 0, 0); }
          break;
        }
      }
    }

    // 5) Initiate Single-Hand Curl / Pinch Grab on Rigid 'object' items
    const now = performance.now();
    for (const side of ['left', 'right']) {
      const rp = realPose[side];
      if (!rp || inEdit || armState.curlGrab[side].item) continue;
      const g = armState.curlGrab[side];
      const otherSide = side === 'left' ? 'right' : 'left';
      const isPinchPose = rp.slot.pinching || rp.thumbIndexDist < 0.042;
      if (rp.curl < 0.16 && !isPinchPose) continue;

      const tRec = rp.slot.joints.get('thumb-tip');
      const iRec = rp.slot.joints.get('index-finger-tip');
      const vShift = rp.vWrist.clone().sub(rp.wPos);

      let bestItem = null, bestScore = 0, bestMode = 'power';
      for (const item of objItems) {
        if (g.lastReleasedItem === item && now - g.lastReleasedTime < 350) continue;
        if (item.isHeld && item.heldBy !== 'vr_arm_' + otherSide) continue;

        const col = getItemCollider(item);
        item.object.getWorldPosition(_cWPos);
        if (rp.palmCenter.distanceToSquared(_cWPos) > (col.broadR + 0.22) ** 2) continue;

        const palmHit = testObjectContactFast(rp.palmCenter, 0.045, item, hitTmp);
        let pinchHit = false;
        if (isPinchPose && tRec && iRec) {
          const mid = tRec.pos.clone().add(iRec.pos).multiplyScalar(0.5).add(vShift);
          pinchHit = testObjectContactFast(mid, 0.034, item, hitTmp);
        }

        if (pinchHit || (palmHit && rp.curl >= 0.24)) {
          const score = (pinchHit ? 3.0 : 0) + (palmHit ? 2.0 : 0);
          if (score > bestScore) {
            bestScore = score;
            bestItem = item;
            bestMode = pinchHit && !palmHit ? 'pinch' : 'power';
          }
        }
      }

      if (bestItem) {
        if (bestItem.heldBy === 'vr_arm_' + otherSide) releaseCurlGrab(otherSide, false);
        g.item = bestItem;
        g.mode = bestMode;
        g.grabTime = now;
        g.grabBlend = 0;
        g.releaseFrames = 0;
        g.grabOffset.copy(rp.vWrist).sub(rp.wPos);
        bestItem.isHeld = true;
        bestItem.heldBy = 'vr_arm_' + side;
        if (bestItem.physics) { bestItem.physics.vel.set(0, 0, 0); bestItem.physics.angVel.set(0, 0, 0); }

        const invWQ = rp.wQuat.clone().invert();
        g.relPos.copy(bestItem.object.position).sub(rp.vWrist).applyQuaternion(invWQ);
        g.relQuat.copy(invWQ).multiply(bestItem.object.quaternion);
        g.history = [{ p: bestItem.object.position.clone(), q: bestItem.object.quaternion.clone(), t: now }];
      }
    }

    for (const side of ['left', 'right']) {
      if (realPose[side]) {
        armState.prevWQuat[side].copy(realPose[side].wQuat);
        armState.prevVirtualWrist[side].copy(realPose[side].vWrist);
      }
    }
  }

  // ------------------------------------------------------------------
  // 8. Rigged Arms (.glb) Auto-Calibration, Shoulder Anchor & Finger Solver
  // ------------------------------------------------------------------
  function detectSide(name) {
    const s = String(name || '');
    const hasLeftWord = /left/i.test(s);
    const hasRightWord = /right/i.test(s);
    if (hasLeftWord && !hasRightWord) return 'left';
    if (hasRightWord && !hasLeftWord) return 'right';
    const hasSepL = /(^|[_\.\-:\s])l([_\.\-:\s\d]|$)/i.test(s);
    const hasSepR = /(^|[_\.\-:\s])r([_\.\-:\s\d]|$)/i.test(s);
    if (hasSepL && !hasSepR) return 'left';
    if (hasSepR && !hasSepL) return 'right';
    const hasCamelL = /[a-z0-9]L([A-Z_\.\-\d]|$)/.test(s);
    const hasCamelR = /[a-z0-9]R([A-Z_\.\-\d]|$)/.test(s);
    if (hasCamelL && !hasCamelR) return 'left';
    if (hasCamelR && !hasCamelL) return 'right';
    return null;
  }

  function isTipBoneName(name) {
    const cleaned = String(name || '')
      .replace(/(^|[_\.\-:\s])(left|right|l|r)([_\.\-:\s\d]|$)/gi, '$1')
      .replace(/(left|right)/gi, '')
      .replace(/[_\.\-:\s]+$/g, '');
    return /(tip|end|nub|distal.?end)$/i.test(cleaned);
  }

  function getBoneDepth(bone) {
    let d = 0, cur = bone.parent;
    while (cur) { d++; cur = cur.parent; }
    return d;
  }

  function isDescendantOf(child, ancestor) {
    let cur = child?.parent;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parent;
    }
    return false;
  }

  function makeBasisQuat(xAxis, yAxis, zAxis) {
    return new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(xAxis.clone().normalize(), yAxis.clone().normalize(), zAxis.clone().normalize())
    );
  }

  function mapSideRig(allBones, side) {
    const sideBones = allBones.filter((b) => detectSide(b.name) === side).sort((a, b) => getBoneDepth(a) - getBoneDepth(b));
    if (!sideBones.length) return null;
    const findOne = (re, excludeRe) => sideBones.find((b) => re.test(b.name) && (!excludeRe || !excludeRe.test(b.name))) || null;

    let hand = findOne(/hand|wrist|palm/i, /thumb|index|middle|ring|pinky|little|finger|metacarpal|proximal|intermediate|distal|phalanx|twist/i);
    let foreArm = findOne(/fore.?arm|lower.?arm|arm.?lower|elbow|ulna|radius/i, /hand|wrist|twist/i);
    let upperArm = findOne(/upper.?arm|arm.?upper|humerus|bicep|(^|[_\.\-\s:]|left|right)arm\d*([_\.\-\s]|(?=[LR](?:[^a-z]|$))|$)/i, /fore|lower|hand|wrist|twist|clavicle|collar/i);
    const foreTwist = findOne(/(fore.?arm|lower.?arm|wrist).*twist|twist.*(fore|lower|wrist)/i, null);
    let clavicle = findOne(/clavicle|collar|shoulder/i, /fore|lower|hand|wrist|twist/i);

    if (!foreArm && hand && hand.parent?.isBone && detectSide(hand.parent.name) === side && !/twist/i.test(hand.parent.name)) {
      foreArm = hand.parent;
    }
    if (!upperArm && foreArm && foreArm.parent?.isBone && detectSide(foreArm.parent.name) === side && !/spine|chest|neck|head|pelvis|hips|twist/i.test(foreArm.parent.name)) {
      if (!/clavicle|collar/i.test(foreArm.parent.name)) {
        upperArm = foreArm.parent;
        if (upperArm === clavicle) clavicle = null;
      }
    }
    if (clavicle && upperArm && !isDescendantOf(upperArm, clavicle)) clavicle = null;

    const fingerMap = {};
    for (const [fKey, fRe] of Object.entries({ thumb: /thumb/i, index: /index/i, middle: /middle/i, ring: /ring/i, pinky: /pinky|little/i })) {
      fingerMap[fKey] = sideBones.filter((b) => fRe.test(b.name) && !isTipBoneName(b.name))
        .sort((a, b) => getBoneDepth(a) - getBoneDepth(b)).slice(0, 5);
    }

    if (!hand && !upperArm && !Object.values(fingerMap).some((a) => a.length)) return null;

    return {
      side, clavicle, upperArm, foreArm, foreTwist, hand,
      fingers: fingerMap, fingerStartOffset: {},
      upperLen: 0.28, foreLen: 0.25, clavLen: 0,
      restClavOffset: new THREE.Vector3(),
      restUpperPosLocal: new THREE.Vector3(),
      restForePosLocal: new THREE.Vector3(),
      restUpperScale: new THREE.Vector3(1, 1, 1),
      restForeScale: new THREE.Vector3(1, 1, 1),
      prevForeRoll: 0,
      hasPrevForeRoll: false,
      cal: {}
    };
  }

  function normalizeArmScaleSafely(root, rigL, rigR) {
    root.updateMatrixWorld(true);
    const rig = (rigL?.upperArm && rigL?.foreArm && rigL?.hand) ? rigL
      : ((rigR?.upperArm && rigR?.foreArm && rigR?.hand) ? rigR : null);

    let factor = 1.0;
    if (rig) {
      const pU = new THREE.Vector3(), pF = new THREE.Vector3(), pH = new THREE.Vector3();
      rig.upperArm.getWorldPosition(pU); rig.foreArm.getWorldPosition(pF); rig.hand.getWorldPosition(pH);
      const span = pU.distanceTo(pF) + pF.distanceTo(pH);
      if (span > 0.001 && (span < 0.34 || span > 0.85)) {
        factor = THREE.MathUtils.clamp(0.56 / span, 0.0005, 200.0);
      }
    } else {
      const box = new THREE.Box3().setFromObject(root);
      if (!box.isEmpty()) {
        const size = new THREE.Vector3(); box.getSize(size);
        const maxDim = Math.max(size.x, size.y, size.z);
        if (maxDim > 2.4 || maxDim < 0.20) {
          factor = THREE.MathUtils.clamp(1.30 / maxDim, 0.0005, 200.0);
        }
      }
    }

    if (Math.abs(factor - 1.0) > 0.01) {
      root.scale.multiplyScalar(factor);
      root.updateMatrixWorld(true);
    }

    const checkBox = new THREE.Box3().setFromObject(root);
    if (!checkBox.isEmpty()) {
      const sz = new THREE.Vector3(); checkBox.getSize(sz);
      const md = Math.max(sz.x, sz.y, sz.z);
      if (md > 2.6) {
        root.scale.multiplyScalar(1.45 / md);
        root.updateMatrixWorld(true);
      }
    }
  }

  function calibrateArmRig(rig) {
    if (!rig || !armState.root) return;
    armState.root.updateMatrixWorld(true);
    const wp = (b) => { const v = new THREE.Vector3(); if (b) b.getWorldPosition(v); return v; };
    const wq = (b) => { const q = new THREE.Quaternion(); if (b) b.getWorldQuaternion(q); return q; };

    if (rig.upperArm) {
      rig.restUpperPosLocal.copy(rig.upperArm.position);
      rig.restUpperScale.copy(rig.upperArm.scale);
    }
    if (rig.foreArm) {
      rig.restForePosLocal.copy(rig.foreArm.position);
      rig.restForeScale.copy(rig.foreArm.scale);
    }
    if (rig.clavicle && rig.upperArm) {
      rig.restClavOffset.copy(wp(rig.upperArm)).sub(wp(rig.clavicle));
      rig.clavLen = rig.restClavOffset.length();
    }
    if (rig.upperArm && rig.foreArm) rig.upperLen = THREE.MathUtils.clamp(wp(rig.upperArm).distanceTo(wp(rig.foreArm)), 0.14, 0.44);
    if (rig.foreArm && rig.hand) rig.foreLen = THREE.MathUtils.clamp(wp(rig.foreArm).distanceTo(wp(rig.hand)), 0.14, 0.42);

    const handPos = rig.hand ? wp(rig.hand) : new THREE.Vector3();

    for (const fKey of ['thumb', 'index', 'middle', 'ring', 'pinky']) {
      const bones = rig.fingers[fKey] || [];
      if (!bones.length) continue;
      if (fKey !== 'thumb') {
        const d0 = wp(bones[0]).distanceTo(handPos);
        const isMetaByName = /meta|carpal|palm|00/i.test(bones[0].name);
        const isProxByName = /prox|0?1$/i.test(bones[0].name);
        if (bones.length >= 5) {
          rig.fingers[fKey] = bones.slice(0, 4);
          rig.fingerStartOffset[fKey] = 0;
        } else if (bones.length === 4) {
          const seg0 = wp(bones[1]).distanceTo(wp(bones[0]));
          const seg1 = wp(bones[2]).distanceTo(wp(bones[1]));
          const lastHasChildBone = !!bones[3].children?.some((c) => c.isBone);
          const isMixamoStyle = !isMetaByName && (isProxByName || (!lastHasChildBone && d0 > 0.042 && d0 > seg0 * 0.92 && seg0 >= seg1 * 0.9));
          rig.fingers[fKey] = isMixamoStyle ? bones.slice(0, 3) : bones.slice(0, 4);
          rig.fingerStartOffset[fKey] = isMixamoStyle ? 1 : 0;
        } else if (bones.length === 3) {
          rig.fingerStartOffset[fKey] = isMetaByName ? 0 : 1;
        } else {
          rig.fingerStartOffset[fKey] = 1;
        }
      } else {
        if (bones.length >= 4) rig.fingers[fKey] = bones.slice(0, 3);
        rig.fingerStartOffset[fKey] = 0;
      }
    }

    const idxKey = (rig.fingerStartOffset.index ?? 1) === 0 && rig.fingers.index?.[1] ? 1 : 0;
    const midKey = (rig.fingerStartOffset.middle ?? 1) === 0 && rig.fingers.middle?.[1] ? 1 : 0;
    const pnkKey = (rig.fingerStartOffset.pinky ?? 1) === 0 && rig.fingers.pinky?.[1] ? 1 : 0;

    const midBase = rig.fingers.middle?.[midKey] ? wp(rig.fingers.middle[midKey])
      : (rig.fingers.index?.[idxKey] ? wp(rig.fingers.index[idxKey]) : handPos.clone().add(new THREE.Vector3(0, 0, -0.08)));
    const idxBase = rig.fingers.index?.[idxKey] ? wp(rig.fingers.index[idxKey]) : midBase.clone();
    const pnkBase = rig.fingers.pinky?.[pnkKey] ? wp(rig.fingers.pinky[pnkKey]) : midBase.clone().add(new THREE.Vector3(rig.side === 'left' ? -0.04 : 0.04, 0, 0));

    const fwd = midBase.clone().sub(handPos);
    if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
    fwd.normalize();

    let across = idxBase.clone().sub(pnkBase);
    if (across.lengthSq() < 1e-6) across.set(rig.side === 'left' ? 1 : -1, 0, 0);
    across.normalize();

    const dorsal = (rig.side === 'left'
      ? new THREE.Vector3().crossVectors(across, fwd)
      : new THREE.Vector3().crossVectors(fwd, across)).normalize();
    const xrZ = fwd.clone().negate();
    const xrX = new THREE.Vector3().crossVectors(dorsal, xrZ).normalize();
    const qXRRestHand = makeBasisQuat(xrX, dorsal, xrZ);
    const invQXRRestHand = qXRRestHand.clone().invert();

    if (rig.hand) rig.cal.handOffset = invQXRRestHand.clone().multiply(wq(rig.hand));

    const safeUpForDir = (dirW, prefUp) => {
      if (Math.abs(prefUp.dot(dirW)) < 0.92) return prefUp;
      return Math.abs(dirW.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
    };

    if (rig.clavicle && rig.upperArm && rig.clavLen > 1e-4) {
      const dirW = wp(rig.upperArm).sub(wp(rig.clavicle)).normalize();
      const upW = safeUpForDir(dirW, new THREE.Vector3(0, 1, 0));
      rig.cal.clavDirLocal = dirW.clone().applyQuaternion(wq(rig.clavicle).invert()).normalize();
      rig.cal.clavUpLocal = upW.clone().applyQuaternion(wq(rig.clavicle).invert()).normalize();
    }
    if (rig.upperArm && rig.foreArm) {
      const dirW = wp(rig.foreArm).sub(wp(rig.upperArm)).normalize();
      const upW = safeUpForDir(dirW, dorsal);
      rig.cal.upperDirLocal = dirW.clone().applyQuaternion(wq(rig.upperArm).invert()).normalize();
      rig.cal.upperUpLocal = upW.clone().applyQuaternion(wq(rig.upperArm).invert()).normalize();
    }
    if (rig.foreArm && rig.hand) {
      const dirW = wp(rig.hand).sub(wp(rig.foreArm)).normalize();
      const upW = safeUpForDir(dirW, dorsal);
      rig.cal.foreDirLocal = dirW.clone().applyQuaternion(wq(rig.foreArm).invert()).normalize();
      rig.cal.foreUpLocal = upW.clone().applyQuaternion(wq(rig.foreArm).invert()).normalize();
    }
    if (rig.foreTwist && rig.hand) {
      const dirW = wp(rig.hand).sub(wp(rig.foreArm || rig.foreTwist)).normalize();
      const upW = safeUpForDir(dirW, dorsal);
      rig.cal.foreTwistDirLocal = dirW.clone().applyQuaternion(wq(rig.foreTwist).invert()).normalize();
      rig.cal.foreTwistUpLocal = upW.clone().applyQuaternion(wq(rig.foreTwist).invert()).normalize();
    }

    let thumbUpRest = dorsal.clone().multiplyScalar(0.62).addScaledVector(across, 0.78).normalize();
    let thumbDirRest = fwd.clone().multiplyScalar(0.70).addScaledVector(across, 0.65).addScaledVector(dorsal, -0.28).normalize();
    const tBones = rig.fingers.thumb || [];
    if (tBones.length >= 2) {
      const d0 = wp(tBones[1]).sub(wp(tBones[0]));
      if (d0.lengthSq() > 1e-6) thumbDirRest.copy(d0.normalize());
    }
    rig.cal.thumbRestDirLocal = thumbDirRest.clone().applyQuaternion(invQXRRestHand).normalize();
    rig.cal.thumbRestUpLocal = thumbUpRest.clone().applyQuaternion(invQXRRestHand).normalize();

    rig.cal.fingers = {};
    for (const [fKey, bones] of Object.entries(rig.fingers)) {
      rig.cal.fingers[fKey] = [];
      const fingerDorsal = fKey === 'thumb' ? thumbUpRest : dorsal;
      let prevSegDir = fwd.clone();
      for (let i = 0; i < bones.length; i++) {
        const b = bones[i];
        const nextB = bones[i + 1] || b.children?.find((c) => c.isBone) || null;
        let segVec = nextB ? wp(nextB).sub(wp(b)) : prevSegDir.clone().multiplyScalar(0.024);
        let segLen = segVec.length();
        if (segLen < 0.006) { segLen = 0.024; segVec = prevSegDir.clone(); }
        else segVec.divideScalar(segLen);
        prevSegDir.copy(segVec);
        const upW = safeUpForDir(segVec, fingerDorsal);
        const invQ = wq(b).invert();
        rig.cal.fingers[fKey].push({
          dirLocal: segVec.clone().applyQuaternion(invQ).normalize(),
          upLocal: upW.clone().applyQuaternion(invQ).normalize(),
          segLen: THREE.MathUtils.clamp(segLen, 0.014, 0.075),
          segRad: 0.0085
        });
      }
    }
  }

  // Only report true if actual vertices are bound to spine/chest/torso bones
  function detectConnectedTorsoMesh(root, rigL, rigR) {
    if (!rigL?.upperArm || !rigR?.upperArm) return false;
    const torsoBones = new Set();
    root.traverse((b) => {
      if (b.isBone && /spine|chest|torso|rib|pelvis/i.test(b.name) &&
          (isDescendantOf(rigL.upperArm, b) || isDescendantOf(rigR.upperArm, b))) {
        torsoBones.add(b);
      }
    });
    if (!torsoBones.size) return false;

    let hasTorsoVerts = false;
    root.traverse((m) => {
      if (hasTorsoVerts || !m.isMesh) return;
      if (m.parent?.isBone && torsoBones.has(m.parent)) {
        hasTorsoVerts = true;
        return;
      }
      if (m.isSkinnedMesh && m.skeleton && m.geometry?.attributes?.skinIndex && m.geometry?.attributes?.skinWeight) {
        const idxAttr = m.geometry.attributes.skinIndex;
        const wAttr = m.geometry.attributes.skinWeight;
        const torsoIndices = new Set();
        m.skeleton.bones.forEach((b, idx) => {
          if (torsoBones.has(b)) torsoIndices.add(idx);
        });
        if (torsoIndices.size === 0) return;

        const step = Math.max(1, Math.floor(idxAttr.count / 1200));
        for (let v = 0; v < idxAttr.count; v += step) {
          for (let k = 0; k < 4; k++) {
            const bi = idxAttr.getComponent(v, k);
            const bw = wAttr.getComponent(v, k);
            if (bw > 0.15 && torsoIndices.has(bi)) {
              hasTorsoVerts = true;
              return;
            }
          }
        }
      }
    });
    return hasTorsoVerts;
  }

  const tmpP = new THREE.Vector3(), tmpParentQ = new THREE.Quaternion(), tmpTargetQ = new THREE.Quaternion();
  const tmpDir = new THREE.Vector3(), tmpPole = new THREE.Vector3(), tmpRight = new THREE.Vector3();
  const tmpFwd = new THREE.Vector3(), tmpShoulder = new THREE.Vector3(), tmpElbow = new THREE.Vector3();
  const tmpWrist = new THREE.Vector3();

  function setBoneWorldQuat(bone, targetWorldQ) {
    if (!bone || !bone.parent) return;
    bone.parent.updateMatrixWorld(true);
    bone.parent.getWorldQuaternion(tmpParentQ);
    bone.quaternion.copy(tmpParentQ.invert().multiply(targetWorldQ));
    bone.updateMatrixWorld(true);
  }

  function computeAimWorldQuat(localDir, localUp, targetDirW, targetUpW) {
    const lF = localDir.clone().normalize();
    const lR = new THREE.Vector3().crossVectors(localUp, lF);
    if (lR.lengthSq() < 1e-6) lR.set(1, 0, 0);
    lR.normalize();
    const lU = new THREE.Vector3().crossVectors(lF, lR).normalize();

    const wF = targetDirW.clone().normalize();
    const wR = new THREE.Vector3().crossVectors(targetUpW, wF);
    if (wR.lengthSq() < 1e-6) {
      const fb = Math.abs(wF.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
      wR.crossVectors(fb, wF);
    }
    wR.normalize();
    const wU = new THREE.Vector3().crossVectors(wF, wR).normalize();

    return makeBasisQuat(wR, wU, wF).multiply(makeBasisQuat(lR, lU, lF).invert());
  }

  function aimBone(bone, localDir, localUp, targetDirW, targetUpW) {
    if (!bone || !localDir || !localUp) return;
    setBoneWorldQuat(bone, computeAimWorldQuat(localDir, localUp, targetDirW, targetUpW));
  }

  function signedAngleAround(vFrom, vTo, axis) {
    const a = vFrom.clone().addScaledVector(axis, -vFrom.dot(axis));
    const b = vTo.clone().addScaledVector(axis, -vTo.dot(axis));
    if (a.lengthSq() < 1e-8 || b.lengthSq() < 1e-8) return 0;
    a.normalize(); b.normalize();
    return Math.atan2(new THREE.Vector3().crossVectors(a, b).dot(axis), THREE.MathUtils.clamp(a.dot(b), -1, 1));
  }

  function placeArmBones(rig, wristQuat, targetWristW, bodyRight, bodyFwd, headPos) {
    tmpWrist.copy(targetWristW);
    const sideSign = rig.side === 'left' ? -1 : 1;
    const wristDorsal = new THREE.Vector3(0, 1, 0).applyQuaternion(wristQuat).normalize();
    const wristFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(wristQuat).normalize();

    if (rig.upperArm) rig.upperArm.scale.copy(rig.restUpperScale);
    if (rig.foreArm) rig.foreArm.scale.copy(rig.restForeScale);

    // Exact user shoulder anchor in world space
    tmpShoulder.copy(headPos)
      .addScaledVector(bodyRight, sideSign * 0.185)
      .addScaledVector(bodyFwd, -0.04);
    tmpShoulder.y -= 0.21;

    if (rig.upperArm && rig.foreArm) {
      const L1 = rig.upperLen, L2 = rig.foreLen;
      tmpDir.subVectors(tmpWrist, tmpShoulder);
      let rawDist = tmpDir.length();
      const maxNaturalReach = (L1 + L2) * 0.992;

      if (rawDist > maxNaturalReach && rawDist > 1e-4 && !armState.hasConnectedTorso) {
        const protract = Math.min(0.11, (rawDist - maxNaturalReach) * 0.85);
        tmpShoulder.addScaledVector(tmpDir.clone().divideScalar(rawDist), protract);
      }

      if (!armState.hasConnectedTorso) {
        if (rig.clavicle && rig.clavicle.parent && rig.clavLen > 0.015 && rig.cal.clavDirLocal) {
          const sternum = headPos.clone().addScaledVector(bodyRight, sideSign * 0.04).addScaledVector(bodyFwd, -0.04);
          sternum.y -= 0.21;
          const clavDirW = tmpShoulder.clone().sub(sternum).normalize();
          aimBone(rig.clavicle, rig.cal.clavDirLocal, rig.cal.clavUpLocal, clavDirW, new THREE.Vector3(0, 1, 0));
          const clavTarget = tmpShoulder.clone().addScaledVector(clavDirW, -rig.clavLen);
          rig.clavicle.parent.updateMatrixWorld(true);
          tmpP.copy(clavTarget);
          rig.clavicle.parent.worldToLocal(tmpP);
          rig.clavicle.position.copy(tmpP);
          rig.clavicle.updateMatrixWorld(true);
          rig.upperArm.position.copy(rig.restUpperPosLocal);
          rig.upperArm.updateMatrixWorld(true);
        } else if (rig.upperArm.parent) {
          rig.upperArm.parent.updateMatrixWorld(true);
          tmpP.copy(tmpShoulder);
          rig.upperArm.parent.worldToLocal(tmpP);
          rig.upperArm.position.copy(tmpP);
          rig.upperArm.updateMatrixWorld(true);
        }
      }

      rig.upperArm.getWorldPosition(tmpShoulder);
      tmpDir.subVectors(tmpWrist, tmpShoulder);
      rawDist = tmpDir.length();
      const dist = THREE.MathUtils.clamp(rawDist, Math.max(0.06, Math.abs(L1 - L2) + 0.02), (L1 + L2) * 0.996);
      if (rawDist > 1e-4) tmpDir.divideScalar(rawDist);
      else tmpDir.set(0, -1, 0);

      tmpPole.set(0, -0.78, 0).addScaledVector(bodyFwd, -0.45).addScaledVector(bodyRight, sideSign * 0.42).normalize();
      const bendAxis = tmpPole.clone().addScaledVector(tmpDir, -tmpPole.dot(tmpDir)).normalize();
      const cosA = THREE.MathUtils.clamp((L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist), -1, 1);
      const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
      tmpElbow.copy(tmpShoulder).addScaledVector(tmpDir, L1 * cosA).addScaledVector(bendAxis, L1 * sinA);

      const upperDirW = tmpElbow.clone().sub(tmpShoulder).normalize();
      const foreDirW = tmpWrist.clone().sub(tmpElbow).normalize();
      const hingeUp = bendAxis.clone().negate();
      const elbowLateral = new THREE.Vector3().crossVectors(tmpDir, hingeUp).normalize();
      const refUpperUp = new THREE.Vector3().crossVectors(elbowLateral, upperDirW).normalize();
      const refForeUp = new THREE.Vector3().crossVectors(elbowLateral, foreDirW).normalize();

      const dotFwd = wristFwd.dot(foreDirW);
      let foreDorsalTarget;
      if (dotFwd > -0.92) {
        const qSwing = new THREE.Quaternion().setFromUnitVectors(wristFwd, foreDirW);
        foreDorsalTarget = wristDorsal.clone().applyQuaternion(qSwing).normalize();
      } else {
        foreDorsalTarget = wristDorsal.clone().addScaledVector(foreDirW, -wristDorsal.dot(foreDirW));
        foreDorsalTarget = foreDorsalTarget.lengthSq() > 1e-6 ? foreDorsalTarget.normalize() : refForeUp.clone();
      }

      let rawRoll = signedAngleAround(refForeUp, foreDorsalTarget, foreDirW);
      if (!rig.hasPrevForeRoll) {
        if (rig.side === 'right' && rawRoll < -1.8) rawRoll += Math.PI * 2;
        else if (rig.side === 'left' && rawRoll > 1.8) rawRoll -= Math.PI * 2;
      } else {
        let dRoll = rawRoll - rig.prevForeRoll;
        while (dRoll > Math.PI) dRoll -= Math.PI * 2;
        while (dRoll < -Math.PI) dRoll += Math.PI * 2;
        rawRoll = rig.prevForeRoll + dRoll;
      }
      const safeRoll = THREE.MathUtils.clamp(rawRoll, rig.side === 'right' ? -2.2 : -3.4, rig.side === 'right' ? 3.4 : 2.2);
      rig.prevForeRoll = safeRoll;
      rig.hasPrevForeRoll = true;

      const upperUp = refUpperUp.clone().applyAxisAngle(upperDirW, safeRoll * 0.08).normalize();
      aimBone(rig.upperArm, rig.cal.upperDirLocal, rig.cal.upperUpLocal, upperDirW, upperUp);

      if (rig.foreTwist && rig.cal.foreTwistDirLocal) {
        const foreUp = refForeUp.clone().applyAxisAngle(foreDirW, safeRoll * 0.25).normalize();
        const twistUp = refForeUp.clone().applyAxisAngle(foreDirW, safeRoll * 0.92).normalize();
        aimBone(rig.foreArm, rig.cal.foreDirLocal, rig.cal.foreUpLocal, foreDirW, foreUp);
        aimBone(rig.foreTwist, rig.cal.foreTwistDirLocal, rig.cal.foreTwistUpLocal, foreDirW, twistUp);
      } else {
        const foreUp = refForeUp.clone().applyAxisAngle(foreDirW, safeRoll * 0.80).normalize();
        aimBone(rig.foreArm, rig.cal.foreDirLocal, rig.cal.foreUpLocal, foreDirW, foreUp);
      }
    } else if (rig.hand && rig.hand.parent) {
      rig.hand.parent.updateMatrixWorld(true);
      tmpP.copy(tmpWrist);
      rig.hand.parent.worldToLocal(tmpP);
      rig.hand.position.copy(tmpP);
      rig.hand.updateMatrixWorld(true);
    }

    if (rig.hand && rig.cal.handOffset) {
      tmpTargetQ.copy(wristQuat).multiply(rig.cal.handOffset);
      setBoneWorldQuat(rig.hand, tmpTargetQ);
    }
    armState.root.updateMatrixWorld(true);
  }

  function solveCustomArmAndFingers(rig, slot, targetWristW, bodyRight, bodyFwd, headPos, dt) {
    const wristQ = armState.smoothRaw[rig.side].init ? armState.smoothRaw[rig.side].quat : slot.wristQuat;
    placeArmBones(rig, wristQ, targetWristW, bodyRight, bodyFwd, headPos);

    const invWristQ = wristQ.clone().invert();
    const wristDorsalW = new THREE.Vector3(0, 1, 0).applyQuaternion(wristQ).normalize();
    const wristAcrossW = new THREE.Vector3(rig.side === 'left' ? 1 : -1, 0, 0).applyQuaternion(wristQ).normalize();
    const wristFwdW = new THREE.Vector3(0, 0, -1).applyQuaternion(wristQ).normalize();
    const smoothF = armState.smoothFingers[rig.side];
    const angleState = armState.fingerAngles[rig.side];
    const qRot = new THREE.Quaternion();

    for (const [fKey, bones] of Object.entries(rig.fingers)) {
      const chain = XR_CHAINS_4[fKey];
      const calList = rig.cal.fingers[fKey];
      const startOffset = rig.fingerStartOffset[fKey] ?? 0;
      if (!bones?.length || !chain || !calList) continue;

      if (!angleState[fKey]) angleState[fKey] = [];
      const sf = smoothF[fKey] || (smoothF[fKey] = { rawAngs: [] });

      if (fKey !== 'thumb') {
        const jM = slot.joints.get(chain[0]);
        if (!jM) continue;
        const rawMetaDir = new THREE.Vector3(0, 0, -1).applyQuaternion(jM.quat).normalize();
        const rawMetaUp = new THREE.Vector3(0, 1, 0).applyQuaternion(jM.quat).normalize();
        const rawMetaDirL = rawMetaDir.clone().applyQuaternion(invWristQ).normalize();
        sf.metaDirL = sf.metaDirL ? adaptiveFilterDir(sf.metaDirL, rawMetaDirL, dt, 16, 72) : rawMetaDirL;
        const metaDir = sf.metaDirL.clone().applyQuaternion(wristQ).normalize();

        const projWristUp = wristDorsalW.clone().addScaledVector(metaDir, -wristDorsalW.dot(metaDir));
        let metaUp = rawMetaUp.clone().addScaledVector(metaDir, -rawMetaUp.dot(metaDir));
        if (projWristUp.lengthSq() > 1e-4 && metaUp.lengthSq() > 1e-4) {
          projWristUp.normalize(); metaUp.normalize();
          metaUp.copy(projWristUp).applyAxisAngle(metaDir, THREE.MathUtils.clamp(signedAngleAround(projWristUp, metaUp, metaDir), -0.36, 0.36)).normalize();
        } else metaUp = wristDorsalW.clone();

        const hingeAxis = new THREE.Vector3().crossVectors(metaUp, metaDir);
        if (hingeAxis.lengthSq() < 1e-6) hingeAxis.copy(wristAcrossW).multiplyScalar(rig.side === 'left' ? -1 : 1);
        hingeAxis.normalize();

        const prevDir = metaDir.clone(), rawPrevDir = metaDir.clone();
        const knuckleIndex = startOffset === 0 ? 1 : 0;

        for (let i = 0; i < bones.length; i++) {
          const jIdx = startOffset + i;
          if (jIdx + 1 >= chain.length) break;
          const jCur = slot.joints.get(chain[jIdx]), jNext = slot.joints.get(chain[jIdx + 1]);
          const cal = calList[i];
          if (!jCur || !jNext || !cal) continue;

          const rawSeg = jNext.pos.clone().sub(jCur.pos);
          if (rawSeg.lengthSq() < 1e-8) continue;
          rawSeg.normalize();

          const rawPlanar = rawSeg.clone().addScaledVector(hingeAxis, -rawSeg.dot(hingeAxis));
          if (rawPlanar.lengthSq() < 1e-8) rawPlanar.copy(rawPrevDir);
          else rawPlanar.normalize();

          const minBack = (startOffset === 0 && i === 0) ? -0.08 : -0.14;
          const maxFwd = (startOffset === 0 && i === 0) ? 0.20 : (i === knuckleIndex ? 1.62 : 1.80);
          const rawAngUnfilt = THREE.MathUtils.clamp(signedAngleAround(rawPrevDir, rawPlanar, hingeAxis), minBack, maxFwd);
          const ang = angleState[fKey][i] = adaptiveFilterAngle(angleState[fKey][i], rawAngUnfilt, dt, 16, 72);

          qRot.setFromAxisAngle(hingeAxis, ang);
          const finalDir = prevDir.clone().applyQuaternion(qRot).normalize();
          const finalUp = new THREE.Vector3().crossVectors(finalDir, hingeAxis).normalize();
          aimBone(bones[i], cal.dirLocal, cal.upLocal, finalDir, finalUp);
          prevDir.copy(finalDir);
          rawPrevDir.copy(rawPlanar);
        }
      } else {
        const restThumbDir = rig.cal.thumbRestDirLocal
          ? rig.cal.thumbRestDirLocal.clone().applyQuaternion(wristQ).normalize()
          : wristFwdW.clone().multiplyScalar(0.70).addScaledVector(wristAcrossW, 0.65).normalize();
        const restThumbUp = rig.cal.thumbRestUpLocal
          ? rig.cal.thumbRestUpLocal.clone().applyQuaternion(wristQ).normalize()
          : wristDorsalW.clone();
        let thumbHingeAxis = null, prevDir = null, rawPrevDir = null;

        for (let i = 0; i < bones.length; i++) {
          if (i + 1 >= chain.length) break;
          const jCur = slot.joints.get(chain[i]), jNext = slot.joints.get(chain[i + 1]);
          const cal = calList[i];
          if (!jCur || !jNext || !cal) continue;

          const rawSeg = jNext.pos.clone().sub(jCur.pos);
          if (rawSeg.lengthSq() < 1e-8) continue;
          rawSeg.normalize();

          if (i === 0 || !thumbHingeAxis) {
            const dir0TargetL = rawSeg.clone().applyQuaternion(invWristQ).normalize();
            sf.thumbDir0L = sf.thumbDir0L ? adaptiveFilterDir(sf.thumbDir0L, dir0TargetL, dt, 16, 68) : dir0TargetL;
            const dir0 = sf.thumbDir0L.clone().applyQuaternion(wristQ).normalize();
            const qTransport = new THREE.Quaternion().setFromUnitVectors(restThumbDir, dir0);
            const up0 = restThumbUp.clone().applyQuaternion(qTransport);
            up0.addScaledVector(dir0, -up0.dot(dir0)).normalize();
            aimBone(bones[i], cal.dirLocal, cal.upLocal, dir0, up0);
            thumbHingeAxis = new THREE.Vector3().crossVectors(up0, dir0).normalize();
            prevDir = dir0.clone();
            rawPrevDir = rawSeg.clone();
          } else {
            const rawPlanar = rawSeg.clone().addScaledVector(thumbHingeAxis, -rawSeg.dot(thumbHingeAxis));
            if (rawPlanar.lengthSq() < 1e-8) rawPlanar.copy(rawPrevDir);
            else rawPlanar.normalize();
            const angUnfilt = THREE.MathUtils.clamp(signedAngleAround(rawPrevDir, rawPlanar, thumbHingeAxis), -0.18, 1.45);
            const ang = angleState[fKey][i] = adaptiveFilterAngle(angleState[fKey][i], angUnfilt, dt, 16, 72);
            qRot.setFromAxisAngle(thumbHingeAxis, ang);
            const finalDir = prevDir.clone().applyQuaternion(qRot).normalize();
            const finalUp = new THREE.Vector3().crossVectors(finalDir, thumbHingeAxis).normalize();
            aimBone(bones[i], cal.dirLocal, cal.upLocal, finalDir, finalUp);
            prevDir.copy(finalDir);
            rawPrevDir.copy(rawPlanar);
          }
        }
      }
    }
  }

  function hideUntrackedArm(rig, headPos, bodyFwd) {
    if (!rig || !rig.upperArm) return;
    rig.upperArm.scale.setScalar(0.0001);
    const moveNode = rig.clavicle || rig.upperArm;
    if (moveNode.parent) {
      moveNode.parent.updateMatrixWorld(true);
      tmpP.copy(headPos).addScaledVector(bodyFwd, -0.55);
      tmpP.y -= 0.45;
      moveNode.parent.worldToLocal(tmpP);
      moveNode.position.copy(tmpP);
      moveNode.updateMatrixWorld(true);
    }
  }

  function installLoadedArmsGltf(gltf, sourceLabel) {
    if (armState.root) scene.remove(armState.root);
    const root = gltf.scene;
    root.name = 'VR_RIGGED_ARMS_ROOT';
    root.visible = false;

    const allBones = [];
    const sideMeshes = { left: [], right: [] };
    root.traverse((c) => {
      if (c.isBone) allBones.push(c);
      if (c.isMesh || c.isSkinnedMesh) {
        c.castShadow = false;
        c.receiveShadow = false;
        c.frustumCulled = false;
        const s = detectSide(c.name);
        if (s) sideMeshes[s].push(c);
      }
    });

    scene.add(root);
    armState.root = root;
    armState.loaded = true;
    armState.sideMeshes = sideMeshes;

    const rigL = mapSideRig(allBones, 'left');
    const rigR = mapSideRig(allBones, 'right');
    normalizeArmScaleSafely(root, rigL, rigR);
    calibrateArmRig(rigL);
    calibrateArmRig(rigR);
    armState.rigs = { left: rigL, right: rigR };
    armState.hasConnectedTorso = detectConnectedTorsoMesh(root, rigL, rigR);

    if (rigL?.upperArm && rigR?.upperArm) {
      root.updateMatrixWorld(true);
      const pL = new THREE.Vector3(), pR = new THREE.Vector3();
      rigL.upperArm.getWorldPosition(pL);
      rigR.upperArm.getWorldPosition(pR);
      armState.torsoShoulderLocalMid.copy(pL).add(pR).multiplyScalar(0.5);
      root.worldToLocal(armState.torsoShoulderLocalMid);
    }
    console.log(`[VR Arms] Equipped "${sourceLabel}" (${allBones.length} bones, torso=${armState.hasConnectedTorso})`);
  }

  async function autoLoadArmsFromRepo() {
    if (armState.loading || armState.loaded) return;
    armState.loading = true;
    const candidates = [
      './assets/arms.glb',
      './assets/vr_arms.glb',
      './assets/hands.glb',
      './arms.glb',
      './vr_arms.glb',
      './hands.glb'
    ];
    try {
      const loader = await resolveGltfLoader();
      for (const url of candidates) {
        try {
          const res = await fetch(url, { method: 'HEAD' });
          if (!res.ok) continue;
          const gltf = await loader.loadAsync(url);
          installLoadedArmsGltf(gltf, url);
          onToast?.(`Auto-loaded VR Arms from ${url}`);
          break;
        } catch {}
      }
    } finally {
      armState.loading = false;
    }
  }

  async function loadRiggedArmsFromFile(file, loader) {
    const url = URL.createObjectURL(file);
    try {
      const activeLoader = loader || await resolveGltfLoader();
      const gltf = await activeLoader.loadAsync(url);
      installLoadedArmsGltf(gltf, file.name);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function driveCustomArms(leftActive, rightActive, dt) {
    if (!armState.loaded || !armState.root || !headPoseWorld.valid) {
      if (armState.root) armState.root.visible = false;
      return;
    }
    const anyActive = leftActive || rightActive;
    armState.root.visible = anyActive;
    armState.sideMeshes.left.forEach((m) => { m.visible = leftActive; });
    armState.sideMeshes.right.forEach((m) => { m.visible = rightActive; });
    if (!anyActive) return;

    const headPos = headPoseWorld.pos;
    const hf = new THREE.Vector3(0, 0, -1).applyQuaternion(headPoseWorld.quat);

    if (Math.hypot(hf.x, hf.z) > 0.25) {
      const targetYaw = Math.atan2(-hf.x, -hf.z);
      if (!armState.yawInit) { armState.bodyYaw = targetYaw; armState.yawInit = true; }
      else {
        let diff = targetYaw - armState.bodyYaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        armState.bodyYaw += diff * Math.min(1, dt * 6.5);
      }
    }

    tmpFwd.set(-Math.sin(armState.bodyYaw), 0, -Math.cos(armState.bodyYaw)).normalize();
    tmpRight.set(Math.cos(armState.bodyYaw), 0, -Math.sin(armState.bodyYaw)).normalize();

    // ALWAYS anchor root cleanly at user's shoulders (never at world 0,0,0 on top of the character!)
    armState.root.rotation.set(0, armState.bodyYaw, 0);
    if (armState.hasConnectedTorso) {
      const rotMid = armState.torsoShoulderLocalMid.clone().multiply(armState.root.scale).applyEuler(armState.root.rotation);
      armState.root.position.set(headPos.x, headPos.y - 0.21, headPos.z).addScaledVector(tmpFwd, -0.04).sub(rotMid);
    } else {
      armState.root.position.set(headPos.x, headPos.y - 0.21, headPos.z).addScaledVector(tmpFwd, -0.04);
    }
    armState.root.updateMatrixWorld(true);

    if (leftActive && armState.rigs.left) {
      solveCustomArmAndFingers(armState.rigs.left, handSlots.left, armState.virtualWrist.left, tmpRight, tmpFwd, headPos, dt);
    } else if (armState.rigs.left && !armState.sideMeshes.left.length) {
      hideUntrackedArm(armState.rigs.left, headPos, tmpFwd);
    }

    if (rightActive && armState.rigs.right) {
      solveCustomArmAndFingers(armState.rigs.right, handSlots.right, armState.virtualWrist.right, tmpRight, tmpFwd, headPos, dt);
    } else if (armState.rigs.right && !armState.sideMeshes.right.length) {
      hideUntrackedArm(armState.rigs.right, headPos, tmpFwd);
    }
  }

  // ------------------------------------------------------------------
  // 9. Procedural Hand Visual Sync + Frame Loop
  // ------------------------------------------------------------------
  function updateProceduralHandVisuals(leftActive, rightActive) {
    const showProc = !armState.loaded;
    for (const [side, active] of [['left', leftActive], ['right', rightActive]]) {
      const slot = handSlots[side];
      const vShift = armState.virtualInit[side]
        ? armState.virtualWrist[side].clone().sub(slot.wristPos)
        : new THREE.Vector3();

      for (const [jName, mesh] of procVisuals[side].entries()) {
        const rec = slot.joints.get(jName);
        if (!showProc || !active || !rec) {
          mesh.visible = false;
        } else {
          mesh.visible = true;
          mesh.position.copy(rec.pos).add(vShift);
        }
      }
    }
  }

  function update(dt, xrFrame) {
    refreshViewerHeadPose(xrFrame);
    refreshHandSlotsFromXR(xrFrame);
    const leftActive = isHandActivelyTracked('left');
    const rightActive = isHandActivelyTracked('right');

    stepPhysicsHands(leftActive, rightActive, dt);
    stepControllerCharacterTouch(xrFrame, leftActive, rightActive, dt);
    updateProceduralHandVisuals(leftActive, rightActive);
    driveCustomArms(leftActive, rightActive, dt);
  }

  function getPinchState() {
    const lIdx = handSlots.left.joints.get('index-finger-tip')?.pos || null;
    const rIdx = handSlots.right.joints.get('index-finger-tip')?.pos || null;
    return {
      leftHandTracked: handSlots.left.active,
      rightHandTracked: handSlots.right.active,
      leftPinch: handSlots.left.pinching,
      rightPinch: handSlots.right.pinching,
      leftPos: handSlots.left.active ? armState.virtualWrist.left : null,
      rightPos: handSlots.right.active ? armState.virtualWrist.right : null,
      leftIndexTip: lIdx,
      rightIndexTip: rIdx
    };
  }

  return {
    update,
    stepObjectPhysics,
    autoLoadArmsFromRepo,
    loadRiggedArmsFromFile,
    invalidateItemCollider,
    getPinchState,
    onSessionStart: () => {
      if (!armState.loaded && !armState.loading) autoLoadArmsFromRepo();
    },
    onSessionEnd: () => {
      releaseCurlGrab('left', false);
      releaseCurlGrab('right', false);
      for (const it of Array.from(armState.squeezedItems.keys())) releaseSqueezedItem(it, false);
      ctrlTouchState.left.init = ctrlTouchState.right.init = false;
      palmRingMesh.visible = false;
      headPoseWorld.valid = false;
      for (const side of ['left', 'right']) {
        handSlots[side].active = false;
        for (const m of procVisuals[side].values()) m.visible = false;
      }
      if (armState.root) armState.root.visible = false;
    }
  };
}