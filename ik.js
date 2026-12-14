import * as THREE from 'three';

/**
 * Character IK (Arms, Elbows, Knees, Feet, Head, Hips),
 * Balance Spring Physics, Viewer Look-At, Hand-Touch Deflection & Facial Lip-Sync
 * - Supports Viggle VSPLAT (86/119/441-joint MetaHuman) & GLB (Mixamo/RPM/Standard)
 * - Animation always runs FIRST; IK, Balance, Look-At & Lip-Sync blend cleanly on top
 */
export function createIKManager(ctx) {
  const {
    scene,
    renderer,
    camera,
    getItems,
    getFloorYAt,
    getViewerWorldPos,
    onModeChanged
  } = ctx;

  let ikMode = false;
  let lookAtEnabled = true;
  let hoveredHandle = null;

  const handleGroup = new THREE.Group();
  scene.add(handleGroup);

  const sphereGeo = new THREE.SphereGeometry(0.044, 16, 14);
  const HANDLE_COLORS = {
    leftHand: 0x38bdf8,
    rightHand: 0x38bdf8,
    leftElbow: 0x818cf8,
    rightElbow: 0x818cf8,
    leftKnee: 0xc084fc,
    rightKnee: 0xc084fc,
    leftFoot: 0x2dd4bf,
    rightFoot: 0x2dd4bf,
    head: 0x34d399,
    hips: 0xfbbf24
  };

  function makeHandleMat(color) {
    return new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.78,
      depthTest: false
    });
  }

  // ------------------------------------------------------------------
  // 1. Universal Bone / VSPLAT Joint & GPU Skinning Discovery
  // ------------------------------------------------------------------
  const STANDARD_JOINT_NAMES = [
    'root', 'pelvis', 'hips', 'spine_01', 'spine_02', 'spine_03', 'spine', 'spine1', 'spine2',
    'neck_01', 'neck', 'head',
    'clavicle_l', 'upperarm_l', 'lowerarm_l', 'hand_l',
    'clavicle_r', 'upperarm_r', 'lowerarm_r', 'hand_r',
    'thigh_l', 'calf_l', 'foot_l', 'ball_l',
    'thigh_r', 'calf_r', 'foot_r', 'ball_r',
    'FACIAL_C_Jaw', 'FACIAL_C_LowerLipRotation', 'FACIAL_C_UpperLipRaise',
    'FACIAL_L_LipCorner', 'FACIAL_R_LipCorner'
  ];

  const BONE_NAME_HINT_RE = /(pelvis|hip|spine|chest|neck|head|clavicle|shoulder|upperarm|lowerarm|forearm|arm|hand|wrist|thigh|calf|shin|leg|knee|foot|ankle|toe|facial|jaw|lip|eyelid)/i;

  function collectAllBonesAndSkinTargets(root) {
    const bones = [];
    const seen = new Set();
    const skeletons = new Set();
    const boneTextures = new Set();
    const boneMatrixArrays = new Set();
    const meshes = [];

    const addNode = (b, forceName = null) => {
      if (!b || typeof b !== 'object' || seen.has(b)) return;
      if (b.quaternion && b.position && (b.isObject3D || b.rotation)) {
        seen.add(b);
        if (forceName && !b.name) b.name = forceName;
        bones.push(b);
      }
    };

    const inspectContainer = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      if (Array.isArray(obj.bones)) obj.bones.forEach((b) => addNode(b));
      if (obj.skeleton) {
        skeletons.add(obj.skeleton);
        if (Array.isArray(obj.skeleton.bones)) obj.skeleton.bones.forEach((b) => addNode(b));
      }
      if (obj.joints) {
        if (Array.isArray(obj.joints)) {
          obj.joints.forEach((b) => addNode(b));
        } else if (obj.joints instanceof Map) {
          obj.joints.forEach((b, k) => addNode(b, String(k)));
        } else if (typeof obj.joints === 'object') {
          for (const [k, b] of Object.entries(obj.joints)) addNode(b, k);
        }
      }
      if (typeof obj.joint === 'function') {
        for (const jn of STANDARD_JOINT_NAMES) {
          try {
            const j = obj.joint(jn);
            if (j) addNode(j, jn);
          } catch {}
        }
      }
      // Scan direct properties for skinning textures / bone Float32Arrays
      for (const val of Object.values(obj)) {
        if (!val) continue;
        if (val.isDataTexture && val.image?.data instanceof Float32Array && val.image.data.length >= 64) {
          boneTextures.add(val);
        } else if (val instanceof Float32Array && val.length >= 16 * 20) {
          boneMatrixArrays.add(val);
        }
      }
    };

    inspectContainer(root);
    if (root.character) inspectContainer(root.character);

    root.traverse((o) => {
      if (o.skeleton) {
        skeletons.add(o.skeleton);
        if (Array.isArray(o.skeleton.bones)) o.skeleton.bones.forEach((b) => addNode(b));
      }
      if (o.isMesh || o.isPoints) {
        meshes.push(o);
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) {
          if (!m?.uniforms) continue;
          for (const [uName, u] of Object.entries(m.uniforms)) {
            const v = u?.value;
            if (!v) continue;
            if (v.isDataTexture && v.image?.data instanceof Float32Array && /bone|skin|joint|pose|mat/i.test(uName)) {
              boneTextures.add(v);
            } else if (v instanceof Float32Array && v.length >= 16 * 20 && /bone|skin|joint|pose|mat/i.test(uName)) {
              boneMatrixArrays.add(v);
            }
          }
        }
      }
      if (o.isBone || (o.name && BONE_NAME_HINT_RE.test(o.name) && o !== root)) {
        addNode(o);
      }
    });

    return {
      bones,
      skeletons: Array.from(skeletons),
      boneTextures: Array.from(boneTextures),
      boneMatrixArrays: Array.from(boneMatrixArrays),
      meshes
    };
  }

  function findBone(bones, patterns) {
    for (const pat of patterns) {
      const re = pat instanceof RegExp ? pat : new RegExp(pat, 'i');
      const match = bones.find((b) => re.test(b.name || ''));
      if (match) return match;
    }
    return null;
  }

  function findAllBones(bones, regex) {
    return bones.filter((b) => regex.test(b.name || ''));
  }

  function mapCharacterRig(root) {
    const { bones, skeletons, boneTextures, boneMatrixArrays, meshes } = collectAllBonesAndSkinTargets(root);

    const map = {
      hips: findBone(bones, [/^pelvis$/i, /^hips?$/i, /pelvis/i, /hips?/i, /^root_?jnt$/i]),
      spine: findBone(bones, [/^spine_01$/i, /^spine$/i, /spine_?0?1/i, /abdomen/i]),
      chest: findBone(bones, [/^spine_03$/i, /^spine_02$/i, /spine2/i, /spine1/i, /chest/i]),
      neck: findBone(bones, [/^neck_01$/i, /^neck$/i, /neck/i]),
      head: findBone(bones, [/^head$/i, /head(?!_end|top)/i]),

      leftShoulder: findBone(bones, [/clavicle_l$/i, /leftshoulder/i, /shoulder[_.]?l/i, /clavicle[_.]?l/i]),
      leftUpperArm: findBone(bones, [/upperarm_l$/i, /leftarm$/i, /leftupperarm/i, /upper[_.]?arm[_.]?l/i, /arm[_.]?l$/i]),
      leftForeArm: findBone(bones, [/lowerarm_l$/i, /leftforearm/i, /lower[_.]?arm[_.]?l/i, /forearm[_.]?l/i]),
      leftHand: findBone(bones, [/^hand_l$/i, /lefthand$/i, /hand[_.]?l/i, /wrist[_.]?l/i]),

      rightShoulder: findBone(bones, [/clavicle_r$/i, /rightshoulder/i, /shoulder[_.]?r/i, /clavicle[_.]?r/i]),
      rightUpperArm: findBone(bones, [/upperarm_r$/i, /rightarm$/i, /rightupperarm/i, /upper[_.]?arm[_.]?r/i, /arm[_.]?r$/i]),
      rightForeArm: findBone(bones, [/lowerarm_r$/i, /rightforearm/i, /lower[_.]?arm[_.]?r/i, /forearm[_.]?r/i]),
      rightHand: findBone(bones, [/^hand_r$/i, /righthand$/i, /hand[_.]?r/i, /wrist[_.]?r/i]),

      leftThigh: findBone(bones, [/^thigh_l$/i, /leftupleg/i, /thigh[_.]?l/i, /upleg[_.]?l/i, /leftthigh/i]),
      leftCalf: findBone(bones, [/^calf_l$/i, /leftleg$/i, /shin[_.]?l/i, /calf[_.]?l/i, /lowerleg[_.]?l/i, /leftknee/i]),
      leftFoot: findBone(bones, [/^foot_l$/i, /leftfoot$/i, /foot[_.]?l/i, /ankle[_.]?l/i]),

      rightThigh: findBone(bones, [/^thigh_r$/i, /rightupleg/i, /thigh[_.]?r/i, /upleg[_.]?r/i, /rightthigh/i]),
      rightCalf: findBone(bones, [/^calf_r$/i, /rightleg$/i, /shin[_.]?r/i, /calf[_.]?r/i, /lowerleg[_.]?r/i, /rightknee/i]),
      rightFoot: findBone(bones, [/^foot_r$/i, /rightfoot$/i, /foot[_.]?r/i, /ankle[_.]?r/i]),

      jaw: findBone(bones, [/^FACIAL_C_Jaw$/i, /facial.*jaw$/i, /^jaw$/i, /jaw_?bone/i, /chin/i]),
      lowerLip: findBone(bones, [/FACIAL_C_LowerLipRotation/i, /FACIAL_C_MouthLowerLip/i, /lower_?lip/i]),
      upperLip: findBone(bones, [/FACIAL_C_UpperLipRaise/i, /FACIAL_C_MouthUpperLip/i, /upper_?lip/i]),
      leftLipCorner: findBone(bones, [/FACIAL_L_LipCorner/i, /lip_?corner_?l/i, /mouth_?l/i]),
      rightLipCorner: findBone(bones, [/FACIAL_R_LipCorner/i, /lip_?corner_?r/i, /mouth_?r/i]),
      eyelids: findAllBones(bones, /FACIAL_[LR]_EyelidUpper|eyelid.*upper|blink/i)
    };

    const morphMeshes = [];
    root.traverse((o) => {
      if ((o.isMesh || o.isSkinnedMesh) && o.morphTargetDictionary && o.morphTargetInfluences) {
        morphMeshes.push(o);
      }
    });

    const hasFaceBones = !!(map.jaw || map.lowerLip);
    const hasMorphs = morphMeshes.length > 0;
    const hasLegs = !!(map.leftThigh && map.leftCalf && map.leftFoot && map.rightThigh && map.rightCalf && map.rightFoot);
    let rigSummary = `${bones.length} joints`;
    if (hasLegs) rigSummary += ' | Full IK (Arms+Legs)';
    if (hasFaceBones) rigSummary += ' | Face Rig';
    else if (hasMorphs) rigSummary += ' | Morph Face';
    else if (bones.length > 0) rigSummary += ' | Head Talk';
    else rigSummary = 'No skeleton joints found';

    return {
      bones,
      skeletons,
      boneTextures,
      boneMatrixArrays,
      meshes,
      map,
      morphMeshes,
      hasFaceBones,
      hasMorphs,
      hasLegs,
      rigSummary
    };
  }

  // ------------------------------------------------------------------
  // 2. Attach / Detach Character + Rest-Face Forward + VSPLAT GPU Delta
  // ------------------------------------------------------------------
  function createHandle(item, part) {
    const mat = makeHandleMat(HANDLE_COLORS[part] || 0x38bdf8);
    const mesh = new THREE.Mesh(sphereGeo, mat);
    mesh.renderOrder = 998;
    mesh.visible = false;
    handleGroup.add(mesh);
    return {
      item,
      part,
      mesh,
      baseColor: HANDLE_COLORS[part] || 0x38bdf8,
      grabbed: false,
      target: new THREE.Vector3(),
      weight: 0
    };
  }

  const _mPre = new THREE.Matrix4();
  const _mPost = new THREE.Matrix4();
  const _mInvPre = new THREE.Matrix4();
  const _mDelta = new THREE.Matrix4();
  const _mRoot = new THREE.Matrix4();
  const _mInvRoot = new THREE.Matrix4();
  const _mSkin = new THREE.Matrix4();

  function snapshotPreIKJointMatrices(item) {
    const ik = item.ik;
    if (!ik) return;
    item.object.updateMatrixWorld(true);
    const bones = ik.rig.bones;
    for (let i = 0; i < bones.length; i++) {
      if (!ik.preMatrices[i]) ik.preMatrices[i] = new THREE.Matrix4();
      ik.preMatrices[i].copy(bones[i].matrixWorld);
    }
  }

  function applyGPUSkinDeltas(item) {
    const ik = item.ik;
    if (!ik) return;
    item.object.updateMatrixWorld(true);

    for (const sk of ik.rig.skeletons) {
      try { sk.update(); } catch {}
    }

    const bones = ik.rig.bones;
    const pre = ik.preMatrices;
    const textures = ik.rig.boneTextures;
    const arrays = ik.rig.boneMatrixArrays;

    if ((textures.length > 0 || arrays.length > 0) && bones.length > 0 && pre.length === bones.length) {
      _mRoot.copy(item.object.matrixWorld);
      _mInvRoot.copy(_mRoot).invert();

      const applyToFloatArray = (arr) => {
        const count = Math.min(bones.length, Math.floor(arr.length / 16));
        for (let i = 0; i < count; i++) {
          _mPre.copy(pre[i]);
          _mPost.copy(bones[i].matrixWorld);
          if (_mPre.equals(_mPost)) continue;

          // Character-local delta: invRoot * M_ik * inv(M_anim) * root
          _mInvPre.copy(_mPre).invert();
          _mDelta.copy(_mInvRoot).multiply(_mPost).multiply(_mInvPre).multiply(_mRoot);

          const off = i * 16;
          _mSkin.fromArray(arr, off);
          _mSkin.premultiply(_mDelta);
          _mSkin.toArray(arr, off);
        }
      };

      for (const arr of arrays) applyToFloatArray(arr);
      for (const tex of textures) {
        if (tex.image?.data instanceof Float32Array) {
          applyToFloatArray(tex.image.data);
          tex.needsUpdate = true;
        }
      }
    }

    // Also notify engine-level skin methods if exposed on @viggle/splat-engine-three
    const ch = item.object.character;
    if (ch) {
      if (typeof ch.updateMatrices === 'function') try { ch.updateMatrices(); } catch {}
      if (typeof ch.computeWorldMatrices === 'function') try { ch.computeWorldMatrices(); } catch {}
      if (typeof ch.skin === 'function' && !ch._callingSkin) {
        ch._callingSkin = true;
        try { ch.skin(); } catch {}
        ch._callingSkin = false;
      }
      if (typeof ch.updateSkinning === 'function') try { ch.updateSkinning(); } catch {}
    }
    if (typeof item.object.updateSkinning === 'function') try { item.object.updateSkinning(); } catch {}
  }

  function attachCharacter(item) {
    if (!item || item.ik) return;
    item.object.updateMatrixWorld(true);
    const rig = mapCharacterRig(item.object);

    // Calibrate true local face forward direction at rest so LookAt works accurately during any animation!
    let headRestFwdLocal = new THREE.Vector3(0, 0, 1);
    let neckRestFwdLocal = new THREE.Vector3(0, 0, 1);
    {
      const tmpV1 = new THREE.Vector3();
      const tmpV2 = new THREE.Vector3();
      const restFwd = new THREE.Vector3(0, 0, 1);
      if (rig.map.leftUpperArm && rig.map.rightUpperArm) {
        rig.map.leftUpperArm.getWorldPosition(tmpV1);
        rig.map.rightUpperArm.getWorldPosition(tmpV2);
        const rDir = tmpV1.sub(tmpV2).setY(0);
        if (rDir.lengthSq() > 1e-5) {
          rDir.normalize();
          restFwd.crossVectors(rDir, new THREE.Vector3(0, 1, 0)).normalize();
        }
      }
      if (rig.map.head) {
        const hq = new THREE.Quaternion();
        rig.map.head.getWorldQuaternion(hq);
        headRestFwdLocal.copy(restFwd).applyQuaternion(hq.invert()).normalize();
      }
      if (rig.map.neck) {
        const nq = new THREE.Quaternion();
        rig.map.neck.getWorldQuaternion(nq);
        neckRestFwdLocal.copy(restFwd).applyQuaternion(nq.invert()).normalize();
      }
    }

    const handles = {};
    if (rig.map.leftUpperArm && rig.map.leftForeArm && rig.map.leftHand) {
      handles.leftHand = createHandle(item, 'leftHand');
      handles.leftElbow = createHandle(item, 'leftElbow');
    }
    if (rig.map.rightUpperArm && rig.map.rightForeArm && rig.map.rightHand) {
      handles.rightHand = createHandle(item, 'rightHand');
      handles.rightElbow = createHandle(item, 'rightElbow');
    }
    if (rig.map.leftThigh && rig.map.leftCalf && rig.map.leftFoot) {
      handles.leftKnee = createHandle(item, 'leftKnee');
      handles.leftFoot = createHandle(item, 'leftFoot');
    }
    if (rig.map.rightThigh && rig.map.rightCalf && rig.map.rightFoot) {
      handles.rightKnee = createHandle(item, 'rightKnee');
      handles.rightFoot = createHandle(item, 'rightFoot');
    }
    if (rig.map.head) handles.head = createHandle(item, 'head');
    if (rig.map.hips) handles.hips = createHandle(item, 'hips');

    const ikState = {
      rig,
      rigSummary: rig.rigSummary,
      handles,
      headRestFwdLocal,
      neckRestFwdLocal,
      preMatrices: [],
      speech: { open: 0, wide: 0, pucker: 0, energy: 0 },
      animActive: false,
      poseAppliedThisFrame: false,
      torsoPullLean: new THREE.Vector2(0, 0),
      hipDisp: new THREE.Vector2(0, 0),
      hipVel: new THREE.Vector2(0, 0),
      handTouchTimer: { left: 0, right: 0 },
      blinkTimer: 1.5 + Math.random() * 2.5,
      blinkAmount: 0,
      talkPhase: Math.random() * 6.28
    };

    item.ik = ikState;

    // Hook VSPLAT's internal character skinning method if present
    const ch = item.object.character;
    if (ch && typeof ch.skin === 'function' && !ch._ikHooked) {
      const origSkin = ch.skin.bind(ch);
      ch._ikHooked = true;
      ch.skin = (...args) => {
        if (!ch._callingSkin && item.ik && !item.ik.poseAppliedThisFrame) {
          applyCharacterPose(item, false);
          item.ik.poseAppliedThisFrame = true;
        }
        return origSkin(...args);
      };
    }

    if (item.type === 'VSPLAT' && typeof item.object.addEventListener === 'function') {
      const listener = () => {
        if (!item.ik) return;
        if (!item.ik.poseAppliedThisFrame) {
          applyCharacterPose(item, true);
          item.ik.poseAppliedThisFrame = true;
        }
      };
      item.object.addEventListener('update', listener);
      ikState.vsplatListener = listener;
    }

    console.log(`[VSPLAT/GLB IK] ${item.name}:`, {
      summary: rig.rigSummary,
      objKeys: Object.keys(item.object || {}),
      charKeys: item.object?.character ? Object.keys(item.object.character) : [],
      boneTextures: rig.boneTextures.length,
      boneArrays: rig.boneMatrixArrays.length,
      skeletons: rig.skeletons.length
    });
  }

  function detachCharacter(item) {
    if (!item?.ik) return;
    if (item.ik.vsplatListener && typeof item.object.removeEventListener === 'function') {
      try { item.object.removeEventListener('update', item.ik.vsplatListener); } catch {}
    }
    for (const h of Object.values(item.ik.handles)) {
      if (hoveredHandle === h) hoveredHandle = null;
      handleGroup.remove(h.mesh);
      h.mesh.material.dispose();
    }
    item.ik = null;
  }

  // ------------------------------------------------------------------
  // 3. Rig-Axis Agnostic Analytical 2-Bone Limb Solver (Arms & Legs)
  // ------------------------------------------------------------------
  const _vA = new THREE.Vector3();
  const _vB = new THREE.Vector3();
  const _vC = new THREE.Vector3();
  const _vD = new THREE.Vector3();
  const _vE = new THREE.Vector3();
  const _dir1 = new THREE.Vector3();
  const _dir2 = new THREE.Vector3();
  const _toTgt = new THREE.Vector3();
  const _pole = new THREE.Vector3();
  const _ortho = new THREE.Vector3();
  const _des1 = new THREE.Vector3();
  const _des2 = new THREE.Vector3();
  const _desMid = new THREE.Vector3();
  const _qParent = new THREE.Quaternion();
  const _qWorld = new THREE.Quaternion();
  const _qDelta = new THREE.Quaternion();
  const _qTargetLocal = new THREE.Quaternion();
  const _qAnimLocal = new THREE.Quaternion();
  const _qEuler = new THREE.Quaternion();
  const _euler = new THREE.Euler();
  const _charFwd = new THREE.Vector3();
  const _charRight = new THREE.Vector3();
  const _up = new THREE.Vector3(0, 1, 0);
  const _footLPos = new THREE.Vector3();
  const _footRPos = new THREE.Vector3();
  const _headCurFwd = new THREE.Vector3();
  const _neckCurFwd = new THREE.Vector3();

  function getCharacterAxes(item) {
    const m = item.ik.rig.map;
    if (m.leftUpperArm && m.rightUpperArm) {
      m.leftUpperArm.getWorldPosition(_vA);
      m.rightUpperArm.getWorldPosition(_vB);
      _charRight.subVectors(_vA, _vB);
      _charRight.y = 0;
      if (_charRight.lengthSq() > 1e-5) {
        _charRight.normalize();
        _charFwd.crossVectors(_charRight, _up).normalize();
        return;
      }
    }
    if (m.leftThigh && m.rightThigh) {
      m.leftThigh.getWorldPosition(_vA);
      m.rightThigh.getWorldPosition(_vB);
      _charRight.subVectors(_vA, _vB);
      _charRight.y = 0;
      if (_charRight.lengthSq() > 1e-5) {
        _charRight.normalize();
        _charFwd.crossVectors(_charRight, _up).normalize();
        return;
      }
    }
    item.object.getWorldQuaternion(_qWorld);
    _charFwd.set(0, 0, 1).applyQuaternion(_qWorld);
    _charFwd.y = 0;
    if (_charFwd.lengthSq() < 1e-5) _charFwd.set(0, 0, 1);
    else _charFwd.normalize();
    _charRight.crossVectors(_up, _charFwd).normalize();
  }

  function applyWorldSwingToBone(bone, fromDirWorld, toDirWorld, weight) {
    if (!bone || weight <= 0.001) return;
    if (fromDirWorld.lengthSq() < 1e-6 || toDirWorld.lengthSq() < 1e-6) return;

    _qAnimLocal.copy(bone.quaternion);
    bone.getWorldQuaternion(_qWorld);
    _qDelta.setFromUnitVectors(fromDirWorld, toDirWorld);
    _qWorld.premultiply(_qDelta);

    if (bone.parent) {
      bone.parent.getWorldQuaternion(_qParent);
      _qTargetLocal.copy(_qParent).invert().multiply(_qWorld);
    } else {
      _qTargetLocal.copy(_qWorld);
    }
    bone.quaternion.copy(_qAnimLocal).slerp(_qTargetLocal, THREE.MathUtils.clamp(weight, 0, 1));
    bone.updateMatrixWorld(true);
  }

  function solveTwoBoneLimb(item, rootBone, midBone, endBone, endTargetWorld, limbWeight, midHandle, isLeg, isLeft) {
    if (!rootBone || !midBone || !endBone || limbWeight <= 0.005) return;

    rootBone.getWorldPosition(_vA);
    midBone.getWorldPosition(_vB);
    endBone.getWorldPosition(_vC);

    const L1 = _vA.distanceTo(_vB);
    const L2 = _vB.distanceTo(_vC);
    if (L1 < 0.02 || L2 < 0.02) return;

    _dir1.subVectors(_vB, _vA).normalize();
    _dir2.subVectors(_vC, _vB).normalize();

    const maxReach = (L1 + L2) * 0.992;
    const minReach = Math.abs(L1 - L2) + 0.02;
    const rawDist = _vA.distanceTo(endTargetWorld);
    const d = THREE.MathUtils.clamp(rawDist, minReach, maxReach);

    _toTgt.subVectors(endTargetWorld, _vA).normalize();

    getCharacterAxes(item);
    const sideSign = isLeft ? 1 : -1;

    if (midHandle && midHandle.weight > 0.01) {
      _pole.subVectors(midHandle.target, _vA).normalize();
    } else if (isLeg) {
      _vD.copy(_charFwd).multiplyScalar(0.92).addScaledVector(_charRight, sideSign * 0.14).normalize();
      _pole.copy(_dir1).lerp(_vD, 0.72).normalize();
    } else {
      _vD.copy(_charFwd).multiplyScalar(-0.65).addScaledVector(_up, -0.70).addScaledVector(_charRight, sideSign * 0.35).normalize();
      _pole.copy(_dir1).lerp(_vD, 0.58).normalize();
    }

    _ortho.copy(_pole).addScaledVector(_toTgt, -_pole.dot(_toTgt));
    if (_ortho.lengthSq() < 1e-5) {
      _ortho.copy(isLeg ? _charFwd : _up);
      _ortho.addScaledVector(_toTgt, -_ortho.dot(_toTgt));
      if (_ortho.lengthSq() < 1e-5) _ortho.set(1, 0, 0);
    }
    _ortho.normalize();

    const cosAlpha = THREE.MathUtils.clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -0.999, 0.999);
    const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));

    _des1.copy(_toTgt).multiplyScalar(cosAlpha).addScaledVector(_ortho, sinAlpha).normalize();
    _desMid.copy(_vA).addScaledVector(_des1, L1);
    _des2.subVectors(endTargetWorld, _desMid);
    if (_des2.lengthSq() < 1e-6) _des2.copy(_des1);
    else _des2.normalize();

    applyWorldSwingToBone(rootBone, _dir1, _des1, limbWeight);
    midBone.getWorldPosition(_vB);
    endBone.getWorldPosition(_vC);
    _dir2.subVectors(_vC, _vB).normalize();
    applyWorldSwingToBone(midBone, _dir2, _des2, limbWeight);
  }

  // ------------------------------------------------------------------
  // 4. Lip-Sync & Natural Blinking
  // ------------------------------------------------------------------
  const JAW_MORPH_RE = /^(jawopen|mouthopen|viseme_aa|viseme_a|aa|oh|o|mouth_open|v_aa)$/i;
  const WIDE_MORPH_RE = /^(mouthsmile|mouthstretch|viseme_ee|viseme_ih|ee|ih|smile)$/i;
  const PUCKER_MORPH_RE = /^(mouthfunnel|mouthpucker|viseme_ou|viseme_u|ou|u|pucker)$/i;

  function applyFacialLipSync(item) {
    const ik = item.ik;
    const m = ik.rig.map;
    const sp = ik.speech || { open: 0, wide: 0, pucker: 0, energy: 0 };

    if (m.jaw) {
      const jawAngle = sp.open * 0.36;
      _euler.set(jawAngle * 0.85, 0, jawAngle * 0.15, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.jaw.quaternion.multiply(_qEuler);
    }
    if (m.lowerLip) {
      _euler.set(sp.open * 0.24 + sp.pucker * 0.10, 0, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.lowerLip.quaternion.multiply(_qEuler);
    }
    if (m.upperLip) {
      _euler.set(-sp.open * 0.08 - sp.wide * 0.08, 0, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.upperLip.quaternion.multiply(_qEuler);
    }
    if (m.leftLipCorner && m.rightLipCorner) {
      const spread = (sp.wide - sp.pucker) * 0.18;
      _euler.set(0, spread, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.leftLipCorner.quaternion.multiply(_qEuler);
      _euler.set(0, -spread, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.rightLipCorner.quaternion.multiply(_qEuler);
    }

    if (m.eyelids.length > 0 && ik.blinkAmount > 0.01) {
      _euler.set(ik.blinkAmount * 0.42, 0, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      for (const lid of m.eyelids) lid.quaternion.multiply(_qEuler);
    }

    for (const mesh of ik.rig.morphMeshes) {
      const dict = mesh.morphTargetDictionary;
      const inf = mesh.morphTargetInfluences;
      for (const [name, idx] of Object.entries(dict)) {
        if (JAW_MORPH_RE.test(name)) inf[idx] = THREE.MathUtils.clamp(sp.open * 0.95, 0, 1);
        else if (WIDE_MORPH_RE.test(name)) inf[idx] = THREE.MathUtils.clamp(sp.wide * 0.65, 0, 1);
        else if (PUCKER_MORPH_RE.test(name)) inf[idx] = THREE.MathUtils.clamp(sp.pucker * 0.70, 0, 1);
      }
    }

    if (m.head && sp.energy > 0.04) {
      const nod = Math.sin(ik.talkPhase * 2.2) * sp.energy * 0.048;
      const tilt = Math.cos(ik.talkPhase * 1.3) * sp.energy * 0.032;
      _euler.set(nod, 0, tilt, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.head.quaternion.multiply(_qEuler);
    }
  }

  // ------------------------------------------------------------------
  // 5. Full Post-Animation Character Pose Pass (Animation Priority + Planted Feet!)
  // ------------------------------------------------------------------
  function applyCharacterPose(item, shouldFlushSkin = true) {
    const ik = item.ik;
    if (!ik) return;
    const m = ik.rig.map;
    const scale = Math.max(0.05, item.object.scale.x);

    // Snapshot pre-IK animated world matrices for VSPLAT GPU delta skinning
    snapshotPreIKJointMatrices(item);

    const limbAnimCap = ik.animActive ? 0.80 : 0.95;
    const lookAnimCap = ik.animActive ? 0.68 : 0.90;

    getCharacterAxes(item);

    const hasLegL = !!(m.leftThigh && m.leftCalf && m.leftFoot);
    const hasLegR = !!(m.rightThigh && m.rightCalf && m.rightFoot);
    if (hasLegL) {
      m.leftFoot.getWorldPosition(_footLPos);
      const fy = getFloorYAt ? getFloorYAt(_footLPos.x, _footLPos.z) : item.object.position.y;
      _footLPos.y = Math.max(fy + 0.05 * scale, _footLPos.y);
    }
    if (hasLegR) {
      m.rightFoot.getWorldPosition(_footRPos);
      const fy = getFloorYAt ? getFloorYAt(_footRPos.x, _footRPos.z) : item.object.position.y;
      _footRPos.y = Math.max(fy + 0.05 * scale, _footRPos.y);
    }

    // A) Push & Balance Sway on Hips + Spine Lean (root NEVER slides across the floor!)
    const dispMag = ik.hipDisp.length();
    const leanMag = ik.torsoPullLean.length();

    if (m.hips && dispMag > 0.001) {
      const dipY = -Math.min(0.14 * scale, dispMag * 0.28);
      _vA.set(ik.hipDisp.x, dipY, ik.hipDisp.y);
      if (m.hips.parent) {
        m.hips.parent.getWorldQuaternion(_qParent);
        const parentScale = m.hips.parent.getWorldScale(_vB);
        _vA.applyQuaternion(_qParent.invert());
        _vA.divide(parentScale);
      }
      m.hips.position.add(_vA);
      m.hips.updateMatrixWorld(true);

      const leanStrength = THREE.MathUtils.clamp(dispMag / (0.28 * scale), 0, 1) * 0.30;
      if (leanStrength > 0.002) {
        _vC.set(-ik.hipDisp.x, 0, -ik.hipDisp.y).normalize();
        _vD.copy(_up).addScaledVector(_vC, leanStrength).normalize();
        if (m.spine) applyWorldSwingToBone(m.spine, _up, _vD, ik.animActive ? 0.45 : 0.65);
        if (m.chest) applyWorldSwingToBone(m.chest, _up, _vD, ik.animActive ? 0.38 : 0.55);
      }
    }

    if (leanMag > 0.002) {
      _vC.set(ik.torsoPullLean.x, 0, ik.torsoPullLean.y);
      _vD.copy(_up).add(_vC).normalize();
      if (m.spine) applyWorldSwingToBone(m.spine, _up, _vD, 0.52);
      if (m.chest) applyWorldSwingToBone(m.chest, _up, _vD, 0.45);
    }

    // B) Planted-Foot / Knee & Foot IK (prevents sliding when pulled or pushed!)
    const lf = ik.handles.leftFoot;
    const lk = ik.handles.leftKnee;
    if (hasLegL) {
      if (lf && (lf.weight > 0.005 || (lk && lk.weight > 0.005))) {
        const w = Math.min(limbAnimCap, Math.max(lf.weight, (lk?.weight || 0) * 0.75));
        const tgt = lf.weight > 0.005 ? lf.target : _footLPos;
        solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, tgt, w, lk, true, true);
      } else if (dispMag > 0.002) {
        const plantW = THREE.MathUtils.clamp(dispMag / (0.08 * scale), 0.35, 1.0);
        solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, _footLPos, plantW, null, true, true);
      }
    }

    const rf = ik.handles.rightFoot;
    const rk = ik.handles.rightKnee;
    if (hasLegR) {
      if (rf && (rf.weight > 0.005 || (rk && rk.weight > 0.005))) {
        const w = Math.min(limbAnimCap, Math.max(rf.weight, (rk?.weight || 0) * 0.75));
        const tgt = rf.weight > 0.005 ? rf.target : _footRPos;
        solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, tgt, w, rk, true, false);
      } else if (dispMag > 0.002) {
        const plantW = THREE.MathUtils.clamp(dispMag / (0.08 * scale), 0.35, 1.0);
        solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, _footRPos, plantW, null, true, false);
      }
    }

    // C) Viewer Look-At (uses true current head/neck facing direction so it works DURING animations!)
    const headHandle = ik.handles.head;
    if (m.head) {
      m.head.getWorldQuaternion(_qWorld);
      _headCurFwd.copy(ik.headRestFwdLocal).applyQuaternion(_qWorld).normalize();
      if (m.neck) {
        m.neck.getWorldQuaternion(_qWorld);
        _neckCurFwd.copy(ik.neckRestFwdLocal).applyQuaternion(_qWorld).normalize();
      }

      if (headHandle && headHandle.weight > 0.01) {
        m.head.getWorldPosition(_vA);
        _vB.subVectors(headHandle.target, _vA);
        if (_vB.lengthSq() > 1e-4) {
          _vB.normalize();
          if (m.neck) applyWorldSwingToBone(m.neck, _neckCurFwd, _vB, headHandle.weight * 0.38);
          m.head.getWorldQuaternion(_qWorld);
          _headCurFwd.copy(ik.headRestFwdLocal).applyQuaternion(_qWorld).normalize();
          applyWorldSwingToBone(m.head, _headCurFwd, _vB, headHandle.weight * 0.72);
        }
      } else if (lookAtEnabled) {
        const viewerPos = getViewerWorldPos();
        m.head.getWorldPosition(_vA);
        _vB.subVectors(viewerPos, _vA);
        const dist = _vB.length();
        if (dist > 0.15) {
          _vB.divideScalar(dist);
          // Clamp within comfortable neck/head limits relative to torso forward
          const fwdDot = _vB.dot(_charFwd);
          const rightDot = _vB.dot(_charRight);
          const yaw = THREE.MathUtils.clamp(Math.atan2(rightDot, Math.max(0.05, fwdDot)), -1.15, 1.15);
          const pitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(_vB.y, -0.95, 0.95)), -0.60, 0.60);

          if (fwdDot > -0.55) {
            const cosP = Math.cos(pitch);
            _vC.copy(_charFwd).multiplyScalar(Math.cos(yaw) * cosP)
              .addScaledVector(_charRight, Math.sin(yaw) * cosP)
              .addScaledVector(_up, Math.sin(pitch))
              .normalize();
            if (m.neck) applyWorldSwingToBone(m.neck, _neckCurFwd, _vC, lookAnimCap * 0.36);
            m.head.getWorldQuaternion(_qWorld);
            _headCurFwd.copy(ik.headRestFwdLocal).applyQuaternion(_qWorld).normalize();
            applyWorldSwingToBone(m.head, _headCurFwd, _vC, lookAnimCap * 0.72);
          }
        }
      }
    }

    // D) Left & Right Arm 2-Bone IK (Hands & Elbows)
    const lh = ik.handles.leftHand;
    const le = ik.handles.leftElbow;
    if (lh && (lh.weight > 0.005 || (le && le.weight > 0.005))) {
      const w = Math.min(limbAnimCap, Math.max(lh.weight, (le?.weight || 0) * 0.75));
      if (!lh.grabbed && le && le.grabbed) m.leftHand.getWorldPosition(lh.target);
      solveTwoBoneLimb(item, m.leftUpperArm, m.leftForeArm, m.leftHand, lh.target, w, le, false, true);
    }

    const rh = ik.handles.rightHand;
    const re = ik.handles.rightElbow;
    if (rh && (rh.weight > 0.005 || (re && re.weight > 0.005))) {
      const w = Math.min(limbAnimCap, Math.max(rh.weight, (re?.weight || 0) * 0.75));
      if (!rh.grabbed && re && re.grabbed) m.rightHand.getWorldPosition(rh.target);
      solveTwoBoneLimb(item, m.rightUpperArm, m.rightForeArm, m.rightHand, rh.target, w, re, false, false);
    }

    // E) Facial Lip-Sync & Blink
    applyFacialLipSync(item);

    if (shouldFlushSkin) {
      applyGPUSkinDeltas(item);
    }
  }

  // ------------------------------------------------------------------
  // 6. Physics & Relaxation Step + Handle Visuals
  // ------------------------------------------------------------------
  function stepCharacterPhysics(item, dt) {
    const ik = item.ik;
    if (!ik) return;
    const scale = Math.max(0.05, item.object.scale.x);

    ik.talkPhase += dt * (4.0 + (ik.speech?.energy || 0) * 8.0);
    ik.blinkTimer -= dt;
    if (ik.blinkTimer <= 0) ik.blinkTimer = 2.6 + Math.random() * 3.0;
    ik.blinkAmount = ik.blinkTimer < 0.14 ? Math.sin((ik.blinkTimer / 0.14) * Math.PI) : 0;

    for (const side of ['left', 'right']) {
      if (ik.handTouchTimer[side] > 0) ik.handTouchTimer[side] = Math.max(0, ik.handTouchTimer[side] - dt);
    }

    for (const [part, h] of Object.entries(ik.handles)) {
      const touched = (part === 'leftHand' && ik.handTouchTimer.left > 0) ||
        (part === 'rightHand' && ik.handTouchTimer.right > 0);
      if (h.grabbed || touched) {
        h.weight = THREE.MathUtils.lerp(h.weight, touched ? 0.75 : 1.0, 1 - Math.exp(-16 * dt));
      } else {
        h.weight = THREE.MathUtils.lerp(h.weight, 0.0, 1 - Math.exp(-5.0 * dt));
        if (h.weight < 0.003) h.weight = 0;
      }
    }

    const anyArmGrabbed = ik.handles.leftHand?.grabbed || ik.handles.rightHand?.grabbed;
    if (!anyArmGrabbed) {
      ik.torsoPullLean.lerp(_vE.set(0, 0), 1 - Math.exp(-7.5 * dt));
    }

    const hipsGrabbed = ik.handles.hips?.grabbed;
    if (!hipsGrabbed) {
      const stiffness = 36.0;
      const damping = 7.8;
      const ax = -stiffness * ik.hipDisp.x - damping * ik.hipVel.x;
      const az = -stiffness * ik.hipDisp.y - damping * ik.hipVel.y;
      ik.hipVel.x += ax * dt;
      ik.hipVel.y += az * dt;
      ik.hipDisp.x += ik.hipVel.x * dt;
      ik.hipDisp.y += ik.hipVel.y * dt;

      if (ik.hipDisp.lengthSq() < 1e-6 && ik.hipVel.lengthSq() < 1e-6) {
        ik.hipDisp.set(0, 0);
        ik.hipVel.set(0, 0);
      }
    }

    const maxSway = 0.28 * scale;
    if (ik.hipDisp.length() > maxSway) ik.hipDisp.setLength(maxSway);
  }

  function updateHandleVisuals(item) {
    const ik = item.ik;
    if (!ik) return;
    const show = ikMode && item.object.visible && item.classification === 'character';
    const m = ik.rig.map;
    const scale = Math.max(0.1, item.object.scale.x);

    const boneMap = {
      leftHand: m.leftHand,
      rightHand: m.rightHand,
      leftElbow: m.leftForeArm,
      rightElbow: m.rightForeArm,
      leftKnee: m.leftCalf,
      rightKnee: m.rightCalf,
      leftFoot: m.leftFoot,
      rightFoot: m.rightFoot,
      head: m.head,
      hips: m.hips
    };

    for (const [part, h] of Object.entries(ik.handles)) {
      const bone = boneMap[part];
      if (!show || !bone) {
        h.mesh.visible = false;
        continue;
      }
      h.mesh.visible = true;
      bone.getWorldPosition(h.mesh.position);

      const isHover = (hoveredHandle === h);
      const isGrab = h.grabbed;
      h.mesh.material.color.setHex(isGrab ? 0xf43f5e : (isHover ? 0xffffff : h.baseColor));
      h.mesh.material.opacity = isGrab || isHover ? 0.95 : 0.74;
      const visualScale = scale * (isGrab ? 1.35 : isHover ? 1.25 : 0.95);
      h.mesh.scale.setScalar(THREE.MathUtils.clamp(visualScale, 0.35, 3.5));
    }
  }

  function update(dt) {
    for (const item of getItems()) {
      if (!item.ik) continue;
      stepCharacterPhysics(item, dt);

      if (item.object.visible && !item.ik.poseAppliedThisFrame) {
        applyCharacterPose(item, true);
      }
      item.ik.poseAppliedThisFrame = false;

      updateHandleVisuals(item);
    }
  }

  // ------------------------------------------------------------------
  // 7. Character Collision Capsules & Realistic Hand Touch (for hands.js)
  // ------------------------------------------------------------------
  const _capA = new THREE.Vector3();
  const _capB = new THREE.Vector3();

  function getCharacterBodyCapsules(item) {
    const out = [];
    if (!item?.ik || !item.object.visible || item.classification !== 'character') return out;
    const m = item.ik.rig.map;
    const s = Math.max(0.1, item.object.scale.x);

    const addSeg = (part, b1, b2, r) => {
      if (!b1 || !b2) return;
      b1.getWorldPosition(_capA);
      b2.getWorldPosition(_capB);
      out.push({ item, part, a: _capA.clone(), b: _capB.clone(), r: r * s });
    };

    if (m.hips && m.chest) addSeg('torso', m.hips, m.chest, 0.14);
    if (m.head) {
      m.head.getWorldPosition(_capA);
      _capB.copy(_capA);
      _capB.y += 0.14 * s;
      out.push({ item, part: 'head', a: _capA.clone(), b: _capB.clone(), r: 0.11 * s });
    }
    addSeg('leftArm', m.leftUpperArm, m.leftForeArm, 0.058);
    addSeg('leftArm', m.leftForeArm, m.leftHand, 0.052);
    addSeg('rightArm', m.rightUpperArm, m.rightForeArm, 0.058);
    addSeg('rightArm', m.rightForeArm, m.rightHand, 0.052);
    addSeg('leftLeg', m.leftThigh, m.leftCalf, 0.075);
    addSeg('leftLeg', m.leftCalf, m.leftFoot, 0.062);
    addSeg('rightLeg', m.rightThigh, m.rightCalf, 0.075);
    addSeg('rightLeg', m.rightCalf, m.rightFoot, 0.062);

    if (out.length === 0) {
      const p = item.object.position;
      out.push({
        item, part: 'torso',
        a: new THREE.Vector3(p.x, p.y + 0.25 * s, p.z),
        b: new THREE.Vector3(p.x, p.y + 1.55 * s, p.z),
        r: 0.24 * s
      });
    }
    return out;
  }

  function collideVRHandWithCharacter(item, part, contactPt, handVel, handDelta, dt) {
    const ik = item?.ik;
    if (!ik) return;
    const scale = Math.max(0.1, item.object.scale.x);
    const speed = handVel.length();

    if (part === 'leftArm' && ik.handles.leftHand && !ik.handles.leftHand.grabbed) {
      ik.handles.leftHand.target.copy(contactPt).addScaledVector(handDelta, 1.8);
      ik.handTouchTimer.left = 0.16;
    } else if (part === 'rightArm' && ik.handles.rightHand && !ik.handles.rightHand.grabbed) {
      ik.handles.rightHand.target.copy(contactPt).addScaledVector(handDelta, 1.8);
      ik.handTouchTimer.right = 0.16;
    } else if (part === 'torso' || part === 'head') {
      const pushFactor = part === 'head' ? 0.55 : 0.95;
      const impulse = Math.min(2.8, 0.45 + speed * 0.45) * pushFactor;
      ik.hipVel.x += handVel.x * impulse * dt * 8.0;
      ik.hipVel.y += handVel.z * impulse * dt * 8.0;
      ik.hipDisp.x = THREE.MathUtils.clamp(ik.hipDisp.x + handDelta.x * 0.45 * pushFactor, -0.28 * scale, 0.28 * scale);
      ik.hipDisp.y = THREE.MathUtils.clamp(ik.hipDisp.y + handDelta.z * 0.45 * pushFactor, -0.28 * scale, 0.28 * scale);
    }
  }

  // ------------------------------------------------------------------
  // 8. VR / Desktop Grab & Push Interaction API
  // ------------------------------------------------------------------
  const _pt = new THREE.Vector3();
  const _closest = new THREE.Vector3();

  function findGrabHandle(ray, handWorldPos) {
    if (!ikMode) return null;
    let best = null;
    let bestScore = Infinity;

    for (const item of getItems()) {
      if (!item.ik || !item.object.visible || item.classification !== 'character') continue;
      const scale = Math.max(0.1, item.object.scale.x);
      const directRadius = 0.16 * Math.min(2.0, scale);
      const rayRadius = 0.15 * Math.min(2.5, scale);

      for (const h of Object.values(item.ik.handles)) {
        if (!h.mesh.visible) continue;
        h.mesh.getWorldPosition(_pt);

        if (handWorldPos) {
          const handDist = handWorldPos.distanceTo(_pt);
          if (handDist < directRadius && handDist < bestScore) {
            bestScore = handDist;
            best = { handle: h, item, dist: handDist, point: _pt.clone(), directHand: true };
          }
        }

        const distAlongRay = ray.origin.distanceTo(_pt);
        ray.closestPointToPoint(_pt, _closest);
        const rayPerpDist = _closest.distanceTo(_pt);
        if (rayPerpDist < rayRadius && distAlongRay < 12.0) {
          const score = rayPerpDist + distAlongRay * 0.02;
          if (score < bestScore) {
            bestScore = score;
            best = { handle: h, item, dist: distAlongRay, point: _pt.clone(), directHand: false };
          }
        }
      }
    }
    return best;
  }

  function beginGrab(handle, worldPoint) {
    if (!handle) return;
    handle.grabbed = true;
    handle.target.copy(worldPoint);
  }

  function moveGrab(handle, worldPoint, dt) {
    if (!handle || !handle.grabbed) return;
    handle.target.copy(worldPoint);

    const item = handle.item;
    const ik = item.ik;
    if (!ik) return;
    const m = ik.rig.map;
    const scale = Math.max(0.1, item.object.scale.x);

    if (handle.part === 'hips') {
      handle.mesh.getWorldPosition(_pt);
      const dx = worldPoint.x - _pt.x;
      const dz = worldPoint.z - _pt.z;
      const targetX = THREE.MathUtils.clamp(ik.hipDisp.x + dx * 0.55, -0.28 * scale, 0.28 * scale);
      const targetZ = THREE.MathUtils.clamp(ik.hipDisp.y + dz * 0.55, -0.28 * scale, 0.28 * scale);
      const k = 1 - Math.exp(-14 * dt);
      const prevX = ik.hipDisp.x;
      const prevZ = ik.hipDisp.y;
      ik.hipDisp.x = THREE.MathUtils.lerp(ik.hipDisp.x, targetX, k);
      ik.hipDisp.y = THREE.MathUtils.lerp(ik.hipDisp.y, targetZ, k);
      if (dt > 0.001) ik.hipVel.set((ik.hipDisp.x - prevX) / dt, (ik.hipDisp.y - prevZ) / dt);
    } else if (handle.part === 'head' && m.head) {
      m.head.getWorldPosition(_pt);
      ik.hipVel.x += (worldPoint.x - _pt.x) * 6.0 * dt;
      ik.hipVel.y += (worldPoint.z - _pt.z) * 6.0 * dt;
    } else if (handle.part === 'leftHand' || handle.part === 'rightHand') {
      const upper = handle.part === 'leftHand' ? m.leftUpperArm : m.rightUpperArm;
      const fore = handle.part === 'leftHand' ? m.leftForeArm : m.rightForeArm;
      const hand = handle.part === 'leftHand' ? m.leftHand : m.rightHand;
      if (upper && fore && hand) {
        upper.getWorldPosition(_vA);
        fore.getWorldPosition(_vB);
        hand.getWorldPosition(_vC);
        const reach = _vA.distanceTo(_vB) + _vB.distanceTo(_vC);
        const pullDist = _vA.distanceTo(worldPoint);
        if (pullDist > reach * 1.02) {
          const over = Math.min(0.45, (pullDist - reach) / Math.max(0.2, scale));
          _vD.subVectors(worldPoint, _vA).setY(0);
          if (_vD.lengthSq() > 1e-5) {
            _vD.normalize().multiplyScalar(over * 0.55);
            ik.torsoPullLean.lerp(_vE.set(_vD.x, _vD.z), 1 - Math.exp(-10 * dt));
          }
        } else {
          ik.torsoPullLean.lerp(_vE.set(0, 0), 1 - Math.exp(-8 * dt));
        }
      }
    }
  }

  function endGrab(handle) {
    if (!handle) return;
    handle.grabbed = false;
  }

  // Optional Desktop Shift+Click IK Handle interaction
  const deskRay = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let deskGrabHandle = null;
  const deskPlane = new THREE.Plane();
  const deskHit = new THREE.Vector3();

  renderer.domElement.addEventListener('pointerdown', (e) => {
    if (renderer.xr.isPresenting || !ikMode || !e.shiftKey || e.button !== 0) return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    deskRay.setFromCamera(pointer, camera);
    const hit = findGrabHandle(deskRay.ray, null);
    if (hit) {
      deskGrabHandle = hit.handle;
      const camDir = camera.getWorldDirection(_vE);
      deskPlane.setFromNormalAndCoplanarPoint(camDir.negate(), hit.point);
      beginGrab(deskGrabHandle, hit.point);
    }
  });

  window.addEventListener('pointermove', (e) => {
    if (!deskGrabHandle) return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    deskRay.setFromCamera(pointer, camera);
    if (deskRay.ray.intersectPlane(deskPlane, deskHit)) {
      moveGrab(deskGrabHandle, deskHit, 0.016);
    }
  });

  window.addEventListener('pointerup', () => {
    if (deskGrabHandle) {
      endGrab(deskGrabHandle);
      deskGrabHandle = null;
    }
  });

  return {
    attachCharacter,
    detachCharacter,
    setIKMode: (v) => {
      ikMode = !!v;
      if (!ikMode) hoveredHandle = null;
      onModeChanged?.();
    },
    isIKMode: () => ikMode,
    setLookAtEnabled: (v) => {
      lookAtEnabled = !!v;
      onModeChanged?.();
    },
    isLookAtEnabled: () => lookAtEnabled,
    setHoveredHandle: (h) => { hoveredHandle = h; },
    findGrabHandle,
    beginGrab,
    moveGrab,
    endGrab,
    getCharacterBodyCapsules,
    collideVRHandWithCharacter,
    update
  };
}