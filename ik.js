import * as THREE from 'three';

/**
 * Character IK (Arms, Elbows, Knees, Feet, Head, Hips),
 * Balance Spring Physics, Viewer Look-At, Hand-Touch Deflection & Facial Lip-Sync
 * - Supports Viggle VSPLAT (86/119/441-joint MetaHuman rigs) & GLB
 * - Animation runs FIRST so base animation stays prioritized; LookAt & IK blend cleanly on top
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
  // 1. Universal Bone / VSPLAT Joint & Skeleton Discovery
  // ------------------------------------------------------------------
  const STANDARD_JOINT_NAMES = [
    'pelvis', 'hips', 'Pelvis', 'Hips', 'mixamorigHips',
    'spine_01', 'spine_02', 'spine_03', 'spine', 'spine1', 'spine2',
    'Spine_01', 'Spine_02', 'Spine_03', 'Spine', 'Spine1', 'Spine2',
    'neck_01', 'neck', 'head', 'Neck_01', 'Neck', 'Head',
    'clavicle_l', 'upperarm_l', 'lowerarm_l', 'hand_l',
    'Clavicle_L', 'UpperArm_L', 'LowerArm_L', 'Hand_L',
    'clavicle_r', 'upperarm_r', 'lowerarm_r', 'hand_r',
    'Clavicle_R', 'UpperArm_R', 'LowerArm_R', 'Hand_R',
    'thigh_l', 'calf_l', 'foot_l', 'ball_l',
    'Thigh_L', 'Calf_L', 'Foot_L', 'Ball_L',
    'thigh_r', 'calf_r', 'foot_r', 'ball_r',
    'Thigh_R', 'Calf_R', 'Foot_R', 'Ball_R',
    'FACIAL_C_Jaw', 'FACIAL_C_LowerLipRotation', 'FACIAL_C_UpperLipRaise',
    'FACIAL_L_LipCorner', 'FACIAL_R_LipCorner'
  ];

  const BONE_NAME_HINT_RE = /(pelvis|hip|spine|chest|neck|head|clavicle|shoulder|upperarm|lowerarm|forearm|arm|hand|wrist|thigh|calf|shin|leg|knee|foot|ankle|toe|ball_[lr]|facial|jaw|lip|eyelid)/i;

  function collectAllBonesAndSkeletons(root) {
    const bones = [];
    const seenBones = new Set();
    const skeletons = new Set();
    const boneTextures = new Set();
    const skinTargets = new Set();
    const visitedObjs = new Set();

    const addNode = (b, forceName = null) => {
      if (!b || typeof b !== 'object' || seenBones.has(b)) return;
      if (b.quaternion && b.position && (b.isObject3D || b.rotation)) {
        seenBones.add(b);
        if (forceName && !b.name) b.name = forceName;
        bones.push(b);
      }
    };

    const addCollection = (col) => {
      if (!col) return;
      if (Array.isArray(col)) {
        col.forEach((b) => addNode(b));
      } else if (col instanceof Set) {
        col.forEach((b) => addNode(b));
      } else if (col instanceof Map) {
        col.forEach((b, k) => addNode(b, String(k)));
      } else if (typeof col === 'object') {
        for (const [k, b] of Object.entries(col)) addNode(b, k);
      }
    };

    const inspectContainer = (obj, depth = 0) => {
      if (!obj || typeof obj !== 'object' || visitedObjs.has(obj) || depth > 3) return;
      visitedObjs.add(obj);

      if (obj.isSkeleton || (Array.isArray(obj.bones) && typeof obj.update === 'function')) {
        skeletons.add(obj);
        if (obj.boneTexture) boneTextures.add(obj.boneTexture);
      }
      if (obj.isDataTexture || obj.isTexture) {
        boneTextures.add(obj);
        return;
      }
      if (obj.skin || obj.updateSkinning || obj.updateMatrices || obj.computeWorldMatrices || obj.applyPose || obj.updatePose || obj.syncPose) {
        skinTargets.add(obj);
      }

      addCollection(obj.bones);
      addCollection(obj._bones);
      addCollection(obj.joints);
      addCollection(obj._joints);
      addCollection(obj.jointMap);
      addCollection(obj._jointMap);
      addCollection(obj.boneMap);
      addCollection(obj._boneMap);
      addCollection(obj.nodes);

      if (obj.skeleton) inspectContainer(obj.skeleton, depth + 1);
      if (obj._skeleton) inspectContainer(obj._skeleton, depth + 1);
      if (obj.boneTexture) boneTextures.add(obj.boneTexture);

      for (const fnName of ['joint', 'getJoint', 'getBone']) {
        if (typeof obj[fnName] === 'function') {
          for (const jn of STANDARD_JOINT_NAMES) {
            try {
              const j = obj[fnName](jn);
              if (j) addNode(j, jn);
            } catch {}
          }
        }
      }

      // Inspect named sub-containers commonly used by splat/rig engines
      const subKeys = ['character', '_character', 'rig', '_rig', 'armature', '_armature', 'pose', '_pose', 'mesh', '_mesh', 'splatMesh', '_splatMesh', 'skin', '_skin', 'state', '_state'];
      for (const k of subKeys) {
        if (obj[k] && typeof obj[k] === 'object') {
          inspectContainer(obj[k], depth + 1);
        }
      }
    };

    inspectContainer(root, 0);

    root.traverse((o) => {
      if (o.skeleton) inspectContainer(o.skeleton, 1);
      if (o._skeleton) inspectContainer(o._skeleton, 1);
      if (o.material?.uniforms) {
        for (const [uName, u] of Object.entries(o.material.uniforms)) {
          if (u?.value && (u.value.isDataTexture || u.value.isTexture) && /bone|skin|pose|joint|mat/i.test(uName)) {
            boneTextures.add(u.value);
          }
        }
      }
      if (o.isBone || (o.name && BONE_NAME_HINT_RE.test(o.name) && o !== root)) {
        addNode(o);
      }
      if (o.skin || o.updateSkinning || o.updateMatrices || o.computeWorldMatrices || o.applyPose) {
        skinTargets.add(o);
      }
    });

    return {
      bones,
      skeletons: Array.from(skeletons),
      boneTextures: Array.from(boneTextures),
      skinTargets: Array.from(skinTargets)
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
    const { bones, skeletons, boneTextures, skinTargets } = collectAllBonesAndSkeletons(root);

    const map = {
      hips: findBone(bones, [/^pelvis$/i, /^hips?$/i, /pelvis/i, /hips?/i, /^root_?jnt$/i]),
      spine: findBone(bones, [/^spine_01$/i, /^spine$/i, /spine_?0?1/i, /abdomen/i]),
      chest: findBone(bones, [/^spine_03$/i, /^spine_02$/i, /spine2/i, /spine1/i, /chest/i]),
      neck: findBone(bones, [/^neck_01$/i, /^neck$/i, /neck/i]),
      head: findBone(bones, [/^head$/i, /head(?!_end|top)/i]),

      leftShoulder: findBone(bones, [/clavicle_l$/i, /leftshoulder/i, /shoulder[_.]?l/i, /clavicle[_.]?l/i]),
      leftUpperArm: findBone(bones, [/upperarm_l$/i, /leftarm$/i, /leftupperarm/i, /upper[_.]?arm[_.]?l/i, /arm[_.]?l$/i]),
      leftForeArm: findBone(bones, [/lowerarm_l$/i, /leftforearm/i, /lower[_.]?arm[_.]?l/i, /forearm[_.]?l/i]),
      leftHand: findBone(bones, [/^hand_l$/i, /lefthand$/i, /hand[_.]?l$/i, /wrist[_.]?l/i]),

      rightShoulder: findBone(bones, [/clavicle_r$/i, /rightshoulder/i, /shoulder[_.]?r/i, /clavicle[_.]?r/i]),
      rightUpperArm: findBone(bones, [/upperarm_r$/i, /rightarm$/i, /rightupperarm/i, /upper[_.]?arm[_.]?r/i, /arm[_.]?r$/i]),
      rightForeArm: findBone(bones, [/lowerarm_r$/i, /rightforearm/i, /lower[_.]?arm[_.]?r/i, /forearm[_.]?r/i]),
      rightHand: findBone(bones, [/^hand_r$/i, /righthand$/i, /hand[_.]?r$/i, /wrist[_.]?r/i]),

      leftThigh: findBone(bones, [/^thigh_l$/i, /leftupleg/i, /thigh[_.]?l/i, /upleg[_.]?l/i, /leftthigh/i]),
      leftCalf: findBone(bones, [/^calf_l$/i, /leftleg$/i, /shin[_.]?l/i, /calf[_.]?l/i, /lowerleg[_.]?l/i, /leftknee/i]),
      leftFoot: findBone(bones, [/^foot_l$/i, /leftfoot$/i, /foot[_.]?l/i, /ankle[_.]?l/i]),
      leftToe: findBone(bones, [/^ball_l$/i, /lefttoebase/i, /toe[_.]?l/i, /ball[_.]?l/i]),

      rightThigh: findBone(bones, [/^thigh_r$/i, /rightupleg/i, /thigh[_.]?r/i, /upleg[_.]?r/i, /rightthigh/i]),
      rightCalf: findBone(bones, [/^calf_r$/i, /rightleg$/i, /shin[_.]?r/i, /calf[_.]?r/i, /lowerleg[_.]?r/i, /rightknee/i]),
      rightFoot: findBone(bones, [/^foot_r$/i, /rightfoot$/i, /foot[_.]?r/i, /ankle[_.]?r/i]),
      rightToe: findBone(bones, [/^ball_r$/i, /righttoebase/i, /toe[_.]?r/i, /ball[_.]?r/i]),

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
    else if (bones.length > 0) rigSummary += ' | Head Look/Talk';
    else rigSummary = 'No skeleton joints found';

    return { bones, skeletons, boneTextures, skinTargets, map, morphMeshes, hasFaceBones, hasMorphs, hasLegs, rigSummary };
  }

  // ------------------------------------------------------------------
  // 2. Attach / Detach Character & VSPLAT Skinning Pipeline Hook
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

  function flushVSplatSkinning(item) {
    const obj = item.object;
    const ik = item.ik;
    if (!obj || !ik) return;

    for (const b of ik.rig.bones) {
      if (b.matrixAutoUpdate === false && typeof b.updateMatrix === 'function') {
        b.updateMatrix();
      }
      b.matrixWorldNeedsUpdate = true;
    }
    obj.updateMatrixWorld(true);

    for (const sk of ik.rig.skeletons) {
      try {
        sk.update();
        if (sk.boneTexture) sk.boneTexture.needsUpdate = true;
      } catch {}
    }

    for (const tex of ik.rig.boneTextures) {
      try { tex.needsUpdate = true; } catch {}
    }

    const methodNames = [
      'updateMatrices', 'computeWorldMatrices', 'updateBoneMatrices',
      'skin', 'updateSkinning', 'updateSkin', 'applyPose', 'updatePose',
      'syncPose', 'uploadBones', 'updateJoints'
    ];
    for (const target of ik.rig.skinTargets) {
      for (const fn of methodNames) {
        if (typeof target[fn] === 'function') {
          try { target[fn](); } catch {}
        }
      }
    }
  }

  const _calA = new THREE.Vector3();
  const _calB = new THREE.Vector3();
  const _calFwd = new THREE.Vector3();
  const _calRight = new THREE.Vector3();
  const _calUp = new THREE.Vector3(0, 1, 0);
  const _calQ = new THREE.Quaternion();

  function calibrateCharacterForwardAxes(item, rig) {
    item.object.updateMatrixWorld(true);
    const m = rig.map;
    let fwdWorld = new THREE.Vector3(0, 0, 1);

    // 1) Shoulder-based forward
    if (m.leftUpperArm && m.rightUpperArm) {
      m.leftUpperArm.getWorldPosition(_calA);
      m.rightUpperArm.getWorldPosition(_calB);
      _calRight.subVectors(_calA, _calB).setY(0);
      if (_calRight.lengthSq() > 1e-5) {
        _calRight.normalize();
        fwdWorld.crossVectors(_calRight, _calUp).normalize();
      }
    } else if (m.leftThigh && m.rightThigh) {
      m.leftThigh.getWorldPosition(_calA);
      m.rightThigh.getWorldPosition(_calB);
      _calRight.subVectors(_calA, _calB).setY(0);
      if (_calRight.lengthSq() > 1e-5) {
        _calRight.normalize();
        fwdWorld.crossVectors(_calRight, _calUp).normalize();
      }
    }

    // 2) Verify against toes/feet (toes ALWAYS point toward the character's true front!)
    const foot = m.leftFoot || m.rightFoot;
    const toe = m.leftToe || m.rightToe;
    if (foot && toe) {
      foot.getWorldPosition(_calA);
      toe.getWorldPosition(_calB);
      _calFwd.subVectors(_calB, _calA).setY(0);
      if (_calFwd.lengthSq() > 1e-4) {
        _calFwd.normalize();
        if (_calFwd.dot(fwdWorld) < 0) {
          fwdWorld.negate();
        }
      }
    }

    // Store character front in item.object local space (stays valid as character rotates!)
    item.object.getWorldQuaternion(_calQ);
    const charLocalFwd = fwdWorld.clone().applyQuaternion(_calQ.clone().invert()).normalize();

    // Store head's actual rest forward axis in head-bone local space so LookAt works at ANY anim pose!
    let headLocalFwd = new THREE.Vector3(0, 0, 1);
    if (m.head) {
      m.head.getWorldQuaternion(_calQ);
      headLocalFwd = fwdWorld.clone().applyQuaternion(_calQ.clone().invert()).normalize();
    }

    return { charLocalFwd, headLocalFwd };
  }

  function attachCharacter(item) {
    if (!item || item.ik) return;
    const rig = mapCharacterRig(item.object);
    const { charLocalFwd, headLocalFwd } = calibrateCharacterForwardAxes(item, rig);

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
      charLocalFwd,
      headLocalFwd,
      speech: { open: 0, wide: 0, pucker: 0, energy: 0 },
      animActive: false,

      torsoPullLean: new THREE.Vector2(0, 0),
      hipDisp: new THREE.Vector2(0, 0),
      hipVel: new THREE.Vector2(0, 0),
      headTouchTilt: new THREE.Vector2(0, 0),

      handTouchTimer: { left: 0, right: 0 },
      kneeTouchTimer: { left: 0, right: 0 },

      blinkTimer: 1.5 + Math.random() * 2.5,
      blinkAmount: 0,
      talkPhase: Math.random() * 6.28,
      renderHooks: []
    };

    item.ik = ikState;

    // Hook VSPLAT internal skinning method if exposed
    const ch = item.object.character;
    if (ch && typeof ch.skin === 'function' && !ch._ikHooked) {
      const origSkin = ch.skin.bind(ch);
      ch._ikHooked = true;
      ch.skin = (...args) => {
        if (item.ik) applyCharacterPose(item, false);
        return origSkin(...args);
      };
    }

    // Hook onBeforeRender on child meshes so even if skinning runs at draw time, bones are updated
    item.object.traverse((m) => {
      if ((m.isMesh || m.isPoints) && !m._ikBeforeRenderHooked) {
        const origOnBeforeRender = m.onBeforeRender;
        m._ikBeforeRenderHooked = true;
        m.onBeforeRender = function (...args) {
          if (item.ik) flushVSplatSkinning(item);
          if (typeof origOnBeforeRender === 'function') {
            return origOnBeforeRender.apply(this, args);
          }
        };
        ikState.renderHooks.push({ mesh: m, orig: origOnBeforeRender });
      }
    });

    console.log(`[IK Rig] ${item.name}:`, rig.rigSummary, 'Handles:', Object.keys(handles), 'Skeletons:', rig.skeletons.length);
  }

  function detachCharacter(item) {
    if (!item?.ik) return;
    if (item.ik.renderHooks) {
      for (const h of item.ik.renderHooks) {
        h.mesh.onBeforeRender = h.orig;
        delete h.mesh._ikBeforeRenderHooked;
      }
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
  const _curHeadFwd = new THREE.Vector3();
  const _up = new THREE.Vector3(0, 1, 0);
  const _footLPos = new THREE.Vector3();
  const _footRPos = new THREE.Vector3();

  function getCharacterAxes(item) {
    const ik = item.ik;
    item.object.getWorldQuaternion(_qWorld);
    _charFwd.copy(ik.charLocalFwd).applyQuaternion(_qWorld).setY(0);
    if (_charFwd.lengthSq() < 1e-5) _charFwd.set(0, 0, 1);
    else _charFwd.normalize();
    _charRight.crossVectors(_up, _charFwd).normalize();
  }

  function commitBoneTransform(bone) {
    if (bone.matrixAutoUpdate === false && typeof bone.updateMatrix === 'function') {
      bone.updateMatrix();
    }
    bone.matrixWorldNeedsUpdate = true;
    bone.updateMatrixWorld(true);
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
    commitBoneTransform(bone);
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
      commitBoneTransform(m.jaw);
    }
    if (m.lowerLip) {
      _euler.set(sp.open * 0.24 + sp.pucker * 0.10, 0, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.lowerLip.quaternion.multiply(_qEuler);
      commitBoneTransform(m.lowerLip);
    }
    if (m.upperLip) {
      _euler.set(-sp.open * 0.08 - sp.wide * 0.08, 0, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.upperLip.quaternion.multiply(_qEuler);
      commitBoneTransform(m.upperLip);
    }
    if (m.leftLipCorner && m.rightLipCorner) {
      const spread = (sp.wide - sp.pucker) * 0.18;
      _euler.set(0, spread, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.leftLipCorner.quaternion.multiply(_qEuler);
      commitBoneTransform(m.leftLipCorner);
      _euler.set(0, -spread, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.rightLipCorner.quaternion.multiply(_qEuler);
      commitBoneTransform(m.rightLipCorner);
    }

    if (m.eyelids.length > 0 && ik.blinkAmount > 0.01) {
      _euler.set(ik.blinkAmount * 0.42, 0, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      for (const lid of m.eyelids) {
        lid.quaternion.multiply(_qEuler);
        commitBoneTransform(lid);
      }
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
      commitBoneTransform(m.head);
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

    const limbAnimCap = ik.animActive ? 0.80 : 0.95;
    const lookAnimCap = ik.animActive ? 0.78 : 0.90;

    item.object.updateMatrixWorld(true);
    getCharacterAxes(item);

    // Snapshot animated foot world positions BEFORE hip sway so shoes stay glued to the floor!
    const hasLegL = !!(m.leftThigh && m.leftCalf && m.leftFoot);
    const hasLegR = !!(m.rightThigh && m.rightCalf && m.rightFoot);
    if (hasLegL) {
      m.leftFoot.getWorldPosition(_footLPos);
      const fy = getFloorYAt ? getFloorYAt(_footLPos.x, _footLPos.z) : item.object.position.y;
      _footLPos.y = Math.max(fy + 0.04 * scale, _footLPos.y);
    }
    if (hasLegR) {
      m.rightFoot.getWorldPosition(_footRPos);
      const fy = getFloorYAt ? getFloorYAt(_footRPos.x, _footRPos.z) : item.object.position.y;
      _footRPos.y = Math.max(fy + 0.04 * scale, _footRPos.y);
    }

    // A) Push & Balance Sway on Hips + Spine Lean (root NEVER slides on floor!)
    const dispMag = ik.hipDisp.length();
    const leanMag = ik.torsoPullLean.length();

    if (m.hips && dispMag > 0.001) {
      const dipY = -Math.min(0.11 * scale, dispMag * 0.30);
      _vA.set(ik.hipDisp.x, dipY, ik.hipDisp.y);
      if (m.hips.parent) {
        m.hips.parent.getWorldQuaternion(_qParent);
        const parentScale = m.hips.parent.getWorldScale(_vB);
        _vA.applyQuaternion(_qParent.invert());
        _vA.divide(parentScale);
      }
      m.hips.position.add(_vA);
      commitBoneTransform(m.hips);

      // Counter-balance lean on spine/chest
      const leanStrength = THREE.MathUtils.clamp(dispMag / (0.18 * scale), 0, 1) * 0.28;
      if (leanStrength > 0.002) {
        _vC.set(-ik.hipDisp.x, 0, -ik.hipDisp.y).normalize();
        _vD.copy(_up).addScaledVector(_vC, leanStrength).normalize();
        if (m.spine) applyWorldSwingToBone(m.spine, _up, _vD, ik.animActive ? 0.45 : 0.65);
        if (m.chest) applyWorldSwingToBone(m.chest, _up, _vD, ik.animActive ? 0.38 : 0.55);
      }
    }

    // Upper-body lean toward over-pulled arm (without sliding root/feet on floor!)
    if (leanMag > 0.002) {
      _vC.set(ik.torsoPullLean.x, 0, ik.torsoPullLean.y);
      _vD.copy(_up).add(_vC).normalize();
      if (m.spine) applyWorldSwingToBone(m.spine, _up, _vD, 0.54);
      if (m.chest) applyWorldSwingToBone(m.chest, _up, _vD, 0.46);
    }

    // B) Planted-Foot / Knee & Foot IK (strong pinning prevents any foot sliding!)
    const lf = ik.handles.leftFoot;
    const lk = ik.handles.leftKnee;
    if (hasLegL) {
      if (lf && (lf.weight > 0.005 || (lk && lk.weight > 0.005))) {
        const w = Math.min(limbAnimCap, Math.max(lf.weight, (lk?.weight || 0) * 0.78));
        const tgt = lf.weight > 0.005 ? lf.target : _footLPos;
        solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, tgt, w, lk, true, true);
      } else if (dispMag > 0.002) {
        const plantW = THREE.MathUtils.clamp(dispMag / (0.045 * scale), 0.35, 0.98);
        solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, _footLPos, plantW, null, true, true);
      }
    }

    const rf = ik.handles.rightFoot;
    const rk = ik.handles.rightKnee;
    if (hasLegR) {
      if (rf && (rf.weight > 0.005 || (rk && rk.weight > 0.005))) {
        const w = Math.min(limbAnimCap, Math.max(rf.weight, (rk?.weight || 0) * 0.78));
        const tgt = rf.weight > 0.005 ? rf.target : _footRPos;
        solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, tgt, w, rk, true, false);
      } else if (dispMag > 0.002) {
        const plantW = THREE.MathUtils.clamp(dispMag / (0.045 * scale), 0.35, 0.98);
        solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, _footRPos, plantW, null, true, false);
      }
    }

    // C) Viewer Look-At (blends from ACTUAL animated head forward -> viewer!) OR Grabbed Head
    const headHandle = ik.handles.head;
    if (m.head) {
      m.head.getWorldQuaternion(_qWorld);
      _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();

      if (headHandle && headHandle.weight > 0.01) {
        m.head.getWorldPosition(_vA);
        _vB.subVectors(headHandle.target, _vA);
        if (_vB.lengthSq() > 1e-4) {
          _vB.normalize();
          if (m.neck) applyWorldSwingToBone(m.neck, _curHeadFwd, _vB, headHandle.weight * 0.40);
          m.head.getWorldQuaternion(_qWorld);
          _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();
          applyWorldSwingToBone(m.head, _curHeadFwd, _vB, headHandle.weight * 0.78);
        }
      } else if (lookAtEnabled) {
        const viewerPos = getViewerWorldPos();
        m.head.getWorldPosition(_vA);
        _vB.subVectors(viewerPos, _vA);
        const dist = _vB.length();
        if (dist > 0.15) {
          _vB.divideScalar(dist);
          const fwdDot = _vB.dot(_charFwd);
          const rightDot = _vB.dot(_charRight);
          // Clamp neck+head yaw/pitch relative to body front so neck never twists 180° backwards
          const yaw = THREE.MathUtils.clamp(Math.atan2(rightDot, Math.max(0.05, fwdDot)), -1.18, 1.18);
          const pitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(_vB.y, -0.95, 0.95)), -0.62, 0.62);

          if (fwdDot > -0.78) {
            const cosP = Math.cos(pitch);
            _vC.copy(_charFwd).multiplyScalar(Math.cos(yaw) * cosP)
              .addScaledVector(_charRight, Math.sin(yaw) * cosP)
              .addScaledVector(_up, Math.sin(pitch))
              .add(new THREE.Vector3(ik.headTouchTilt.x, 0, ik.headTouchTilt.y))
              .normalize();

            if (m.neck) applyWorldSwingToBone(m.neck, _curHeadFwd, _vC, lookAnimCap * 0.36);
            m.head.getWorldQuaternion(_qWorld);
            _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();
            applyWorldSwingToBone(m.head, _curHeadFwd, _vC, lookAnimCap * 0.72);
          }
        }
      }
    }

    // D) Left & Right Arm 2-Bone IK (Hands & Elbows)
    const lh = ik.handles.leftHand;
    const le = ik.handles.leftElbow;
    if (lh && (lh.weight > 0.005 || (le && le.weight > 0.005))) {
      const w = Math.min(limbAnimCap, Math.max(lh.weight, (le?.weight || 0) * 0.78));
      if (!lh.grabbed && le && le.grabbed) m.leftHand.getWorldPosition(lh.target);
      solveTwoBoneLimb(item, m.leftUpperArm, m.leftForeArm, m.leftHand, lh.target, w, le, false, true);
    }

    const rh = ik.handles.rightHand;
    const re = ik.handles.rightElbow;
    if (rh && (rh.weight > 0.005 || (re && re.weight > 0.005))) {
      const w = Math.min(limbAnimCap, Math.max(rh.weight, (re?.weight || 0) * 0.78));
      if (!rh.grabbed && re && re.grabbed) m.rightHand.getWorldPosition(rh.target);
      solveTwoBoneLimb(item, m.rightUpperArm, m.rightForeArm, m.rightHand, rh.target, w, re, false, false);
    }

    // E) Facial Lip-Sync & Blink
    applyFacialLipSync(item);

    if (shouldFlushSkin) {
      flushVSplatSkinning(item);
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
      if (ik.kneeTouchTimer[side] > 0) ik.kneeTouchTimer[side] = Math.max(0, ik.kneeTouchTimer[side] - dt);
    }

    ik.headTouchTilt.lerp(_vE.set(0, 0), 1 - Math.exp(-8.0 * dt));

    for (const [part, h] of Object.entries(ik.handles)) {
      const touched =
        (part === 'leftHand' && ik.handTouchTimer.left > 0) ||
        (part === 'rightHand' && ik.handTouchTimer.right > 0) ||
        (part === 'leftKnee' && ik.kneeTouchTimer.left > 0) ||
        (part === 'rightKnee' && ik.kneeTouchTimer.right > 0);

      if (h.grabbed || touched) {
        h.weight = THREE.MathUtils.lerp(h.weight, touched ? 0.85 : 1.0, 1 - Math.exp(-18 * dt));
      } else {
        h.weight = THREE.MathUtils.lerp(h.weight, 0.0, 1 - Math.exp(-5.5 * dt));
        if (h.weight < 0.003) h.weight = 0;
      }
    }

    const anyArmGrabbed = ik.handles.leftHand?.grabbed || ik.handles.rightHand?.grabbed;
    if (!anyArmGrabbed) {
      ik.torsoPullLean.lerp(_vE.set(0, 0), 1 - Math.exp(-7.5 * dt));
    }

    // Hip Balance Spring-Damper Recovery (tight sway keeps shoes glued to floor!)
    const hipsGrabbed = ik.handles.hips?.grabbed;
    if (!hipsGrabbed) {
      const stiffness = 38.0;
      const damping = 8.2;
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

    const maxSway = 0.18 * scale;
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

      if (item.object.visible) {
        applyCharacterPose(item, true);
      }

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
    else if (m.hips && m.spine) addSeg('torso', m.hips, m.spine, 0.14);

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

  const _pushVec = new THREE.Vector3();

  function collideVRHandWithCharacter(item, part, contactPt, handVel, handDelta, dt, contactNormal = null, pen = 0.015) {
    const ik = item?.ik;
    if (!ik) return;
    const scale = Math.max(0.1, item.object.scale.x);
    const speed = handVel.length();

    // Direction pushing INTO the character (negative of outward capsule normal)
    if (contactNormal) {
      _pushVec.copy(contactNormal).negate().multiplyScalar(Math.max(0.012, pen * 1.45)).addScaledVector(handDelta, 1.4);
    } else {
      _pushVec.copy(handDelta).multiplyScalar(1.6);
    }

    if (part === 'leftArm' && ik.handles.leftHand && !ik.handles.leftHand.grabbed) {
      ik.rig.map.leftHand?.getWorldPosition(_pt);
      if (ik.handTouchTimer.left <= 0) ik.handles.leftHand.target.copy(_pt);
      ik.handles.leftHand.target.lerp(_pt.add(_pushVec), 0.55);
      ik.handTouchTimer.left = 0.22;
    } else if (part === 'rightArm' && ik.handles.rightHand && !ik.handles.rightHand.grabbed) {
      ik.rig.map.rightHand?.getWorldPosition(_pt);
      if (ik.handTouchTimer.right <= 0) ik.handles.rightHand.target.copy(_pt);
      ik.handles.rightHand.target.lerp(_pt.add(_pushVec), 0.55);
      ik.handTouchTimer.right = 0.22;
    } else if (part === 'leftLeg' && ik.handles.leftKnee && !ik.handles.leftKnee.grabbed) {
      ik.rig.map.leftCalf?.getWorldPosition(_pt);
      if (ik.kneeTouchTimer.left <= 0) ik.handles.leftKnee.target.copy(_pt);
      ik.handles.leftKnee.target.lerp(_pt.add(_pushVec), 0.45);
      ik.kneeTouchTimer.left = 0.20;
    } else if (part === 'rightLeg' && ik.handles.rightKnee && !ik.handles.rightKnee.grabbed) {
      ik.rig.map.rightCalf?.getWorldPosition(_pt);
      if (ik.kneeTouchTimer.right <= 0) ik.handles.rightKnee.target.copy(_pt);
      ik.handles.rightKnee.target.lerp(_pt.add(_pushVec), 0.45);
      ik.kneeTouchTimer.right = 0.20;
    } else if (part === 'head') {
      ik.headTouchTilt.x = THREE.MathUtils.clamp(ik.headTouchTilt.x + _pushVec.x * 8.0, -0.45, 0.45);
      ik.headTouchTilt.y = THREE.MathUtils.clamp(ik.headTouchTilt.y + _pushVec.z * 8.0, -0.45, 0.45);
      const impulse = Math.min(2.2, 0.45 + speed * 0.35);
      ik.hipVel.x += handVel.x * impulse * dt * 5.0;
      ik.hipVel.y += handVel.z * impulse * dt * 5.0;
      ik.hipDisp.x = THREE.MathUtils.clamp(ik.hipDisp.x + _pushVec.x * 0.30, -0.18 * scale, 0.18 * scale);
      ik.hipDisp.y = THREE.MathUtils.clamp(ik.hipDisp.y + _pushVec.z * 0.30, -0.18 * scale, 0.18 * scale);
    } else if (part === 'torso') {
      const impulse = Math.min(2.8, 0.55 + speed * 0.45);
      ik.hipVel.x += handVel.x * impulse * dt * 7.5;
      ik.hipVel.y += handVel.z * impulse * dt * 7.5;
      ik.hipDisp.x = THREE.MathUtils.clamp(ik.hipDisp.x + _pushVec.x * 0.55, -0.18 * scale, 0.18 * scale);
      ik.hipDisp.y = THREE.MathUtils.clamp(ik.hipDisp.y + _pushVec.z * 0.55, -0.18 * scale, 0.18 * scale);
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
      const targetX = THREE.MathUtils.clamp(ik.hipDisp.x + dx * 0.50, -0.18 * scale, 0.18 * scale);
      const targetZ = THREE.MathUtils.clamp(ik.hipDisp.y + dz * 0.50, -0.18 * scale, 0.18 * scale);
      const k = 1 - Math.exp(-14 * dt);
      const prevX = ik.hipDisp.x;
      const prevZ = ik.hipDisp.y;
      ik.hipDisp.x = THREE.MathUtils.lerp(ik.hipDisp.x, targetX, k);
      ik.hipDisp.y = THREE.MathUtils.lerp(ik.hipDisp.y, targetZ, k);
      if (dt > 0.001) ik.hipVel.set((ik.hipDisp.x - prevX) / dt, (ik.hipDisp.y - prevZ) / dt);
    } else if (handle.part === 'head' && m.head) {
      m.head.getWorldPosition(_pt);
      ik.hipVel.x += (worldPoint.x - _pt.x) * 4.0 * dt;
      ik.hipVel.y += (worldPoint.z - _pt.z) * 4.0 * dt;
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