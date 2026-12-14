import * as THREE from 'three';

/**
 * Character IK (Arms, Elbows, Knees, Feet, Head, Hips),
 * Singularity-Free Non-Twisting Limb Solver, Separate Part Springs,
 * Balance Recovery Stepping, Direct Hand Pull/Lift & Relax,
 * Viewer Look-At, & Facial Lip-Sync
 * - Supports Viggle VSPLAT (SplatCharacter + character.armature) & GLB
 * - Animation runs FIRST so base animation stays prioritized
 */
export function createIKManager(ctx) {
  const {
    scene,
    renderer,
    camera,
    getItems,
    getFloorYAt,
    clampAndMoveItem,
    getViewerWorldPos,
    onModeChanged,
    onDesktopGrab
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
  // 1. Universal Bone / VSPLAT Joint & Engine Armature Discovery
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
    const engineBoneLinks = new Map(); // Object3D bone -> array of internal engine bone/joint records
    const visitedObjs = new Set();

    const addNode = (b, forceName = null) => {
      if (!b || typeof b !== 'object' || seenBones.has(b)) return null;
      if (b.quaternion && b.position && (b.isObject3D || b.rotation)) {
        seenBones.add(b);
        if (forceName && !b.name) b.name = forceName;
        bones.push(b);
        return b;
      }
      return null;
    };

    const linkEngineBone = (name, rec) => {
      if (!name || !rec || typeof rec !== 'object') return;
      const key = String(name).toLowerCase();
      if (!engineBoneLinks.has(key)) engineBoneLinks.set(key, []);
      const arr = engineBoneLinks.get(key);
      if (!arr.includes(rec)) arr.push(rec);
    };

    const addCollection = (col) => {
      if (!col) return;
      if (Array.isArray(col)) {
        col.forEach((b, idx) => {
          const added = addNode(b);
          if (!added && b && typeof b === 'object' && (b.name || b.id)) {
            linkEngineBone(b.name || b.id, b);
          } else if (added && added.name) {
            linkEngineBone(added.name, added);
          }
        });
      } else if (col instanceof Set) {
        col.forEach((b) => addNode(b));
      } else if (col instanceof Map) {
        col.forEach((b, k) => {
          const added = addNode(b, String(k));
          if (b && typeof b === 'object') linkEngineBone(String(k), b);
        });
      } else if (typeof col === 'object') {
        for (const [k, b] of Object.entries(col)) {
          addNode(b, k);
          if (b && typeof b === 'object') linkEngineBone(k, b);
        }
      }
    };

    const inspectContainer = (obj, depth = 0) => {
      if (!obj || typeof obj !== 'object' || visitedObjs.has(obj) || depth > 4) return;
      visitedObjs.add(obj);

      if (obj.isSkeleton || (Array.isArray(obj.bones) && typeof obj.update === 'function')) {
        skeletons.add(obj);
        if (obj.boneTexture) boneTextures.add(obj.boneTexture);
      }
      if (obj.isDataTexture || obj.isTexture) {
        boneTextures.add(obj);
        return;
      }

      if (
        obj.skin || obj.updateSkinning || obj.updateMatrices || obj.computeWorldMatrices ||
        obj.updateWorldMatrices || obj.applyPose || obj.updatePose || obj.syncPose ||
        obj.updateJoints || obj.upload || obj.computeSkinning
      ) {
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
      addCollection(obj.byName);
      addCollection(obj.nodes);
      addCollection(obj._nodes);

      if (obj.skeleton) inspectContainer(obj.skeleton, depth + 1);
      if (obj._skeleton) inspectContainer(obj._skeleton, depth + 1);
      if (obj.armature) inspectContainer(obj.armature, depth + 1);
      if (obj._armature) inspectContainer(obj._armature, depth + 1);
      if (obj.boneTexture) boneTextures.add(obj.boneTexture);

      for (const fnName of ['joint', 'getJoint', 'getBone', 'bone']) {
        if (typeof obj[fnName] === 'function') {
          for (const jn of STANDARD_JOINT_NAMES) {
            try {
              const j = obj[fnName](jn);
              if (j) {
                addNode(j, jn);
                linkEngineBone(jn, j);
              }
            } catch {}
          }
        }
      }

      const subKeys = [
        'character', '_character', 'rig', '_rig', 'armature', '_armature',
        'pose', '_pose', 'mesh', '_mesh', 'splat', '_splat', 'splatMesh',
        '_splatMesh', 'skin', '_skin', 'state', '_state', 'renderer', '_renderer'
      ];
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
      skinTargets: Array.from(skinTargets),
      engineBoneLinks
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
    const { bones, skeletons, boneTextures, skinTargets, engineBoneLinks } = collectAllBonesAndSkeletons(root);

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

    return { bones, skeletons, boneTextures, skinTargets, engineBoneLinks, map, morphMeshes, hasFaceBones, hasMorphs, hasLegs, rigSummary };
  }

  // ------------------------------------------------------------------
  // 2. Attach / Detach Character & VSPLAT Engine-Armature Sync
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
      gripOffset: new THREE.Vector3(),
      weight: 0
    };
  }

  function syncBoneToEngineRecords(item, bone) {
    if (!bone || !bone.name) return;
    const links = item.ik?.rig?.engineBoneLinks?.get(String(bone.name).toLowerCase());
    if (!links) return;
    for (const rec of links) {
      if (!rec || rec === bone) continue;
      try {
        if (rec.quaternion && typeof rec.quaternion.copy === 'function') {
          rec.quaternion.copy(bone.quaternion);
        } else if (Array.isArray(rec.quaternion) || ArrayBuffer.isView(rec.quaternion)) {
          rec.quaternion[0] = bone.quaternion.x;
          rec.quaternion[1] = bone.quaternion.y;
          rec.quaternion[2] = bone.quaternion.z;
          rec.quaternion[3] = bone.quaternion.w;
        } else if (rec.rotation && typeof rec.rotation.set === 'function') {
          rec.rotation.set(bone.rotation.x, bone.rotation.y, bone.rotation.z);
        }
        if (rec.localRotation && typeof rec.localRotation.set === 'function') {
          rec.localRotation.set(bone.quaternion.x, bone.quaternion.y, bone.quaternion.z, bone.quaternion.w);
        }
        if (rec.position && typeof rec.position.copy === 'function') {
          rec.position.copy(bone.position);
        }
        if (rec.matrix && typeof rec.matrix.copy === 'function') {
          rec.matrix.copy(bone.matrix);
        }
        if (rec.matrixWorld && typeof rec.matrixWorld.copy === 'function') {
          rec.matrixWorld.copy(bone.matrixWorld);
        }
        if (typeof rec.updateMatrix === 'function') rec.updateMatrix();
      } catch {}
    }
  }

  function flushVSplatSkinning(item) {
    const obj = item.object;
    const ik = item.ik;
    if (!obj || !ik) return;

    // Splat characters: only push bones IK changed; if none changed, leave the engine alone
    const isSplat = item.type === 'VSPLAT';
    if (!isSplat || ik.rig.isProxy) return; // GLB uses native skinning; proxy rigs only move the root
    let bonesToPush = ik.rig.bones;
    if (isSplat) {
      bonesToPush = ik.rig.bones.filter((b) => dirtyBones.has(b));
      if (!bonesToPush.length) return;
    }

    for (const b of bonesToPush) {
      if (b.matrixAutoUpdate === false && typeof b.updateMatrix === 'function') {
        b.updateMatrix();
      }
      b.matrixWorldNeedsUpdate = true;
    }
    obj.updateMatrixWorld(true);

    for (const b of bonesToPush) {
      syncBoneToEngineRecords(item, b);
    }

    // If SplatCharacter has character.armature, sync pose & trigger skinning
    const ch = obj.character;
    if (ch) {
      const arm = ch.armature || obj.armature;
      if (arm) {
        if (typeof arm.setJointRotation === 'function' || typeof arm.setLocalRotation === 'function') {
          for (const b of bonesToPush) {
            try { arm.setJointRotation?.(b.name, b.quaternion); } catch {}
            try { arm.setLocalRotation?.(b.name, b.quaternion); } catch {}
          }
        }
        if (typeof arm.update === 'function') try { arm.update(); } catch {}
        if (typeof arm.updateMatrices === 'function') try { arm.updateMatrices(); } catch {}
        if (typeof arm.computeWorldMatrices === 'function') try { arm.computeWorldMatrices(); } catch {}
        if (typeof arm.updateWorldMatrices === 'function') try { arm.updateWorldMatrices(); } catch {}
      }
    }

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
      'updateMatrices', 'computeWorldMatrices', 'updateWorldMatrices', 'updateBoneMatrices',
      'skin', 'computeSkinning', 'updateSkinning', 'updateSkin', 'applyPose', 'updatePose',
      'syncPose', 'uploadBones', 'upload', 'updateJoints'
    ];
    for (const target of ik.rig.skinTargets) {
      for (const fn of methodNames) {
        if (typeof target[fn] === 'function') {
          try { target[fn](); } catch {}
        }
      }
    }

    if (isSplat) {
      for (const b of bonesToPush) dirtyBones.delete(b);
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

    const foot = m.leftFoot || m.rightFoot;
    const toe = m.leftToe || m.rightToe;
    if (foot && toe) {
      foot.getWorldPosition(_calA);
      toe.getWorldPosition(_calB);
      _calFwd.subVectors(_calB, _calA).setY(0);
      if (_calFwd.lengthSq() > 1e-4) {
        _calFwd.normalize();
        if (_calFwd.dot(fwdWorld) < 0) fwdWorld.negate();
      }
    }

    item.object.getWorldQuaternion(_calQ);
    const charLocalFwd = fwdWorld.clone().applyQuaternion(_calQ.clone().invert()).normalize();

    let headLocalFwd = new THREE.Vector3(0, 0, 1);
    if (m.head) {
      m.head.getWorldQuaternion(_calQ);
      headLocalFwd = fwdWorld.clone().applyQuaternion(_calQ.clone().invert()).normalize();
    }

    return { charLocalFwd, headLocalFwd };
  }


  // No fake joints. A proxy skeleton never drives the splat, so its handles floated in the
  // wrong place and grabbing them moved the whole character (the "sliding"). Instead, report
  // what the engine actually exposes so the real joint hookup can be wired next.
  function reportVSplatJoints(item, rig) {
    const ch = item.object.character || null;
    const arm = ch?.armature || item.object.armature || null;
    const names = new Set();
    const seen = new Set();
    const scan = (node, depth) => {
      if (!node || typeof node !== 'object' || seen.has(node) || depth > 4) return;
      if (ArrayBuffer.isView(node)) return; // skip raw splat buffers
      seen.add(node);
      if (typeof node.name === 'string' && node.name && node.quaternion) names.add(node.name);
      for (const key of Object.keys(node)) {
        const v = node[key];
        if (Array.isArray(v)) v.slice(0, 200).forEach((e) => scan(e, depth + 1));
        else if (v && typeof v === 'object') scan(v, depth + 1);
      }
    };
    scan(ch, 0);
    scan(arm, 0);
    const methods = arm
      ? Object.getOwnPropertyNames(Object.getPrototypeOf(arm)).filter((k) => /joint|bone|rot|skin|pose/i.test(k))
      : [];
    const list = [...names];
    rig.rigSummary = 'No exposed joints: IK unavailable for this character';
    console.info('[VSPLAT JOINTS]', item.name, { jointLikeNodes: list.slice(0, 40), armatureMethods: methods, hasArmature: !!arm });
    ctx.onStatus?.(`${item.name}: ${list.length} joints exposed${list.length ? '' : ', IK off for this character'}`);
  }

  // Measure the splat's real footprint once, so the fallback collision follows the actual shape.
  // Stored relative to the object origin, divided by its scale, so it survives moves and resizes.
  function measureSplatBox(item) {
    const obj = item.object;
    const box = new THREE.Box3().setFromObject(obj);
    if (box.isEmpty()) return null;
    const s = Math.max(0.1, obj.scale.x);
    const wp = obj.getWorldPosition(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3()).sub(wp).divideScalar(s);
    const size = box.getSize(new THREE.Vector3()).divideScalar(s);
    return {
      center,
      size,
      bottomY: (box.min.y - wp.y) / s,
      topY: (box.max.y - wp.y) / s
    };
  }

  function attachCharacter(item) {
    if (!item || item.ik) return;
    const rig = mapCharacterRig(item.object);
    const noJoints = item.type === 'VSPLAT' && rig.bones.length === 0;
    if (noJoints) reportVSplatJoints(item, rig);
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

      // Separate per-body-part springs (so head, torso, arms, legs react independently!)
      headSpring: { disp: new THREE.Vector3(), vel: new THREE.Vector3() }, // x=yawOffset, y=pitchOffset, z=rollOffset
      torsoSpring: { disp: new THREE.Vector3(), vel: new THREE.Vector3() }, // x=leanFwd, y=twistYaw, z=leanSide
      torsoPullLean: new THREE.Vector2(0, 0),
      hipDisp: new THREE.Vector2(0, 0),
      hipVel: new THREE.Vector2(0, 0),
      liftOffsetY: 0,
      liftVelY: 0,

      // Smoothed arm elbow poles (eliminates sudden pole snapping!)
      smoothedPoleL: new THREE.Vector3(),
      smoothedPoleR: new THREE.Vector3(),
      hasPoleL: false,
      hasPoleR: false,

      // Clamped forearm twist state (never candy-wrapper twists!)
      prevForeRoll: { left: 0, right: 0 },
      hasForeRoll: { left: false, right: false },

      // Natural balance recovery step state (step back when shoved or over-pulled!)
      pushAccum: new THREE.Vector2(0, 0),
      lastStepMs: 0,
      lastStepSide: 'right',
      balanceStep: {
        active: false,
        t: 0,
        dur: 0.28,
        side: 'left',
        startRoot: new THREE.Vector3(),
        targetRoot: new THREE.Vector3(),
        startFoot: new THREE.Vector3(),
        targetFoot: new THREE.Vector3(),
        plantedFoot: new THREE.Vector3()
      },

      handTouchTimer: { left: 0, right: 0 },
      kneeTouchTimer: { left: 0, right: 0 },
      // Anchored touch targets: where a limb first made contact + clamped drift
      touchAnchor: {
        leftArm: { anchor: new THREE.Vector3(), offset: new THREE.Vector3(), live: false },
        rightArm: { anchor: new THREE.Vector3(), offset: new THREE.Vector3(), live: false },
        leftLeg: { anchor: new THREE.Vector3(), offset: new THREE.Vector3(), live: false },
        rightLeg: { anchor: new THREE.Vector3(), offset: new THREE.Vector3(), live: false }
      },

      blinkTimer: 1.5 + Math.random() * 2.5,
      blinkAmount: 0,
      talkPhase: Math.random() * 6.28,
      renderHooks: [],
      bodyHandles: new Map(),
      bodySet: null,
      restQ: new Map(rig.bones.map((b) => [b, b.quaternion.clone()])),
      hipApplied: new THREE.Vector3(),
      hipAfterIK: new THREE.Vector3(),
      hipWriteSet: false,
      boneBase: new Map(),
      plant: { L: null, R: null, calmT: 0 },
      grabCands: null
    };

    item.ik = ikState;
    if (noJoints) ikState.bodyBox = measureSplatBox(item);

    // Diagnostic & skinning hook for VSPLAT
    if (item.type === 'VSPLAT') {
      const obj = item.object;
      const ch = obj.character;
      const arm = ch?.armature || obj.armature;
      const protoMethods = (o) => o ? Object.getOwnPropertyNames(Object.getPrototypeOf(o)).filter((k) => typeof o[k] === 'function' && k !== 'constructor') : [];
      console.log('[VSPLAT Bridge]', item.name, {
        objKeys: Object.keys(obj),
        objMethods: protoMethods(obj),
        charKeys: ch ? Object.keys(ch) : null,
        charMethods: protoMethods(ch),
        armKeys: arm ? Object.keys(arm) : null,
        armMethods: protoMethods(arm),
        bonesFound: rig.bones.length,
        skeletons: rig.skeletons.length,
        boneTextures: rig.boneTextures.length
      });

      if (ch && typeof ch.skin === 'function' && !ch._ikHooked) {
        const origSkin = ch.skin.bind(ch);
        ch._ikHooked = true;
        ch.skin = (...args) => {
          if (item.ik) applyCharacterPose(item, false);
          return origSkin(...args);
        };
      }
    }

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

    console.log(`[IK Rig] ${item.name}:`, rig.rigSummary, 'Handles:', Object.keys(handles));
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
  // 3. Singularity-Free 2-Bone Limb Solver + Forearm Roll Clamp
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
  const _fbPole = new THREE.Vector3();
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
  const _foreLat = new THREE.Vector3();
  const _foreRefUp = new THREE.Vector3();
  const _foreActualUp = new THREE.Vector3();

  function getCharacterAxes(item) {
    const ik = item.ik;
    item.object.getWorldQuaternion(_qWorld);
    _charFwd.copy(ik.charLocalFwd).applyQuaternion(_qWorld).setY(0);
    if (_charFwd.lengthSq() < 1e-5) _charFwd.set(0, 0, 1);
    else _charFwd.normalize();
    _charRight.crossVectors(_up, _charFwd).normalize();
  }

  // Bones IK actually modified since the last engine push. For splat characters the
  // engine owns the animation, so only these may be written back; pushing every bone
  // every frame overwrote the playing clip with stale rest-pose values (static pose).
  const dirtyBones = new Set();

  function commitBoneTransform(bone) {
    dirtyBones.add(bone);
    if (bone.matrixAutoUpdate === false && typeof bone.updateMatrix === 'function') {
      bone.updateMatrix();
    }
    bone.matrixWorldNeedsUpdate = true;
    // World matrices are resolved lazily (getWorldPosition walks the ancestors) and once per frame
    // by the object's own updateMatrixWorld, so no per-bone subtree update here.
  }

  function signedAngleAround(vFrom, vTo, axis) {
    _vD.copy(vFrom).addScaledVector(axis, -vFrom.dot(axis));
    _vE.copy(vTo).addScaledVector(axis, -vTo.dot(axis));
    if (_vD.lengthSq() < 1e-8 || _vE.lengthSq() < 1e-8) return 0;
    _vD.normalize();
    _vE.normalize();
    return Math.atan2(_calA.crossVectors(_vD, _vE).dot(axis), THREE.MathUtils.clamp(_vD.dot(_vE), -1, 1));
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

  // Singularity-free 2-bone solver: never twists arms unnaturally, smooths elbow pole!
  function solveTwoBoneLimb(item, rootBone, midBone, endBone, endTargetWorld, limbWeight, midHandle, isLeg, isLeft, dt = 0.016) {
    if (!rootBone || !midBone || !endBone || limbWeight <= 0.005) return;
    const ik = item.ik;

    rootBone.getWorldPosition(_vA);
    midBone.getWorldPosition(_vB);
    endBone.getWorldPosition(_vC);

    const L1 = _vA.distanceTo(_vB);
    const L2 = _vB.distanceTo(_vC);
    if (L1 < 0.02 || L2 < 0.02) return;

    _dir1.subVectors(_vB, _vA).normalize();
    _dir2.subVectors(_vC, _vB).normalize();

    const maxReach = (L1 + L2) * 0.990;
    const minReach = Math.abs(L1 - L2) + 0.045;
    const rawDist = _vA.distanceTo(endTargetWorld);
    const d = THREE.MathUtils.clamp(rawDist, minReach, maxReach);

    if (rawDist < 1e-5) return;
    _toTgt.subVectors(endTargetWorld, _vA).divideScalar(rawDist);

    getCharacterAxes(item);
    const sideSign = isLeft ? 1 : -1;

    if (midHandle && midHandle.weight > 0.01) {
      _pole.subVectors(midHandle.target, _vA).normalize();
    } else if (isLeg) {
      _vD.copy(_charFwd).multiplyScalar(0.92).addScaledVector(_charRight, sideSign * 0.16).normalize();
      _pole.copy(_dir1).lerp(_vD, 0.72).normalize();
    } else {
      // Anatomical elbow pole: smoothly adapts for overhead / cross-body / low reaches
      const relY = endTargetWorld.y - _vA.y;
      const overheadBlend = THREE.MathUtils.clamp(relY / (L1 + L2) * 0.8, 0, 1);
      const outAmt = 0.48;
      const downAmt = THREE.MathUtils.lerp(-0.74, -0.18, overheadBlend);
      const backAmt = THREE.MathUtils.lerp(-0.52, 0.16, overheadBlend);
      _vD.copy(_charRight).multiplyScalar(sideSign * outAmt)
        .addScaledVector(_up, downAmt)
        .addScaledVector(_charFwd, backAmt)
        .normalize();

      const smPole = isLeft ? ik.smoothedPoleL : ik.smoothedPoleR;
      const hasPole = isLeft ? ik.hasPoleL : ik.hasPoleR;
      if (!hasPole) {
        smPole.copy(_vD);
        if (isLeft) ik.hasPoleL = true; else ik.hasPoleR = true;
      } else {
        smPole.lerp(_vD, 1 - Math.exp(-12 * dt)).normalize();
      }
      _pole.copy(smPole);
    }

    // Singularity-free Gram-Schmidt orthogonalization (prevents sudden 180° elbow flip!)
    _ortho.copy(_pole).addScaledVector(_toTgt, -_pole.dot(_toTgt));
    const orthoLenSq = _ortho.lengthSq();
    if (orthoLenSq < 0.09) {
      _fbPole.copy(_charRight).multiplyScalar(sideSign * 0.82).addScaledVector(_charFwd, isLeg ? 0.65 : -0.57);
      _fbPole.addScaledVector(_toTgt, -_fbPole.dot(_toTgt));
      if (_fbPole.lengthSq() < 0.04) {
        _fbPole.crossVectors(_up, _toTgt);
        if (_fbPole.lengthSq() < 0.04) _fbPole.set(1, 0, 0);
      }
      _fbPole.normalize();
      const blendT = THREE.MathUtils.smoothstep(Math.sqrt(Math.max(0, orthoLenSq)), 0.02, 0.30);
      if (orthoLenSq > 1e-6) _ortho.normalize().lerp(_fbPole, 1 - blendT);
      else _ortho.copy(_fbPole);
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

    // Forearm-relative twist limiter for arms (prevents unnatural candy-wrapper twisting!)
    if (!isLeg) {
      const sideKey = isLeft ? 'left' : 'right';
      _foreLat.crossVectors(_toTgt, _ortho);
      if (_foreLat.lengthSq() > 1e-5) {
        _foreLat.normalize();
        _foreRefUp.crossVectors(_foreLat, _des2).normalize();
        midBone.getWorldQuaternion(_qWorld);
        _foreActualUp.copy(_up).applyQuaternion(_qWorld).normalize();
        const MAX_FORE_ROLL = 1.05;
        const rawRoll = THREE.MathUtils.clamp(signedAngleAround(_foreRefUp, _foreActualUp, _des2), -MAX_FORE_ROLL, MAX_FORE_ROLL);
        let smoothRoll = rawRoll;
        if (ik.hasForeRoll[sideKey]) {
          const prevR = ik.prevForeRoll[sideKey];
          const stepDelta = THREE.MathUtils.clamp(rawRoll - prevR, -0.14, 0.14);
          smoothRoll = THREE.MathUtils.clamp(prevR + stepDelta * (1 - Math.exp(-12 * dt)), -MAX_FORE_ROLL, MAX_FORE_ROLL);
        }
        ik.prevForeRoll[sideKey] = smoothRoll;
        ik.hasForeRoll[sideKey] = true;

        // Counter-twist excess roll smoothly so arm stays anatomical
        const excess = rawRoll - smoothRoll;
        if (Math.abs(excess) > 0.04) {
          _qDelta.setFromAxisAngle(_des2, -excess * 0.65);
          midBone.getWorldQuaternion(_qWorld);
          _qWorld.premultiply(_qDelta);
          if (midBone.parent) {
            midBone.parent.getWorldQuaternion(_qParent);
            midBone.quaternion.copy(_qParent).invert().multiply(_qWorld);
          } else {
            midBone.quaternion.copy(_qWorld);
          }
          commitBoneTransform(midBone);
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // 4. Balance Recovery Step Helper (Natural Step-Back Instead of Stuck!)
  // ------------------------------------------------------------------
  const _stepDir = new THREE.Vector3();
  const _stepLF = new THREE.Vector3();
  const _stepRF = new THREE.Vector3();
  const _stepNew = new THREE.Vector3();
  const _stepMidBefore = new THREE.Vector3();
  const _stepMidAfter = new THREE.Vector3();

  // Real balance step. The TRAILING foot (farther back along the push) swings forward past the
  // leading foot and lands a stride ahead of it. The leading foot stays pinned to the floor, and the
  // root only travels to the midpoint of the new support base, so the body never slides as a whole.
  function triggerBalanceStep(item, dirX, dirZ, stepDist = 0.28, force = false) {
    const ik = item?.ik;
    if (!ik) return false;
    const m = ik.rig.map;
    if (!m.leftFoot || !m.rightFoot) return false; // no legs: lean only, never slide
    const now = performance.now();
    const bs = ik.balanceStep;
    // Pushes step less often and need a larger hip offset, so a shove no longer walks the character
    // across the floor. Grabs (force) keep the original timing.
    if (bs.active || (now - ik.lastStepMs) < (force ? 700 : 1400)) return false;
    if (!force && ik.hipDisp.length() < 0.14 * Math.max(0.1, item.object.scale.x)) return false;

    const len = Math.hypot(dirX, dirZ);
    if (len < 1e-4) return false;
    _stepDir.set(dirX / len, 0, dirZ / len);
    const scale = Math.max(0.1, item.object.scale.x);
    const stride = THREE.MathUtils.clamp(stepDist, 0.16 * scale, 0.44 * scale);

    m.leftFoot.getWorldPosition(_stepLF);
    m.rightFoot.getWorldPosition(_stepRF);
    const stepSide = _stepLF.dot(_stepDir) <= _stepRF.dot(_stepDir) ? 'left' : 'right';
    const swingPos = stepSide === 'left' ? _stepLF : _stepRF;
    const stancePos = stepSide === 'left' ? _stepRF : _stepLF;

    _stepNew.copy(stancePos).addScaledVector(_stepDir, stride);
    const floorY = getFloorYAt ? getFloorYAt(_stepNew.x, _stepNew.z) : stancePos.y;
    _stepNew.y = floorY + 0.04 * scale;

    _stepMidBefore.addVectors(swingPos, stancePos).multiplyScalar(0.5);
    _stepMidAfter.addVectors(_stepNew, stancePos).multiplyScalar(0.5);
    const shiftX = _stepMidAfter.x - _stepMidBefore.x;
    const shiftZ = _stepMidAfter.z - _stepMidBefore.z;
    if (shiftX * shiftX + shiftZ * shiftZ < 1e-6) return false;

    const startRoot = bs.startRoot.copy(item.object.position);
    const desired = new THREE.Vector3(startRoot.x + shiftX, startRoot.y, startRoot.z + shiftZ);
    if (clampAndMoveItem) {
      clampAndMoveItem(item, desired, true);
      bs.targetRoot.copy(item.object.position);
      item.object.position.copy(bs.startRoot);
    } else {
      bs.targetRoot.copy(desired);
    }

    bs.startFoot.copy(swingPos);
    bs.targetFoot.copy(_stepNew);
    bs.plantedFoot.copy(stancePos);
    bs.side = stepSide;
    bs.active = true;
    bs.t = 0;
    bs.dur = 0.32;
    ik.lastStepSide = stepSide;
    ik.lastStepMs = now;
    return true;
  }

  // ------------------------------------------------------------------
  // 5. Lip-Sync & Natural Blinking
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
  // 6. Full Post-Animation Character Pose Pass (Separate Springs + Step + IK!)
  // ------------------------------------------------------------------
  // IK always starts from the pose the animation (or rest pose) gives this frame. If nothing rewrote
  // a bone since IK last touched it, put the base back first; otherwise IK stacks up frame after frame
  // on characters that are not animated, which is what makes them twist.
  function beginPose(item) {
    const ik = item.ik;
    for (const b of ik.rig.bones) {
      let s = ik.boneBase.get(b);
      if (!s) {
        s = { base: b.quaternion.clone(), written: b.quaternion.clone(), has: false };
        ik.boneBase.set(b, s);
      } else if (s.has && b.quaternion.equals(s.written)) {
        if (!b.quaternion.equals(s.base)) {
          b.quaternion.copy(s.base);
          dirtyBones.add(b);
        }
      } else {
        s.base.copy(b.quaternion);
      }
      s.has = false;
    }
  }

  function endPose(item) {
    const ik = item.ik;
    for (const b of ik.rig.bones) {
      const s = ik.boneBase.get(b);
      if (s && !b.quaternion.equals(s.base)) {
        s.written.copy(b.quaternion);
        s.has = true;
      }
    }
  }

  // Hip sway / lift is written as an offset on top of whatever the animation or engine set this frame.
  // Undo last frame's offset first, otherwise it accumulates every frame and the body drifts or sinks.
  function applyHipOffset(item, hips, dispMag, scale) {
    const ik = item.ik;
    const hp = hips.position;
    let changed = false;
    if (ik.hipWriteSet && ik.hipApplied.lengthSq() > 0 && hp.distanceToSquared(ik.hipAfterIK) < 1e-10) {
      hp.sub(ik.hipApplied);
      changed = true;
    }
    ik.hipApplied.set(0, 0, 0);

    if (dispMag > 0.001 || ik.liftOffsetY > 0.001) {
      const dipY = ik.liftOffsetY > 0.001 ? ik.liftOffsetY : -Math.min(0.11 * scale, dispMag * 0.28);
      _vA.set(ik.hipDisp.x, dipY, ik.hipDisp.y);
      if (hips.parent) {
        hips.parent.getWorldQuaternion(_qParent);
        const parentScale = hips.parent.getWorldScale(_vB);
        _vA.applyQuaternion(_qParent.invert());
        _vA.divide(parentScale);
      }
      ik.hipApplied.copy(_vA);
      hp.add(_vA);
      changed = true;
    }
    ik.hipAfterIK.copy(hp);
    ik.hipWriteSet = true;
    if (changed) commitBoneTransform(hips);
  }

  function applyCharacterPose(item, shouldFlushSkin = true, dt = 0.016) {
    const ik = item.ik;
    if (!ik) return;
    const m = ik.rig.map;
    const scale = Math.max(0.05, item.object.scale.x);

    const limbAnimCap = ik.animActive ? 0.82 : 0.96;
    const lookAnimCap = ik.animActive ? 0.80 : 0.92;

    beginPose(item);
    item.object.updateMatrixWorld(true);
    getCharacterAxes(item);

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

    // A) Lift + Hip Sway + Independent Torso Spring (spine & chest bend separately!)
    const dispMag = ik.hipDisp.length();
    const leanMag = ik.torsoPullLean.length();
    const torsoMag = ik.torsoSpring.disp.length();

    if (m.hips) applyHipOffset(item, m.hips, dispMag, scale);

    // Torso spring (reacts independently when chest/shoulders are poked/pushed/pulled)
    if (torsoMag > 0.002 || dispMag > 0.002 || leanMag > 0.002) {
      const totalLeanX = THREE.MathUtils.clamp(ik.torsoSpring.disp.x + ik.torsoPullLean.x - ik.hipDisp.x * 0.55, -0.55, 0.55);
      const totalLeanZ = THREE.MathUtils.clamp(ik.torsoSpring.disp.z + ik.torsoPullLean.y - ik.hipDisp.y * 0.55, -0.55, 0.55);
      _vD.copy(_up).add(new THREE.Vector3(totalLeanX, 0, totalLeanZ)).normalize();
      if (m.spine) applyWorldSwingToBone(m.spine, _up, _vD, ik.animActive ? 0.50 : 0.68);
      if (m.chest) applyWorldSwingToBone(m.chest, _up, _vD, ik.animActive ? 0.44 : 0.62);
    }

    // B) Balance step arc, OR feet pinned to world anchors, OR grabbed knee / foot IK
    const bs = ik.balanceStep;
    const lf = ik.handles.leftFoot;
    const lk = ik.handles.leftKnee;
    const rf = ik.handles.rightFoot;
    const rk = ik.handles.rightKnee;
    const pl = ik.plant;

    let anyGrab = false;
    for (const k in ik.handles) { if (ik.handles[k].grabbed) { anyGrab = true; break; } }
    const lifted = ik.liftOffsetY > 0.04 * scale;
    const disturbed = bs.active || anyGrab || dispMag > 0.004 || torsoMag > 0.01 || leanMag > 0.01;

    // Anchors are captured where the animation put the feet, the moment the body is disturbed, and
    // held until it has been calm for 0.3 s. The feet therefore never follow the hips or torso around.
    if (lifted) {
      pl.L = null; pl.R = null; pl.calmT = 0;
    } else if (disturbed) {
      pl.calmT = 0;
      if (hasLegL && !pl.L) pl.L = _footLPos.clone();
      if (hasLegR && !pl.R) pl.R = _footRPos.clone();
    } else {
      pl.calmT += dt;
      if (pl.calmT > 0.3) { pl.L = null; pl.R = null; }
    }

    if (bs.active && hasLegL && hasLegR) {
      const tau = THREE.MathUtils.clamp(bs.t / bs.dur, 0, 1);
      const liftArc = Math.sin(tau * Math.PI) * 0.085 * scale;
      if (bs.side === 'left') {
        _vA.lerpVectors(bs.startFoot, bs.targetFoot, tau);
        _vA.y += liftArc;
        solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, _vA, 1.0, null, true, true, dt);
        solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, bs.plantedFoot, 1.0, null, true, false, dt);
      } else {
        _vA.lerpVectors(bs.startFoot, bs.targetFoot, tau);
        _vA.y += liftArc;
        solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, _vA, 1.0, null, true, false, dt);
        solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, bs.plantedFoot, 1.0, null, true, true, dt);
      }
    } else {
      if (hasLegL) {
        if (lf && (lf.weight > 0.005 || (lk && lk.weight > 0.005))) {
          const w = Math.min(limbAnimCap, Math.max(lf.weight, (lk?.weight || 0) * 0.78));
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, lf.weight > 0.005 ? lf.target : (pl.L || _footLPos), w, lk, true, true, dt);
        } else if (lifted) {
          _vA.copy(_footLPos).addScaledVector(_charFwd, -0.06 * scale);
          _vA.y = item.object.position.y + ik.liftOffsetY * 0.85;
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, _vA, 0.65, null, true, true, dt);
        } else if (pl.L) {
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, pl.L, 1.0, null, true, true, dt);
        }
      }

      if (hasLegR) {
        if (rf && (rf.weight > 0.005 || (rk && rk.weight > 0.005))) {
          const w = Math.min(limbAnimCap, Math.max(rf.weight, (rk?.weight || 0) * 0.78));
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, rf.weight > 0.005 ? rf.target : (pl.R || _footRPos), w, rk, true, false, dt);
        } else if (lifted) {
          _vA.copy(_footRPos).addScaledVector(_charFwd, -0.08 * scale);
          _vA.y = item.object.position.y + ik.liftOffsetY * 0.82;
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, _vA, 0.65, null, true, false, dt);
        } else if (pl.R) {
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, pl.R, 1.0, null, true, false, dt);
        }
      }
    }

    // C) Independent Head Spring + Viewer Look-At (Active Even During Animations!) OR Grabbed Head
    const headHandle = ik.handles.head;
    if (m.head) {
      m.head.getWorldQuaternion(_qWorld);
      _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();

      if (headHandle && headHandle.weight > 0.01) {
        m.head.getWorldPosition(_vA);
        _vB.subVectors(headHandle.target, _vA);
        if (_vB.lengthSq() > 1e-4) {
          _vB.normalize();
          if (m.neck) applyWorldSwingToBone(m.neck, _curHeadFwd, _vB, headHandle.weight * 0.42);
          m.head.getWorldQuaternion(_qWorld);
          _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();
          applyWorldSwingToBone(m.head, _curHeadFwd, _vB, headHandle.weight * 0.80);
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
          const yaw = THREE.MathUtils.clamp(Math.atan2(rightDot, Math.max(0.05, fwdDot)) + ik.headSpring.disp.x, -1.18, 1.18);
          const pitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(_vB.y, -0.95, 0.95)) + ik.headSpring.disp.y, -0.62, 0.62);

          if (fwdDot > -0.78) {
            const cosP = Math.cos(pitch);
            _vC.copy(_charFwd).multiplyScalar(Math.cos(yaw) * cosP)
              .addScaledVector(_charRight, Math.sin(yaw) * cosP)
              .addScaledVector(_up, Math.sin(pitch))
              .normalize();

            if (m.neck) applyWorldSwingToBone(m.neck, _curHeadFwd, _vC, lookAnimCap * 0.36);
            m.head.getWorldQuaternion(_qWorld);
            _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();
            applyWorldSwingToBone(m.head, _curHeadFwd, _vC, lookAnimCap * 0.74);
          }
        }
      } else if (ik.headSpring.disp.lengthSq() > 1e-5) {
        _vC.copy(_curHeadFwd)
          .addScaledVector(_charRight, ik.headSpring.disp.x)
          .addScaledVector(_up, ik.headSpring.disp.y)
          .normalize();
        if (m.neck) applyWorldSwingToBone(m.neck, _curHeadFwd, _vC, 0.35);
        m.head.getWorldQuaternion(_qWorld);
        _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();
        applyWorldSwingToBone(m.head, _curHeadFwd, _vC, 0.70);
      }
    }

    // D) Left & Right Arm 2-Bone IK (Singularity-Free & Non-Twisting!)
    const lh = ik.handles.leftHand;
    const le = ik.handles.leftElbow;
    if (lh && (lh.weight > 0.005 || (le && le.weight > 0.005))) {
      const w = Math.min(limbAnimCap, Math.max(lh.weight, (le?.weight || 0) * 0.78));
      if (!lh.grabbed && le && le.grabbed) m.leftHand.getWorldPosition(lh.target);
      solveTwoBoneLimb(item, m.leftUpperArm, m.leftForeArm, m.leftHand, lh.target, w, le, false, true, dt);
    }

    const rh = ik.handles.rightHand;
    const re = ik.handles.rightElbow;
    if (rh && (rh.weight > 0.005 || (re && re.weight > 0.005))) {
      const w = Math.min(limbAnimCap, Math.max(rh.weight, (re?.weight || 0) * 0.78));
      if (!rh.grabbed && re && re.grabbed) m.rightHand.getWorldPosition(rh.target);
      solveTwoBoneLimb(item, m.rightUpperArm, m.rightForeArm, m.rightHand, rh.target, w, re, false, false, dt);
    }

    // E) Any-body-part grabs: CCD over each grabbed joint and up to three ancestors
    for (const h of ik.bodyHandles.values()) {
      if (h.weight > 0.005) solveBodyChain(h, h.weight);
    }

    // F) Facial Lip-Sync & Blink
    applyFacialLipSync(item);

    endPose(item);
    if (shouldFlushSkin) {
      flushVSplatSkinning(item);
    }
  }

  // ------------------------------------------------------------------
  // 7. Separate Per-Part Spring Physics, Step Recovery & Handle Visuals
  // ------------------------------------------------------------------
  function stepSpring3(disp, vel, stiffness, damping, dt, maxMag) {
    const ax = -stiffness * disp.x - damping * vel.x;
    const ay = -stiffness * disp.y - damping * vel.y;
    const az = -stiffness * disp.z - damping * vel.z;
    vel.x += ax * dt;
    vel.y += ay * dt;
    vel.z += az * dt;
    disp.x += vel.x * dt;
    disp.y += vel.y * dt;
    disp.z += vel.z * dt;
    if (disp.length() > maxMag) disp.setLength(maxMag);
    if (disp.lengthSq() < 1e-6 && vel.lengthSq() < 1e-6) {
      disp.set(0, 0, 0);
      vel.set(0, 0, 0);
    }
  }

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

    // Decay push accumulation quickly if not actively pushed
    ik.pushAccum.multiplyScalar(Math.exp(-5.0 * dt));

    // Separate Head & Torso springs
    stepSpring3(ik.headSpring.disp, ik.headSpring.vel, 85.0, 13.5, dt, 0.55);
    stepSpring3(ik.torsoSpring.disp, ik.torsoSpring.vel, 58.0, 11.0, dt, 0.45);

    // Advance active balance recovery step
    const bs = ik.balanceStep;
    if (bs.active) {
      bs.t += dt;
      const tau = THREE.MathUtils.clamp(bs.t / bs.dur, 0, 1);
      const s = tau * tau * tau * (10 + tau * (-15 + 6 * tau)); // minimum-jerk!
      item.object.position.lerpVectors(bs.startRoot, bs.targetRoot, s);
      if (tau >= 1) {
        bs.active = false;
        item.object.position.copy(bs.targetRoot);
        const swingFoot = bs.targetFoot.clone();
        const stanceFoot = bs.plantedFoot.clone();
        ik.plant.L = bs.side === 'left' ? swingFoot : stanceFoot;
        ik.plant.R = bs.side === 'left' ? stanceFoot : swingFoot;
        ik.plant.calmT = 0;
      }
    }

    // Relax ungrabbed limb weights smoothly back to idle / animation
    for (const [part, h] of Object.entries(ik.handles)) {
      const touched =
        (part === 'leftHand' && ik.handTouchTimer.left > 0) ||
        (part === 'rightHand' && ik.handTouchTimer.right > 0) ||
        (part === 'leftKnee' && ik.kneeTouchTimer.left > 0) ||
        (part === 'rightKnee' && ik.kneeTouchTimer.right > 0);

      if (h.grabbed || touched) {
        h.weight = THREE.MathUtils.lerp(h.weight, touched ? 0.85 : 1.0, 1 - Math.exp(-18 * dt));
      } else {
        h.weight = THREE.MathUtils.lerp(h.weight, 0.0, 1 - Math.exp(-5.0 * dt));
        if (h.weight < 0.003) h.weight = 0;
      }
    }

    // Generic body-part grabs (any joint): ease in while held, ease out and drop when released
    for (const [bone, h] of ik.bodyHandles) {
      if (h.grabbed) {
        h.weight = THREE.MathUtils.lerp(h.weight, 1.0, 1 - Math.exp(-18 * dt));
      } else {
        h.weight = THREE.MathUtils.lerp(h.weight, 0.0, 1 - Math.exp(-5.0 * dt));
        if (h.weight < 0.003) ik.bodyHandles.delete(bone);
      }
    }

    const anyGrabbed = ik.handles.leftHand?.grabbed || ik.handles.rightHand?.grabbed || ik.handles.hips?.grabbed || ik.handles.head?.grabbed;
    if (!anyGrabbed) {
      ik.torsoPullLean.lerp(_vE.set(0, 0), 1 - Math.exp(-7.0 * dt));
      // Smooth gravity return after lifting
      if (ik.liftOffsetY > 0.001 || Math.abs(ik.liftVelY) > 0.001) {
        ik.liftVelY -= 9.81 * scale * dt;
        ik.liftOffsetY += ik.liftVelY * dt;
        if (ik.liftOffsetY <= 0) {
          ik.liftOffsetY = 0;
          ik.liftVelY = 0;
        }
      }
    }

    // Hip Balance Spring-Damper Recovery
    const hipsGrabbed = ik.handles.hips?.grabbed;
    if (!hipsGrabbed) {
      const stiffness = 42.0;
      const damping = 9.0;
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

    const maxSway = 0.20 * scale;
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
        applyCharacterPose(item, true, dt);
      }

      updateHandleVisuals(item);
    }
  }

  // ------------------------------------------------------------------
  // 8. Character Collision Capsules & Realistic Hand Touch / Balance Step
  // ------------------------------------------------------------------
  const _capA = new THREE.Vector3();
  const _capB = new THREE.Vector3();

  const _bbWP = new THREE.Vector3();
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

    if (m.hips && m.chest) addSeg('torso', m.hips, m.chest, 0.135);
    else if (m.hips && m.spine) addSeg('torso', m.hips, m.spine, 0.135);

    if (m.head) {
      m.head.getWorldPosition(_capA);
      _capB.copy(_capA);
      _capB.y += 0.14 * s;
      out.push({ item, part: 'head', a: _capA.clone(), b: _capB.clone(), r: 0.105 * s });
    }
    addSeg('leftArm', m.leftUpperArm, m.leftForeArm, 0.056);
    addSeg('leftArm', m.leftForeArm, m.leftHand, 0.050);
    addSeg('rightArm', m.rightUpperArm, m.rightForeArm, 0.056);
    addSeg('rightArm', m.rightForeArm, m.rightHand, 0.050);
    addSeg('leftLeg', m.leftThigh, m.leftCalf, 0.072);
    addSeg('leftLeg', m.leftCalf, m.leftFoot, 0.060);
    addSeg('rightLeg', m.rightThigh, m.rightCalf, 0.072);
    addSeg('rightLeg', m.rightCalf, m.rightFoot, 0.060);

    if (out.length === 0) {
      const bb = item.ik.bodyBox;
      if (bb) {
        // Capsule shaped from the splat's measured footprint (no joints available)
        const wp = item.object.getWorldPosition(_bbWP);
        const r = Math.max(0.10, 0.30 * Math.min(bb.size.x, bb.size.z)) * s;
        const cx = wp.x + bb.center.x * s;
        const cz = wp.z + bb.center.z * s;
        const bottom = wp.y + bb.bottomY * s;
        const top = wp.y + bb.topY * s;
        out.push({
          item, part: 'torso',
          a: new THREE.Vector3(cx, bottom + r, cz),
          b: new THREE.Vector3(cx, Math.max(bottom + r, top - r), cz),
          r
        });
      } else {
        const p = item.object.position;
        out.push({
          item, part: 'torso',
          a: new THREE.Vector3(p.x, p.y + 0.25 * s, p.z),
          b: new THREE.Vector3(p.x, p.y + 1.55 * s, p.z),
          r: 0.24 * s
        });
      }
    }
    return out;
  }

  const _pushVec = new THREE.Vector3();

  // Drives an arm/leg touch target without feedback. The previous version re-read
  // the solved bone position every frame and kept adding the hand's motion, so the
  // target compounded each frame (the "slip" and "twist"). Here the target is
  // anchored where contact began, follows the hand's motion, is clamped to a
  // small reach around the anchor, and only the contact normal push is per-frame.
  const _touchDesired = new THREE.Vector3();
  const _touchNormal = new THREE.Vector3();
  function driveTouchTarget(ik, slot, handle, boneWorldPos, trackDelta, normalPush, maxOffset, freshTouch) {
    const st = ik.touchAnchor[slot];
    if (freshTouch || !st.live) {
      st.anchor.copy(boneWorldPos);
      st.offset.set(0, 0, 0);
      st.live = true;
    }
    st.offset.add(trackDelta);
    if (st.offset.lengthSq() > maxOffset * maxOffset) st.offset.setLength(maxOffset);
    _touchDesired.copy(st.anchor).add(st.offset).add(normalPush);
    handle.target.lerp(_touchDesired, 0.58);
  }

  function collideVRHandWithCharacter(item, part, contactPt, handVel, handDelta, dt, contactNormal = null, pen = 0.015) {
    const ik = item?.ik;
    if (!ik) return;
    const scale = Math.max(0.1, item.object.scale.x);
    const speed = handVel.length();

    // Per-frame push along the surface normal (non-accumulating)
    if (contactNormal) {
      _touchNormal.copy(contactNormal).negate().multiplyScalar(Math.max(0.010, pen * 1.40));
    } else {
      _touchNormal.set(0, 0, 0);
    }

    // Head/torso keep their spring-based response using the combined push vector
    if (contactNormal) {
      _pushVec.copy(_touchNormal).addScaledVector(handDelta, 1.35);
    } else {
      _pushVec.copy(handDelta).multiplyScalar(1.5);
    }

    if (part === 'leftArm' && ik.handles.leftHand && !ik.handles.leftHand.grabbed) {
      ik.rig.map.leftHand?.getWorldPosition(_pt);
      driveTouchTarget(ik, 'leftArm', ik.handles.leftHand, _pt, handDelta, _touchNormal, 0.14 * scale, ik.handTouchTimer.left <= 0);
      ik.handTouchTimer.left = 0.24;
    } else if (part === 'rightArm' && ik.handles.rightHand && !ik.handles.rightHand.grabbed) {
      ik.rig.map.rightHand?.getWorldPosition(_pt);
      driveTouchTarget(ik, 'rightArm', ik.handles.rightHand, _pt, handDelta, _touchNormal, 0.14 * scale, ik.handTouchTimer.right <= 0);
      ik.handTouchTimer.right = 0.24;
    } else if (part === 'leftLeg' && ik.handles.leftKnee && !ik.handles.leftKnee.grabbed) {
      ik.rig.map.leftCalf?.getWorldPosition(_pt);
      driveTouchTarget(ik, 'leftLeg', ik.handles.leftKnee, _pt, handDelta, _touchNormal, 0.11 * scale, ik.kneeTouchTimer.left <= 0);
      ik.kneeTouchTimer.left = 0.22;
    } else if (part === 'rightLeg' && ik.handles.rightKnee && !ik.handles.rightKnee.grabbed) {
      ik.rig.map.rightCalf?.getWorldPosition(_pt);
      driveTouchTarget(ik, 'rightLeg', ik.handles.rightKnee, _pt, handDelta, _touchNormal, 0.11 * scale, ik.kneeTouchTimer.right <= 0);
      ik.kneeTouchTimer.right = 0.22;
    } else if (part === 'head') {
      // ONLY head+neck spring responds on gentle head pokes/pats!
      getCharacterAxes(item);
      const rDot = _pushVec.dot(_charRight);
      const fDot = _pushVec.dot(_charFwd);
      ik.headSpring.vel.x = THREE.MathUtils.clamp(ik.headSpring.vel.x + rDot * 38.0, -4.5, 4.5);
      ik.headSpring.vel.y = THREE.MathUtils.clamp(ik.headSpring.vel.y + (fDot * 22.0 + _pushVec.y * 28.0), -4.0, 4.0);
      // Hard slap/shove on head also nudges torso & can trigger step
      if (speed > 0.85) {
        ik.torsoSpring.vel.x += _pushVec.x * 16.0;
        ik.torsoSpring.vel.z += _pushVec.z * 16.0;
      }
    } else if (part === 'torso') {
      // Torso flexes separately first!
      ik.torsoSpring.vel.x = THREE.MathUtils.clamp(ik.torsoSpring.vel.x + _pushVec.x * 26.0, -4.0, 4.0);
      ik.torsoSpring.vel.z = THREE.MathUtils.clamp(ik.torsoSpring.vel.z + _pushVec.z * 26.0, -4.0, 4.0);

      // Accumulate push; hard shove or sustained push triggers a real Balance Recovery Step!
      const intoDot = contactNormal ? Math.max(0, -handVel.dot(contactNormal)) : speed;
      if (intoDot > 0.65 || pen > 0.032) {
        ik.hipVel.x += handVel.x * 4.2 * dt;
        ik.hipVel.y += handVel.z * 4.2 * dt;
        ik.pushAccum.x += _pushVec.x * 0.75;
        ik.pushAccum.y += _pushVec.z * 0.75;

        const accumMag = ik.pushAccum.length();
        if (intoDot > 0.92 || accumMag > 0.12 * scale) {
          const sx = intoDot > 0.92 ? handVel.x : ik.pushAccum.x;
          const sz = intoDot > 0.92 ? handVel.z : ik.pushAccum.y;
          if (triggerBalanceStep(item, sx, sz, Math.min(0.42 * scale, (0.20 + intoDot * 0.16) * scale))) {
            ik.pushAccum.set(0, 0);
          }
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // 9. Direct Bare-Hand / Controller Grabbing + IK Handle Grab API
  // ------------------------------------------------------------------
  const _pt = new THREE.Vector3();
  const _closest = new THREE.Vector3();

  const _grip = new THREE.Vector3();
  const _proxyDelta = new THREE.Vector3();
  const _ccdE = new THREE.Vector3();
  const _ccdJ = new THREE.Vector3();
  const _ccdFrom = new THREE.Vector3();
  const _ccdTo = new THREE.Vector3();
  const _rtQ = new THREE.Quaternion();
  const _rtQ2 = new THREE.Quaternion();
  const _rtV = new THREE.Vector3();
  const _rtV2 = new THREE.Vector3();

  // Small or fine joints that are not sensible grab points. Everything else on the body is grabbable.
  const GRAB_SKIP_RE = /finger|thumb|index|middle|ring|pinky|pinkie|toe|ball|facial|jaw|lip|eyelid|brow|cheek|nose|eye|tongue|teeth|twist|helper|corrective/i;
  const PART_BONE_KEY = {
    leftHand: 'leftHand', rightHand: 'rightHand',
    leftElbow: 'leftForeArm', rightElbow: 'rightForeArm',
    leftKnee: 'leftCalf', rightKnee: 'rightCalf',
    leftFoot: 'leftFoot', rightFoot: 'rightFoot',
    head: 'head', hips: 'hips'
  };

  // The joint a handle controls: the core IK handle's bone, or the generic bone itself
  function handleBone(handle) {
    if (!handle) return null;
    if (handle.bone) return handle.bone;
    const m = handle.item?.ik?.rig?.map;
    const key = PART_BONE_KEY[handle.part];
    return (m && key) ? (m[key] || null) : null;
  }

  // Any joint can be grabbed. Generic handles are solved with CCD over the joint and up to 3 ancestors.
  function getBodyHandle(item, bone) {
    const ik = item.ik;
    let h = ik.bodyHandles.get(bone);
    if (!h) {
      if (!ik.bodySet) ik.bodySet = new Set(ik.rig.bones);
      const chain = [];
      let p = bone.parent;
      while (p && chain.length < 3 && ik.bodySet.has(p)) { chain.push(p); p = p.parent; }
      h = {
        item, part: 'bone', bone, chain,
        target: new THREE.Vector3(), gripOffset: new THREE.Vector3(),
        grabbed: false, weight: 0, grabStartY: 0
      };
      ik.bodyHandles.set(bone, h);
    }
    return h;
  }

  function gatherGrabCandidates(item) {
    const ik = item.ik;
    if (ik.grabCands) return ik.grabCands;
    const out = [];
    const seen = new Set();
    for (const [part, h] of Object.entries(ik.handles)) {
      const b = handleBone({ item, part });
      if (b && !seen.has(b)) { seen.add(b); out.push({ bone: b, handle: h, radius: 0.16 }); }
    }
    for (const b of ik.rig.bones) {
      if (seen.has(b) || !b.name || GRAB_SKIP_RE.test(b.name)) continue;
      seen.add(b);
      out.push({ bone: b, handle: null, radius: 0.12 });
    }
    ik.grabCands = out;
    return out;
  }

  function findDirectBodyGrab(worldPos) {
    if (!worldPos) return null;
    let best = null;
    let bestD = Infinity;
    for (const item of getItems()) {
      if (!item.ik || !item.object.visible || item.classification !== 'character') continue;
      const scale = Math.max(0.1, item.object.scale.x);
      for (const c of gatherGrabCandidates(item)) {
        c.bone.getWorldPosition(_pt);
        const d = worldPos.distanceTo(_pt);
        if (d < c.radius * scale && d < bestD) {
          bestD = d;
          best = { item, cand: c, dist: d, point: _pt.clone() };
        }
      }
    }
    if (!best) return null;
    const handle = best.cand.handle || getBodyHandle(best.item, best.cand.bone);
    return { handle, item: best.item, dist: best.dist, point: best.point, directHand: true };
  }

  function findGrabHandle(ray, handWorldPos) {
    if (!ikMode) return null;
    let best = null;
    let bestScore = Infinity;
    for (const item of getItems()) {
      if (!item.ik || !item.object.visible || item.classification !== 'character') continue;
      const scale = Math.max(0.1, item.object.scale.x);
      for (const c of gatherGrabCandidates(item)) {
        c.bone.getWorldPosition(_pt);
        if (handWorldPos) {
          const handDist = handWorldPos.distanceTo(_pt);
          if (handDist < c.radius * Math.min(2.0, scale) && handDist < bestScore) {
            bestScore = handDist;
            best = { cand: c, item, dist: handDist, point: _pt.clone(), directHand: true };
          }
        }
        const distAlongRay = ray.origin.distanceTo(_pt);
        ray.closestPointToPoint(_pt, _closest);
        const perp = _closest.distanceTo(_pt);
        if (perp < c.radius * Math.min(2.5, scale) && distAlongRay < 12.0) {
          const score = perp + distAlongRay * 0.02;
          if (score < bestScore) {
            bestScore = score;
            best = { cand: c, item, dist: distAlongRay, point: _pt.clone(), directHand: false };
          }
        }
      }
    }
    if (!best) return null;
    const handle = best.cand.handle || getBodyHandle(best.item, best.cand.bone);
    return { handle, item: best.item, dist: best.dist, point: best.point, directHand: best.directHand };
  }

  // Grab keeps the joint's offset from the grip point, so the part does not snap to the hand
  function beginGrab(handle, worldPoint) {
    if (!handle) return;
    handle.grabbed = true;
    if (handle.item?.ik?.balanceStep) handle.item.ik.balanceStep.active = false;
    if (!handle.gripOffset) handle.gripOffset = new THREE.Vector3();
    const bone = handleBone(handle);
    if (bone) {
      bone.getWorldPosition(_pt);
      handle.gripOffset.subVectors(_pt, worldPoint);
      if (handle.gripOffset.length() > 0.25) handle.gripOffset.setLength(0.25);
    } else {
      handle.gripOffset.set(0, 0, 0);
    }
    handle.target.copy(worldPoint).add(handle.gripOffset);
    if (bone?.userData?.ikProxy) {
      if (!handle.proxyLast) handle.proxyLast = new THREE.Vector3();
      handle.proxyLast.copy(handle.target);
    }
    handle.grabStartY = worldPoint.y;
  }

  function moveGrab(handle, worldPoint, dt) {
    if (!handle || !handle.grabbed) return;
    const item = handle.item;
    const ik = item?.ik;
    if (!ik) return;
    const m = ik.rig.map;
    const scale = Math.max(0.1, item.object.scale.x);
    if (!handle.gripOffset) handle.gripOffset = new THREE.Vector3();

    _grip.copy(worldPoint).add(handle.gripOffset);
    handle.target.copy(_grip);
    const grabbedBone = handleBone(handle);
    if (grabbedBone?.userData?.ikProxy) {
      if (!handle.proxyLast) handle.proxyLast.copy(_grip);
      _proxyDelta.subVectors(_grip, handle.proxyLast);
      if (_proxyDelta.length() > 0.12) _proxyDelta.setLength(0.12);
      item.object.position.add(_proxyDelta);
      clampAndMoveItem(item, item.object.position, false);
      item.object.updateMatrixWorld(true);
      handle.proxyLast.copy(_grip);
      return;
    }
    if (handle.part === 'bone') return; // generic joint: CCD in applyCharacterPose reads handle.target

    if (handle.part === 'hips' && m.hips) {
      m.hips.getWorldPosition(_pt);
      const dx = _grip.x - _pt.x;
      const dz = _grip.z - _pt.z;
      const targetX = THREE.MathUtils.clamp(ik.hipDisp.x + dx * 0.55, -0.20 * scale, 0.20 * scale);
      const targetZ = THREE.MathUtils.clamp(ik.hipDisp.y + dz * 0.55, -0.20 * scale, 0.20 * scale);
      const k = 1 - Math.exp(-14 * dt);
      const prevX = ik.hipDisp.x;
      const prevZ = ik.hipDisp.y;
      ik.hipDisp.x = THREE.MathUtils.lerp(ik.hipDisp.x, targetX, k);
      ik.hipDisp.y = THREE.MathUtils.lerp(ik.hipDisp.y, targetZ, k);
      if (dt > 0.001) ik.hipVel.set((ik.hipDisp.x - prevX) / dt, (ik.hipDisp.y - prevZ) / dt);

      const liftDelta = Math.max(0, _grip.y - (handle.grabStartY || _grip.y));
      ik.liftOffsetY = THREE.MathUtils.lerp(ik.liftOffsetY, THREE.MathUtils.clamp(liftDelta, 0, 0.45 * scale), k);
      ik.liftVelY = 0;

    } else if (handle.part === 'head' && m.head) {
      m.head.getWorldPosition(_pt);
      const dx = _grip.x - _pt.x;
      const dz = _grip.z - _pt.z;
      ik.torsoSpring.vel.x += dx * 8.0 * dt;
      ik.torsoSpring.vel.z += dz * 8.0 * dt;
      // Keep the planted root stable during a deliberate head pull; the torso spring handles tension.
    } else if (handle.part === 'leftHand' || handle.part === 'rightHand') {
      const upper = handle.part === 'leftHand' ? m.leftUpperArm : m.rightUpperArm;
      const fore = handle.part === 'leftHand' ? m.leftForeArm : m.rightForeArm;
      const hand = handle.part === 'leftHand' ? m.leftHand : m.rightHand;
      if (upper && fore && hand) {
        upper.getWorldPosition(_vA);
        fore.getWorldPosition(_vB);
        hand.getWorldPosition(_vC);
        const reach = _vA.distanceTo(_vB) + _vB.distanceTo(_vC);
        const pullDist = _vA.distanceTo(_grip);
        if (pullDist > reach * 1.02) {
          const over = Math.min(0.55, (pullDist - reach) / Math.max(0.2, scale));
          _vD.subVectors(_grip, _vA).setY(0);
          if (_vD.lengthSq() > 1e-5) {
            _vD.normalize();
            ik.torsoPullLean.lerp(_vE.set(_vD.x * over * 0.55, _vD.z * over * 0.55), 1 - Math.exp(-10 * dt));
          }
          const liftAboveReach = Math.max(0, _grip.y - (_vA.y + reach * 0.92));
          ik.liftOffsetY = THREE.MathUtils.lerp(ik.liftOffsetY, THREE.MathUtils.clamp(liftAboveReach * 0.65, 0, 0.35 * scale), 1 - Math.exp(-10 * dt));
          ik.liftVelY = 0;
        } else {
          ik.torsoPullLean.lerp(_vE.set(0, 0), 1 - Math.exp(-8 * dt));
          ik.liftOffsetY = THREE.MathUtils.lerp(ik.liftOffsetY, 0, 1 - Math.exp(-8 * dt));
        }
      }
    }
  }

  function endGrab(handle) {
    if (!handle) return;
    handle.grabbed = false;
  }

  // Rotate a generic grabbed joint's chain toward the grip (3 CCD passes, eased by weight)
  function solveBodyChain(h, w) {
    const end = h.bone;
    if (!end || !h.chain.length) return;
    for (let iter = 0; iter < 3; iter++) {
      for (const j of h.chain) {
        end.getWorldPosition(_ccdE);
        j.getWorldPosition(_ccdJ);
        _ccdFrom.subVectors(_ccdE, _ccdJ);
        _ccdTo.subVectors(h.target, _ccdJ);
        if (_ccdFrom.lengthSq() < 1e-8 || _ccdTo.lengthSq() < 1e-8) continue;
        applyWorldSwingToBone(j, _ccdFrom.normalize(), _ccdTo.normalize(), w * 0.5);
      }
    }
  }

  // ------------------------------------------------------------------
  // 10. Retarget External Clips (Viggle / Mixamo GLB) onto Any Rig
  // ------------------------------------------------------------------
  function retargetGltfClip(item, sourceRoot, clip, canonicalKey) {
    const ik = item?.ik;
    if (!ik) throw new Error('Character rig is not ready. Set the object to Character first.');
    item.object.updateMatrixWorld(true);
    sourceRoot.updateMatrixWorld(true);

    const srcByKey = new Map();
    sourceRoot.traverse((o) => {
      if (o.isBone) {
        const k = canonicalKey(o.name || '');
        if (k && !srcByKey.has(k)) srcByKey.set(k, o);
      }
    });
    const tgtByKey = new Map();
    for (const b of ik.rig.bones) {
      const k = canonicalKey(b.name || '');
      if (k && !tgtByKey.has(k)) tgtByKey.set(k, b);
    }

    // Translation scale: ratio of hip-to-head spans, so the clip keeps the rig's proportions
    let ratio = 1;
    const sH = srcByKey.get('hips');
    const sHd = srcByKey.get('head');
    const tH = tgtByKey.get('hips') || ik.rig.map.hips;
    const tHd = tgtByKey.get('head') || ik.rig.map.head;
    if (sH && sHd && tH && tHd) {
      sH.getWorldPosition(_rtV); const sBase = _rtV.y;
      sHd.getWorldPosition(_rtV); const sSpan = _rtV.y - sBase;
      tH.getWorldPosition(_rtV); const tBase = _rtV.y;
      tHd.getWorldPosition(_rtV); const tSpan = _rtV.y - tBase;
      if (Math.abs(sSpan) > 1e-4 && Math.abs(tSpan) > 1e-4) ratio = tSpan / sSpan;
    }

    const tracks = [];
    const matchedKeys = new Set();
    for (const tr of clip.tracks) {
      const dot = tr.name.lastIndexOf('.');
      if (dot < 0) continue;
      const prop = tr.name.slice(dot + 1);
      const key = canonicalKey(tr.name.slice(0, dot).split('/').pop());
      const src = srcByKey.get(key);
      const tgt = tgtByKey.get(key);
      if (!src || !tgt) continue;
      const n = tr.times.length;
      if (prop === 'quaternion') {
        // Keep the animated delta from the source rest pose and apply it on the target rest pose
        const restSrcInv = src.quaternion.clone().invert();
        const restTgt = ik.restQ.get(tgt) || tgt.quaternion.clone();
        const C = restTgt.clone().multiply(restSrcInv);
        const values = new Float32Array(n * 4);
        for (let i = 0; i < n; i++) {
          _rtQ.fromArray(tr.values, i * 4).premultiply(C).normalize();
          _rtQ.toArray(values, i * 4);
        }
        tracks.push({ bone: tgt, prop: 'quaternion', times: Float32Array.from(tr.times), values });
        matchedKeys.add(key);
      } else if (prop === 'position' && key === 'hips') {
        const values = new Float32Array(n * 3);
        for (let i = 0; i < n * 3; i++) values[i] = tr.values[i] * ratio;
        tracks.push({ bone: tgt, prop: 'position', times: Float32Array.from(tr.times), values });
        matchedKeys.add(key);
      }
    }
    if (!tracks.length) {
      throw new Error(`No joints matched (0 of ${srcByKey.size} clip joints found on this rig).`);
    }
    return {
      name: clip.name || 'Clip',
      duration: clip.duration,
      tracks,
      retargeted: true,
      matched: matchedKeys.size,
      sourceJoints: srcByKey.size,
      targetJoints: tgtByKey.size
    };
  }

  // Writes the retargeted clip into the rig at time t. Runs before the IK pass, so IK rides on top.
  function sampleRetargetedClip(clip, t) {
    if (!clip || !clip.tracks) return;
    const dur = clip.duration > 0 ? clip.duration : 0;
    const tt = dur > 0 ? ((t % dur) + dur) % dur : 0;
    for (const tr of clip.tracks) {
      const times = tr.times;
      const n = times.length;
      if (n === 0) continue;
      let i0 = 0, i1 = 0, a = 0;
      if (n > 1 && tt > times[0]) {
        if (tt >= times[n - 1]) {
          i0 = i1 = n - 1;
        } else {
          let lo = 0, hi = n - 1;
          while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (times[mid] <= tt) lo = mid; else hi = mid;
          }
          i0 = lo;
          i1 = hi;
          a = (tt - times[lo]) / Math.max(1e-6, times[hi] - times[lo]);
        }
      }
      if (tr.prop === 'quaternion') {
        _rtQ.fromArray(tr.values, i0 * 4);
        _rtQ2.fromArray(tr.values, i1 * 4);
        tr.bone.quaternion.copy(_rtQ.slerp(_rtQ2, a));
      } else {
        _rtV.fromArray(tr.values, i0 * 3);
        _rtV2.fromArray(tr.values, i1 * 3);
        tr.bone.position.copy(_rtV.lerp(_rtV2, a));
      }
      dirtyBones.add(tr.bone);
    }
  }

  // Optional Desktop Shift+Click IK Handle interaction
  const deskRay = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let deskGrabHandle = null;
  const deskPlane = new THREE.Plane();
  const deskHit = new THREE.Vector3();

  // Capture phase + stopImmediatePropagation: OrbitControls / TransformControls must not also react
  // to the same drag, otherwise the camera moves under the cursor and the limb "slips".
  renderer.domElement.addEventListener('pointerdown', (e) => {
    if (renderer.xr.isPresenting || !ikMode || e.button !== 0) return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    deskRay.setFromCamera(pointer, camera);
    const hit = findGrabHandle(deskRay.ray, null);
    if (hit) {
      e.stopImmediatePropagation();
      e.preventDefault();
      try { renderer.domElement.setPointerCapture(e.pointerId); } catch {}
      deskGrabHandle = hit.handle;
      const camDir = camera.getWorldDirection(_vE);
      deskPlane.setFromNormalAndCoplanarPoint(camDir.negate(), hit.point);
      beginGrab(deskGrabHandle, hit.point);
      onDesktopGrab?.(true);
    }
  }, true);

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
      onDesktopGrab?.(false);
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
    findDirectBodyGrab,
    beginGrab,
    moveGrab,
    endGrab,
    getCharacterBodyCapsules,
    collideVRHandWithCharacter,
    retargetGltfClip,
    sampleRetargetedClip,
    update
  };
}