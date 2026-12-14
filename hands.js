
import * as THREE from 'three';

/**
 * WebXR Hand Tracking (Occlusion-Resilient + Sticky Hand-Priority Lock),
 * Triangle-BVH & Mesh-Fitted Character Surface Collision,
 * Continuous Swept Hand/Finger Collision (Zero Tunneling),
 * Locked Two-Hand Squeeze/Cradle & Single-Hand Surface-Wrapping Grab (Hands + Controllers),
 * Mesh-Thickness Calibrated Rigged Arms (.glb) with Twist-Free 1-DOF Finger Hinges,
 * Left-Palm HUD Summon, Anim Mode Pinch-Scrub, & VR/AR Toggle (Right B / Left Thumbs-Up)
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
    getSceneBounds,
    getFloorYAt,
    syncInspectorInputs,
    getEditMode,
    getAnimMode,
    getActiveTimeScale,
    setTimeScale,
    onToast,
    onSummonToolbar,
    onToggleXRMode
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
      try {
        const vp = xrFrame.getViewerPose(refSpace);
        if (vp && vp.transform) {
          xrRig.updateMatrixWorld(true);
          _vpMat.fromArray(vp.transform.matrix).premultiply(xrRig.matrixWorld);
          _vpMat.decompose(headPoseWorld.pos, headPoseWorld.quat, _vpScale);
          headPoseWorld.valid = true;
          return;
        }
      } catch {}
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
      lastLocalJoints: new Map(),
      pinching: false,
      thumbMidPinch: false
    };
  }
  const handSlots = { left: makeHandSlot(), right: makeHandSlot() };
  let lastAnyHandSeenMs = 0;

  const procHandGroup = new THREE.Group();
  scene.add(procHandGroup);
  const jointGeo = new THREE.SphereGeometry(0.0065, 8, 8);
  const procVisuals = { left: new Map(), right: new Map() };
  for (const side of ['left', 'right']) {
    const mat = new THREE.MeshBasicMaterial({
      color: side === 'left' ? 0x38bdf8 : 0x60a5fa,
      transparent: true,
      opacity: 0.78
    });
    for (const jn of XR_JOINT_NAMES) {
      const m = new THREE.Mesh(jointGeo, mat);
      m.visible = false;
      if (jn === 'wrist') m.scale.setScalar(1.45);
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

  // Left-hand Thumbs-Up VR/AR switch confirmation ring
  const thumbsUpRingMat = new THREE.MeshBasicMaterial({
    color: 0x22c55e,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.9,
    depthTest: false
  });
  const thumbsUpRingMesh = new THREE.Mesh(new THREE.RingGeometry(0.015, 0.023, 24), thumbsUpRingMat);
  thumbsUpRingMesh.visible = false;
  thumbsUpRingMesh.renderOrder = 998;
  scene.add(thumbsUpRingMesh);

  const ctrlTouchState = {
    left: {
      prevPos: new THREE.Vector3(), prevQuat: new THREE.Quaternion(), init: false,
      vel: new THREE.Vector3(), delta: new THREE.Vector3(),
      meshGrip: null, objGrab: null, objRelPos: new THREE.Vector3(), objRelQuat: new THREE.Quaternion(),
      objHistory: [], lostGraceFrames: 0
    },
    right: {
      prevPos: new THREE.Vector3(), prevQuat: new THREE.Quaternion(), init: false,
      vel: new THREE.Vector3(), delta: new THREE.Vector3(),
      meshGrip: null, objGrab: null, objRelPos: new THREE.Vector3(), objRelQuat: new THREE.Quaternion(),
      objHistory: [], lostGraceFrames: 0, prevBPressed: false
    }
  };

  let lastXRSwitchMs = 0;
  const XR_SWITCH_COOLDOWN_MS = 1800;

  const charMeshGrips = { left: null, right: null };
  const charGripReleaseFrames = { left: 0, right: 0 };

  const animPinchState = {
    active: false,
    startPos: new THREE.Vector3(),
    lastPos: new THREE.Vector3(),
    startScale: 1.0,
    didScrub: false
  };

  let frameCounter = 0;
  let loggedErr = false;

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
      left: { lostFrames: 0 },
      right: { lostFrames: 0 }
    },
    smoothRaw: {
      left: { init: false, pos: new THREE.Vector3(), quat: new THREE.Quaternion() },
      right: { init: false, pos: new THREE.Vector3(), quat: new THREE.Quaternion() }
    },
    smoothCurl: {
      left: { init: false, curl: 0, thumbIndexDist: 1, thumbMidDist: 1 },
      right: { init: false, curl: 0, thumbIndexDist: 1, thumbMidDist: 1 }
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
    squeezedItems: new Map()
  };

  // ------------------------------------------------------------------
  // 2. Adaptive Micro-Jitter Filters (from hands (1).txt)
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
  // 3. Occlusion-Resilient WebXR Hand Joint Extraction & Filtering
  // ------------------------------------------------------------------
  const _jPos = new THREE.Vector3();
  const _jQuat = new THREE.Quaternion();
  const _rigQuat = new THREE.Quaternion();
  const _invWristQ = new THREE.Quaternion();

  function refreshHandSlotsFromXR(xrFrame) {
    const prevPinch = { left: handSlots.left.pinching, right: handSlots.right.pinching };
    const prevMidPinch = { left: handSlots.left.thumbMidPinch, right: handSlots.right.thumbMidPinch };
    handSlots.left.active = false;
    handSlots.right.active = false;
    handSlots.left.pinching = false;
    handSlots.right.pinching = false;
    handSlots.left.thumbMidPinch = false;
    handSlots.right.thumbMidPinch = false;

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
      if (!wristJoint) continue;

      const wp = xrFrame.getJointPose(wristJoint, refSpace);
      if (!wp) continue;

      slot.active = true;
      lastAnyHandSeenMs = performance.now();

      slot.wristPos.set(wp.transform.position.x, wp.transform.position.y, wp.transform.position.z)
        .applyMatrix4(xrRig.matrixWorld);
      slot.wristQuat.set(wp.transform.orientation.x, wp.transform.orientation.y, wp.transform.orientation.z, wp.transform.orientation.w)
        .premultiply(_rigQuat);
      _invWristQ.copy(slot.wristQuat).invert();

      for (const jName of XR_JOINT_NAMES) {
        const jObj = src.hand.get(jName);
        let rec = slot.joints.get(jName);
        if (!rec) {
          rec = { pos: new THREE.Vector3(), quat: new THREE.Quaternion() };
          slot.joints.set(jName, rec);
        }

        const pose = jObj ? xrFrame.getJointPose(jObj, refSpace) : null;
        if (pose) {
          _jPos.set(pose.transform.position.x, pose.transform.position.y, pose.transform.position.z)
            .applyMatrix4(xrRig.matrixWorld);
          _jQuat.set(pose.transform.orientation.x, pose.transform.orientation.y, pose.transform.orientation.z, pose.transform.orientation.w)
            .premultiply(_rigQuat);
          rec.pos.copy(_jPos);
          rec.quat.copy(_jQuat);

          let lRec = slot.lastLocalJoints.get(jName);
          if (!lRec) {
            lRec = { pos: new THREE.Vector3(), quat: new THREE.Quaternion() };
            slot.lastLocalJoints.set(jName, lRec);
          }
          lRec.pos.copy(_jPos).sub(slot.wristPos).applyQuaternion(_invWristQ);
          lRec.quat.copy(_invWristQ).multiply(_jQuat);
        } else {
          const lRec = slot.lastLocalJoints.get(jName);
          if (lRec) {
            rec.pos.copy(lRec.pos).applyQuaternion(slot.wristQuat).add(slot.wristPos);
            rec.quat.copy(slot.wristQuat).multiply(lRec.quat);
          } else {
            rec.pos.copy(slot.wristPos);
            rec.quat.copy(slot.wristQuat);
          }
        }
      }

      const tRec = slot.joints.get('thumb-tip');
      const iRec = slot.joints.get('index-finger-tip');
      const mRec = slot.joints.get('middle-finger-tip');
      if (tRec && iRec) {
        const d = tRec.pos.distanceTo(iRec.pos);
        slot.pinching = prevPinch[side] ? (d < 0.048) : (d < 0.034);
      }
      if (tRec && mRec) {
        const dm = tRec.pos.distanceTo(mRec.pos);
        slot.thumbMidPinch = prevMidPinch[side] ? (dm < 0.046) : (dm < 0.033);
      }
    }
  }

  function isHandActivelyTracked(side) {
    const slot = handSlots[side];
    if (!armState.enabled || !slot?.active ||
        !Number.isFinite(slot.wristPos.x) || !Number.isFinite(slot.wristPos.y) || !Number.isFinite(slot.wristPos.z) ||
        (slot.wristPos.lengthSq() < 1e-6 && armState.trackWatch[side].lostFrames > 0)) {
      armState.trackWatch[side].lostFrames++;
      armState.smoothRaw[side].init = false;
      armState.smoothCurl[side].init = false;
      return false;
    }
    armState.trackWatch[side].lostFrames = 0;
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

    const posHz = THREE.MathUtils.lerp(18, 95, THREE.MathUtils.clamp((speed - 0.014) / 0.24, 0, 1));
    const rotHz = THREE.MathUtils.lerp(16, 92, THREE.MathUtils.clamp((angSpeed - 0.18) / 2.6, 0, 1));
    const aPos = 1.0 - Math.exp(-Math.max(0.004, dt) * posHz);
    const aRot = 1.0 - Math.exp(-Math.max(0.004, dt) * rotHz);

    sr.pos.lerp(outPos, aPos);
    sr.quat.slerp(outQuat, aRot);
    outPos.copy(sr.pos);
    outQuat.copy(sr.quat);
  }

  // ------------------------------------------------------------------
  // 4. Fast Triangle-Level BVH Collider + Mesh-Fitted Character Capsules
  // ------------------------------------------------------------------
  const BVH_MAX_TRIS = 5000;
  const BVH_LEAF_SIZE = 8;

  function buildGeometryBVH(geo) {
    if (!geo?.attributes?.position) return null;
    if (geo.userData._handBVH && geo.userData._handBVHVer === geo.attributes.position.version) {
      return geo.userData._handBVH;
    }
    const pos = geo.attributes.position;
    const idx = geo.index;
    const rawTris = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    if (rawTris <= 0) return null;

    const stride = rawTris > BVH_MAX_TRIS ? Math.ceil(rawTris / BVH_MAX_TRIS) : 1;
    const triCount = Math.floor(rawTris / stride);
    if (triCount <= 0) return null;

    const verts = new Float32Array(triCount * 9);
    const triBounds = new Float32Array(triCount * 6);
    const centroids = new Float32Array(triCount * 3);
    const order = new Uint32Array(triCount);

    for (let t = 0; t < triCount; t++) {
      const rt = t * stride;
      const i0 = idx ? idx.getX(rt * 3) : rt * 3;
      const i1 = idx ? idx.getX(rt * 3 + 1) : rt * 3 + 1;
      const i2 = idx ? idx.getX(rt * 3 + 2) : rt * 3 + 2;
      const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
      const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
      const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);

      const vOff = t * 9;
      verts[vOff] = ax; verts[vOff + 1] = ay; verts[vOff + 2] = az;
      verts[vOff + 3] = bx; verts[vOff + 4] = by; verts[vOff + 5] = bz;
      verts[vOff + 6] = cx; verts[vOff + 7] = cy; verts[vOff + 8] = cz;

      const bOff = t * 6;
      triBounds[bOff] = Math.min(ax, bx, cx);
      triBounds[bOff + 1] = Math.min(ay, by, cy);
      triBounds[bOff + 2] = Math.min(az, bz, cz);
      triBounds[bOff + 3] = Math.max(ax, bx, cx);
      triBounds[bOff + 4] = Math.max(ay, by, cy);
      triBounds[bOff + 5] = Math.max(az, bz, cz);

      const cOff = t * 3;
      centroids[cOff] = (ax + bx + cx) * (1 / 3);
      centroids[cOff + 1] = (ay + by + cy) * (1 / 3);
      centroids[cOff + 2] = (az + bz + cz) * (1 / 3);
      order[t] = t;
    }

    const sampleCount = Math.min(24, triCount);
    const sampleStep = Math.max(1, Math.floor(triCount / sampleCount));
    const sampleVerts = new Float32Array(sampleCount * 3);
    for (let s = 0; s < sampleCount; s++) {
      const cOff = (s * sampleStep) * 3;
      sampleVerts[s * 3] = centroids[cOff];
      sampleVerts[s * 3 + 1] = centroids[cOff + 1];
      sampleVerts[s * 3 + 2] = centroids[cOff + 2];
    }

    const maxNodes = Math.max(2, triCount * 2);
    const nMinX = new Float32Array(maxNodes), nMinY = new Float32Array(maxNodes), nMinZ = new Float32Array(maxNodes);
    const nMaxX = new Float32Array(maxNodes), nMaxY = new Float32Array(maxNodes), nMaxZ = new Float32Array(maxNodes);
    const nLeft = new Int32Array(maxNodes), nRight = new Int32Array(maxNodes);
    let nodeCount = 0;

    function buildNode(start, count) {
      const ni = nodeCount++;
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
      let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

      for (let i = 0; i < count; i++) {
        const ti = order[start + i], bOff = ti * 6, cOff = ti * 3;
        if (triBounds[bOff] < minX) minX = triBounds[bOff];
        if (triBounds[bOff + 1] < minY) minY = triBounds[bOff + 1];
        if (triBounds[bOff + 2] < minZ) minZ = triBounds[bOff + 2];
        if (triBounds[bOff + 3] > maxX) maxX = triBounds[bOff + 3];
        if (triBounds[bOff + 4] > maxY) maxY = triBounds[bOff + 4];
        if (triBounds[bOff + 5] > maxZ) maxZ = triBounds[bOff + 5];
        const cx = centroids[cOff], cy = centroids[cOff + 1], cz = centroids[cOff + 2];
        if (cx < cMinX) cMinX = cx; if (cx > cMaxX) cMaxX = cx;
        if (cy < cMinY) cMinY = cy; if (cy > cMaxY) cMaxY = cy;
        if (cz < cMinZ) cMinZ = cz; if (cz > cMaxZ) cMaxZ = cz;
      }

      nMinX[ni] = minX; nMinY[ni] = minY; nMinZ[ni] = minZ;
      nMaxX[ni] = maxX; nMaxY[ni] = maxY; nMaxZ[ni] = maxZ;

      if (count <= BVH_LEAF_SIZE) {
        nLeft[ni] = start;
        nRight[ni] = -count;
        return ni;
      }

      const ex = cMaxX - cMinX, ey = cMaxY - cMinY, ez = cMaxZ - cMinZ;
      let axis = 0;
      if (ey > ex && ey >= ez) axis = 1;
      else if (ez > ex && ez > ey) axis = 2;

      if ((axis === 0 ? ex : (axis === 1 ? ey : ez)) < 1e-7) {
        nLeft[ni] = start;
        nRight[ni] = -count;
        return ni;
      }

      const splitVal = axis === 0 ? (cMinX + cMaxX) * 0.5 : (axis === 1 ? (cMinY + cMaxY) * 0.5 : (cMinZ + cMaxZ) * 0.5);
      let mid = start, hi = start + count - 1;
      while (mid <= hi) {
        if (centroids[order[mid] * 3 + axis] < splitVal) mid++;
        else {
          const tmp = order[mid];
          order[mid] = order[hi];
          order[hi] = tmp;
          hi--;
        }
      }
      let leftCount = mid - start;
      if (leftCount === 0 || leftCount === count) leftCount = count >> 1;
      nLeft[ni] = buildNode(start, leftCount);
      nRight[ni] = buildNode(start + leftCount, count - leftCount);
      return ni;
    }

    buildNode(0, triCount);
    const bvh = {
      verts, order, triCount, nodeCount, sampleVerts,
      nMinX, nMinY, nMinZ, nMaxX, nMaxY, nMaxZ, nLeft, nRight,
      centerX: (nMinX[0] + nMaxX[0]) * 0.5,
      centerY: (nMinY[0] + nMaxY[0]) * 0.5,
      centerZ: (nMinZ[0] + nMaxZ[0]) * 0.5,
      hx: (nMaxX[0] - nMinX[0]) * 0.5,
      hy: (nMaxY[0] - nMinY[0]) * 0.5,
      hz: (nMaxZ[0] - nMinZ[0]) * 0.5
    };
    geo.userData._handBVH = bvh;
    geo.userData._handBVHVer = geo.attributes.position.version;
    return bvh;
  }

  function closestPointOnTriangle(p, a, b, c, out) {
    const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
    const acx = c.x - a.x, acy = c.y - a.y, acz = c.z - a.z;
    const apx = p.x - a.x, apy = p.y - a.y, apz = p.z - a.z;
    const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) { out.copy(a); return 0; }
    const bpx = p.x - b.x, bpy = p.y - b.y, bpz = p.z - b.z;
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { out.copy(b); return 0; }
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); out.set(a.x + v * abx, a.y + v * aby, a.z + v * abz); return 0; }
    const cpx = p.x - c.x, cpy = p.y - c.y, cpz = p.z - c.z;
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) { out.copy(c); return 0; }
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); out.set(a.x + w * acx, a.y + w * acy, a.z + w * acz); return 0; }
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
      const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
      out.set(b.x + w * (c.x - b.x), b.y + w * (c.y - b.y), b.z + w * (c.z - b.z));
      return 0;
    }
    const denom = 1.0 / (va + vb + vc), v = vb * denom, w = vc * denom;
    out.set(a.x + abx * v + acx * w, a.y + aby * v + acy * w, a.z + abz * v + acz * w);
    return 1;
  }

  const _insideStack = new Int32Array(256);
  const _searchStack = new Int32Array(256);

  function isLocalPointInsideBVH(bvh, px, py, pz) {
    const { nMinX, nMinY, nMinZ, nMaxX, nMaxY, nMaxZ, nLeft, nRight, verts, order } = bvh;
    if (px < nMinX[0] || px > nMaxX[0] || py < nMinY[0] || py > nMaxY[0] || pz < nMinZ[0] || pz > nMaxZ[0]) return false;
    let hits = 0, sp = 0;
    _insideStack[sp++] = 0;
    while (sp > 0) {
      const ni = _insideStack[--sp];
      if (nMaxX[ni] < px || py < nMinY[ni] || py > nMaxY[ni] || pz < nMinZ[ni] || pz > nMaxZ[ni]) continue;
      if (nRight[ni] < 0) {
        const start = nLeft[ni], cnt = -nRight[ni];
        for (let k = 0; k < cnt; k++) {
          const vOff = order[start + k] * 9;
          const ax = verts[vOff], ay = verts[vOff + 1], az = verts[vOff + 2];
          const bx = verts[vOff + 3], by = verts[vOff + 4], bz = verts[vOff + 5];
          const cx = verts[vOff + 6], cy = verts[vOff + 7], cz = verts[vOff + 8];
          const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
          const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
          const det = e1z * e2y - e1y * e2z;
          if (det > -1e-9 && det < 1e-9) continue;
          const invDet = 1.0 / det;
          const tx = px - ax, ty = py - ay, tz = pz - az;
          const u = (tz * e2y - ty * e2z) * invDet;
          if (u < 0 || u > 1) continue;
          const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
          const v = qx * invDet;
          if (v < 0 || u + v > 1) continue;
          if ((e2x * qx + e2y * qy + e2z * qz) * invDet > 1e-5) hits++;
        }
      } else if (sp < 252) {
        _insideStack[sp++] = nLeft[ni];
        _insideStack[sp++] = nRight[ni];
      }
    }
    return (hits & 1) === 1;
  }

  const _cBox = new THREE.Box3();
  const _cBoxTmp = new THREE.Box3();
  const _cBoxPt = new THREE.Vector3();
  const _cWPos = new THREE.Vector3();
  const _cLocalPt = new THREE.Vector3();
  const _cInvMat = new THREE.Matrix4();
  const _cWorldM = new THREE.Matrix4();
  const _cInstM = new THREE.Matrix4();
  const _cTriA = new THREE.Vector3(), _cTriB = new THREE.Vector3(), _cTriC = new THREE.Vector3();
  const _cClosest = new THREE.Vector3(), _cEdge1 = new THREE.Vector3(), _cEdge2 = new THREE.Vector3();
  const _cTriN = new THREE.Vector3(), _cDiff = new THREE.Vector3();
  const _cBestPt = new THREE.Vector3(), _cBestN = new THREE.Vector3();
  const _cSavedPt = new THREE.Vector3(), _cSavedN = new THREE.Vector3();

  function computeItemLocalBoxFast(item, outBox) {
    if (item._cachedLocalBox && item._cachedLocalBoxObj === item.object) {
      return outBox.copy(item._cachedLocalBox);
    }
    const obj = item.object;
    obj.updateMatrixWorld(true);
    const invRoot = new THREE.Matrix4().copy(obj.matrixWorld).invert();
    const localM = new THREE.Matrix4();
    outBox.makeEmpty();
    let has = false;
    obj.traverse((m) => {
      if (!m.visible) return;
      if (typeof m.getBoundingBox === 'function') {
        try {
          const sb = m.getBoundingBox(true);
          if (sb && !sb.isEmpty()) {
            localM.multiplyMatrices(invRoot, m.matrixWorld);
            _cBoxTmp.copy(sb).applyMatrix4(localM);
            outBox.union(_cBoxTmp);
            has = true;
          }
        } catch {}
      } else if ((m.isMesh || m.isPoints) && m.geometry) {
        if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
        if (m.geometry.boundingBox && !m.geometry.boundingBox.isEmpty()) {
          localM.multiplyMatrices(invRoot, m.matrixWorld);
          _cBoxTmp.copy(m.geometry.boundingBox).applyMatrix4(localM);
          outBox.union(_cBoxTmp);
          has = true;
        }
      }
    });
    if (!has || outBox.isEmpty()) outBox.set(new THREE.Vector3(-0.2, 0, -0.2), new THREE.Vector3(0.2, 0.4, 0.2));
    item._cachedLocalBox = outBox.clone();
    item._cachedLocalBoxObj = obj;
    return outBox;
  }

  function computeItemWorldBoxFast(item, outBox) {
    computeItemLocalBoxFast(item, outBox);
    item.object.updateMatrixWorld(true);
    outBox.applyMatrix4(item.object.matrixWorld);
    return outBox;
  }

  function buildItemCollider(item) {
    const obj = item.object;
    computeItemWorldBoxFast(item, _cBox);
    const sz = new THREE.Vector3();
    _cBox.getSize(sz);
    const centerW = new THREE.Vector3();
    _cBox.getCenter(centerW);
    const localCenter = obj.worldToLocal(centerW.clone());

    const broadR = _cBox.isEmpty() ? 0.18 : Math.max(0.06, sz.length() * 0.5);
    const mass = THREE.MathUtils.clamp(0.4 + sz.x * sz.y * sz.z * 14, 0.35, 16.0);

    const bvhParts = [];
    obj.traverse((m) => {
      if (!m.visible || (!m.isMesh && !m.isInstancedMesh)) return;
      const bvh = buildGeometryBVH(m.geometry);
      if (!bvh) return;
      if (m.isInstancedMesh) {
        for (let idx = 0; idx < Math.min(m.count || 0, 256); idx++) {
          bvhParts.push({ mesh: m, instanceIndex: idx, bvh });
        }
      } else {
        bvhParts.push({ mesh: m, instanceIndex: -1, bvh });
      }
    });

    item._handCollider = {
      broadR,
      mass,
      bvhParts,
      localCenter,
      scaleX: obj.scale.x
    };
    if (item.physics) item.physics.mass = mass;
    return item._handCollider;
  }

  function getItemCollider(item) {
    if (!item._handCollider || Math.abs(item._handCollider.scaleX - item.object.scale.x) > 0.01) {
      return buildItemCollider(item);
    }
    return item._handCollider;
  }

  // Fast Mesh-Fitted Character Capsules (Built ONCE, Cached Per Frame)
  const _fitPt = new THREE.Vector3();
  const _fitClose = new THREE.Vector3();

  function buildCharacterMeshCapsules(item) {
    const baseCaps = ikManager?.getCharacterBodyCapsules ? ikManager.getCharacterBodyCapsules(item) : [];
    const obj = item.object;
    obj.updateMatrixWorld(true);
    const s = Math.max(0.1, obj.scale.x);

    const boneCaps = baseCaps.map((c) => {
      let b1 = null, b2 = c.bone;
      const m = item.ik?.rig?.map;
      if (m) {
        if (c.part === 'torso') { b1 = m.hips; b2 = m.chest || m.spine || m.hips; }
        else if (c.part === 'head') { b1 = m.head; b2 = m.head; }
        else if (c.part === 'leftArm') {
          if (c.bone === m.leftForeArm) { b1 = m.leftUpperArm; b2 = m.leftForeArm; }
          else { b1 = m.leftForeArm; b2 = m.leftHand; }
        } else if (c.part === 'rightArm') {
          if (c.bone === m.rightForeArm) { b1 = m.rightUpperArm; b2 = m.rightForeArm; }
          else { b1 = m.rightForeArm; b2 = m.rightHand; }
        } else if (c.part === 'leftLeg') {
          if (c.bone === m.leftCalf) { b1 = m.leftThigh; b2 = m.leftCalf; }
          else { b1 = m.leftCalf; b2 = m.leftFoot; }
        } else if (c.part === 'rightLeg') {
          if (c.bone === m.rightCalf) { b1 = m.rightThigh; b2 = m.rightCalf; }
          else { b1 = m.rightCalf; b2 = m.rightFoot; }
        }
      }
      return {
        item,
        part: c.part,
        b1,
        b2: b2 || c.bone,
        isHead: c.part === 'head',
        rands: [],
        unscaledR: c.r / s,
        a: new THREE.Vector3().copy(c.a),
        b: new THREE.Vector3().copy(c.b),
        r: c.r
      };
    });

    obj.traverse((mesh) => {
      if (!mesh.visible || !mesh.isMesh || !mesh.geometry?.attributes?.position) return;
      const pos = mesh.geometry.attributes.position;
      const count = pos.count;
      const stride = Math.max(1, Math.floor(count / 2400));
      const wm = mesh.matrixWorld;
      for (let i = 0; i < count; i += stride) {
        _fitPt.fromBufferAttribute(pos, i).applyMatrix4(wm);
        let bestCap = null, bestD = Infinity;
        for (let ci = 0; ci < boneCaps.length; ci++) {
          const bc = boneCaps[ci];
          closestOnSeg(_fitPt, bc.a, bc.b, _fitClose);
          const d = _fitPt.distanceTo(_fitClose);
          if (d < bestD && d < bc.unscaledR * s * 2.2) {
            bestD = d;
            bestCap = bc;
          }
        }
        if (bestCap) bestCap.rands.push(bestD / s);
      }
    });

    for (const bc of boneCaps) {
      if (bc.rands.length >= 8) {
        bc.rands.sort((x, y) => x - y);
        const p75 = bc.rands[Math.min(bc.rands.length - 1, Math.floor(bc.rands.length * 0.72))];
        bc.unscaledR = THREE.MathUtils.clamp(p75, 0.026 * (bc.part === 'torso' ? 3.0 : 1.0), 0.24);
      }
      bc.rands = null;
    }

    item._charCapsuleRig = boneCaps;
    item._charCapsFrame = -1;
    return boneCaps;
  }

  function getCharacterCapsulesFast(item) {
    if (!item._charCapsuleRig) buildCharacterMeshCapsules(item);
    const caps = item._charCapsuleRig;
    if (item._charCapsFrame === frameCounter) return caps;
    item._charCapsFrame = frameCounter;

    const s = Math.max(0.1, item.object.scale.x);
    for (let i = 0; i < caps.length; i++) {
      const c = caps[i];
      c.r = c.unscaledR * s;
      if (c.isHead && c.b1) {
        c.b1.getWorldPosition(c.a);
        c.b.copy(c.a);
        c.b.y += 0.14 * s;
      } else if (c.b1 && c.b2) {
        c.b1.getWorldPosition(c.a);
        c.b2.getWorldPosition(c.b);
      }
    }
    return caps;
  }

  function testCharacterMeshContact(probePtW, probeRadius, item, outHit) {
    const caps = getCharacterCapsulesFast(item);
    let bestPen = 0;
    let bestBone = null;

    for (let i = 0; i < caps.length; i++) {
      const cap = caps[i];
      closestOnSeg(probePtW, cap.a, cap.b, _capClosest);
      _capDiff.subVectors(probePtW, _capClosest);
      const needR = cap.r + probeRadius;
      const dSq = _capDiff.lengthSq();
      if (dSq < needR * needR && dSq > 1e-10) {
        const d = Math.sqrt(dSq);
        const pen = needR - d;
        if (pen > bestPen) {
          bestPen = pen;
          bestBone = cap.b2 || cap.b1 || item.ik?.rig?.map?.hips || null;
          _capDiff.divideScalar(d);
          outHit.point.copy(_capClosest).addScaledVector(_capDiff, cap.r);
          outHit.normal.copy(_capDiff);
        }
      }
    }

    if (bestPen > 0) {
      outHit.pen = bestPen;
      outHit.bone = bestBone;
      return true;
    }
    return false;
  }

  function invalidateItemCollider(item) {
    if (item) {
      item._handCollider = null;
      item._charCapsuleRig = null;
      item._cachedLocalBox = null;
    }
  }

  function getObjectMinY(item) {
    computeItemWorldBoxFast(item, _cBox);
    return _cBox.isEmpty() ? item.object.position.y : _cBox.min.y;
  }

  function getObjectWorldCenter(item, out) {
    if (item.classification === 'character') {
      item.object.getWorldPosition(out);
      out.y += 0.9 * Math.max(0.1, item.object.scale.x);
      return out;
    }
    const col = getItemCollider(item);
    item.object.updateMatrixWorld(true);
    return out.copy(col.localCenter).applyMatrix4(item.object.matrixWorld);
  }

  function searchClosestTriangleInBVH(bvh, probeW, searchRadius, prevProbeW, forceOutwardDir) {
    const ie = _cInvMat.elements;
    const rx = searchRadius * Math.hypot(ie[0], ie[4], ie[8]);
    const ry = searchRadius * Math.hypot(ie[1], ie[5], ie[9]);
    const rz = searchRadius * Math.hypot(ie[2], ie[6], ie[10]);
    const { nMinX, nMinY, nMinZ, nMaxX, nMaxY, nMaxZ, nLeft, nRight, verts, order } = bvh;
    const qMinX = _cLocalPt.x - rx, qMaxX = _cLocalPt.x + rx;
    const qMinY = _cLocalPt.y - ry, qMaxY = _cLocalPt.y + ry;
    const qMinZ = _cLocalPt.z - rz, qMaxZ = _cLocalPt.z + rz;

    let bestDistSq = searchRadius * searchRadius, found = false, bestCrossed = false;
    if (qMaxX >= nMinX[0] && qMinX <= nMaxX[0] && qMaxY >= nMinY[0] && qMinY <= nMaxY[0] && qMaxZ >= nMinZ[0] && qMinZ <= nMaxZ[0]) {
      let sp = 0;
      _searchStack[sp++] = 0;
      while (sp > 0) {
        const ni = _searchStack[--sp];
        if (qMaxX < nMinX[ni] || qMinX > nMaxX[ni] || qMaxY < nMinY[ni] || qMinY > nMaxY[ni] || qMaxZ < nMinZ[ni] || qMinZ > nMaxZ[ni]) continue;
        if (nRight[ni] < 0) {
          const start = nLeft[ni], cnt = -nRight[ni];
          for (let k = 0; k < cnt; k++) {
            const vOff = order[start + k] * 9;
            _cTriA.set(verts[vOff], verts[vOff + 1], verts[vOff + 2]).applyMatrix4(_cWorldM);
            _cTriB.set(verts[vOff + 3], verts[vOff + 4], verts[vOff + 5]).applyMatrix4(_cWorldM);
            _cTriC.set(verts[vOff + 6], verts[vOff + 7], verts[vOff + 8]).applyMatrix4(_cWorldM);
            const isInt = closestPointOnTriangle(probeW, _cTriA, _cTriB, _cTriC, _cClosest);
            const dSq = probeW.distanceToSquared(_cClosest);
            if (dSq >= bestDistSq) continue;

            bestDistSq = dSq;
            found = true;
            bestCrossed = false;
            _cBestPt.copy(_cClosest);
            _cEdge1.subVectors(_cTriB, _cTriA);
            _cEdge2.subVectors(_cTriC, _cTriA);
            _cTriN.crossVectors(_cEdge1, _cEdge2);
            const hasTriN = _cTriN.lengthSq() > 1e-12;
            if (hasTriN) _cTriN.normalize();

            if (prevProbeW && isInt === 1 && hasTriN && !forceOutwardDir) {
              const sPrev = (prevProbeW.x - _cTriA.x) * _cTriN.x + (prevProbeW.y - _cTriA.y) * _cTriN.y + (prevProbeW.z - _cTriA.z) * _cTriN.z;
              const sCurr = (probeW.x - _cTriA.x) * _cTriN.x + (probeW.y - _cTriA.y) * _cTriN.y + (probeW.z - _cTriA.z) * _cTriN.z;
              if ((sPrev > 1e-6 && sCurr < -1e-6) || (sPrev < -1e-6 && sCurr > 1e-6)) {
                bestCrossed = true;
                _cBestN.copy(_cTriN);
                if (sPrev < 0) _cBestN.negate();
              }
            }
            if (!bestCrossed) {
              if (forceOutwardDir) _cDiff.subVectors(_cClosest, probeW);
              else _cDiff.subVectors(probeW, _cClosest);
              if (dSq > 1e-10) _cBestN.copy(_cDiff).divideScalar(Math.sqrt(dSq));
              else if (hasTriN) _cBestN.copy(_cTriN);
              else _cBestN.set(0, 1, 0);
            }
          }
        } else if (sp < 252) {
          _searchStack[sp++] = nLeft[ni];
          _searchStack[sp++] = nRight[ni];
        }
      }
    }
    return found ? { distSq: bestDistSq, crossed: bestCrossed } : null;
  }

  function queryPartBVH(part, probeW, radius, checkInside, prevProbeW) {
    const { mesh, instanceIndex, bvh } = part;
    mesh.updateMatrixWorld(true);
    if (instanceIndex >= 0) {
      mesh.getMatrixAt(instanceIndex, _cInstM);
      _cWorldM.multiplyMatrices(mesh.matrixWorld, _cInstM);
    } else {
      _cWorldM.copy(mesh.matrixWorld);
    }
    if (Math.abs(_cWorldM.determinant()) < 1e-24) return null;
    _cInvMat.copy(_cWorldM).invert();
    _cLocalPt.copy(probeW).applyMatrix4(_cInvMat);

    if (checkInside && isLocalPointInsideBVH(bvh, _cLocalPt.x, _cLocalPt.y, _cLocalPt.z)) {
      const e = _cWorldM.elements;
      const maxSpan = Math.max(radius * 2, Math.hypot(
        bvh.hx * Math.hypot(e[0], e[1], e[2]),
        bvh.hy * Math.hypot(e[4], e[5], e[6]),
        bvh.hz * Math.hypot(e[8], e[9], e[10])
      ) * 2.15 + radius);
      const hitIn = searchClosestTriangleInBVH(bvh, probeW, maxSpan, null, true);
      if (hitIn) {
        const dist = Math.sqrt(hitIn.distSq);
        return { pen: radius + dist, dist, pt: _cBestPt, n: _cBestN };
      }
    }

    const hit = searchClosestTriangleInBVH(bvh, probeW, radius, prevProbeW, false);
    if (hit) {
      const dist = Math.sqrt(hit.distSq);
      return { pen: hit.crossed ? radius + dist : radius - dist, dist, pt: _cBestPt, n: _cBestN };
    }
    return null;
  }

  function testObjectContactFast(probePtW, probeRadius, item, outHit, checkInside = true, prevProbePtW = null) {
    if (item.classification === 'character') {
      return testCharacterMeshContact(probePtW, probeRadius, item, outHit);
    }
    const col = getItemCollider(item);
    if (col.bvhParts.length > 0) {
      let bestPen = 0;
      for (let i = 0; i < col.bvhParts.length; i++) {
        const hit = queryPartBVH(col.bvhParts[i], probePtW, probeRadius, checkInside, prevProbePtW);
        if (hit && hit.pen > bestPen) {
          bestPen = hit.pen;
          _cSavedPt.copy(hit.pt);
          _cSavedN.copy(hit.n);
        }
      }
      if (bestPen <= 0) return false;
      outHit.point.copy(_cSavedPt);
      outHit.normal.copy(_cSavedN);
      outHit.pen = bestPen;
      outHit.bone = null;
      return true;
    }

    computeItemWorldBoxFast(item, _cBox);
    if (_cBox.isEmpty()) return false;
    _cBox.clampPoint(probePtW, _cBoxPt);
    const dSq = probePtW.distanceToSquared(_cBoxPt);
    if (dSq >= probeRadius * probeRadius) return false;
    const d = Math.sqrt(dSq);
    outHit.point.copy(_cBoxPt);
    if (d > 1e-5) outHit.normal.subVectors(probePtW, _cBoxPt).divideScalar(d);
    else {
      _cBox.getCenter(_cWPos);
      outHit.normal.subVectors(probePtW, _cWPos);
      if (outHit.normal.lengthSq() > 1e-6) outHit.normal.normalize();
      else outHit.normal.set(0, 1, 0);
    }
    outHit.pen = probeRadius - d;
    outHit.bone = null;
    return true;
  }

  function getRigidObjectItems() {
    return getItems().filter((it) => it.object.visible && it.classification === 'object');
  }

  function getCharacterItems() {
    return getItems().filter((it) => it.object.visible && it.classification === 'character');
  }

  function getBaseFloorY(x, z) {
    if (getSceneBounds) {
      const sb = getSceneBounds();
      if (sb && Number.isFinite(sb.min.y)) {
        const fy = getFloorYAt ? getFloorYAt(x, z) : sb.min.y;
        return Math.min(fy, sb.min.y + 0.15);
      }
    }
    return getFloorYAt ? getFloorYAt(x, z) : 0;
  }

  // ------------------------------------------------------------------
  // 5. Real Rigid-Body Torque, Friction, World Collisions & Throw Physics
  // ------------------------------------------------------------------
  const hitTmp = { point: new THREE.Vector3(), normal: new THREE.Vector3(), pen: 0, item: null, bone: null };
  const tmpCenter = new THREE.Vector3();
  const tmpTorque = new THREE.Vector3();
  const tmpRotQ = new THREE.Quaternion();
  const tmpAxis = new THREE.Vector3();

  function addObjectSpin(item, contactPtW, deltaVel) {
    if (!item?.object) return;
    if (!item.physics) {
      item.physics = { vel: new THREE.Vector3(), angVel: new THREE.Vector3(), gravity: true, enabled: true, mass: 1.5 };
    }
    const col = getItemCollider(item);
    const R = THREE.MathUtils.clamp(col.broadR * 0.72, 0.04, 0.65);
    getObjectWorldCenter(item, tmpCenter);
    const r = contactPtW.clone().sub(tmpCenter);
    if (r.lengthSq() < (R * 0.14) ** 2) return;

    tmpTorque.crossVectors(r, deltaVel);
    const invInertia = 1.0 / (0.65 * R * R);
    tmpTorque.multiplyScalar(invInertia);
    if (tmpTorque.lengthSq() < 1e-4) return;

    item.physics.angVel.addScaledVector(tmpTorque, 0.65);
    if (item.physics.angVel.length() > 14) item.physics.angVel.setLength(14);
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
      const floorY = getBaseFloorY(item.object.position.x, item.object.position.z);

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
          p.vel.x *= Math.exp(-dt * 8.0);
          p.vel.z *= Math.exp(-dt * 8.0);
          p.angVel.multiplyScalar(Math.exp(-dt * 9.5));
        } else {
          p.vel.multiplyScalar(Math.exp(-dt * 0.35));
          p.angVel.multiplyScalar(Math.exp(-dt * 1.6));
        }
        syncInspectorInputs?.();
      } else {
        p.vel.set(0, 0, 0);
        p.angVel.multiplyScalar(Math.exp(-dt * 8.0));
      }
    }
  }

  function getItemSamplePointsW(item, col) {
    const out = [];
    const instM = new THREE.Matrix4(), wM = new THREE.Matrix4();
    for (let i = 0; i < Math.min(col.bvhParts.length, 4); i++) {
      const { mesh, instanceIndex, bvh } = col.bvhParts[i];
      if (!bvh) continue;
      if (instanceIndex >= 0) {
        mesh.getMatrixAt(instanceIndex, instM);
        wM.multiplyMatrices(mesh.matrixWorld, instM);
      } else {
        wM.copy(mesh.matrixWorld);
      }
      out.push(new THREE.Vector3(bvh.centerX, bvh.centerY, bvh.centerZ).applyMatrix4(wM));
      if (col.bvhParts.length <= 2 && bvh.sampleVerts?.length) {
        const sv = bvh.sampleVerts;
        for (let k = 0; k < sv.length; k += 3) {
          out.push(new THREE.Vector3(sv[k], sv[k + 1], sv[k + 2]).applyMatrix4(wM));
        }
      }
    }
    if (!out.length) {
      const p = new THREE.Vector3();
      item.object.getWorldPosition(p);
      out.push(p);
    }
    return { pts: out, rad: 0.004 };
  }

  function resolveObjectWorldCollisions(item, allObjects, depth = 0) {
    if (!item?.object) return new THREE.Vector3();
    const totalPush = new THREE.Vector3();
    item.object.updateMatrixWorld(true);

    const floorY = getBaseFloorY(item.object.position.x, item.object.position.z);
    const minY = getObjectMinY(item);
    if (minY < floorY - 0.0004) {
      const lift = floorY - minY;
      item.object.position.y += lift;
      totalPush.y += lift;
      item.object.updateMatrixWorld(true);
      if (item.physics?.vel && item.physics.vel.y < 0) item.physics.vel.y = 0;
    }

    if (depth > 1) return totalPush;

    const col = getItemCollider(item);
    if (!col.bvhParts.length || col.broadR > 3.0) return totalPush;

    const { pts: samplePts, rad: sampleRad } = getItemSamplePointsW(item, col);
    const itemW = new THREE.Vector3();
    getObjectWorldCenter(item, itemW);
    const otherW = new THREE.Vector3();

    for (let oi = 0; oi < allObjects.length; oi++) {
      const other = allObjects[oi];
      if (other === item || !other?.object?.parent) continue;
      if (item.heldBy && other.heldBy === item.heldBy) continue;

      const oCol = getItemCollider(other);
      if (!oCol.bvhParts.length) continue;
      getObjectWorldCenter(other, otherW);
      const maxDist = col.broadR + oCol.broadR + 0.06;
      if (itemW.distanceToSquared(otherW) > maxDist * maxDist) continue;

      const otherMovable = !other.isHeld;

      const applyContactFromSelf = (pen, normal, pt) => {
        if (pen < 0.0005) return false;
        if (otherMovable && depth === 0) {
          const compOther = THREE.MathUtils.clamp(col.mass / (col.mass + oCol.mass), 0.12, 0.88);
          const pushOther = normal.clone().negate().multiplyScalar(pen * compOther);
          other.object.position.add(pushOther);
          const otherBlocked = resolveObjectWorldCollisions(other, allObjects, 1);
          const netPush = pushOther.clone().add(otherBlocked);

          if (other.physics?.vel) {
            const intoOther = normal.clone().negate();
            const speedOut = item.physics?.vel ? Math.max(0.18, item.physics.vel.dot(intoOther)) : 0.35;
            const curOther = other.physics.vel.dot(intoOther);
            if (speedOut > curOther) {
              other.physics.vel.addScaledVector(intoOther, (speedOut - curOther) * compOther);
            }
            addObjectSpin(other, pt, intoOther.clone().multiplyScalar(speedOut * 0.45));
          }

          const pushSelf = normal.clone().multiplyScalar(pen * (1.0 - compOther));
          if (otherBlocked.dot(normal) > 0) {
            pushSelf.addScaledVector(normal, otherBlocked.dot(normal) * 0.85);
          }
          item.object.position.add(pushSelf);
          totalPush.add(pushSelf);
          for (let k = 0; k < samplePts.length; k++) samplePts[k].add(pushSelf);
          item.object.updateMatrixWorld(true);
          return netPush.lengthSq() < 1e-10;
        } else {
          const pushSelf = normal.clone().multiplyScalar(pen);
          item.object.position.add(pushSelf);
          totalPush.add(pushSelf);
          for (let k = 0; k < samplePts.length; k++) samplePts[k].add(pushSelf);
          item.object.updateMatrixWorld(true);
          return false;
        }
      };

      for (let si = 0; si < samplePts.length; si++) {
        if (testObjectContactFast(samplePts[si], sampleRad, other, hitTmp, true)) {
          if (applyContactFromSelf(hitTmp.pen, hitTmp.normal, hitTmp.point)) break;
        }
      }

      if (depth === 0) {
        const { pts: oPts, rad: oRad } = getItemSamplePointsW(other, oCol);
        for (let si = 0; si < oPts.length; si++) {
          if (testObjectContactFast(oPts[si], oRad, item, hitTmp, true)) {
            const normalFromOtherToSelf = hitTmp.normal.clone().negate();
            if (applyContactFromSelf(hitTmp.pen, normalFromOtherToSelf, hitTmp.point)) break;
          }
        }
      }
    }

    const floorY2 = getBaseFloorY(item.object.position.x, item.object.position.z);
    const minY2 = getObjectMinY(item);
    if (minY2 < floorY2) {
      const lift2 = floorY2 - minY2;
      item.object.position.y += lift2;
      totalPush.y += lift2;
      item.object.updateMatrixWorld(true);
    }

    return totalPush;
  }

  function applyContactPhysics(item, hit, vHand, handDelta, compliance, allObjects, dt, gentleGrab = false) {
    if (item.isHeld) return hit.pen;
    if (!item.physics) {
      item.physics = { vel: new THREE.Vector3(), angVel: new THREE.Vector3(), gravity: true, enabled: true, mass: 1.5 };
    }

    const intoObj = hit.normal.clone().negate();
    const effCompliance = gentleGrab ? Math.min(compliance, 0.38) : compliance;
    const pushAmt = hit.pen * effCompliance;
    const pushVec = intoObj.clone().multiplyScalar(pushAmt);

    item.object.position.add(pushVec);
    const envPushBack = resolveObjectWorldCollisions(item, allObjects, 0);
    const resistedByEnv = Math.max(0, envPushBack.dot(hit.normal));
    const backToHand = hit.pen * (1.0 - effCompliance) + resistedByEnv;

    const p = item.physics;
    if (p?.vel) {
      const targetVel = p.vel;
      const vHandInto = vHand.dot(intoObj);
      const vObjInto = targetVel.dot(intoObj);

      let normalImp = 0;
      if (vHandInto > vObjInto) {
        const restitution = (!gentleGrab && vHandInto > 0.9) ? 0.22 * effCompliance : 0.0;
        const targetV = vHandInto * (1.0 + restitution);
        const dv = Math.min(8.5, (targetV - vObjInto) * Math.min(1.0, effCompliance * (gentleGrab ? 0.45 : 1.12)));
        if (dv > 0.004) {
          targetVel.addScaledVector(intoObj, dv);
          addObjectSpin(item, hit.point, intoObj.clone().multiplyScalar(dv));
          normalImp = dv;
        }
      }

      const tangentHandVel = vHand.clone().addScaledVector(intoObj, -vHand.dot(intoObj));
      const tangentObjVel = targetVel.clone().addScaledVector(intoObj, -vObjInto);
      const relTan = tangentHandVel.sub(tangentObjVel);
      const relTanLen = relTan.length();
      if (relTanLen > 0.02) {
        const mu = intoObj.y > 0.35 ? 0.72 : 0.42;
        const maxFricImp = Math.max(normalImp * mu, 0.25 * effCompliance * Math.min(1.0, dt * 18));
        const tanImp = Math.min(relTanLen * effCompliance * 0.55, maxFricImp);
        const tanVec = relTan.multiplyScalar(tanImp / relTanLen);
        targetVel.add(tanVec);
        addObjectSpin(item, hit.point, tanVec);
      }

      if (intoObj.y > 0.35 && vHand.y >= targetVel.y - 0.25) {
        const antiGrav = 9.81 * Math.min(0.025, Math.max(0.001, dt)) * 0.72;
        if (targetVel.y < vHand.y + antiGrav) targetVel.y = vHand.y + antiGrav;
        const grip = THREE.MathUtils.clamp((intoObj.y - 0.30) * 1.4, 0, 1);
        const tangentDelta = handDelta.clone().addScaledVector(intoObj, -handDelta.dot(intoObj));
        if (tangentDelta.lengthSq() > 1e-9) {
          item.object.position.addScaledVector(tangentDelta, grip * effCompliance * 0.94);
          resolveObjectWorldCollisions(item, allObjects, 0);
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
    else item.physics.vel.set(0, 0, 0);

    const first = pts[0], last = pts[pts.length - 1];
    const spanT = Math.max(0.016, (last.t - first.t) * 0.001);
    if (last.q && first.q) {
      const dq = last.q.clone().multiply(first.q.clone().invert());
      if (dq.w < 0) dq.set(-dq.x, -dq.y, -dq.z, -dq.w);
      const angle = 2 * Math.acos(THREE.MathUtils.clamp(dq.w, -1, 1));
      if (angle > 0.015) {
        const s = Math.sqrt(Math.max(1e-8, 1 - dq.w * dq.w));
        item.physics.angVel.set(dq.x / s, dq.y / s, dq.z / s).multiplyScalar(Math.min(10, angle / spanT));
      } else {
        item.physics.angVel.set(0, 0, 0);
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
    else if (item.physics) {
      item.physics.vel.set(0, 0, 0);
      item.physics.angVel.set(0, 0, 0);
    }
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
    else if (item.physics) {
      item.physics.vel.set(0, 0, 0);
      item.physics.angVel.set(0, 0, 0);
    }
  }

  function releaseCharMeshGrip(side) {
    const grip = charMeshGrips[side];
    charGripReleaseFrames[side] = 0;
    if (!grip) return;
    ikManager?.endMeshGrip?.(grip);
    charMeshGrips[side] = null;
    armState.heldFingerAngles[side] = {};
  }

  function snapshotHeldFingerWrap(side) {
    const src = armState.fingerAngles[side] || {};
    const dst = armState.heldFingerAngles[side] = {};
    for (const fKey of Object.keys(src)) {
      if (Array.isArray(src[fKey])) dst[fKey] = src[fKey].slice();
    }
  }

  // ------------------------------------------------------------------
  // 6. Curl Analysis, Left-Palm HUD Summon & Left Thumbs-Up VR/AR Toggle
  // ------------------------------------------------------------------
  const _palmV1 = new THREE.Vector3();
  const _palmV2 = new THREE.Vector3();
  const _palmNormal = new THREE.Vector3();
  const _toHead = new THREE.Vector3();
  const _thumbV1 = new THREE.Vector3();
  const _thumbV2 = new THREE.Vector3();
  const _thumbFull = new THREE.Vector3();

  function computeAngleCurl(slot, wristPos, wristQuat) {
    const palmFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(wristQuat);
    const palmDown = new THREE.Vector3(0, -1, 0).applyQuaternion(wristQuat);
    const palmCenter = wristPos.clone().addScaledVector(palmFwd, 0.062).addScaledVector(palmDown, 0.015);

    const jW = slot.joints.get('wrist');
    const jIdxM = slot.joints.get('index-finger-metacarpal');
    const jPnkM = slot.joints.get('pinky-finger-metacarpal');
    if (jW && jIdxM && jPnkM) {
      _palmV1.subVectors(jIdxM.pos, jW.pos);
      _palmV2.subVectors(jPnkM.pos, jW.pos);
      _palmNormal.crossVectors(_palmV1, _palmV2);
      if (_palmNormal.lengthSq() > 1e-6) _palmNormal.normalize();
      else _palmNormal.copy(palmDown);
    } else {
      _palmNormal.copy(palmDown);
    }

    let sum = 0, cnt = 0;
    const perFingerCurl = {};
    const vPalm = new THREE.Vector3(), vFing = new THREE.Vector3();

    for (const fName of ['index', 'middle', 'ring', 'pinky']) {
      const jm = slot.joints.get(fName + '-finger-metacarpal') || slot.joints.get('wrist');
      const jp = slot.joints.get(fName + '-finger-phalanx-proximal');
      const jt = slot.joints.get(fName + '-finger-tip');
      if (!jm || !jp || !jt) continue;
      vPalm.subVectors(jp.pos, jm.pos).normalize();
      vFing.subVectors(jt.pos, jp.pos).normalize();
      const fc = THREE.MathUtils.clamp((0.86 - vPalm.dot(vFing)) / 1.12, 0, 1);
      perFingerCurl[fName] = fc;
      if (fName !== 'pinky') {
        sum += fc;
        cnt++;
      }
    }

    let thumbIndexDist = 1.0;
    let thumbMidDist = 1.0;
    const jThumb = slot.joints.get('thumb-tip');
    const jIndex = slot.joints.get('index-finger-tip');
    const jMiddle = slot.joints.get('middle-finger-tip');
    if (jThumb && jIndex) thumbIndexDist = jThumb.pos.distanceTo(jIndex.pos);
    if (jThumb && jMiddle) thumbMidDist = jThumb.pos.distanceTo(jMiddle.pos);

    return {
      curl: cnt ? sum / cnt : 0,
      perFingerCurl,
      thumbIndexDist,
      thumbMidDist,
      palmCenter,
      palmFwd,
      palmDown,
      palmNormal: _palmNormal.clone()
    };
  }

  const PALM_TAP_RADIUS = 0.036;
  const PALM_TAP_COOLDOWN_MS = 600;
  let palmTapWasNear = false;
  let lastPalmTapMs = 0;

  function checkLeftPalmSummon(leftPose) {
    if (!leftPose || !headPoseWorld.valid || armState.curlGrab.left.item || charMeshGrips.left) {
      palmRingMesh.visible = false;
      palmTapWasNear = false;
      return;
    }

    _toHead.subVectors(headPoseWorld.pos, leftPose.palmCenter);
    const dist = _toHead.length();
    if (dist < 0.14 || dist > 0.95) {
      palmRingMesh.visible = false;
      palmTapWasNear = false;
      return;
    }
    _toHead.divideScalar(dist);

    const normalDot = Math.max(leftPose.palmNormal.dot(_toHead), leftPose.palmDown.dot(_toHead));
    const palmFacingHead = normalDot > 0.48;
    const handIsOpen = leftPose.curl < 0.24 && leftPose.thumbIndexDist > 0.040;

    if (!(palmFacingHead && handIsOpen)) {
      palmRingMesh.visible = false;
      palmTapWasNear = false;
      return;
    }

    palmRingMesh.visible = true;
    palmRingMesh.position.copy(leftPose.palmCenter).addScaledVector(_toHead, 0.025);
    palmRingMesh.lookAt(headPoseWorld.pos);
    palmRingMesh.scale.setScalar(1.0);

    const rIdxTip = handSlots.right.active ? handSlots.right.joints.get('index-finger-tip')?.pos : null;
    const tapNear = !!rIdxTip && rIdxTip.distanceTo(palmRingMesh.position) < PALM_TAP_RADIUS;
    palmRingMat.color.setHex(tapNear ? 0x22c55e : 0x38bdf8);

    const now = performance.now();
    if (tapNear && !palmTapWasNear && now - lastPalmTapMs > PALM_TAP_COOLDOWN_MS) {
      lastPalmTapMs = now;
      onSummonToolbar?.();
    }
    palmTapWasNear = tapNear;
  }

  const THUMBS_UP_DWELL_SEC = 0.55;
  let thumbsUpDwell = 0;
  let thumbsUpLatched = false;

  function checkLeftThumbsUpGesture(leftPose, dt) {
    const slot = leftPose?.slot;
    const now = performance.now();
    if (!leftPose || !slot || armState.curlGrab.left.item || charMeshGrips.left || palmRingMesh.visible) {
      thumbsUpDwell = Math.max(0, thumbsUpDwell - dt * 4.0);
      if (thumbsUpDwell === 0) thumbsUpLatched = false;
      thumbsUpRingMesh.visible = false;
      return;
    }

    const tMeta = slot.joints.get('thumb-metacarpal');
    const tProx = slot.joints.get('thumb-phalanx-proximal');
    const tDist = slot.joints.get('thumb-phalanx-distal');
    const tTip = slot.joints.get('thumb-tip');
    if (!tMeta || !tProx || !tDist || !tTip) {
      thumbsUpDwell = 0;
      thumbsUpLatched = false;
      thumbsUpRingMesh.visible = false;
      return;
    }

    _thumbV1.subVectors(tDist.pos, tProx.pos);
    _thumbV2.subVectors(tTip.pos, tDist.pos);
    _thumbFull.subVectors(tTip.pos, tMeta.pos);
    const len1 = _thumbV1.length();
    const len2 = _thumbV2.length();
    const fullLen = _thumbFull.length();

    let isThumbsUp = false;
    if (len1 > 0.01 && len2 > 0.01 && fullLen > 0.072) {
      _thumbV1.divideScalar(len1);
      _thumbV2.divideScalar(len2);
      _thumbFull.divideScalar(fullLen);
      const thumbStraight = _thumbV1.dot(_thumbV2) > 0.80 && _thumbFull.y > 0.72;

      const fc = leftPose.perFingerCurl;
      const fingersCurled =
        (fc.index ?? 0) > 0.56 &&
        (fc.middle ?? 0) > 0.60 &&
        (fc.ring ?? 0) > 0.60 &&
        (fc.pinky ?? 0) > 0.56;

      let tipsTucked = true;
      for (const fName of ['index', 'middle', 'ring', 'pinky']) {
        const fTip = slot.joints.get(fName + '-finger-tip');
        if (!fTip || fTip.pos.distanceTo(leftPose.palmCenter) > 0.082) {
          tipsTucked = false;
          break;
        }
      }

      const thumbSeparated = leftPose.thumbIndexDist > 0.048;
      const handSteady = armState.handVel.left.length() < 0.65;

      isThumbsUp = thumbStraight && fingersCurled && tipsTucked && thumbSeparated && handSteady;
    }

    if (!isThumbsUp) {
      thumbsUpDwell = Math.max(0, thumbsUpDwell - dt * 3.5);
      if (thumbsUpDwell <= 0.01) {
        thumbsUpDwell = 0;
        thumbsUpLatched = false;
      }
      thumbsUpRingMesh.visible = false;
      return;
    }

    if (thumbsUpLatched) {
      thumbsUpRingMesh.visible = false;
      return;
    }

    thumbsUpDwell = Math.min(THUMBS_UP_DWELL_SEC, thumbsUpDwell + dt);
    const prog = THREE.MathUtils.clamp(thumbsUpDwell / THUMBS_UP_DWELL_SEC, 0, 1);

    thumbsUpRingMesh.visible = true;
    thumbsUpRingMesh.position.copy(tTip.pos);
    thumbsUpRingMesh.position.y += 0.028;
    if (headPoseWorld.valid) thumbsUpRingMesh.lookAt(headPoseWorld.pos);
    thumbsUpRingMesh.scale.setScalar(0.65 + prog * 0.65);
    thumbsUpRingMat.color.setHex(prog >= 0.98 ? 0x22c55e : 0x38bdf8);

    if (thumbsUpDwell >= THUMBS_UP_DWELL_SEC && now - lastXRSwitchMs > XR_SWITCH_COOLDOWN_MS) {
      lastXRSwitchMs = now;
      thumbsUpLatched = true;
      thumbsUpDwell = 0;
      thumbsUpRingMesh.visible = false;
      onToggleXRMode?.('left_thumbs_up');
    }
  }

  // ------------------------------------------------------------------
  // 7. Unified Swept Hand + Finger-Guard Collision & Locked Grabs
  // ------------------------------------------------------------------
  function buildHandProbeSet(qW, guards) {
    const palmFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(qW);
    const palmDown = new THREE.Vector3(0, -1, 0).applyQuaternion(qW);
    const palmSide = new THREE.Vector3(1, 0, 0).applyQuaternion(qW);

    const probes = [
      { off: palmFwd.clone().multiplyScalar(-0.195), r: 0.026, isForearm: true },
      { off: palmFwd.clone().multiplyScalar(-0.130), r: 0.023, isForearm: true },
      { off: palmFwd.clone().multiplyScalar(-0.068), r: 0.021, isForearm: true },
      { off: new THREE.Vector3(0, 0, 0), r: 0.022, isForearm: false },
      { off: palmFwd.clone().multiplyScalar(0.048).addScaledVector(palmDown, 0.008), r: 0.021, isForearm: false },
      { off: palmFwd.clone().multiplyScalar(0.045).addScaledVector(palmSide, 0.028).addScaledVector(palmDown, 0.006), r: 0.016, isForearm: false },
      { off: palmFwd.clone().multiplyScalar(0.045).addScaledVector(palmSide, -0.028).addScaledVector(palmDown, 0.006), r: 0.016, isForearm: false },
      { off: palmFwd.clone().multiplyScalar(0.076).addScaledVector(palmSide, 0.026).addScaledVector(palmDown, 0.006), r: 0.014, isForearm: false },
      { off: palmFwd.clone().multiplyScalar(0.078), r: 0.015, isForearm: false },
      { off: palmFwd.clone().multiplyScalar(0.076).addScaledVector(palmSide, -0.026).addScaledVector(palmDown, 0.006), r: 0.014, isForearm: false }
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

  const _waterDownDir = new THREE.Vector3(0, -1, 0);
  const _waterRayOrigin = new THREE.Vector3();

  function pokeWaterPoolsAtPoint(worldPt) {
    if (!worldPt) return;
    _waterRayOrigin.set(worldPt.x, worldPt.y + 0.14, worldPt.z);
    for (const it of getItems()) {
      if (!it.splatEdits || !it.object.visible) continue;
      for (const w of (it.splatEdits.waters || [])) {
        if (!w.mesh) continue;
        it.splatEdits.poke(_waterRayOrigin, _waterDownDir, 0.16);
      }
    }
  }

  const zeroVecTmp = new THREE.Vector3();

  function resolveSweptHandObstacles(side, prevVW, vW, prevQW, qW, candidates, charCandidates, guards, vHand, handDelta, allObjects, subDt, gentleGrab) {
    const probesPrev = buildHandProbeSet(prevQW, guards);
    const probesCurr = buildHandProbeSet(qW, guards);

    const probeW = new THREE.Vector3();
    const prevProbeW = new THREE.Vector3();
    const contacts = new Map();
    const charContacts = new Map();
    const grabbedCharBone = charMeshGrips[side]?.bone || null;
    const allowCharCollide = charCandidates.length > 0 && !getEditMode?.() && !getAnimMode?.();

    for (let iter = 0; iter < 2; iter++) {
      for (let pi = 0; pi < probesCurr.length; pi++) {
        const hp = probesCurr[pi];
        probeW.copy(vW).add(hp.off);
        const floorY = getBaseFloorY(probeW.x, probeW.z);
        if (probeW.y < floorY + hp.r) vW.y += (floorY + hp.r) - probeW.y;
      }

      if (allowCharCollide) {
        for (let ci = 0; ci < charCandidates.length; ci++) {
          const charItem = charCandidates[ci];
          for (let pi = 3; pi < probesCurr.length; pi++) {
            const hp = probesCurr[pi];
            probeW.copy(vW).add(hp.off);
            if (testCharacterMeshContact(probeW, hp.r, charItem, hitTmp)) {
              if (grabbedCharBone && hitTmp.bone === grabbedCharBone) continue;
              const prevC = charContacts.get(charItem);
              if (!prevC || hitTmp.pen > prevC.pen) {
                charContacts.set(charItem, {
                  item: charItem,
                  bone: hitTmp.bone,
                  point: hitTmp.point.clone(),
                  normal: hitTmp.normal.clone(),
                  pen: hitTmp.pen
                });
              }
              const stepDelta = iter === 0 ? handDelta : zeroVecTmp;
              ikManager?.collideMeshContact?.(
                charItem, hitTmp.bone, hitTmp.point, hitTmp.normal, hitTmp.pen, vHand, stepDelta, subDt
              );
              vW.addScaledVector(hitTmp.normal, Math.min(0.028, hitTmp.pen * 0.55));
            }
          }
        }
      }

      for (let ei = 0; ei < candidates.length; ei++) {
        const item = candidates[ei];
        const col = getItemCollider(item);
        if (!col.bvhParts.length) continue;

        getObjectWorldCenter(item, _cWPos);
        const maxReach = col.broadR + 0.30;
        if (vW.distanceToSquared(_cWPos) > maxReach * maxReach) continue;

        const isMovable = !item.isHeld;
        const compliance = isMovable ? THREE.MathUtils.clamp(1.6 / (1.6 + col.mass), 0.08, 0.92) : 0.0;

        for (let pi = 0; pi < probesCurr.length; pi++) {
          const hp = probesCurr[pi];
          probeW.copy(vW).add(hp.off);
          prevProbeW.copy(prevVW).add(probesPrev[pi].off);

          if (testObjectContactFast(probeW, hp.r, item, hitTmp, true, prevProbeW)) {
            if (!hp.isForearm) {
              const prev = contacts.get(item);
              if (!prev || hitTmp.pen > prev.pen) {
                contacts.set(item, { point: hitTmp.point.clone(), normal: hitTmp.normal.clone(), pen: hitTmp.pen });
              }
            }

            if (isMovable) {
              const stepDelta = iter === 0 ? handDelta : zeroVecTmp;
              const backToHand = applyContactPhysics(item, hitTmp, vHand, stepDelta, compliance, allObjects, subDt, gentleGrab);
              const pushScale = gentleGrab ? 0.45 : 0.88;
              vW.addScaledVector(hitTmp.normal, Math.min(0.035, backToHand * pushScale + 0.0001));
            } else {
              vW.addScaledVector(hitTmp.normal, Math.min(0.035, hitTmp.pen * 0.92 + 0.0001));
            }
          }
        }
      }
    }
    return { contacts, charContacts };
  }

  const _ctrlWorldPos = new THREE.Vector3();
  const _ctrlWorldQuat = new THREE.Quaternion();
  const _ctrlMat = new THREE.Matrix4();
  const _ctrlInvQ = new THREE.Quaternion();
  const _ctrlMeshPos = new THREE.Vector3();

  function stepControllerCharacterInteraction(xrFrame, leftHandActive, rightHandActive, dt) {
    const session = renderer.xr.getSession();
    const refSpace = renderer.xr.getReferenceSpace();
    if (!session || !xrFrame || !refSpace) return;

    const charItems = getCharacterItems();
    const objItems = getRigidObjectItems();
    const inEdit = getEditMode?.() || false;
    const inAnim = getAnimMode?.() || false;
    const handsRecentlyActive = (performance.now() - lastAnyHandSeenMs) < 1500;
    xrRig.updateMatrixWorld(true);

    for (const src of session.inputSources) {
      if (src.hand) continue;
      const side = src.handedness === 'left' ? 'left' : (src.handedness === 'right' ? 'right' : null);
      if (!side) continue;
      const st = ctrlTouchState[side];

      // Right B button switches VR <-> AR cleanly
      if (side === 'right' && src.gamepad?.buttons?.[5]) {
        const bBtn = src.gamepad.buttons[5];
        const bPressed = !!(bBtn.pressed || bBtn.value > 0.65);
        if (bPressed && !st.prevBPressed) {
          const now = performance.now();
          if (now - lastXRSwitchMs > XR_SWITCH_COOLDOWN_MS) {
            lastXRSwitchMs = now;
            onToggleXRMode?.('controller_b');
          }
        }
        st.prevBPressed = bPressed;
      }

      const gp = src.gamepad;
      const anyCtrlInput = !!(gp && (
        gp.buttons?.some((b) => b.pressed || b.value > 0.45) ||
        Math.abs(gp.axes?.[2] || 0) > 0.25 ||
        Math.abs(gp.axes?.[3] || 0) > 0.25
      ));

      // Sticky hand priority: never fall back to idle controllers while using hand tracking
      if ((side === 'left' && leftHandActive) || (side === 'right' && rightHandActive) || (handsRecentlyActive && !anyCtrlInput)) {
        st.init = false;
        if (st.meshGrip) {
          ikManager?.endMeshGrip?.(st.meshGrip);
          st.meshGrip = null;
        }
        if (st.objGrab) {
          st.objGrab.isHeld = false;
          st.objGrab.heldBy = null;
          st.objGrab = null;
          st.objHistory.length = 0;
        }
        continue;
      }

      if (inEdit || inAnim) {
        if (st.meshGrip) {
          ikManager?.endMeshGrip?.(st.meshGrip);
          st.meshGrip = null;
        }
        if (st.objGrab) {
          st.objGrab.isHeld = false;
          st.objGrab.heldBy = null;
          st.objGrab = null;
          st.objHistory.length = 0;
        }
        continue;
      }

      const space = src.gripSpace || src.targetRaySpace;
      if (!space) continue;
      const pose = xrFrame.getPose(space, refSpace);
      if (!pose) {
        st.lostGraceFrames++;
        if (st.objGrab && st.lostGraceFrames > 28) {
          st.objGrab.isHeld = false;
          st.objGrab.heldBy = null;
          st.objGrab = null;
          st.objHistory.length = 0;
        }
        continue;
      }
      st.lostGraceFrames = 0;

      _ctrlMat.fromArray(pose.transform.matrix).premultiply(xrRig.matrixWorld);
      _ctrlWorldPos.setFromMatrixPosition(_ctrlMat);
      _ctrlWorldQuat.setFromRotationMatrix(_ctrlMat);

      if (!st.init) {
        st.prevPos.copy(_ctrlWorldPos);
        st.prevQuat.copy(_ctrlWorldQuat);
        st.vel.set(0, 0, 0);
        st.delta.set(0, 0, 0);
        st.init = true;
        continue;
      }
      st.delta.subVectors(_ctrlWorldPos, st.prevPos);
      st.vel.copy(st.delta).divideScalar(Math.max(0.005, dt));
      if (st.vel.lengthSq() > 144) st.vel.setLength(12);
      st.prevPos.copy(_ctrlWorldPos);
      st.prevQuat.copy(_ctrlWorldQuat);

      const gripBtn = gp?.buttons?.[1];
      const gripPressed = !!(gripBtn && (gripBtn.pressed || gripBtn.value > 0.55));

      if (st.objGrab) {
        if (!gripPressed || !st.objGrab.object.parent || st.objGrab.classification !== 'object') {
          const relObj = st.objGrab;
          st.objGrab = null;
          relObj.isHeld = false;
          relObj.heldBy = null;
          applyThrowVelocityFromHistory(relObj, st.objHistory);
          st.objHistory.length = 0;
        } else {
          st.objGrab.object.position.copy(st.objRelPos).applyQuaternion(_ctrlWorldQuat).add(_ctrlWorldPos);
          st.objGrab.object.quaternion.copy(_ctrlWorldQuat).multiply(st.objRelQuat).normalize();
          st.objGrab.object.updateMatrixWorld(true);
          resolveObjectWorldCollisions(st.objGrab, objItems, 0);
          if (st.objGrab.physics) {
            st.objGrab.physics.vel.set(0, 0, 0);
            st.objGrab.physics.angVel.set(0, 0, 0);
          }
          st.objHistory.push({ p: st.objGrab.object.position.clone(), q: st.objGrab.object.quaternion.clone(), t: performance.now() });
          if (st.objHistory.length > 8) st.objHistory.shift();
          continue;
        }
      }

      if (gripPressed && !st.meshGrip) {
        let bestObj = null;
        let bestPen = 0;
        for (const item of objItems) {
          if (item.isHeld && !String(item.heldBy || '').startsWith('vr_ctrl_')) continue;
          const col = getItemCollider(item);
          getObjectWorldCenter(item, _cWPos);
          if (_ctrlWorldPos.distanceToSquared(_cWPos) > (col.broadR + 0.22) ** 2) continue;
          if (testObjectContactFast(_ctrlWorldPos, 0.12, item, hitTmp, true)) {
            if (hitTmp.pen > bestPen) {
              bestPen = hitTmp.pen;
              bestObj = item;
            }
          }
        }
        if (bestObj) {
          const otherSide = side === 'left' ? 'right' : 'left';
          if (bestObj.heldBy === 'vr_ctrl_' + otherSide && ctrlTouchState[otherSide].objGrab === bestObj) {
            ctrlTouchState[otherSide].objGrab = null;
            ctrlTouchState[otherSide].objHistory.length = 0;
          }
          st.objGrab = bestObj;
          bestObj.isHeld = true;
          bestObj.heldBy = 'vr_ctrl_' + side;
          _ctrlInvQ.copy(_ctrlWorldQuat).invert();
          st.objRelPos.copy(bestObj.object.position).sub(_ctrlWorldPos).applyQuaternion(_ctrlInvQ);
          st.objRelQuat.copy(_ctrlInvQ).multiply(bestObj.object.quaternion);
          st.objHistory = [{ p: bestObj.object.position.clone(), q: bestObj.object.quaternion.clone(), t: performance.now() }];
          continue;
        }
      }

      if (!ikManager?.isIKMode?.()) {
        if (st.meshGrip) {
          if (!gripPressed) {
            ikManager?.endMeshGrip?.(st.meshGrip);
            st.meshGrip = null;
          } else {
            ikManager?.moveMeshGrip?.(st.meshGrip, _ctrlWorldPos, dt);
            if (ikManager?.getGrabbedBoneWorldPos?.(st.meshGrip, _ctrlMeshPos) &&
                _ctrlMeshPos.distanceTo(_ctrlWorldPos) > 0.45) {
              ikManager.endMeshGrip(st.meshGrip);
              st.meshGrip = null;
            }
          }
        } else if (gripPressed) {
          for (let ci = 0; ci < charItems.length; ci++) {
            const cItem = charItems[ci];
            if (testCharacterMeshContact(_ctrlWorldPos, 0.09, cItem, hitTmp) && hitTmp.bone) {
              st.meshGrip = ikManager?.beginMeshGrip?.(cItem, hitTmp.bone, hitTmp.point) || null;
              break;
            }
          }
        }
      } else if (st.meshGrip) {
        ikManager?.endMeshGrip?.(st.meshGrip);
        st.meshGrip = null;
      }

      if (!st.meshGrip && charItems.length > 0) {
        for (let ci = 0; ci < charItems.length; ci++) {
          const cItem = charItems[ci];
          if (testCharacterMeshContact(_ctrlWorldPos, 0.075, cItem, hitTmp)) {
            ikManager?.collideMeshContact?.(
              cItem, hitTmp.bone, hitTmp.point, hitTmp.normal, hitTmp.pen, st.vel, st.delta, dt
            );
          }
        }
      }

      pokeWaterPoolsAtPoint(_ctrlWorldPos);
    }
  }

  function findClosestHandToObjectHit(vW, qW, guards, item, extraRadius) {
    const probes = buildHandProbeSet(qW, guards);
    const probeW = new THREE.Vector3();
    let bestPen = 0, bestHit = null;
    for (let pi = 3; pi < probes.length; pi++) {
      const hp = probes[pi];
      probeW.copy(vW).add(hp.off);
      if (testObjectContactFast(probeW, hp.r + extraRadius, item, hitTmp, true)) {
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

  const _meshBoneWorldPos = new THREE.Vector3();

  function stepAnimModeLeftPinch(leftPose) {
    const inAnim = getAnimMode?.() || false;
    if (!inAnim || !leftPose) {
      if (animPinchState.active && !animPinchState.didScrub && inAnim) {
        const cur = getActiveTimeScale?.() ?? 1.0;
        setTimeScale?.(cur === 0 ? 1.0 : 0);
      }
      animPinchState.active = false;
      animPinchState.didScrub = false;
      return false;
    }

    const pinching = leftPose.slot.pinching || leftPose.thumbIndexDist < 0.036;
    if (pinching) {
      if (!animPinchState.active) {
        animPinchState.active = true;
        animPinchState.startPos.copy(leftPose.palmCenter);
        animPinchState.lastPos.copy(leftPose.palmCenter);
        animPinchState.startScale = getActiveTimeScale?.() ?? 1.0;
        animPinchState.didScrub = false;
      } else {
        const moved = leftPose.palmCenter.distanceTo(animPinchState.startPos);
        if (moved > 0.045) {
          animPinchState.didScrub = true;
          const dx = leftPose.palmCenter.x - animPinchState.lastPos.x;
          const dz = leftPose.palmCenter.z - animPinchState.lastPos.z;
          const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(headPoseWorld.quat).setY(0).normalize();
          const deltaAlong = (dx * camRight.x + dz * camRight.z) * 4.5;
          if (Math.abs(deltaAlong) > 0.001) {
            const cur = getActiveTimeScale?.() ?? 1.0;
            let next = THREE.MathUtils.clamp(cur + deltaAlong, -2.0, 2.0);
            if (Math.abs(next) < 0.06 && Math.abs(cur) >= 0.06) next = 0;
            setTimeScale?.(next);
          }
        }
        animPinchState.lastPos.copy(leftPose.palmCenter);
      }
      return true;
    } else if (animPinchState.active) {
      if (!animPinchState.didScrub) {
        const cur = getActiveTimeScale?.() ?? 1.0;
        setTimeScale?.(cur === 0 ? 1.0 : 0);
      }
      animPinchState.active = false;
      animPinchState.didScrub = false;
    }
    return false;
  }

  function stepPhysicsHands(leftActive, rightActive, dt) {
    if (!armState.enabled) {
      releaseCurlGrab('left', false);
      releaseCurlGrab('right', false);
      releaseCharMeshGrip('left');
      releaseCharMeshGrip('right');
      for (const it of Array.from(armState.squeezedItems.keys())) releaseSqueezedItem(it, false);
    }

    const realPose = {};
    for (const [side, active] of [['left', leftActive], ['right', rightActive]]) {
      const slot = handSlots[side];
      const g = armState.curlGrab[side];

      if (!active) {
        if (g.item && armState.trackWatch[side].lostFrames > 6) releaseCurlGrab(side, false);
        if (charMeshGrips[side] && armState.trackWatch[side].lostFrames > 6) releaseCharMeshGrip(side);
        armState.prevInit[side] = false;
        armState.virtualInit[side] = false;
        armState.fingerGuards[side].length = 0;
        armState.guardTTL[side] = 0;
        if (armState.trackWatch[side].lostFrames > 6) {
          armState.fingerAngles[side] = {};
          armState.smoothFingers[side] = {};
          armState.heldFingerAngles[side] = {};
        }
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
        sc.thumbMidDist = rawCurl.thumbMidDist;
        sc.init = true;
      } else {
        const aC = 1.0 - Math.exp(-Math.max(0.004, dt) * 26.0);
        sc.curl += (rawCurl.curl - sc.curl) * aC;
        sc.thumbIndexDist += (rawCurl.thumbIndexDist - sc.thumbIndexDist) * aC;
        sc.thumbMidDist += (rawCurl.thumbMidDist - sc.thumbMidDist) * aC;
      }

      realPose[side] = {
        slot, wPos, wQuat, vWrist: armState.virtualWrist[side],
        palmCenter: rawCurl.palmCenter, palmFwd: rawCurl.palmFwd,
        palmDown: rawCurl.palmDown, palmNormal: rawCurl.palmNormal,
        curl: sc.curl, perFingerCurl: rawCurl.perFingerCurl,
        thumbIndexDist: sc.thumbIndexDist, thumbMidDist: sc.thumbMidDist
      };

      pokeWaterPoolsAtPoint(rawCurl.palmCenter);
    }

    const leftConsumedByAnim = stepAnimModeLeftPinch(realPose.left);
    if (realPose.left && !leftConsumedByAnim) {
      checkLeftPalmSummon(realPose.left);
      checkLeftThumbsUpGesture(realPose.left, dt);
    } else {
      palmRingMesh.visible = false;
      thumbsUpRingMesh.visible = false;
      thumbsUpDwell = 0;
      thumbsUpLatched = false;
    }

    const objItems = getRigidObjectItems();
    const charItems = getCharacterItems();
    const inEdit = getEditMode?.() || false;
    const inAnim = getAnimMode?.() || false;

    // 1A. Active character mesh grip
    if (!inEdit && !inAnim) {
      for (const side of ['left', 'right']) {
        const rp = realPose[side];
        const grip = charMeshGrips[side];
        if (!grip) continue;
        if (!rp || (side === 'left' && leftConsumedByAnim) || armState.curlGrab[side].item) {
          releaseCharMeshGrip(side);
          continue;
        }
        const stillHolding = rp.slot.pinching || rp.slot.thumbMidPinch || rp.curl >= 0.16 || rp.thumbIndexDist < 0.048;
        if (!stillHolding) {
          charGripReleaseFrames[side]++;
          if (charGripReleaseFrames[side] >= 2) {
            releaseCharMeshGrip(side);
            continue;
          }
        } else {
          charGripReleaseFrames[side] = 0;
        }

        rp.vWrist.copy(rp.wPos);
        rp.palmCenter.copy(rp.vWrist).addScaledVector(rp.palmFwd, 0.062).addScaledVector(rp.palmDown, 0.015);
        ikManager?.moveMeshGrip?.(grip, rp.palmCenter, dt);

        if (ikManager?.getGrabbedBoneWorldPos?.(grip, _meshBoneWorldPos)) {
          const pullDist = rp.palmCenter.distanceTo(_meshBoneWorldPos);
          if (pullDist > 0.45) {
            releaseCharMeshGrip(side);
            continue;
          }
        }
      }
    } else {
      releaseCharMeshGrip('left');
      releaseCharMeshGrip('right');
    }

    // 1B. Active single-hand object grab (from hands (1).txt)
    const now = performance.now();
    for (const side of ['left', 'right']) {
      const g = armState.curlGrab[side];
      const rp = realPose[side];
      if (!g.item) continue;
      if (!rp || (side === 'left' && leftConsumedByAnim) || g.item.classification !== 'object' || !g.item.object.parent) {
        releaseCurlGrab(side, false);
        continue;
      }

      const isPinching = rp.slot.pinching || rp.slot.thumbMidPinch || rp.thumbIndexDist < 0.038 || rp.thumbMidDist < 0.038;
      let shouldRelease = false;

      if (g.mode === 'pinch') {
        if (!rp.slot.pinching && !rp.slot.thumbMidPinch && rp.thumbIndexDist > 0.070 && rp.thumbMidDist > 0.070 && rp.curl < 0.16) {
          shouldRelease = true;
        } else if (!rp.slot.pinching && !rp.slot.thumbMidPinch && rp.thumbIndexDist > 0.058 && rp.thumbMidDist > 0.058 && rp.curl < 0.18) {
          g.releaseFrames++;
          if (g.releaseFrames >= 4) shouldRelease = true;
        } else {
          g.releaseFrames = 0;
        }
      } else {
        if (rp.curl < 0.075 && !isPinching) shouldRelease = true;
        else if (rp.curl < 0.115 && !isPinching) {
          g.releaseFrames++;
          if (g.releaseFrames >= 4) shouldRelease = true;
        } else {
          g.releaseFrames = 0;
        }
      }

      if (shouldRelease) { releaseCurlGrab(side, true); continue; }

      g.grabBlend = Math.min(1.0, (g.grabBlend || 0) + dt * 16.0);
      const decay = Math.exp(-Math.max(0.004, dt) * 9.0);
      const prevOff = g.grabOffset.clone();
      g.grabOffset.multiplyScalar(decay);
      if (g.grabOffset.lengthSq() < 1e-8) g.grabOffset.set(0, 0, 0);

      rp.vWrist.copy(rp.wPos).add(g.grabOffset);

      if (g.item.physics) {
        g.item.physics.vel.set(0, 0, 0);
        g.item.physics.angVel.set(0, 0, 0);
      }

      const targetPos = g.relPos.clone().applyQuaternion(rp.wQuat).add(rp.vWrist);
      const targetQuat = rp.wQuat.clone().multiply(g.relQuat).normalize();
      const followAlpha = g.grabBlend < 1.0 ? (1.0 - Math.exp(-dt * 28.0)) : (1.0 - Math.exp(-dt * 58.0));
      g.item.object.position.lerp(targetPos, followAlpha);
      g.item.object.quaternion.slerp(targetQuat, followAlpha).normalize();
      g.item.object.updateMatrixWorld(true);

      const envPush = resolveObjectWorldCollisions(g.item, objItems, 0);
      if (envPush.lengthSq() > 1e-7) {
        const pushDir = envPush.clone().normalize();
        const prevAlong = prevOff.dot(pushDir);
        rp.vWrist.add(envPush);
        clampWristTether(rp.vWrist, rp.wPos, 0.16);
        g.grabOffset.copy(rp.vWrist).sub(rp.wPos);
        if (prevAlong > 0 && envPush.dot(pushDir) > 0 && g.grabOffset.dot(pushDir) < prevAlong) {
          g.grabOffset.addScaledVector(pushDir, (prevAlong - g.grabOffset.dot(pushDir)) * 0.85);
        }
        g.item.object.position.copy(g.relPos).applyQuaternion(rp.wQuat).add(rp.vWrist);
        g.item.object.updateMatrixWorld(true);
      }

      rp.palmCenter.copy(rp.vWrist).addScaledVector(rp.palmFwd, 0.062).addScaledVector(rp.palmDown, 0.015);
      g.history.push({ p: g.item.object.position.clone(), q: g.item.object.quaternion.clone(), t: now });
      if (g.history.length > 8) g.history.shift();
    }

    // 2. Locked Two-Hand Squeeze / Cradle Hold (from hands (1).txt)
    const activeSqueezedNow = new Set();
    for (const [item, rec] of Array.from(armState.squeezedItems.entries())) {
      if (!item.object.parent || item.classification !== 'object' || !realPose.left || !realPose.right || item.heldBy !== 'vr_arm_squeeze') {
        releaseSqueezedItem(item, false);
        continue;
      }

      const rpL = realPose.left, rpR = realPose.right;
      const curSep = rpL.wPos.distanceTo(rpR.wPos);
      const nearL = findClosestHandToObjectHit(rpL.wPos, rpL.wQuat, armState.fingerGuards.left, item, 0.028);
      const nearR = findClosestHandToObjectHit(rpR.wPos, rpR.wQuat, armState.fingerGuards.right, item, 0.028);

      let shouldDrop = false;
      if (curSep > rec.restSep + 0.046 || !nearL || !nearR) {
        rec.releaseFrames++;
        if (rec.releaseFrames >= 4) shouldDrop = true;
      } else {
        rec.releaseFrames = 0;
      }

      if (shouldDrop) { releaseSqueezedItem(item, true); continue; }

      if (item.physics) {
        item.physics.vel.set(0, 0, 0);
        item.physics.angVel.set(0, 0, 0);
      }

      const rawAxis = rpR.wPos.clone().sub(rpL.wPos);
      if (rawAxis.lengthSq() > 1e-4) {
        rawAxis.normalize();
        const curAxis = adaptiveFilterDir(rec.prevAxis.clone(), rawAxis, dt, 18, 65);
        const dqAxis = new THREE.Quaternion().setFromUnitVectors(rec.prevAxis, curAxis);

        const dQL = rpL.wQuat.clone().multiply(rec.prevWristQL.clone().invert());
        const dQR = rpR.wQuat.clone().multiply(rec.prevWristQR.clone().invert());
        const rollL = extractTwistAroundAxis(dQL, curAxis);
        const rollR = extractTwistAroundAxis(dQR, curAxis);
        const dqRoll = new THREE.Quaternion().setFromAxisAngle(curAxis, 0.5 * (rollL + rollR));

        item.object.quaternion.premultiply(dqAxis).premultiply(dqRoll).normalize();
        rec.prevAxis.copy(curAxis);
      }
      rec.prevWristQL.copy(rpL.wQuat);
      rec.prevWristQR.copy(rpR.wQuat);

      const midReal = rpL.wPos.clone().add(rpR.wPos).multiplyScalar(0.5);
      const midLocalRot = rec.relL.clone().add(rec.relR).multiplyScalar(0.5).applyQuaternion(item.object.quaternion);
      item.object.position.copy(midReal).sub(midLocalRot);
      item.object.updateMatrixWorld(true);

      const envPush = resolveObjectWorldCollisions(item, objItems, 0);

      const lockedL = rec.relL.clone().applyQuaternion(item.object.quaternion).add(item.object.position);
      const lockedR = rec.relR.clone().applyQuaternion(item.object.quaternion).add(item.object.position);
      if (curSep <= rec.restSep + 0.005) {
        rpL.vWrist.copy(lockedL);
        rpR.vWrist.copy(lockedR);
      } else {
        const slack = THREE.MathUtils.clamp((curSep - rec.restSep - 0.005) / 0.041, 0, 1);
        rpL.vWrist.lerpVectors(lockedL, rpL.wPos.clone().add(envPush), slack);
        rpR.vWrist.lerpVectors(lockedR, rpR.wPos.clone().add(envPush), slack);
      }
      clampWristTether(rpL.vWrist, rpL.wPos, 0.18);
      clampWristTether(rpR.vWrist, rpR.wPos, 0.18);

      rpL.palmCenter.copy(rpL.vWrist).addScaledVector(rpL.palmFwd, 0.062).addScaledVector(rpL.palmDown, 0.015);
      rpR.palmCenter.copy(rpR.vWrist).addScaledVector(rpR.palmFwd, 0.062).addScaledVector(rpR.palmDown, 0.015);

      rec.history.push({ p: item.object.position.clone(), q: item.object.quaternion.clone(), t: now });
      if (rec.history.length > 8) rec.history.shift();
      activeSqueezedNow.add(item);
    }

    // 3. Unified continuous swept collision for free hands (from hands (1).txt)
    const entContacts = new Map();
    const charStepContacts = { left: new Map(), right: new Map() };
    const stepPrevPos = new THREE.Vector3();
    const stepPrevQ = new THREE.Quaternion();
    const stepCurrQ = new THREE.Quaternion();
    const inSqueeze = activeSqueezedNow.size > 0;

    for (const side of ['left', 'right']) {
      const rp = realPose[side];
      if (!rp || armState.curlGrab[side].item || charMeshGrips[side]) continue;
      if (side === 'left' && leftConsumedByAnim) {
        rp.vWrist.copy(rp.wPos);
        continue;
      }

      const isClosingSlowly = ((rp.curl > 0.14 && rp.curl < 0.72) || rp.slot.pinching || rp.slot.thumbMidPinch || rp.thumbIndexDist < 0.046) &&
        armState.handVel[side].lengthSq() < 0.35;

      const candidates = objItems.filter((it) => !it.isHeld || (it.heldBy && it.heldBy !== 'vr_arm_squeeze' && it.heldBy !== 'vr_arm_' + side));

      if (inSqueeze) {
        const otherCandidates = candidates.filter((it) => !activeSqueezedNow.has(it));
        if (otherCandidates.length) {
          resolveSweptHandObstacles(
            side, armState.prevVirtualWrist[side], rp.vWrist, armState.prevWQuat[side], rp.wQuat,
            otherCandidates, charItems, armState.fingerGuards[side], armState.handVel[side], armState.handDelta[side], objItems, dt, isClosingSlowly
          );
          clampWristTether(rp.vWrist, rp.wPos, 0.18);
        }
        continue;
      }

      const deltaToReal = rp.wPos.clone().sub(rp.vWrist);
      const distMove = deltaToReal.length();
      const angMove = armState.prevWQuat[side].angleTo(rp.wQuat);
      const steps = Math.max(1, Math.min(18, Math.ceil(Math.max(distMove, angMove * 0.14) / 0.007)));
      const subHandDelta = armState.handDelta[side].clone().divideScalar(steps);
      const subDt = dt / steps;

      stepCurrQ.copy(armState.prevWQuat[side]);
      for (let s = 0; s < steps; s++) {
        stepPrevPos.copy(rp.vWrist);
        stepPrevQ.copy(stepCurrQ);
        rp.vWrist.addScaledVector(deltaToReal, 1 / steps);
        stepCurrQ.slerpQuaternions(armState.prevWQuat[side], rp.wQuat, (s + 1) / steps);

        const stepRes = resolveSweptHandObstacles(
          side, stepPrevPos, rp.vWrist, stepPrevQ, stepCurrQ,
          candidates, charItems, armState.fingerGuards[side], armState.handVel[side], subHandDelta, objItems, subDt, isClosingSlowly
        );

        for (const [it, hit] of stepRes.contacts.entries()) {
          if (!entContacts.has(it)) entContacts.set(it, {});
          const prev = entContacts.get(it)[side];
          if (!prev || hit.pen > prev.pen) entContacts.get(it)[side] = hit;
        }
        for (const [cItem, cHit] of stepRes.charContacts.entries()) {
          const prevC = charStepContacts[side].get(cItem);
          if (!prevC || cHit.pen > prevC.pen) charStepContacts[side].set(cItem, cHit);
        }
      }

      clampWristTether(rp.vWrist, rp.wPos, 0.16);
      rp.palmCenter.copy(rp.vWrist).addScaledVector(rp.palmFwd, 0.062).addScaledVector(rp.palmDown, 0.015);
    }

    // 4. Initiate new Two-Hand Squeeze / Cradle Hold (from hands (1).txt)
    if (!inEdit && !inAnim && realPose.left && realPose.right &&
        !armState.curlGrab.left.item && !armState.curlGrab.right.item &&
        !charMeshGrips.left && !charMeshGrips.right) {
      const rpL = realPose.left, rpR = realPose.right;
      const realSep = rpL.wPos.distanceTo(rpR.wPos);
      if (realSep > 0.025) {
        for (const item of objItems) {
          if (item.isHeld || armState.squeezedItems.has(item)) continue;
          const col = getItemCollider(item);
          if (!col.bvhParts.length || col.broadR > 2.4) continue;
          getObjectWorldCenter(item, _cWPos);
          if (rpL.vWrist.distanceToSquared(_cWPos) > (col.broadR + 0.25) ** 2) continue;
          if (rpR.vWrist.distanceToSquared(_cWPos) > (col.broadR + 0.25) ** 2) continue;

          const pair = entContacts.get(item);
          const cL = pair?.left || findClosestHandToObjectHit(rpL.vWrist, rpL.wQuat, armState.fingerGuards.left, item, 0.006);
          const cR = pair?.right || findClosestHandToObjectHit(rpR.vWrist, rpR.wQuat, armState.fingerGuards.right, item, 0.006);
          if (!cL || !cR) continue;

          const opposed = -cL.normal.dot(cR.normal) > 0.15;
          const dualLift = (-cL.normal.y > 0.28) && (-cR.normal.y > 0.28);
          if (!opposed && !dualLift) continue;

          const invEntQ = item.object.quaternion.clone().invert();
          const ax = rpR.wPos.clone().sub(rpL.wPos);
          if (ax.lengthSq() < 1e-4) continue;
          ax.normalize();

          armState.squeezedItems.set(item, {
            restSep: realSep,
            grabTime: now,
            relL: rpL.vWrist.clone().sub(item.object.position).applyQuaternion(invEntQ),
            relR: rpR.vWrist.clone().sub(item.object.position).applyQuaternion(invEntQ),
            prevAxis: ax,
            prevWristQL: rpL.wQuat.clone(),
            prevWristQR: rpR.wQuat.clone(),
            releaseFrames: 0,
            history: [{ p: item.object.position.clone(), q: item.object.quaternion.clone(), t: now }]
          });
          item.isHeld = true;
          item.heldBy = 'vr_arm_squeeze';
          if (item.physics) { item.physics.vel.set(0, 0, 0); item.physics.angVel.set(0, 0, 0); }
          break;
        }
      }
    }

    // 5. Procedural Surface-Wrapping / Pinch Grab (One-Hand) & Character Mesh Grip
    for (const side of ['left', 'right']) {
      const rp = realPose[side];
      if (!rp || inEdit || inAnim || (side === 'left' && leftConsumedByAnim) || armState.curlGrab[side].item || charMeshGrips[side]) continue;
      const g = armState.curlGrab[side];
      const otherSide = side === 'left' ? 'right' : 'left';
      const isPinchPose = rp.slot.pinching || rp.slot.thumbMidPinch || rp.thumbIndexDist < 0.042 || rp.thumbMidDist < 0.042;
      if (rp.curl < 0.16 && !isPinchPose) continue;

      const lPads = armState.localPads[side];
      const vShift = rp.vWrist.clone().sub(rp.wPos);
      const getPadList = (fName) => {
        if (lPads && lPads[fName]?.length) {
          return lPads[fName].map((lp) => lp.clone().applyQuaternion(rp.wQuat).add(rp.vWrist));
        }
        const chain = XR_CHAINS_4[fName];
        if (!chain) return [];
        const pts = [];
        for (let ci = 1; ci < chain.length; ci++) {
          const j = rp.slot.joints.get(chain[ci]);
          if (j) pts.push(j.pos.clone().add(vShift));
        }
        return pts;
      };

      const thumbPts = getPadList('thumb');
      const indexPts = getPadList('index');
      const middlePts = getPadList('middle');
      const fingerGroups = [
        indexPts,
        middlePts,
        getPadList('ring'),
        getPadList('pinky')
      ];

      const testGroup = (pts, rad, item) => {
        for (let i = pts.length - 1; i >= 0; i--) {
          if (testObjectContactFast(pts[i], rad, item, hitTmp, true)) {
            return { normal: hitTmp.normal.clone(), point: hitTmp.point.clone(), bone: hitTmp.bone };
          }
        }
        return null;
      };

      let bestItem = null, bestScore = 0, bestMode = 'power';
      for (const item of objItems) {
        if (g.lastReleasedItem === item && now - g.lastReleasedTime < 350) continue;

        const heldByOtherArm = item.isHeld && item.heldBy === ('vr_arm_' + otherSide);
        if (item.isHeld && item.heldBy !== 'vr_arm_squeeze' && !heldByOtherArm) continue;
        if (heldByOtherArm) {
          if (now - armState.curlGrab[otherSide].grabTime < 350) continue;
          if (rp.curl < 0.28 && !isPinchPose) continue;
        }
        if (item.heldBy === 'vr_arm_squeeze') {
          const sRec = armState.squeezedItems.get(item);
          if (sRec && now - sRec.grabTime < 350) continue;
        }

        const col = getItemCollider(item);
        if (!col.bvhParts.length || col.broadR > 2.2) continue;

        getObjectWorldCenter(item, _cWPos);
        if (rp.palmCenter.distanceToSquared(_cWPos) > (col.broadR + 0.18) ** 2) continue;

        const palmHit = testObjectContactFast(rp.palmCenter, 0.040, item, hitTmp, true) ? hitTmp.normal.clone() : null;
        const thumbHit = testGroup(thumbPts, 0.022, item);
        const indexHit = testGroup(indexPts, 0.020, item);
        const midHit = testGroup(middlePts, 0.020, item);

        let fingerTouches = 0, minThumbDot = 1.0, minPalmDot = 1.0;
        for (let fi = 0; fi < fingerGroups.length; fi++) {
          const fn = fi === 0 ? indexHit : (fi === 1 ? midHit : testGroup(fingerGroups[fi], 0.020, item));
          if (fn) {
            fingerTouches++;
            if (thumbHit) minThumbDot = Math.min(minThumbDot, thumbHit.normal.dot(fn.normal));
            if (palmHit) minPalmDot = Math.min(minPalmDot, palmHit.normal.dot(fn.normal));
          }
        }

        let precisionPinch = false;
        if (isPinchPose && thumbPts.length && (indexPts.length || middlePts.length)) {
          const tTip = thumbPts[thumbPts.length - 1];
          const iTip = indexPts[indexPts.length - 1];
          const mTip = middlePts[middlePts.length - 1];
          if (iTip) {
            const pinchMid = tTip.clone().add(iTip).multiplyScalar(0.5);
            if (tTip.distanceTo(iTip) < 0.054 && testObjectContactFast(pinchMid, 0.028, item, hitTmp, true)) {
              precisionPinch = true;
            }
          }
          if (!precisionPinch && mTip) {
            const pinchMidM = tTip.clone().add(mTip).multiplyScalar(0.5);
            if ((rp.slot.thumbMidPinch || rp.thumbMidDist < 0.042) && tTip.distanceTo(mTip) < 0.054 &&
                testObjectContactFast(pinchMidM, 0.028, item, hitTmp, true)) {
              precisionPinch = true;
            }
          }
        }

        const opposedWrap = !!(thumbHit && fingerTouches >= 1 && (minThumbDot < 0.42 || rp.curl >= 0.28));
        const powerPalm = !!(palmHit && fingerTouches >= 2 && (rp.curl >= 0.24 || minPalmDot < 0.65));
        const cradleGrasp = !!(thumbHit && palmHit && fingerTouches >= 1 && rp.curl >= 0.22);

        if (precisionPinch || opposedWrap || powerPalm || cradleGrasp) {
          const score = (precisionPinch ? 3.2 : 0) + (palmHit ? 1.5 : 0) + (thumbHit ? 2.0 : 0) + fingerTouches;
          if (score > bestScore) {
            bestScore = score;
            bestItem = item;
            bestMode = precisionPinch && !powerPalm && !cradleGrasp ? 'pinch' : 'power';
          }
        }
      }

      if (bestItem) {
        if (bestItem.heldBy === 'vr_arm_' + otherSide) releaseCurlGrab(otherSide, false);
        if (armState.squeezedItems.has(bestItem)) releaseSqueezedItem(bestItem, false);

        g.item = bestItem;
        g.mode = bestMode;
        g.grabTime = now;
        g.grabBlend = 0.0;
        g.releaseFrames = 0;
        g.grabOffset.copy(rp.vWrist).sub(rp.wPos);
        if (g.grabOffset.length() > 0.045) g.grabOffset.setLength(0.045);

        bestItem.isHeld = true;
        bestItem.heldBy = 'vr_arm_' + side;
        if (bestItem.physics) { bestItem.physics.vel.set(0, 0, 0); bestItem.physics.angVel.set(0, 0, 0); }

        const invWQ = rp.wQuat.clone().invert();
        g.relPos.copy(bestItem.object.position).sub(rp.vWrist).applyQuaternion(invWQ);
        g.relQuat.copy(invWQ).multiply(bestItem.object.quaternion);
        g.history = [{ p: bestItem.object.position.clone(), q: bestItem.object.quaternion.clone(), t: now }];
        snapshotHeldFingerWrap(side);
        continue;
      }

      if (!ikManager?.isIKMode?.() && charItems.length > 0 && (rp.curl >= 0.18 || isPinchPose)) {
        for (let ci = 0; ci < charItems.length; ci++) {
          const cItem = charItems[ci];
          const sweptCharHit = charStepContacts[side].get(cItem);
          const thumbCharHit = testGroup(thumbPts, 0.024, cItem);
          const idxCharHit = testGroup(indexPts, 0.022, cItem);
          const midCharHit = testGroup(middlePts, 0.022, cItem);
          const palmCharHit = testCharacterMeshContact(rp.palmCenter, 0.044, cItem, hitTmp)
            ? { point: hitTmp.point.clone(), normal: hitTmp.normal.clone(), bone: hitTmp.bone }
            : null;

          let pinchMidHit = null;
          if (isPinchPose && thumbPts.length && indexPts.length) {
            const pinchMid = thumbPts[thumbPts.length - 1].clone().add(indexPts[indexPts.length - 1]).multiplyScalar(0.5);
            if (testCharacterMeshContact(pinchMid, 0.036, cItem, hitTmp)) {
              pinchMidHit = { point: hitTmp.point.clone(), normal: hitTmp.normal.clone(), bone: hitTmp.bone };
            }
          }

          const chosen = pinchMidHit || idxCharHit || thumbCharHit || midCharHit || palmCharHit || sweptCharHit;
          if (chosen && chosen.bone) {
            const grip = ikManager?.beginMeshGrip?.(cItem, chosen.bone, chosen.point);
            if (grip) {
              grip.palmToMeshOffset = chosen.point.clone().sub(rp.palmCenter);
              if (grip.palmToMeshOffset.length() > 0.06) grip.palmToMeshOffset.setLength(0.06);
              charMeshGrips[side] = grip;
              charGripReleaseFrames[side] = 0;
              snapshotHeldFingerWrap(side);
              break;
            }
          }
        }
      }
    }

    // 6. Left Hand <-> Right Hand collision + record previous frame orientations (from hands (1).txt)
    if (realPose.left && realPose.right) {
      for (const [offScale, minD] of [[0.0, 0.056], [0.055, 0.056], [-0.09, 0.062]]) {
        const pL = realPose.left.vWrist.clone().addScaledVector(realPose.left.palmFwd, offScale);
        const pR = realPose.right.vWrist.clone().addScaledVector(realPose.right.palmFwd, offScale);
        const diff = pL.sub(pR);
        const dSq = diff.lengthSq();
        if (dSq < minD * minD && dSq > 1e-8) {
          const d = Math.sqrt(dSq);
          const push = diff.divideScalar(d).multiplyScalar((minD - d) * 0.5);
          if (!armState.curlGrab.left.item && !activeSqueezedNow.size) {
            realPose.left.vWrist.add(push);
            clampWristTether(realPose.left.vWrist, realPose.left.wPos, 0.16);
          }
          if (!armState.curlGrab.right.item && !activeSqueezedNow.size) {
            realPose.right.vWrist.sub(push);
            clampWristTether(realPose.right.vWrist, realPose.right.wPos, 0.16);
          }
        }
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
  // 8. Rigged Arms (.glb) Auto-Calibration, 2-Bone IK & Swept Finger Solver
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

    if (!Object.values(fingerMap).some((a) => a.length)) {
      const bipedKeys = [
        ['thumb', /finger.?0([^0-9]|$)/i],
        ['index', /finger.?1([^0-9]|$)/i],
        ['middle', /finger.?2([^0-9]|$)/i],
        ['ring', /finger.?3([^0-9]|$)/i],
        ['pinky', /finger.?4([^0-9]|$)/i]
      ];
      for (const [fKey, fRe] of bipedKeys) {
        fingerMap[fKey] = sideBones
          .filter((b) => fRe.test(b.name) && !isTipBoneName(b.name))
          .sort((a, b) => getBoneDepth(a) - getBoneDepth(b))
          .slice(0, 5);
      }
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
    const armRig = (rigL?.upperArm && rigL?.foreArm && rigL?.hand) ? rigL
      : ((rigR?.upperArm && rigR?.foreArm && rigR?.hand) ? rigR : null);

    let factor = 1.0;
    if (armRig) {
      const pU = new THREE.Vector3(), pF = new THREE.Vector3(), pH = new THREE.Vector3();
      armRig.upperArm.getWorldPosition(pU); armRig.foreArm.getWorldPosition(pF); armRig.hand.getWorldPosition(pH);
      const span = pU.distanceTo(pF) + pF.distanceTo(pH);
      if (span > 0.001 && (span < 0.34 || span > 0.85)) {
        factor = THREE.MathUtils.clamp(0.56 / span, 0.0005, 200.0);
      }
    } else {
      const handRig = rigL?.hand ? rigL : (rigR?.hand ? rigR : null);
      const midBone = handRig?.fingers?.middle?.[1] || handRig?.fingers?.middle?.[0] || handRig?.fingers?.index?.[0];
      if (handRig?.hand && midBone) {
        const pH = new THREE.Vector3(), pM = new THREE.Vector3();
        handRig.hand.getWorldPosition(pH);
        midBone.getWorldPosition(pM);
        const palmSpan = pH.distanceTo(pM);
        if (palmSpan > 0.0005 && (palmSpan < 0.055 || palmSpan > 0.16)) {
          factor = THREE.MathUtils.clamp(0.095 / palmSpan, 0.0005, 200.0);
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

  function measureFingerMeshDimensions(root, rig, wp) {
    const boneSet = new Set();
    const boneSegMap = new Map();

    for (const [fKey, bones] of Object.entries(rig.fingers)) {
      const calList = rig.cal.fingers[fKey] || [];
      for (let i = 0; i < bones.length; i++) {
        const b = bones[i];
        const cal = calList[i];
        if (!b || !cal) continue;
        boneSet.add(b);
        const origin = wp(b);
        const wq = new THREE.Quaternion(); b.getWorldQuaternion(wq);
        const dirW = cal.dirLocal.clone().applyQuaternion(wq).normalize();
        boneSegMap.set(b, {
          origin, dirW, segLen: cal.segLen,
          isLast: i === bones.length - 1, rads: [], maxProj: 0
        });
      }
    }
    if (!boneSet.size) return;

    const vTmp = new THREE.Vector3();
    const diffTmp = new THREE.Vector3();
    root.updateMatrixWorld(true);

    root.traverse((m) => {
      if (!m.isMesh || !m.geometry?.attributes?.position) return;
      const pos = m.geometry.attributes.position;
      const vertCount = pos.count;
      const stride = vertCount > 9000 ? Math.ceil(vertCount / 9000) : 1;

      if (m.isSkinnedMesh && m.skeleton && m.geometry.attributes.skinIndex && m.geometry.attributes.skinWeight) {
        const si = m.geometry.attributes.skinIndex;
        const sw = m.geometry.attributes.skinWeight;
        const skBones = m.skeleton.bones;
        const idxMap = new Map();
        for (let bi = 0; bi < skBones.length; bi++) {
          if (boneSet.has(skBones[bi])) idxMap.set(bi, boneSegMap.get(skBones[bi]));
        }
        if (!idxMap.size) return;

        for (let v = 0; v < vertCount; v += stride) {
          let bestBi = -1, bestW = 0.48;
          const w0 = sw.getX(v), w1 = sw.getY(v), w2 = sw.getZ(v), w3 = sw.getW(v);
          if (w0 > bestW) { bestW = w0; bestBi = si.getX(v); }
          if (w1 > bestW) { bestW = w1; bestBi = si.getY(v); }
          if (w2 > bestW) { bestW = w2; bestBi = si.getZ(v); }
          if (w3 > bestW) { bestW = w3; bestBi = si.getW(v); }

          const rec = idxMap.get(bestBi);
          if (!rec) continue;
          vTmp.fromBufferAttribute(pos, v).applyMatrix4(m.matrixWorld);
          diffTmp.subVectors(vTmp, rec.origin);
          const proj = diffTmp.dot(rec.dirW);
          if (proj < 0.002 || proj > rec.segLen * (rec.isLast ? 1.65 : 0.95)) continue;
          const perpSq = diffTmp.lengthSq() - proj * proj;
          if (perpSq > 0 && perpSq < 0.016 * 0.016) {
            if (proj <= rec.segLen * 0.98) rec.rads.push(Math.sqrt(perpSq));
            if (proj > rec.maxProj) rec.maxProj = proj;
          }
        }
      } else if (m.parent?.isBone && boneSet.has(m.parent)) {
        const rec = boneSegMap.get(m.parent);
        for (let v = 0; v < vertCount; v += stride) {
          vTmp.fromBufferAttribute(pos, v).applyMatrix4(m.matrixWorld);
          diffTmp.subVectors(vTmp, rec.origin);
          const proj = diffTmp.dot(rec.dirW);
          if (proj < 0.002 || proj > rec.segLen * (rec.isLast ? 1.65 : 0.95)) continue;
          const perpSq = diffTmp.lengthSq() - proj * proj;
          if (perpSq > 0 && perpSq < 0.016 * 0.016) {
            if (proj <= rec.segLen * 0.98) rec.rads.push(Math.sqrt(perpSq));
            if (proj > rec.maxProj) rec.maxProj = proj;
          }
        }
      }
    });

    for (const [fKey, bones] of Object.entries(rig.fingers)) {
      const calList = rig.cal.fingers[fKey] || [];
      for (let i = 0; i < bones.length; i++) {
        const cal = calList[i];
        const rec = boneSegMap.get(bones[i]);
        if (!cal || !rec) continue;
        if (rec.rads.length >= 6) {
          rec.rads.sort((a, b) => a - b);
          const p75 = rec.rads[Math.min(rec.rads.length - 1, Math.floor(rec.rads.length * 0.75))];
          cal.segRad = THREE.MathUtils.clamp(p75, 0.0065, 0.0125);
        }
        if (rec.isLast && rec.maxProj > cal.segLen && rec.maxProj < 0.046) {
          cal.segLen = THREE.MathUtils.clamp(rec.maxProj * 0.94, cal.segLen, 0.044);
        }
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
      if (d0.lengthSq() > 1e-6) {
        d0.normalize();
        thumbDirRest.copy(d0);
        if (tBones.length >= 3) {
          const d1 = wp(tBones[2]).sub(wp(tBones[1]));
          if (d1.lengthSq() > 1e-6) {
            d1.normalize();
            const bend = d1.clone().addScaledVector(d0, -d1.dot(d0));
            if (bend.length() > 0.14) {
              const candUp = bend.negate().normalize();
              if (candUp.dot(thumbUpRest) > 0.1) thumbUpRest.copy(candUp);
            }
          }
        }
      }
    }
    rig.cal.thumbRestDirLocal = thumbDirRest.clone().applyQuaternion(invQXRRestHand).normalize();
    rig.cal.thumbRestUpLocal = thumbUpRest.clone().applyQuaternion(invQXRRestHand).normalize();

    rig.cal.fingers = {};
    for (const [fKey, bones] of Object.entries(rig.fingers)) {
      rig.cal.fingers[fKey] = [];
      const fingerDorsal = fKey === 'thumb' ? thumbUpRest : dorsal;
      const startOff = rig.fingerStartOffset[fKey] ?? 0;
      const knk = startOff === 0 ? 1 : 0;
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
        const defRad = fKey === 'thumb'
          ? (i === 0 ? 0.0105 : (i === 1 ? 0.0092 : 0.0082))
          : (i <= knk ? 0.0096 : (i === bones.length - 1 ? 0.0078 : 0.0086));
        rig.cal.fingers[fKey].push({
          dirLocal: segVec.clone().applyQuaternion(invQ).normalize(),
          upLocal: upW.clone().applyQuaternion(invQ).normalize(),
          segLen: THREE.MathUtils.clamp(segLen, 0.014, 0.075),
          segRad: defRad
        });
      }
    }

    measureFingerMeshDimensions(armState.root, rig, wp);
  }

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
    bone.updateMatrix();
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

  function placeArmBones(rig, wristQuat, targetWristW, bodyRight, bodyFwd, headPos, updateRollState = true) {
    tmpWrist.copy(targetWristW);
    const sideSign = rig.side === 'left' ? -1 : 1;
    const wristDorsal = new THREE.Vector3(0, 1, 0).applyQuaternion(wristQuat).normalize();
    const wristFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(wristQuat).normalize();

    if (rig.upperArm) rig.upperArm.scale.copy(rig.restUpperScale);
    if (rig.foreArm) rig.foreArm.scale.copy(rig.restForeScale);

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
        if (rig.clavicle && rig.clavicle.parent && rig.clavLen > 0.015 && rig.cal.clavDirLocal && rig.cal.clavUpLocal) {
          const sternum = headPos.clone().addScaledVector(bodyRight, sideSign * 0.04).addScaledVector(bodyFwd, -0.04);
          sternum.y -= 0.21;
          const clavDirW = tmpShoulder.clone().sub(sternum);
          if (clavDirW.lengthSq() < 1e-6) clavDirW.copy(bodyRight).multiplyScalar(sideSign);
          clavDirW.normalize();
          aimBone(rig.clavicle, rig.cal.clavDirLocal, rig.cal.clavUpLocal, clavDirW, new THREE.Vector3(0, 1, 0));
          const clavTarget = tmpShoulder.clone().addScaledVector(clavDirW, -rig.clavLen);
          rig.clavicle.parent.updateMatrixWorld(true);
          tmpP.copy(clavTarget);
          rig.clavicle.parent.worldToLocal(tmpP);
          rig.clavicle.position.copy(tmpP);
          rig.clavicle.updateMatrix();
          rig.clavicle.updateMatrixWorld(true);
          rig.upperArm.position.copy(rig.restUpperPosLocal);
          rig.upperArm.updateMatrix();
          rig.upperArm.updateMatrixWorld(true);
        } else if (rig.upperArm.parent) {
          rig.upperArm.parent.updateMatrixWorld(true);
          tmpP.copy(tmpShoulder);
          rig.upperArm.parent.worldToLocal(tmpP);
          rig.upperArm.position.copy(tmpP);
          rig.upperArm.updateMatrix();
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
      const bendAxis = tmpPole.clone().addScaledVector(tmpDir, -tmpPole.dot(tmpDir));
      if (bendAxis.lengthSq() < 1e-5) bendAxis.set(sideSign, -1, 0);
      bendAxis.normalize();

      const cosA = THREE.MathUtils.clamp((L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist), -1, 1);
      const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
      tmpElbow.copy(tmpShoulder).addScaledVector(tmpDir, L1 * cosA).addScaledVector(bendAxis, L1 * sinA);

      const upperDirW = tmpElbow.clone().sub(tmpShoulder).normalize();
      const foreDirW = tmpWrist.clone().sub(tmpElbow).normalize();
      const hingeUp = bendAxis.clone().negate();
      const elbowLateral = new THREE.Vector3().crossVectors(tmpDir, hingeUp);
      if (elbowLateral.lengthSq() < 1e-6) elbowLateral.copy(bodyRight);
      elbowLateral.normalize();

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
      if (updateRollState) {
        rig.prevForeRoll = safeRoll;
        rig.hasPrevForeRoll = true;
      }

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
    } else if (rig.foreArm && rig.hand) {
      tmpElbow.copy(tmpWrist).addScaledVector(wristFwd.clone().negate(), rig.foreLen);
      if (rig.foreArm.parent) {
        rig.foreArm.parent.updateMatrixWorld(true);
        tmpP.copy(tmpElbow);
        rig.foreArm.parent.worldToLocal(tmpP);
        rig.foreArm.position.copy(tmpP);
        rig.foreArm.updateMatrix();
        rig.foreArm.updateMatrixWorld(true);
      }
      aimBone(rig.foreArm, rig.cal.foreDirLocal, rig.cal.foreUpLocal, tmpWrist.clone().sub(tmpElbow).normalize(), wristDorsal);
    } else if (rig.hand && rig.hand.parent) {
      rig.hand.parent.updateMatrixWorld(true);
      tmpP.copy(tmpWrist);
      rig.hand.parent.worldToLocal(tmpP);
      rig.hand.position.copy(tmpP);
      rig.hand.updateMatrix();
      rig.hand.updateMatrixWorld(true);
    }

    if (rig.hand && rig.cal.handOffset) {
      tmpTargetQ.copy(wristQuat).multiply(rig.cal.handOffset);
      setBoneWorldQuat(rig.hand, tmpTargetQ);
    }
    armState.root.updateMatrixWorld(true);
    return wristDorsal;
  }

  const segPt = new THREE.Vector3();
  const prevSegPt = new THREE.Vector3();
  const FRACS_BASE = [0.22, 0.48, 0.74, 1.0];
  const FRACS_DISTAL = [0.42, 0.62, 0.82, 1.0];

  function segmentCollidesNearby(side, pStart, dir, segLen, rad, nearbyObjects, nearbyChars, outHit, skipKnuckleRootItem, skipBase, prevDir) {
    const fracs = skipBase ? FRACS_DISTAL : FRACS_BASE;
    let worstPen = 0, worstItem = null;
    const worstPt = new THREE.Vector3(), worstN = new THREE.Vector3();
    const floorY = getBaseFloorY(pStart.x, pStart.z);
    const heldObj = armState.curlGrab[side].item;
    const heldCharBone = charMeshGrips[side]?.bone || null;

    for (let f = 0; f < fracs.length; f++) {
      const frac = fracs[f];
      segPt.copy(pStart).addScaledVector(dir, segLen * frac);
      if (prevDir) prevSegPt.copy(pStart).addScaledVector(prevDir, segLen * frac);

      if (segPt.y < floorY + rad) {
        const pen = (floorY + rad) - segPt.y;
        if (pen > worstPen) {
          worstPen = pen; worstItem = null;
          worstPt.set(segPt.x, floorY, segPt.z); worstN.set(0, 1, 0);
        }
      }

      for (let c = 0; c < nearbyChars.length; c++) {
        const cItem = nearbyChars[c];
        if (testCharacterMeshContact(segPt, rad, cItem, outHit)) {
          if (heldCharBone && outHit.bone === heldCharBone) continue;
          if (outHit.pen > worstPen) {
            worstPen = outHit.pen; worstItem = cItem;
            worstPt.copy(outHit.point); worstN.copy(outHit.normal);
          }
        }
      }

      for (let e = 0; e < nearbyObjects.length; e++) {
        const item = nearbyObjects[e];
        if (item === heldObj) continue;
        if (item === skipKnuckleRootItem && frac < 0.62) continue;
        if (testObjectContactFast(segPt, rad, item, outHit, true, prevDir ? prevSegPt : null)) {
          if (outHit.pen > worstPen) {
            worstPen = outHit.pen; worstItem = item;
            worstPt.copy(outHit.point); worstN.copy(outHit.normal);
          }
        }
      }
    }

    if (worstPen > 0) {
      outHit.pen = worstPen; outHit.item = worstItem;
      outHit.point.copy(worstPt); outHit.normal.copy(worstN);
      return true;
    }
    return false;
  }

  function solveSweptJointAngle(side, fKey, jIdx, pStart, prevDir, hingeAxis, segLen, segRad, minBack, maxFwd, rawAng, prevSmoothedAng, nearbyObjects, nearbyChars, heldKnuckleItem, heldItem, skipBase, dt) {
    if (heldItem) {
      const lockedMap = armState.heldFingerAngles[side];
      const lockedVal = lockedMap?.[fKey]?.[jIdx];
      if (lockedVal !== undefined && Number.isFinite(lockedVal)) {
        let targetHold = lockedVal;
        if (rawAng < lockedVal - 0.045) {
          targetHold = rawAng;
          lockedMap[fKey][jIdx] = rawAng;
        } else if (rawAng > lockedVal) {
          targetHold = Math.min(maxFwd, lockedVal + Math.min(0.06, (rawAng - lockedVal) * 0.15));
        }
        const outHold = adaptiveFilterAngle(prevSmoothedAng, targetHold, dt, 18, 52);
        return { ang: outHold, blockedAtLimit: false, touching: true, hitItem: heldItem, hitNormal: null, hitPen: 0, hitPt: null };
      }
    }

    if (!nearbyObjects.length && !nearbyChars.length && pStart.y > getBaseFloorY(pStart.x, pStart.z) + segLen + segRad + 0.03) {
      const outA = adaptiveFilterAngle(prevSmoothedAng, rawAng, dt, 18, 72);
      return { ang: outA, blockedAtLimit: false, touching: false, hitItem: null, hitNormal: null, hitPen: 0, hitPt: null };
    }

    const qRot = new THREE.Quaternion();
    const tryDir = new THREE.Vector3(), prevTryDir = new THREE.Vector3();

    const testAng = (a, radOverride, prevA) => {
      qRot.setFromAxisAngle(hingeAxis, a);
      tryDir.copy(prevDir).applyQuaternion(qRot).normalize();
      if (prevA !== undefined && prevA !== null) {
        qRot.setFromAxisAngle(hingeAxis, prevA);
        prevTryDir.copy(prevDir).applyQuaternion(qRot).normalize();
        return segmentCollidesNearby(side, pStart, tryDir, segLen, radOverride || segRad, nearbyObjects, nearbyChars, hitTmp, heldKnuckleItem, skipBase, prevTryDir);
      }
      return segmentCollidesNearby(side, pStart, tryDir, segLen, radOverride || segRad, nearbyObjects, nearbyChars, hitTmp, heldKnuckleItem, skipBase, null);
    };

    let targetAng = rawAng, blockedAtLimit = false, touching = false, hitDuringSweep = false;
    let hitItem = null, hitNormal = null, hitPen = 0, hitPt = null;

    if (!testAng(minBack)) {
      const span = Math.max(0, rawAng - minBack);
      const steps = Math.max(1, Math.ceil(span / 0.045));
      let prevClear = minBack, hitAng = null;

      for (let s = 1; s <= steps; s++) {
        const a = minBack + (span * s) / steps;
        if (testAng(a, segRad, prevClear)) {
          hitAng = a; hitItem = hitTmp.item; hitNormal = hitTmp.normal.clone(); hitPt = hitTmp.point.clone(); hitPen = hitTmp.pen;
          break;
        }
        prevClear = a;
      }

      if (hitAng !== null) {
        let lo = prevClear, hi = hitAng;
        for (let it = 0; it < 7; it++) {
          const mid = (lo + hi) * 0.5;
          if (testAng(mid, segRad, lo)) {
            hi = mid; hitItem = hitTmp.item; hitNormal = hitTmp.normal.clone(); hitPt = hitTmp.point.clone(); hitPen = Math.max(hitPen, hitTmp.pen);
          } else lo = mid;
        }
        targetAng = lo;
        touching = true;
        hitDuringSweep = true;
      } else {
        targetAng = rawAng;
        if (testAng(rawAng, segRad + 0.0045)) {
          touching = true; hitItem = hitTmp.item; hitNormal = hitTmp.normal.clone(); hitPt = hitTmp.point.clone(); hitPen = hitTmp.pen;
        }
      }
    } else {
      const minBackPen = hitTmp.pen, minBackItem = hitTmp.item;
      const minBackN = hitTmp.normal.clone(), minBackPt = hitTmp.point.clone();
      touching = true;

      qRot.setFromAxisAngle(hingeAxis, minBack);
      tryDir.copy(prevDir).applyQuaternion(qRot).normalize();
      const curDorsal = new THREE.Vector3().crossVectors(tryDir, hingeAxis).normalize();
      if (minBackN.dot(curDorsal) < -0.22) {
        const gentleMax = Math.min(maxFwd, Math.max(minBack + 0.30, rawAng + 0.24));
        const span = Math.max(0, gentleMax - minBack);
        const steps = Math.max(2, Math.ceil(span / 0.05));
        let foundClear = false;
        for (let s = 1; s <= steps; s++) {
          const a = minBack + (span * s) / steps;
          if (!testAng(a)) { targetAng = a; foundClear = true; break; }
        }
        if (!foundClear) {
          targetAng = minBack; blockedAtLimit = true;
          hitItem = minBackItem; hitNormal = minBackN; hitPen = minBackPen; hitPt = minBackPt;
        }
      } else {
        targetAng = minBack; blockedAtLimit = true;
        hitItem = minBackItem; hitNormal = minBackN; hitPen = minBackPen; hitPt = minBackPt;
      }
    }

    let outAng = targetAng;
    if (prevSmoothedAng !== undefined && Number.isFinite(prevSmoothedAng)) {
      const diff = targetAng - prevSmoothedAng;
      const prevHits = testAng(prevSmoothedAng) && hitTmp.pen > 0.0008;
      if (diff > 0) {
        const alpha = 1.0 - Math.exp(-Math.max(0.004, dt) * (hitDuringSweep ? 22.0 : 34.0));
        outAng = prevSmoothedAng + diff * alpha;
        if (hitDuringSweep) outAng = Math.min(outAng, targetAng);
      } else {
        const alpha = 1.0 - Math.exp(-Math.max(0.004, dt) * (prevHits ? 48.0 : 34.0));
        outAng = prevSmoothedAng + diff * alpha;
      }
    }

    return { ang: outAng, blockedAtLimit, touching, hitItem, hitNormal, hitPen, hitPt };
  }

  function solveCustomArmAndFingers(rig, slot, targetWristW, bodyRight, bodyFwd, headPos, dt) {
    const wristQ = armState.smoothRaw[rig.side].init ? armState.smoothRaw[rig.side].quat : slot.wristQuat;
    placeArmBones(rig, wristQ, targetWristW, bodyRight, bodyFwd, headPos, true);

    const invWristQ = wristQ.clone().invert();
    const wristDorsalW = new THREE.Vector3(0, 1, 0).applyQuaternion(wristQ).normalize();
    const wristAcrossW = new THREE.Vector3(rig.side === 'left' ? 1 : -1, 0, 0).applyQuaternion(wristQ).normalize();
    const wristFwdW = new THREE.Vector3(0, 0, -1).applyQuaternion(wristQ).normalize();
    const smoothF = armState.smoothFingers[rig.side];
    const angleState = armState.fingerAngles[rig.side];
    const qRot = new THREE.Quaternion();

    const allObjects = getRigidObjectItems();
    const nearbyObjects = [];
    for (const it of allObjects) {
      if (it.isHeld) continue;
      const col = getItemCollider(it);
      if (!col.bvhParts.length) continue;
      getObjectWorldCenter(it, _cWPos);
      if (targetWristW.distanceToSquared(_cWPos) < (col.broadR + 0.28) ** 2) nearbyObjects.push(it);
    }
    const nearbyChars = [];
    if (!getEditMode?.() && !getAnimMode?.()) {
      for (const cit of getCharacterItems()) {
        getObjectWorldCenter(cit, _cWPos);
        const reach = 1.6 * Math.max(0.1, cit.object.scale.x);
        if (targetWristW.distanceToSquared(_cWPos) < reach * reach) nearbyChars.push(cit);
      }
    }

    const heldObj = armState.curlGrab[rig.side].item;
    const heldChar = charMeshGrips[rig.side]?.item || null;
    const heldAny = heldObj || heldChar;
    const sc = armState.smoothCurl[rig.side];
    const isClosingSlowly = !heldAny && ((sc.curl > 0.14 && sc.curl < 0.72) || slot.pinching || slot.thumbMidPinch || sc.thumbIndexDist < 0.046) &&
      armState.handVel[rig.side].lengthSq() < 0.35;

    const solveAllFingersPass = (collectGuards) => {
      let maxPushPen = 0, maxPushItem = null;
      const maxPushNorm = new THREE.Vector3(), maxPushPt = new THREE.Vector3();
      const pCur = new THREE.Vector3();
      const localPads = { thumb: [], index: [], middle: [], ring: [], pinky: [] };
      const guards = [];

      const recordGuard = (ptW, r) => {
        guards.push({ localOffset: ptW.clone().sub(targetWristW).applyQuaternion(invWristQ), r });
      };
      const recordPad = (fKey, ptW) => {
        localPads[fKey].push(ptW.clone().sub(targetWristW).applyQuaternion(invWristQ));
      };

      for (const [fKey, bones] of Object.entries(rig.fingers)) {
        const chain = XR_CHAINS_4[fKey];
        const calList = rig.cal.fingers[fKey];
        const startOffset = rig.fingerStartOffset[fKey] ?? 0;
        if (!bones?.length || !chain || !calList) continue;

        if (!angleState[fKey]) angleState[fKey] = [];
        const sf = smoothF[fKey] || (smoothF[fKey] = { rawAngs: [] });

        if (fKey !== 'thumb') {
          const jM = slot.joints.get(chain[0]);
          const jP = slot.joints.get(chain[1]);
          if (!jM || !jP) continue;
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

            bones[i].updateMatrixWorld(true);
            bones[i].getWorldPosition(pCur);
            const segLen = cal.segLen || 0.024;
            const segRad = cal.segRad || (i <= knuckleIndex ? 0.0096 : (i === bones.length - 1 ? 0.0078 : 0.0086));

            const rawSeg = jNext.pos.clone().sub(jCur.pos);
            if (rawSeg.lengthSq() < 1e-8) continue;
            rawSeg.normalize();

            if (i === knuckleIndex) {
              const curDorsal = new THREE.Vector3().crossVectors(prevDir, hingeAxis).normalize();
              const clampedSplay = THREE.MathUtils.clamp(signedAngleAround(rawPrevDir, rawSeg, curDorsal), -0.14, 0.14);
              sf.splay = adaptiveFilterAngle(sf.splay, clampedSplay, dt, 14, 58);
              qRot.setFromAxisAngle(curDorsal, sf.splay);
              hingeAxis.applyQuaternion(qRot).normalize();
              prevDir.applyQuaternion(qRot).normalize();
              rawPrevDir.applyQuaternion(qRot).normalize();
            }

            const rawPlanar = rawSeg.clone().addScaledVector(hingeAxis, -rawSeg.dot(hingeAxis));
            if (rawPlanar.lengthSq() < 1e-8) rawPlanar.copy(rawPrevDir);
            else rawPlanar.normalize();

            const minBack = (startOffset === 0 && i === 0) ? -0.08 : -0.14;
            const maxFwd = (startOffset === 0 && i === 0) ? 0.20 : (i === knuckleIndex ? 1.62 : (i === knuckleIndex + 1 ? 1.82 : 1.48));
            const rawAngUnfilt = THREE.MathUtils.clamp(signedAngleAround(rawPrevDir, rawPlanar, hingeAxis), minBack, maxFwd);
            const rawAng = sf.rawAngs[i] = adaptiveFilterAngle(sf.rawAngs[i], rawAngUnfilt, dt, 16, 75);

            const skipBase = i > knuckleIndex;
            const res = solveSweptJointAngle(
              rig.side, fKey, i, pCur, prevDir, hingeAxis, segLen, segRad, minBack, maxFwd, rawAng,
              angleState[fKey][i], nearbyObjects, nearbyChars, (i <= knuckleIndex ? heldAny : null), heldAny, skipBase, dt
            );
            angleState[fKey][i] = res.ang;

            qRot.setFromAxisAngle(hingeAxis, res.ang);
            const finalDir = prevDir.clone().applyQuaternion(qRot).normalize();
            const finalUp = new THREE.Vector3().crossVectors(finalDir, hingeAxis).normalize();
            aimBone(bones[i], cal.dirLocal, cal.upLocal, finalDir, finalUp);
            prevDir.copy(finalDir);
            rawPrevDir.copy(rawPlanar);

            const tipPos = pCur.clone().addScaledVector(finalDir, segLen);
            const midPos = pCur.clone().addScaledVector(finalDir, segLen * 0.62);

            if (collectGuards) {
              if (i === bones.length - 1) recordGuard(tipPos, segRad);
              if (i === knuckleIndex || res.touching || res.blockedAtLimit) recordGuard(midPos, segRad);
              if ((res.blockedAtLimit || res.touching) && res.hitNormal && res.hitPen > maxPushPen) {
                maxPushPen = res.hitPen;
                maxPushItem = res.hitItem;
                maxPushNorm.copy(res.hitNormal);
                if (res.hitPt) maxPushPt.copy(res.hitPt);
              }
            }
            if (i >= bones.length - 2) {
              recordPad(fKey, midPos);
              if (i === bones.length - 1) recordPad(fKey, tipPos);
            }
          }
        } else {
          const restThumbDir = rig.cal.thumbRestDirLocal
            ? rig.cal.thumbRestDirLocal.clone().applyQuaternion(wristQ).normalize()
            : wristFwdW.clone().multiplyScalar(0.70).addScaledVector(wristAcrossW, 0.65).addScaledVector(wristDorsalW, -0.28).normalize();
          const restThumbUp = rig.cal.thumbRestUpLocal
            ? rig.cal.thumbRestUpLocal.clone().applyQuaternion(wristQ).normalize()
            : wristDorsalW.clone().multiplyScalar(0.62).addScaledVector(wristAcrossW, 0.78).normalize();
          let thumbHingeAxis = null, prevDir = null, rawPrevDir = null;

          for (let i = 0; i < bones.length; i++) {
            if (i + 1 >= chain.length) break;
            const jCur = slot.joints.get(chain[i]), jNext = slot.joints.get(chain[i + 1]);
            const cal = calList[i];
            if (!jCur || !jNext || !cal) continue;

            bones[i].updateMatrixWorld(true);
            bones[i].getWorldPosition(pCur);
            const segLen = cal.segLen || 0.025;
            const segRad = cal.segRad || (i === 0 ? 0.0105 : (i === 1 ? 0.0092 : 0.0082));

            const rawSeg = jNext.pos.clone().sub(jCur.pos);
            if (rawSeg.lengthSq() < 1e-8) continue;
            rawSeg.normalize();

            if (i === 0 || !thumbHingeAxis) {
              const dir0Target = rawSeg.clone();
              const dotRest = THREE.MathUtils.clamp(dir0Target.dot(restThumbDir), -1, 1);
              if (Math.acos(dotRest) > 0.78) {
                const axis = new THREE.Vector3().crossVectors(restThumbDir, dir0Target);
                if (axis.lengthSq() > 1e-8) dir0Target.copy(restThumbDir).applyAxisAngle(axis.normalize(), 0.78).normalize();
                else dir0Target.copy(restThumbDir);
              }

              const hitCMC = segmentCollidesNearby(rig.side, pCur, dir0Target, segLen, segRad, nearbyObjects, nearbyChars, hitTmp, heldAny, false, null);
              if (hitCMC && (!heldAny || hitTmp.item !== heldAny)) {
                const pushDir = hitTmp.point.clone().addScaledVector(hitTmp.normal, segRad).sub(pCur);
                if (pushDir.lengthSq() > 1e-8 && pushDir.normalize().dot(restThumbDir) > 0.25) dir0Target.copy(pushDir);
              }

              const dir0TargetL = dir0Target.clone().applyQuaternion(invWristQ).normalize();
              sf.thumbDir0L = sf.thumbDir0L ? adaptiveFilterDir(sf.thumbDir0L, dir0TargetL, dt, 16, 68) : dir0TargetL;
              const dir0 = sf.thumbDir0L.clone().applyQuaternion(wristQ).normalize();
              const qTransport = new THREE.Quaternion().setFromUnitVectors(restThumbDir, dir0);
              const up0 = restThumbUp.clone().applyQuaternion(qTransport);
              up0.addScaledVector(dir0, -up0.dot(dir0)).normalize();
              aimBone(bones[i], cal.dirLocal, cal.upLocal, dir0, up0);
              thumbHingeAxis = new THREE.Vector3().crossVectors(up0, dir0).normalize();
              prevDir = dir0.clone();
              rawPrevDir = rawSeg.clone();

              const tip0 = pCur.clone().addScaledVector(dir0, segLen);
              recordPad('thumb', tip0);
              if (collectGuards) recordGuard(tip0, segRad);
            } else {
              const rawPlanar = rawSeg.clone().addScaledVector(thumbHingeAxis, -rawSeg.dot(thumbHingeAxis));
              if (rawPlanar.lengthSq() < 1e-8) rawPlanar.copy(rawPrevDir);
              else rawPlanar.normalize();
              const minBack = -0.18, maxFwd = i === 1 ? 1.15 : 1.45;
              const rawAngUnfilt = THREE.MathUtils.clamp(signedAngleAround(rawPrevDir, rawPlanar, thumbHingeAxis), minBack, maxFwd);
              const rawAng = sf.rawAngs[i] = adaptiveFilterAngle(sf.rawAngs[i], rawAngUnfilt, dt, 16, 72);

              const res = solveSweptJointAngle(
                rig.side, fKey, i, pCur, prevDir, thumbHingeAxis, segLen, segRad, minBack, maxFwd, rawAng,
                angleState[fKey][i], nearbyObjects, nearbyChars, null, heldAny, true, dt
              );
              angleState[fKey][i] = res.ang;

              qRot.setFromAxisAngle(thumbHingeAxis, res.ang);
              const finalDir = prevDir.clone().applyQuaternion(qRot).normalize();
              const finalUp = new THREE.Vector3().crossVectors(finalDir, thumbHingeAxis).normalize();
              aimBone(bones[i], cal.dirLocal, cal.upLocal, finalDir, finalUp);
              prevDir.copy(finalDir);
              rawPrevDir.copy(rawPlanar);

              const tipPos = pCur.clone().addScaledVector(finalDir, segLen);
              const midPos = pCur.clone().addScaledVector(finalDir, segLen * 0.62);

              if (collectGuards) {
                if (i === bones.length - 1) recordGuard(tipPos, segRad);
                if (res.touching || res.blockedAtLimit) recordGuard(midPos, segRad);
                if ((res.blockedAtLimit || res.touching) && res.hitNormal && res.hitPen > maxPushPen) {
                  maxPushPen = res.hitPen; maxPushItem = res.hitItem; maxPushNorm.copy(res.hitNormal);
                  if (res.hitPt) maxPushPt.copy(res.hitPt);
                }
              }
              recordPad('thumb', midPos);
              if (i === bones.length - 1) recordPad('thumb', tipPos);
            }
          }
        }
      }

      armState.localPads[rig.side] = localPads;
      if (collectGuards) {
        if (guards.length > 0) {
          armState.fingerGuards[rig.side] = guards;
          armState.guardTTL[rig.side] = 1;
        } else if (armState.guardTTL[rig.side] > 0) {
          armState.guardTTL[rig.side]--;
        } else {
          armState.fingerGuards[rig.side] = [];
        }
      } else {
        armState.fingerGuards[rig.side] = [];
        armState.guardTTL[rig.side] = 0;
      }
      return { pen: maxPushPen, item: maxPushItem, normal: maxPushNorm, pt: maxPushPt };
    };

    const pushRes = solveAllFingersPass(!heldAny);
    if ((nearbyObjects.length || nearbyChars.length) && pushRes.pen > 0.0006 && !heldAny) {
      let backToWrist = pushRes.pen;
      const item = pushRes.item;

      if (item && item.classification === 'object' && !item.isHeld) {
        const col = getItemCollider(item);
        const compliance = THREE.MathUtils.clamp(1.6 / (1.6 + col.mass), 0.08, 0.92);
        const fingerHit = { point: pushRes.pt, normal: pushRes.normal, pen: pushRes.pen };
        backToWrist = applyContactPhysics(
          item, fingerHit, armState.handVel[rig.side], armState.handDelta[rig.side], compliance, allObjects, dt, isClosingSlowly
        );
      } else if (item && item.classification === 'character') {
        ikManager?.collideMeshContact?.(
          item, null, pushRes.pt, pushRes.normal, pushRes.pen, armState.handVel[rig.side], armState.handDelta[rig.side], dt
        );
      }

      if (backToWrist > 0.0006 && !isClosingSlowly) {
        const sr = armState.smoothRaw[rig.side];
        const clampedPush = Math.min(0.015, backToWrist * 0.65);
        targetWristW.addScaledVector(pushRes.normal, clampedPush);
        if (sr.init) clampWristTether(targetWristW, sr.pos, 0.16);
        armState.virtualWrist[rig.side].copy(targetWristW);
        armState.prevVirtualWrist[rig.side].copy(targetWristW);
        placeArmBones(rig, wristQ, targetWristW, bodyRight, bodyFwd, headPos, false);
        solveAllFingersPass(true);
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
      moveNode.updateMatrix();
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

    if (armState.hasConnectedTorso && rigL?.upperArm && rigR?.upperArm) {
      root.updateMatrixWorld(true);
      const pL = new THREE.Vector3(), pR = new THREE.Vector3();
      rigL.upperArm.getWorldPosition(pL);
      rigR.upperArm.getWorldPosition(pR);
      armState.torsoShoulderLocalMid.copy(pL).add(pR).multiplyScalar(0.5);
      root.worldToLocal(armState.torsoShoulderLocalMid);
    }
    console.log(`[VR Arms] Equipped "${sourceLabel}" (${allBones.length} bones, torso=${armState.hasConnectedTorso}, scale=${root.scale.x.toFixed(4)})`);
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
    } else if (!armState.yawInit) {
      armState.bodyYaw = 0;
      armState.yawInit = true;
    }

    tmpFwd.set(-Math.sin(armState.bodyYaw), 0, -Math.cos(armState.bodyYaw)).normalize();
    tmpRight.set(Math.cos(armState.bodyYaw), 0, -Math.sin(armState.bodyYaw)).normalize();

    if (armState.hasConnectedTorso) {
      armState.root.rotation.set(0, armState.bodyYaw, 0);
      const rotMid = armState.torsoShoulderLocalMid.clone().multiply(armState.root.scale).applyEuler(armState.root.rotation);
      armState.root.position.set(headPos.x, headPos.y - 0.21, headPos.z).addScaledVector(tmpFwd, -0.04).sub(rotMid);
      armState.root.updateMatrixWorld(true);
    }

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

  function update(rawDt, xrFrame) {
    frameCounter++;
    try {
      const dt = THREE.MathUtils.clamp(rawDt || 0.016, 0.004, 0.05);
      refreshViewerHeadPose(xrFrame);
      refreshHandSlotsFromXR(xrFrame);
      const leftActive = isHandActivelyTracked('left');
      const rightActive = isHandActivelyTracked('right');

      stepPhysicsHands(leftActive, rightActive, dt);
      stepControllerCharacterInteraction(xrFrame, leftActive, rightActive, dt);
      updateProceduralHandVisuals(leftActive, rightActive);
      driveCustomArms(leftActive, rightActive, dt);
    } catch (err) {
      if (!loggedErr) {
        loggedErr = true;
        console.error('[HandsSystem Error]', err);
        onToast?.(`Hand system recovered: ${err?.message || err}`, true);
      }
    }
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
      loggedErr = false;
      lastAnyHandSeenMs = 0;
      if (!armState.loaded && !armState.loading) autoLoadArmsFromRepo();
    },
    onSessionEnd: () => {
      releaseCurlGrab('left', false);
      releaseCurlGrab('right', false);
      releaseCharMeshGrip('left');
      releaseCharMeshGrip('right');
      for (const side of ['left', 'right']) {
        if (ctrlTouchState[side].meshGrip) {
          ikManager?.endMeshGrip?.(ctrlTouchState[side].meshGrip);
          ctrlTouchState[side].meshGrip = null;
        }
        if (ctrlTouchState[side].objGrab) {
          ctrlTouchState[side].objGrab.isHeld = false;
          ctrlTouchState[side].objGrab.heldBy = null;
          ctrlTouchState[side].objGrab = null;
          ctrlTouchState[side].objHistory.length = 0;
        }
      }
      for (const it of Array.from(armState.squeezedItems.keys())) releaseSqueezedItem(it, false);
      ctrlTouchState.left.init = ctrlTouchState.right.init = false;
      ctrlTouchState.right.prevBPressed = false;
      animPinchState.active = false;
      animPinchState.didScrub = false;
      palmRingMesh.visible = false;
      thumbsUpRingMesh.visible = false;
      thumbsUpDwell = 0;
      thumbsUpLatched = false;
      headPoseWorld.valid = false;
      for (const side of ['left', 'right']) {
        handSlots[side].active = false;
        armState.fingerAngles[side] = {};
        armState.smoothFingers[side] = {};
        armState.heldFingerAngles[side] = {};
        armState.fingerGuards[side] = [];
        armState.guardTTL[side] = 0;
        armState.localPads[side] = null;
        armState.smoothRaw[side].init = false;
        armState.smoothCurl[side].init = false;
        armState.virtualInit[side] = false;
        armState.prevInit[side] = false;
        for (const m of procVisuals[side].values()) m.visible = false;
      }
      if (armState.root) armState.root.visible = false;
    }
  };
}