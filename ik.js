import * as THREE from 'three';

/**
 * Character IK (Arms, Elbows, Knees, Feet, Head, Chest/Torso, Hips),
 * Singularity-Free Non-Twisting Limb Solver, Separate Part Springs,
 * Zero-Slide Planted Feet & 2-Phase Balance Recovery Stepping,
 * Any-Body-Part Realistic Grabbing & Lift,
 * Viewer Look-At, Facial Lip-Sync, & VSPLAT Engine Armature/Pose Bridge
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
    chest: 0xf472b6,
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
  // 1. Universal Bone / @viggle/splat-engine-three Armature+Pose Discovery
  // ------------------------------------------------------------------
  const BONE_NAME_HINT_RE = /(pelvis|hip|spine|chest|neck|head|clavicle|shoulder|upperarm|lowerarm|forearm|arm|hand|wrist|thigh|calf|shin|leg|knee|foot|ankle|toe|ball_[lr]|facial|jaw|lip|eyelid)/i;

  function isPlayCanvasNode(obj) {
    if (!obj || typeof obj !== 'object') return false;
    return (
      typeof obj.getLocalRotation === 'function' &&
      typeof obj.setLocalRotation === 'function'
    ) || (
      typeof obj.getWorldTransform === 'function' &&
      typeof obj.getLocalPosition === 'function'
    );
  }

  function readVec3(v, out) {
    if (!v) return false;
    if (typeof v.x === 'number') {
      out.set(v.x, v.y, v.z);
      return true;
    }
    if (Array.isArray(v) || ArrayBuffer.isView(v)) {
      out.set(v[0] || 0, v[1] || 0, v[2] || 0);
      return true;
    }
    return false;
  }

  function readQuat(q, out) {
    if (!q) return false;
    if (typeof q.x === 'number' && typeof q.w === 'number') {
      out.set(q.x, q.y, q.z, q.w).normalize();
      return true;
    }
    if (Array.isArray(q) || ArrayBuffer.isView(q)) {
      out.set(q[0] || 0, q[1] || 0, q[2] || 0, q[3] ?? 1).normalize();
      return true;
    }
    return false;
  }

  function writeQuatToTarget(target, q) {
    if (!target) return false;
    try {
      if (typeof target.set === 'function') {
        target.set(q.x, q.y, q.z, q.w);
        return true;
      }
      if ('x' in target && 'w' in target) {
        target.x = q.x; target.y = q.y; target.z = q.z; target.w = q.w;
        return true;
      }
      if (Array.isArray(target) || ArrayBuffer.isView(target)) {
        target[0] = q.x; target[1] = q.y; target[2] = q.z; target[3] = q.w;
        return true;
      }
    } catch {}
    return false;
  }

  function writeVec3ToTarget(target, v) {
    if (!target) return false;
    try {
      if (typeof target.set === 'function') {
        target.set(v.x, v.y, v.z);
        return true;
      }
      if ('x' in target && 'z' in target) {
        target.x = v.x; target.y = v.y; target.z = v.z;
        return true;
      }
      if (Array.isArray(target) || ArrayBuffer.isView(target)) {
        target[0] = v.x; target[1] = v.y; target[2] = v.z;
        return true;
      }
    } catch {}
    return false;
  }

  const _pcPos = new THREE.Vector3();
  const _pcQuat = new THREE.Quaternion();
  const _pcScale = new THREE.Vector3();
  const _pcMat = new THREE.Matrix4();

  function inspectEngineSkeleton(root) {
    const ch = root.character || root._character || null;
    const arm = ch?.armature || root.armature || null;
    const skel = arm?.skeleton || ch?.skeleton || null;
    const result = {
      ch,
      arm,
      skel,
      boneEntries: [] // { index, name, parentIndex, pcNode, restPos, restQuat, restScale, restMat }
    };

    if (!skel && !arm) return result;

    // Pattern A: skel.bones (array of bone descriptors or nodes)
    const rawBones = skel?.bones || skel?.joints || arm?.bones || arm?.joints;
    if (Array.isArray(rawBones) && rawBones.length > 0) {
      for (let i = 0; i < rawBones.length; i++) {
        const b = rawBones[i];
        if (!b || typeof b !== 'object') {
          const name = typeof b === 'string' ? b : (skel?.names?.[i] || `bone_${i}`);
          const parentIndex = typeof skel?.parents?.[i] === 'number' ? skel.parents[i] : -1;
          result.boneEntries.push({ index: i, name, parentIndex, pcNode: null });
          continue;
        }
        const name = b.name || skel?.names?.[i] || `bone_${i}`;
        let parentIndex = -1;
        if (typeof b.parentIndex === 'number') parentIndex = b.parentIndex;
        else if (typeof b.parent === 'number') parentIndex = b.parent;
        else if (b.parent && typeof b.parent === 'object') parentIndex = rawBones.indexOf(b.parent);
        else if (typeof skel?.parents?.[i] === 'number') parentIndex = skel.parents[i];

        const entry = {
          index: i,
          name,
          parentIndex,
          pcNode: isPlayCanvasNode(b) ? b : (isPlayCanvasNode(b.entity) ? b.entity : (isPlayCanvasNode(b.node) ? b.node : null)),
          restPos: new THREE.Vector3(0, 0, 0),
          restQuat: new THREE.Quaternion(),
          restScale: new THREE.Vector3(1, 1, 1)
        };

        // Read rest/bind transform from various possible Viggle skeleton formats
        const matRaw = b.restMatrix || b.bindMatrix || b.localBindMatrix || b.localMatrix || b.matrix;
        if (matRaw?.data && matRaw.data.length >= 16) {
          _pcMat.fromArray(matRaw.data);
          _pcMat.decompose(entry.restPos, entry.restQuat, entry.restScale);
        } else {
          readVec3(b.getLocalPosition?.() || b.localPosition || b.restPosition || b.position || b.translation, entry.restPos);
          readQuat(b.getLocalRotation?.() || b.localRotation || b.restRotation || b.rotation || b.quaternion, entry.restQuat);
          readVec3(b.getLocalScale?.() || b.localScale || b.restScale || b.scale, entry.restScale);
        }
        result.boneEntries.push(entry);
      }
      return result;
    }

    // Pattern B: parallel arrays on skel (names[], parents[], restPose / bindPose / localTranslations / localRotations)
    const names = skel?.names || skel?.boneNames || skel?.jointNames || arm?.names || arm?.boneNames;
    if (Array.isArray(names) && names.length > 0) {
      const parents = skel?.parents || skel?.parentIndices || arm?.parents || [];
      const rp = skel?.restPose || skel?.bindPose || skel?.rest || arm?.restPose;
      const trans = rp?.translations || rp?.positions || skel?.restTranslations || skel?.localTranslations;
      const rots = rp?.rotations || rp?.quaternions || skel?.restRotations || skel?.localRotations;
      const scales = rp?.scales || skel?.restScales || skel?.localScales;
      const mats = skel?.restMatrices || skel?.localBindMatrices || skel?.bindMatrices;

      for (let i = 0; i < names.length; i++) {
        const entry = {
          index: i,
          name: String(names[i]),
          parentIndex: typeof parents[i] === 'number' ? parents[i] : -1,
          pcNode: null,
          restPos: new THREE.Vector3(0, 0, 0),
          restQuat: new THREE.Quaternion(),
          restScale: new THREE.Vector3(1, 1, 1)
        };
        if (mats?.[i]?.data) {
          _pcMat.fromArray(mats[i].data);
          _pcMat.decompose(entry.restPos, entry.restQuat, entry.restScale);
        } else {
          if (trans?.[i]) readVec3(trans[i], entry.restPos);
          else if (typeof skel?.getRestPosition === 'function') readVec3(skel.getRestPosition(i), entry.restPos);
          if (rots?.[i]) readQuat(rots[i], entry.restQuat);
          else if (typeof skel?.getRestRotation === 'function') readQuat(skel.getRestRotation(i), entry.restQuat);
          if (scales?.[i]) readVec3(scales[i], entry.restScale);
        }
        result.boneEntries.push(entry);
      }
    }

    return result;
  }

  function collectAllBonesAndSkeletons(root) {
    const bones = [];
    const seenBones = new Set();
    const skeletons = new Set();
    const boneTextures = new Set();
    const pcNodesFound = new Set();
    const proxyBindings = []; // { index, name, proxyBone, pcNode }
    const visitedObjs = new Set();

    const addThreeBone = (b, forceName = null) => {
      if (!b || typeof b !== 'object' || seenBones.has(b)) return null;
      if (b.quaternion && b.position && (b.isObject3D || b.rotation)) {
        seenBones.add(b);
        if (forceName && !b.name) b.name = forceName;
        bones.push(b);
        return b;
      }
      return null;
    };

    const collectPCSubtree = (node) => {
      if (!node || typeof node !== 'object' || pcNodesFound.has(node)) return;
      if (!isPlayCanvasNode(node)) return;
      pcNodesFound.add(node);
      if (Array.isArray(node.children)) {
        for (const ch of node.children) collectPCSubtree(ch);
      }
    };

    const inspectContainer = (obj, depth = 0) => {
      if (!obj || typeof obj !== 'object' || visitedObjs.has(obj) || depth > 4) return;
      visitedObjs.add(obj);

      if (isPlayCanvasNode(obj)) collectPCSubtree(obj);
      if (obj.isSkeleton || (Array.isArray(obj.bones) && typeof obj.update === 'function')) {
        skeletons.add(obj);
        if (obj.boneTexture) boneTextures.add(obj.boneTexture);
      }
      if (obj.isDataTexture || obj.isTexture) {
        boneTextures.add(obj);
        return;
      }

      if (obj.entity && isPlayCanvasNode(obj.entity)) collectPCSubtree(obj.entity);
      if (obj.root && isPlayCanvasNode(obj.root)) collectPCSubtree(obj.root);

      const subKeys = ['character', '_character', 'armature', '_armature', 'skeleton', '_skeleton', 'pose', '_pose'];
      for (const k of subKeys) {
        if (obj[k] && typeof obj[k] === 'object') inspectContainer(obj[k], depth + 1);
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
        addThreeBone(o);
      }
    });

    const eng = inspectEngineSkeleton(root);
    let proxyRoot = null;

    if (bones.length === 0 && eng.boneEntries.length > 0) {
      proxyRoot = new THREE.Group();
      proxyRoot.name = '__IK_VSPLAT_PROXY_ROOT__';
      root.add(proxyRoot);

      const created = eng.boneEntries.map((entry) => {
        const pb = new THREE.Bone();
        pb.name = entry.name;
        if (entry.restPos) pb.position.copy(entry.restPos);
        if (entry.restQuat) pb.quaternion.copy(entry.restQuat);
        if (entry.restScale) pb.scale.copy(entry.restScale);
        return pb;
      });

      for (let i = 0; i < eng.boneEntries.length; i++) {
        const entry = eng.boneEntries[i];
        const pb = created[i];
        const pIdx = entry.parentIndex;
        if (pIdx >= 0 && pIdx < created.length && pIdx !== i) {
          created[pIdx].add(pb);
        } else {
          proxyRoot.add(pb);
        }
        addThreeBone(pb, pb.name);
        proxyBindings.push({
          index: entry.index,
          name: entry.name,
          proxyBone: pb,
          pcNode: entry.pcNode
        });
      }
      root.updateMatrixWorld(true);
    } else if (bones.length === 0 && pcNodesFound.size > 0) {
      proxyRoot = new THREE.Group();
      proxyRoot.name = '__IK_VSPLAT_PROXY_ROOT__';
      root.add(proxyRoot);

      const pcArr = Array.from(pcNodesFound);
      const pcToPB = new Map();
      for (let i = 0; i < pcArr.length; i++) {
        const n = pcArr[i];
        const pb = new THREE.Bone();
        pb.name = n.name || `pc_${i}`;
        if (readVec3(n.getLocalPosition?.() || n.localPosition, _pcPos)) pb.position.copy(_pcPos);
        if (readQuat(n.getLocalRotation?.() || n.localRotation, _pcQuat)) pb.quaternion.copy(_pcQuat);
        if (readVec3(n.getLocalScale?.() || n.localScale, _pcScale)) pb.scale.copy(_pcScale);
        pcToPB.set(n, pb);
        proxyBindings.push({ index: i, name: pb.name, proxyBone: pb, pcNode: n });
        addThreeBone(pb, pb.name);
      }
      for (const n of pcArr) {
        const pb = pcToPB.get(n);
        const parentPB = n.parent ? pcToPB.get(n.parent) : null;
        if (parentPB) parentPB.add(pb);
        else proxyRoot.add(pb);
      }
      root.updateMatrixWorld(true);
    }

    return {
      bones,
      skeletons: Array.from(skeletons),
      boneTextures: Array.from(boneTextures),
      proxyRoot,
      proxyBindings,
      ch: eng.ch,
      arm: eng.arm,
      skel: eng.skel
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
    const collected = collectAllBonesAndSkeletons(root);
    const { bones } = collected;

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
    else rigSummary = 'Proxy Capsule Rig';

    return {
      ...collected,
      map,
      morphMeshes,
      hasFaceBones,
      hasMorphs,
      hasLegs,
      rigSummary
    };
  }

  // ------------------------------------------------------------------
  // 2. Attach / Detach Character & VSPLAT Pose/Skin Bridge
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
      grabOffset: new THREE.Vector3(),
      carryOffset: new THREE.Vector3(),
      hasCarryOffset: false,
      weight: 0
    };
  }

  const dirtyBones = new Set();

  function readTransformFromEnginePose(pose, binding) {
    if (!pose || !binding) return;
    const { index, name, proxyBone, pcNode } = binding;
    if (pcNode) {
      if (readVec3(pcNode.getLocalPosition?.() || pcNode.localPosition, _pcPos)) proxyBone.position.copy(_pcPos);
      if (readQuat(pcNode.getLocalRotation?.() || pcNode.localRotation, _pcQuat)) proxyBone.quaternion.copy(_pcQuat);
      if (readVec3(pcNode.getLocalScale?.() || pcNode.localScale, _pcScale)) proxyBone.scale.copy(_pcScale);
      return;
    }

    const rSrc = pose.rotations?.[index] || pose.quaternions?.[index] || pose.locals?.[index]?.rotation ||
      pose.bones?.[index]?.rotation || pose.getRotation?.(index) || pose[name]?.rotation;
    if (rSrc) readQuat(rSrc, proxyBone.quaternion);

    const pSrc = pose.translations?.[index] || pose.positions?.[index] || pose.locals?.[index]?.position ||
      pose.bones?.[index]?.position || pose.getPosition?.(index) || pose[name]?.position;
    if (pSrc) readVec3(pSrc, proxyBone.position);
  }

  function writeTransformToEnginePose(pose, binding, writePos) {
    if (!binding) return;
    const { index, name, proxyBone, pcNode } = binding;
    const q = proxyBone.quaternion;
    const p = proxyBone.position;

    if (pcNode) {
      try {
        if (typeof pcNode.setLocalRotation === 'function') pcNode.setLocalRotation(q.x, q.y, q.z, q.w);
        else writeQuatToTarget(pcNode.localRotation, q);
        if (writePos) {
          if (typeof pcNode.setLocalPosition === 'function') pcNode.setLocalPosition(p.x, p.y, p.z);
          else writeVec3ToTarget(pcNode.localPosition, p);
        }
        if ('_dirtyLocal' in pcNode) pcNode._dirtyLocal = true;
      } catch {}
    }

    if (!pose) return;
    if (pose.rotations?.[index]) writeQuatToTarget(pose.rotations[index], q);
    else if (pose.quaternions?.[index]) writeQuatToTarget(pose.quaternions[index], q);
    else if (pose.locals?.[index]?.rotation) writeQuatToTarget(pose.locals[index].rotation, q);
    else if (pose.bones?.[index]?.rotation) writeQuatToTarget(pose.bones[index].rotation, q);
    else if (typeof pose.setRotation === 'function') {
      try { pose.setRotation(index, q); } catch {}
    } else if (pose[name]?.rotation) writeQuatToTarget(pose[name].rotation, q);

    if (writePos) {
      if (pose.translations?.[index]) writeVec3ToTarget(pose.translations[index], p);
      else if (pose.positions?.[index]) writeVec3ToTarget(pose.positions[index], p);
      else if (pose.locals?.[index]?.position) writeVec3ToTarget(pose.locals[index].position, p);
      else if (pose.bones?.[index]?.position) writeVec3ToTarget(pose.bones[index].position, p);
      else if (typeof pose.setPosition === 'function') {
        try { pose.setPosition(index, p); } catch {}
      }
    }
  }

  function syncProxyFromEngine(item) {
    const ik = item?.ik;
    if (!ik || !ik.rig.proxyBindings.length) return;
    const ch = ik.rig.ch;
    const pose = ik.lastEnginePose || ch?.pose || ch?._pose || ik.rig.arm?.pose || null;

    for (let i = 0; i < ik.rig.proxyBindings.length; i++) {
      readTransformFromEnginePose(pose, ik.rig.proxyBindings[i]);
    }
    item.object.updateMatrixWorld(true);
  }

  function flushVSplatSkinning(item) {
    const obj = item.object;
    const ik = item.ik;
    if (!obj || !ik || ik._isFlushingSkin) return;

    const isSplat = item.type === 'VSPLAT';
    const bonesToPush = isSplat
      ? ik.rig.bones.filter((b) => dirtyBones.has(b))
      : ik.rig.bones;

    if (isSplat && bonesToPush.length === 0) return;

    ik._isFlushingSkin = true;
    try {
      for (const b of bonesToPush) {
        if (b.matrixAutoUpdate === false && typeof b.updateMatrix === 'function') b.updateMatrix();
        b.matrixWorldNeedsUpdate = true;
      }
      obj.updateMatrixWorld(true);

      const ch = ik.rig.ch;
      const arm = ik.rig.arm;
      const pose = ik.lastEnginePose || ch?.pose || ch?._pose || arm?.pose || null;
      const hipBone = ik.rig.map.hips;

      if (ik.rig.proxyBindings.length) {
        const boneSet = new Set(bonesToPush);
        for (const binding of ik.rig.proxyBindings) {
          if (boneSet.has(binding.proxyBone)) {
            writeTransformToEnginePose(pose, binding, binding.proxyBone === hipBone);
          }
        }
      }

      if (arm) {
        try { arm.update?.(); } catch {}
        try { arm.updateMatrices?.(); } catch {}
      }

      if (ik.origChSkin && pose) {
        try { ik.origChSkin(pose); } catch {}
      } else if (ch && typeof ch.skin === 'function' && pose) {
        try { ch.skin(pose); } catch {}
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
    } finally {
      if (isSplat) {
        for (const b of bonesToPush) dirtyBones.delete(b);
      }
      ik._isFlushingSkin = false;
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
    if (rig.map.chest || rig.map.spine) handles.chest = createHandle(item, 'chest');
    if (rig.map.hips) handles.hips = createHandle(item, 'hips');

    // Fallback interactive torso handle for unrigged VSPLAT splats
    if (Object.keys(handles).length === 0) {
      handles.chest = createHandle(item, 'chest');
      handles.head = createHandle(item, 'head');
    }

    const ikState = {
      rig,
      rigSummary: rig.rigSummary,
      handles,
      charLocalFwd,
      headLocalFwd,
      speech: { open: 0, wide: 0, pucker: 0, energy: 0 },
      animActive: false,
      _isFlushingSkin: false,
      lastEnginePose: null,
      origChSkin: null,

      headSpring: { disp: new THREE.Vector3(), vel: new THREE.Vector3() },
      torsoSpring: { disp: new THREE.Vector3(), vel: new THREE.Vector3() },
      torsoPullLean: new THREE.Vector2(0, 0),
      hipDisp: new THREE.Vector2(0, 0),
      hipVel: new THREE.Vector2(0, 0),
      liftOffsetY: 0,
      liftVelY: 0,

      feetLocked: false,
      plantedFootL: new THREE.Vector3(),
      plantedFootR: new THREE.Vector3(),

      smoothedPoleL: new THREE.Vector3(),
      smoothedPoleR: new THREE.Vector3(),
      hasPoleL: false,
      hasPoleR: false,

      prevForeRoll: { left: 0, right: 0 },
      hasForeRoll: { left: false, right: false },

      pushAccum: new THREE.Vector2(0, 0),
      lastStepMs: 0,
      lastStepSide: 'right',
      balanceStep: {
        active: false,
        phase: 0, // 0 = stepping foot 1, 1 = trailing foot catch-up
        t: 0,
        dur: 0.24,
        side: 'left',
        startRoot: new THREE.Vector3(),
        midRoot: new THREE.Vector3(),
        targetRoot: new THREE.Vector3(),
        startFoot1: new THREE.Vector3(),
        targetFoot1: new THREE.Vector3(),
        startFoot2: new THREE.Vector3(),
        targetFoot2: new THREE.Vector3()
      },

      handTouchTimer: { left: 0, right: 0 },
      kneeTouchTimer: { left: 0, right: 0 },
      touchAnchor: {
        leftArm: { anchor: new THREE.Vector3(), offset: new THREE.Vector3(), live: false },
        rightArm: { anchor: new THREE.Vector3(), offset: new THREE.Vector3(), live: false },
        leftLeg: { anchor: new THREE.Vector3(), offset: new THREE.Vector3(), live: false },
        rightLeg: { anchor: new THREE.Vector3(), offset: new THREE.Vector3(), live: false }
      },

      blinkTimer: 1.5 + Math.random() * 2.5,
      blinkAmount: 0,
      talkPhase: Math.random() * 6.28
    };

    item.ik = ikState;

    if (item.type === 'VSPLAT') {
      const ch = rig.ch;
      const arm = rig.arm;
      const skel = rig.skel;
      console.log('[VSPLAT Inspect]', item.name, {
        objKeys: Object.keys(item.object || {}),
        chKeys: ch ? Object.keys(ch) : null,
        armKeys: arm ? Object.keys(arm) : null,
        skelKeys: skel ? Object.keys(skel) : null,
        bonesMapped: rig.bones.length,
        handles: Object.keys(handles)
      });

      if (ch && typeof ch.skin === 'function' && !ch._ikSkinHooked) {
        const origSkin = ch.skin.bind(ch);
        ikState.origChSkin = origSkin;
        ch._ikSkinHooked = true;
        ch.skin = (...args) => {
          if (args[0] && typeof args[0] === 'object') {
            ikState.lastEnginePose = args[0];
          }
          if (!ikState._isFlushingSkin && item.ik) {
            // Apply IK onto the Pose argument right before Viggle skins the splats
            syncProxyFromEngine(item);
            applyCharacterPose(item, false, 0.016);
            if (args[0] && ikState.rig.proxyBindings.length) {
              const hipBone = ikState.rig.map.hips;
              for (const binding of ikState.rig.proxyBindings) {
                if (dirtyBones.has(binding.proxyBone)) {
                  writeTransformToEnginePose(args[0], binding, binding.proxyBone === hipBone);
                  dirtyBones.delete(binding.proxyBone);
                }
              }
            }
          }
          return origSkin(...args);
        };
      }
    } else {
      console.log(`[IK Rig] ${item.name}:`, rig.rigSummary, 'Handles:', Object.keys(handles));
    }
  }

  function detachCharacter(item) {
    if (!item?.ik) return;
    if (item.ik.rig.proxyRoot && item.ik.rig.proxyRoot.parent) {
      item.ik.rig.proxyRoot.parent.remove(item.ik.rig.proxyRoot);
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

  function commitBoneTransform(bone) {
    dirtyBones.add(bone);
    if (bone.matrixAutoUpdate === false && typeof bone.updateMatrix === 'function') {
      bone.updateMatrix();
    }
    bone.matrixWorldNeedsUpdate = true;
    bone.updateMatrixWorld(true);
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
  // 4. Zero-Slide Planted Feet & 2-Phase Balance Step Recovery
  // ------------------------------------------------------------------
  function lockFeetNow(item) {
    const ik = item?.ik;
    if (!ik || ik.feetLocked || !ik.rig.hasLegs) return;
    const m = ik.rig.map;
    const scale = Math.max(0.05, item.object.scale.x);
    item.object.updateMatrixWorld(true);
    if (m.leftFoot) {
      m.leftFoot.getWorldPosition(ik.plantedFootL);
      const fy = getFloorYAt ? getFloorYAt(ik.plantedFootL.x, ik.plantedFootL.z) : item.object.position.y;
      ik.plantedFootL.y = Math.max(fy + 0.025 * scale, ik.plantedFootL.y);
    }
    if (m.rightFoot) {
      m.rightFoot.getWorldPosition(ik.plantedFootR);
      const fy = getFloorYAt ? getFloorYAt(ik.plantedFootR.x, ik.plantedFootR.z) : item.object.position.y;
      ik.plantedFootR.y = Math.max(fy + 0.025 * scale, ik.plantedFootR.y);
    }
    ik.feetLocked = true;
  }

  function triggerBalanceStep(item, dirX, dirZ, stepDist = 0.24) {
    const ik = item?.ik;
    // If character has no leg bones (e.g. unrigged splat), NEVER slide root across the floor!
    if (!ik || !ik.rig.hasLegs) return false;

    const now = performance.now();
    if (ik.balanceStep.active || (now - ik.lastStepMs) < 480) return false;

    const len = Math.hypot(dirX, dirZ);
    if (len < 1e-4) return false;
    const nx = dirX / len;
    const nz = dirZ / len;
    const scale = Math.max(0.1, item.object.scale.x);
    const clampedStep = THREE.MathUtils.clamp(stepDist, 0.16 * scale, 0.26 * scale);

    const curPos = item.object.position;
    const desired = new THREE.Vector3(curPos.x + nx * clampedStep, curPos.y, curPos.z + nz * clampedStep);
    const bs = ik.balanceStep;
    bs.startRoot.copy(curPos);
    if (clampAndMoveItem) {
      clampAndMoveItem(item, desired, true);
      bs.targetRoot.copy(item.object.position);
      item.object.position.copy(bs.startRoot);
    } else {
      bs.targetRoot.copy(desired);
    }

    const totalMove = bs.startRoot.distanceTo(bs.targetRoot);
    if (totalMove < 0.05 * scale) return false;

    bs.midRoot.lerpVectors(bs.startRoot, bs.targetRoot, 0.5);
    ik.lastStepSide = ik.lastStepSide === 'left' ? 'right' : 'left';
    bs.side = ik.lastStepSide;
    bs.active = true;
    bs.phase = 0;
    bs.t = 0;
    bs.dur = 0.22;
    ik.lastStepMs = now;

    lockFeetNow(item);
    const deltaVec = bs.targetRoot.clone().sub(bs.startRoot);
    if (bs.side === 'left') {
      bs.startFoot1.copy(ik.plantedFootL);
      bs.targetFoot1.copy(ik.plantedFootL).add(deltaVec);
      bs.startFoot2.copy(ik.plantedFootR);
      bs.targetFoot2.copy(ik.plantedFootR).add(deltaVec);
    } else {
      bs.startFoot1.copy(ik.plantedFootR);
      bs.targetFoot1.copy(ik.plantedFootR).add(deltaVec);
      bs.startFoot2.copy(ik.plantedFootL);
      bs.targetFoot2.copy(ik.plantedFootL).add(deltaVec);
    }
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
  // 6. Full Post-Animation Character Pose Pass (Zero-Slide Feet + IK)
  // ------------------------------------------------------------------
  function applyCharacterPose(item, shouldFlushSkin = true, dt = 0.016) {
    const ik = item.ik;
    if (!ik) return;
    const m = ik.rig.map;
    const scale = Math.max(0.05, item.object.scale.x);

    const limbAnimCap = ik.animActive ? 0.85 : 0.98;
    const lookAnimCap = ik.animActive ? 0.80 : 0.92;

    item.object.updateMatrixWorld(true);
    getCharacterAxes(item);

    const hasLegL = !!(m.leftThigh && m.leftCalf && m.leftFoot);
    const hasLegR = !!(m.rightThigh && m.rightCalf && m.rightFoot);
    if (hasLegL) {
      m.leftFoot.getWorldPosition(_footLPos);
      const fy = getFloorYAt ? getFloorYAt(_footLPos.x, _footLPos.z) : item.object.position.y;
      _footLPos.y = Math.max(fy + 0.025 * scale, _footLPos.y);
    }
    if (hasLegR) {
      m.rightFoot.getWorldPosition(_footRPos);
      const fy = getFloorYAt ? getFloorYAt(_footRPos.x, _footRPos.z) : item.object.position.y;
      _footRPos.y = Math.max(fy + 0.025 * scale, _footRPos.y);
    }

    const dispMag = ik.hipDisp.length();
    const leanMag = ik.torsoPullLean.length();
    const torsoMag = ik.torsoSpring.disp.length();
    const anyBalanceLoad = dispMag > 0.001 || leanMag > 0.003 || torsoMag > 0.003;

    if (anyBalanceLoad && !ik.balanceStep.active && ik.liftOffsetY < 0.02 * scale) {
      lockFeetNow(item);
    } else if (!anyBalanceLoad && !ik.balanceStep.active) {
      ik.feetLocked = false;
    }

    // A) Lift + Hip Sway + Independent Torso Spring
    if (m.hips && (dispMag > 0.001 || ik.liftOffsetY > 0.001)) {
      const dipY = ik.liftOffsetY > 0.001 ? ik.liftOffsetY : -Math.min(0.07 * scale, dispMag * 0.22);
      _vA.set(ik.hipDisp.x, dipY, ik.hipDisp.y);
      if (m.hips.parent) {
        m.hips.parent.getWorldQuaternion(_qParent);
        const parentScale = m.hips.parent.getWorldScale(_vB);
        _vA.applyQuaternion(_qParent.invert());
        _vA.divide(parentScale);
      }
      m.hips.position.add(_vA);
      commitBoneTransform(m.hips);
    }

    if (torsoMag > 0.002 || dispMag > 0.002 || leanMag > 0.002) {
      const totalLeanX = THREE.MathUtils.clamp(ik.torsoSpring.disp.x + ik.torsoPullLean.x - ik.hipDisp.x * 0.45, -0.58, 0.58);
      const totalLeanZ = THREE.MathUtils.clamp(ik.torsoSpring.disp.z + ik.torsoPullLean.y - ik.hipDisp.y * 0.45, -0.58, 0.58);
      _vD.copy(_up).add(new THREE.Vector3(totalLeanX, 0, totalLeanZ)).normalize();
      if (m.spine) applyWorldSwingToBone(m.spine, _up, _vD, ik.animActive ? 0.52 : 0.72);
      if (m.chest) applyWorldSwingToBone(m.chest, _up, _vD, ik.animActive ? 0.46 : 0.66);
    }

    // B) 2-Phase Balance Step Arc OR Planted-Foot Lock (ZERO ice-skating!)
    const bs = ik.balanceStep;
    const lf = ik.handles.leftFoot;
    const lk = ik.handles.leftKnee;
    const rf = ik.handles.rightFoot;
    const rk = ik.handles.rightKnee;

    if (bs.active && hasLegL && hasLegR) {
      const tau = THREE.MathUtils.clamp(bs.t / bs.dur, 0, 1);
      const liftArc = Math.sin(tau * Math.PI) * 0.095 * scale;
      if (bs.phase === 0) {
        // Phase 0: Step foot 1 forward while foot 2 stays 100% glued to floor
        if (bs.side === 'left') {
          _vA.lerpVectors(bs.startFoot1, bs.targetFoot1, tau);
          _vA.y += liftArc;
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, _vA, 1.0, null, true, true, dt);
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, bs.startFoot2, 1.0, null, true, false, dt);
        } else {
          _vA.lerpVectors(bs.startFoot1, bs.targetFoot1, tau);
          _vA.y += liftArc;
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, _vA, 1.0, null, true, false, dt);
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, bs.startFoot2, 1.0, null, true, true, dt);
        }
      } else {
        // Phase 1: Foot 1 is now planted, trailing foot 2 lifts & steps to catch up
        if (bs.side === 'left') {
          _vA.lerpVectors(bs.startFoot2, bs.targetFoot2, tau);
          _vA.y += liftArc * 0.85;
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, bs.targetFoot1, 1.0, null, true, true, dt);
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, _vA, 1.0, null, true, false, dt);
        } else {
          _vA.lerpVectors(bs.startFoot2, bs.targetFoot2, tau);
          _vA.y += liftArc * 0.85;
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, bs.targetFoot1, 1.0, null, true, false, dt);
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, _vA, 1.0, null, true, true, dt);
        }
      }
    } else {
      if (hasLegL) {
        if (lf && (lf.weight > 0.005 || (lk && lk.weight > 0.005))) {
          const w = Math.min(limbAnimCap, Math.max(lf.weight, (lk?.weight || 0) * 0.85));
          let tgt = _footLPos;
          if (lf.weight > 0.005) {
            tgt = lf.target;
          } else if (lk?.grabbed && lk.hasCarryOffset) {
            tgt = _vA.copy(lk.target).add(lk.carryOffset);
            const fy = getFloorYAt ? getFloorYAt(tgt.x, tgt.z) : item.object.position.y;
            tgt.y = Math.max(fy + 0.025 * scale, tgt.y);
          } else if (ik.feetLocked) {
            tgt = ik.plantedFootL;
          }
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, tgt, w, lk, true, true, dt);
        } else if (ik.feetLocked && ik.liftOffsetY < 0.02 * scale) {
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, ik.plantedFootL, ik.animActive ? 0.94 : 1.0, null, true, true, dt);
        } else if (ik.liftOffsetY > 0.03 * scale) {
          _vA.copy(_footLPos).addScaledVector(_charFwd, -0.06 * scale);
          _vA.y = item.object.position.y + ik.liftOffsetY * 0.86;
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, _vA, 0.75, null, true, true, dt);
        }
      }

      if (hasLegR) {
        if (rf && (rf.weight > 0.005 || (rk && rk.weight > 0.005))) {
          const w = Math.min(limbAnimCap, Math.max(rf.weight, (rk?.weight || 0) * 0.85));
          let tgt = _footRPos;
          if (rf.weight > 0.005) {
            tgt = rf.target;
          } else if (rk?.grabbed && rk.hasCarryOffset) {
            tgt = _vB.copy(rk.target).add(rk.carryOffset);
            const fy = getFloorYAt ? getFloorYAt(tgt.x, tgt.z) : item.object.position.y;
            tgt.y = Math.max(fy + 0.025 * scale, tgt.y);
          } else if (ik.feetLocked) {
            tgt = ik.plantedFootR;
          }
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, tgt, w, rk, true, false, dt);
        } else if (ik.feetLocked && ik.liftOffsetY < 0.02 * scale) {
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, ik.plantedFootR, ik.animActive ? 0.94 : 1.0, null, true, false, dt);
        } else if (ik.liftOffsetY > 0.03 * scale) {
          _vB.copy(_footRPos).addScaledVector(_charFwd, -0.08 * scale);
          _vB.y = item.object.position.y + ik.liftOffsetY * 0.82;
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, _vB, 0.75, null, true, false, dt);
        }
      }
    }

    // C) Independent Head Spring + Viewer Look-At OR Grabbed Head
    const headHandle = ik.handles.head;
    if (m.head) {
      m.head.getWorldQuaternion(_qWorld);
      _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();

      if (headHandle && headHandle.weight > 0.01) {
        m.head.getWorldPosition(_vA);
        _vB.subVectors(headHandle.target, _vA);
        if (_vB.lengthSq() > 1e-4) {
          _vB.normalize();
          if (m.neck) applyWorldSwingToBone(m.neck, _curHeadFwd, _vB, headHandle.weight * 0.44);
          m.head.getWorldQuaternion(_qWorld);
          _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();
          applyWorldSwingToBone(m.head, _curHeadFwd, _vB, headHandle.weight * 0.84);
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

    // D) Left & Right Arm 2-Bone IK
    const lh = ik.handles.leftHand;
    const le = ik.handles.leftElbow;
    if (lh && (lh.weight > 0.005 || (le && le.weight > 0.005))) {
      const w = Math.min(limbAnimCap, Math.max(lh.weight, (le?.weight || 0) * 0.85));
      if (!lh.grabbed && le && le.grabbed) {
        if (le.hasCarryOffset) lh.target.copy(le.target).add(le.carryOffset);
        else m.leftHand.getWorldPosition(lh.target);
      }
      solveTwoBoneLimb(item, m.leftUpperArm, m.leftForeArm, m.leftHand, lh.target, w, le, false, true, dt);
    }

    const rh = ik.handles.rightHand;
    const re = ik.handles.rightElbow;
    if (rh && (rh.weight > 0.005 || (re && re.weight > 0.005))) {
      const w = Math.min(limbAnimCap, Math.max(rh.weight, (re?.weight || 0) * 0.85));
      if (!rh.grabbed && re && re.grabbed) {
        if (re.hasCarryOffset) rh.target.copy(re.target).add(re.carryOffset);
        else m.rightHand.getWorldPosition(rh.target);
      }
      solveTwoBoneLimb(item, m.rightUpperArm, m.rightForeArm, m.rightHand, rh.target, w, re, false, false, dt);
    }

    // E) Facial Lip-Sync & Blink
    applyFacialLipSync(item);

    if (shouldFlushSkin) {
      flushVSplatSkinning(item);
    }
  }

  // ------------------------------------------------------------------
  // 7. Separate Per-Part Spring Physics, 2-Phase Step Recovery & Visuals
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

    ik.pushAccum.multiplyScalar(Math.exp(-5.5 * dt));

    stepSpring3(ik.headSpring.disp, ik.headSpring.vel, 85.0, 13.5, dt, 0.55);
    stepSpring3(ik.torsoSpring.disp, ik.torsoSpring.vel, 62.0, 11.5, dt, 0.42);

    const bs = ik.balanceStep;
    if (bs.active) {
      bs.t += dt;
      const tau = THREE.MathUtils.clamp(bs.t / bs.dur, 0, 1);
      const s = tau * tau * tau * (10 + tau * (-15 + 6 * tau));
      if (bs.phase === 0) {
        item.object.position.lerpVectors(bs.startRoot, bs.midRoot, s);
        if (tau >= 1) {
          bs.phase = 1;
          bs.t = 0;
          bs.dur = 0.20;
        }
      } else {
        item.object.position.lerpVectors(bs.midRoot, bs.targetRoot, s);
        if (tau >= 1) {
          bs.active = false;
          item.object.position.copy(bs.targetRoot);
          if (bs.side === 'left') {
            ik.plantedFootL.copy(bs.targetFoot1);
            ik.plantedFootR.copy(bs.targetFoot2);
          } else {
            ik.plantedFootR.copy(bs.targetFoot1);
            ik.plantedFootL.copy(bs.targetFoot2);
          }
          ik.hipDisp.multiplyScalar(0.20);
          ik.hipVel.multiplyScalar(0.20);
        }
      }
    }

    for (const [part, h] of Object.entries(ik.handles)) {
      const touched =
        (part === 'leftHand' && ik.handTouchTimer.left > 0) ||
        (part === 'rightHand' && ik.handTouchTimer.right > 0) ||
        (part === 'leftKnee' && ik.kneeTouchTimer.left > 0) ||
        (part === 'rightKnee' && ik.kneeTouchTimer.right > 0);

      if (h.grabbed || touched) {
        h.weight = THREE.MathUtils.lerp(h.weight, touched ? 0.88 : 1.0, 1 - Math.exp(-20 * dt));
      } else {
        h.weight = THREE.MathUtils.lerp(h.weight, 0.0, 1 - Math.exp(-5.0 * dt));
        if (h.weight < 0.003) h.weight = 0;
      }
    }

    const anyPullGrab =
      ik.handles.leftHand?.grabbed || ik.handles.rightHand?.grabbed ||
      ik.handles.leftElbow?.grabbed || ik.handles.rightElbow?.grabbed ||
      ik.handles.chest?.grabbed || ik.handles.hips?.grabbed || ik.handles.head?.grabbed;

    if (!anyPullGrab) {
      ik.torsoPullLean.lerp(_vE.set(0, 0), 1 - Math.exp(-7.0 * dt));
      if (ik.liftOffsetY > 0.001 || Math.abs(ik.liftVelY) > 0.001) {
        ik.liftVelY -= 9.81 * scale * dt;
        ik.liftOffsetY += ik.liftVelY * dt;
        if (ik.liftOffsetY <= 0) {
          ik.liftOffsetY = 0;
          ik.liftVelY = 0;
        }
      }
    }

    const hipsGrabbed = ik.handles.hips?.grabbed || ik.handles.chest?.grabbed;
    if (!hipsGrabbed) {
      const stiffness = 46.0;
      const damping = 9.5;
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

    const maxSway = 0.085 * scale;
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
      chest: m.chest || m.spine,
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
      syncProxyFromEngine(item);
      stepCharacterPhysics(item, dt);

      if (item.object.visible) {
        applyCharacterPose(item, true, dt);
      }

      updateHandleVisuals(item);
    }
  }

  // ------------------------------------------------------------------
  // 8. Character Collision Capsules & Zero-Slide Hand Push Response
  // ------------------------------------------------------------------
  const _capA = new THREE.Vector3();
  const _capB = new THREE.Vector3();

  function getCharacterBodyCapsules(item) {
    const out = [];
    if (!item?.ik || !item.object.visible || item.classification !== 'character') return out;
    syncProxyFromEngine(item);
    const m = item.ik.rig.map;
    const s = Math.max(0.1, item.object.scale.x);

    const addSeg = (part, b1, b2, r, grabPart = null) => {
      if (!b1 || !b2) return;
      b1.getWorldPosition(_capA);
      b2.getWorldPosition(_capB);
      out.push({ item, part, grabPart: grabPart || part, a: _capA.clone(), b: _capB.clone(), r: r * s });
    };

    if (m.hips && m.chest) addSeg('torso', m.hips, m.chest, 0.145, 'chest');
    else if (m.hips && m.spine) addSeg('torso', m.hips, m.spine, 0.145, 'chest');

    if (m.head) {
      m.head.getWorldPosition(_capA);
      _capB.copy(_capA);
      _capB.y += 0.14 * s;
      out.push({ item, part: 'head', grabPart: 'head', a: _capA.clone(), b: _capB.clone(), r: 0.115 * s });
    }
    addSeg('leftArm', m.leftUpperArm, m.leftForeArm, 0.060, 'leftElbow');
    addSeg('leftArm', m.leftForeArm, m.leftHand, 0.055, 'leftHand');
    addSeg('rightArm', m.rightUpperArm, m.rightForeArm, 0.060, 'rightElbow');
    addSeg('rightArm', m.rightForeArm, m.rightHand, 0.055, 'rightHand');
    addSeg('leftLeg', m.leftThigh, m.leftCalf, 0.078, 'leftKnee');
    addSeg('leftLeg', m.leftCalf, m.leftFoot, 0.065, 'leftFoot');
    addSeg('rightLeg', m.rightThigh, m.rightCalf, 0.078, 'rightKnee');
    addSeg('rightLeg', m.rightCalf, m.rightFoot, 0.065, 'rightFoot');

    if (out.length === 0) {
      const p = item.object.position;
      out.push({
        item, part: 'torso', grabPart: 'chest',
        a: new THREE.Vector3(p.x, p.y + 0.25 * s, p.z),
        b: new THREE.Vector3(p.x, p.y + 1.55 * s, p.z),
        r: 0.25 * s
      });
    }
    return out;
  }

  const _pushVec = new THREE.Vector3();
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

    if (contactNormal) {
      _touchNormal.copy(contactNormal).negate().multiplyScalar(Math.max(0.010, pen * 1.35));
      _pushVec.copy(_touchNormal).addScaledVector(handDelta, 1.35);
    } else {
      _touchNormal.set(0, 0, 0);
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
      getCharacterAxes(item);
      const rDot = _pushVec.dot(_charRight);
      const fDot = _pushVec.dot(_charFwd);
      ik.headSpring.vel.x = THREE.MathUtils.clamp(ik.headSpring.vel.x + rDot * 38.0, -4.5, 4.5);
      ik.headSpring.vel.y = THREE.MathUtils.clamp(ik.headSpring.vel.y + (fDot * 22.0 + _pushVec.y * 28.0), -4.0, 4.0);
      if (speed > 0.95) {
        lockFeetNow(item);
        ik.torsoSpring.vel.x += _pushVec.x * 16.0;
        ik.torsoSpring.vel.z += _pushVec.z * 16.0;
      }
    } else if (part === 'torso') {
      // Lock BOTH feet to exact floor coordinates — zero floor sliding!
      lockFeetNow(item);

      ik.torsoSpring.vel.x = THREE.MathUtils.clamp(ik.torsoSpring.vel.x + _pushVec.x * 24.0, -3.8, 3.8);
      ik.torsoSpring.vel.z = THREE.MathUtils.clamp(ik.torsoSpring.vel.z + _pushVec.z * 24.0, -3.8, 3.8);

      const intoDot = contactNormal ? Math.max(0, -handVel.dot(contactNormal)) : speed;
      if (intoDot > 0.20) {
        ik.hipVel.x += handVel.x * 2.8 * dt;
        ik.hipVel.y += handVel.z * 2.8 * dt;
        ik.pushAccum.x += handVel.x * dt * 0.75;
        ik.pushAccum.y += handVel.z * dt * 0.75;

        // Only step back on a REAL firm shove (gentle pushes keep feet nailed to the floor!)
        const accumMag = ik.pushAccum.length();
        if (intoDot > 1.15 || (intoDot > 0.60 && accumMag > 0.16 * scale)) {
          const sx = intoDot > 1.15 ? handVel.x : ik.pushAccum.x;
          const sz = intoDot > 1.15 ? handVel.z : ik.pushAccum.y;
          if (triggerBalanceStep(item, sx, sz, Math.min(0.26 * scale, (0.17 + intoDot * 0.06) * scale))) {
            ik.pushAccum.set(0, 0);
          }
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // 9. Universal Any-Body-Part Grabbing (Capsules + Bones + Offset Lock)
  // ------------------------------------------------------------------
  const _pt = new THREE.Vector3();
  const _closest = new THREE.Vector3();
  const _segA = new THREE.Vector3();
  const _segB = new THREE.Vector3();
  const _segDir = new THREE.Vector3();

  function closestPointOnSegment(p, a, b, out) {
    _segDir.subVectors(b, a);
    const l2 = _segDir.lengthSq();
    if (l2 < 1e-8) return out.copy(a);
    const t = THREE.MathUtils.clamp(_pt.subVectors(p, a).dot(_segDir) / l2, 0, 1);
    return out.copy(a).addScaledVector(_segDir, t);
  }

  function findDirectBodyGrab(worldPos, ray = null) {
    if (!worldPos && !ray) return null;
    let best = null;
    let bestScore = Infinity;

    for (const item of getItems()) {
      if (!item.ik || !item.object.visible || item.classification !== 'character') continue;
      syncProxyFromEngine(item);
      const scale = Math.max(0.1, item.object.scale.x);
      const m = item.ik.rig.map;
      const h = item.ik.handles;

      const segments = [];
      const pushSeg = (part, b1, b2, r, bias = 0) => {
        if (!b1 || !h[part]) return;
        b1.getWorldPosition(_segA);
        if (b2) b2.getWorldPosition(_segB);
        else _segB.copy(_segA);
        segments.push({ handle: h[part], bone: b1, a: _segA.clone(), b: _segB.clone(), r: r * scale, bias });
      };

      pushSeg('leftHand', m.leftHand, m.leftForeArm, 0.14, -0.02);
      pushSeg('rightHand', m.rightHand, m.rightForeArm, 0.14, -0.02);
      pushSeg('leftElbow', m.leftForeArm, m.leftUpperArm, 0.12, 0);
      pushSeg('rightElbow', m.rightForeArm, m.rightUpperArm, 0.12, 0);
      if (m.leftShoulder) pushSeg('chest', m.leftShoulder, m.chest || m.spine, 0.13, 0.01);
      if (m.rightShoulder) pushSeg('chest', m.rightShoulder, m.chest || m.spine, 0.13, 0.01);
      pushSeg('head', m.head, m.neck || m.head, 0.15, -0.01);
      pushSeg('chest', m.chest || m.spine, m.spine || m.hips, 0.17, 0.02);
      pushSeg('hips', m.hips, m.spine || m.hips, 0.16, 0.01);
      pushSeg('leftFoot', m.leftFoot, m.leftToe || m.leftCalf, 0.13, -0.01);
      pushSeg('rightFoot', m.rightFoot, m.rightToe || m.rightCalf, 0.13, -0.01);
      pushSeg('leftKnee', m.leftCalf, m.leftThigh, 0.13, 0);
      pushSeg('rightKnee', m.rightCalf, m.rightThigh, 0.13, 0);

      // Unrigged VSPLAT body fallback
      if (segments.length === 0 && h.chest) {
        const p = item.object.position;
        segments.push({
          handle: h.chest,
          bone: item.object,
          a: new THREE.Vector3(p.x, p.y + 0.3 * scale, p.z),
          b: new THREE.Vector3(p.x, p.y + 1.55 * scale, p.z),
          r: 0.28 * scale,
          bias: 0
        });
      }

      for (const seg of segments) {
        let hitPt = null;
        let dist = Infinity;
        if (worldPos) {
          closestPointOnSegment(worldPos, seg.a, seg.b, _closest);
          dist = worldPos.distanceTo(_closest);
          hitPt = _closest;
        } else if (ray) {
          const mid = _segA.copy(seg.a).add(seg.b).multiplyScalar(0.5);
          ray.closestPointToPoint(mid, _closest);
          closestPointOnSegment(_closest, seg.a, seg.b, _vD);
          dist = _closest.distanceTo(_vD);
          hitPt = _vD;
        }

        if (dist <= seg.r) {
          const score = dist + seg.bias * scale;
          if (score < bestScore) {
            bestScore = score;
            const bonePos = new THREE.Vector3();
            seg.bone.getWorldPosition(bonePos);
            best = {
              handle: seg.handle,
              item,
              dist,
              point: hitPt.clone(),
              bonePos,
              directHand: !!worldPos
            };
          }
        }
      }
    }
    return best;
  }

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
            best = { handle: h, item, dist: handDist, point: _pt.clone(), bonePos: _pt.clone(), directHand: true };
          }
        }

        const distAlongRay = ray.origin.distanceTo(_pt);
        ray.closestPointToPoint(_pt, _closest);
        const rayPerpDist = _closest.distanceTo(_pt);
        if (rayPerpDist < rayRadius && distAlongRay < 12.0) {
          const score = rayPerpDist + distAlongRay * 0.02;
          if (score < bestScore) {
            bestScore = score;
            best = { handle: h, item, dist: distAlongRay, point: _pt.clone(), bonePos: _pt.clone(), directHand: false };
          }
        }
      }
    }
    return best;
  }

  function beginGrab(handle, worldPoint, meta = null) {
    if (!handle) return;
    handle.grabbed = true;
    handle.grabStartY = worldPoint.y;

    const item = handle.item;
    const m = item?.ik?.rig?.map;
    handle.grabOffset.set(0, 0, 0);
    handle.hasCarryOffset = false;

    if (m) {
      const boneMap = {
        leftHand: m.leftHand, rightHand: m.rightHand,
        leftElbow: m.leftForeArm, rightElbow: m.rightForeArm,
        leftKnee: m.leftCalf, rightKnee: m.rightCalf,
        leftFoot: m.leftFoot, rightFoot: m.rightFoot,
        head: m.head, chest: m.chest || m.spine, hips: m.hips
      };
      const bone = boneMap[handle.part];
      if (bone) {
        bone.getWorldPosition(_pt);
        if (meta?.directHand) {
          handle.grabOffset.subVectors(_pt, worldPoint);
          if (handle.grabOffset.length() > 0.22) handle.grabOffset.setLength(0.22);
        }
        if (handle.part === 'leftElbow' && m.leftHand) {
          m.leftHand.getWorldPosition(_vA);
          handle.carryOffset.subVectors(_vA, _pt);
          handle.hasCarryOffset = true;
        } else if (handle.part === 'rightElbow' && m.rightHand) {
          m.rightHand.getWorldPosition(_vA);
          handle.carryOffset.subVectors(_vA, _pt);
          handle.hasCarryOffset = true;
        } else if (handle.part === 'leftKnee' && m.leftFoot) {
          m.leftFoot.getWorldPosition(_vA);
          handle.carryOffset.subVectors(_vA, _pt);
          handle.hasCarryOffset = true;
        } else if (handle.part === 'rightKnee' && m.rightFoot) {
          m.rightFoot.getWorldPosition(_vA);
          handle.carryOffset.subVectors(_vA, _pt);
          handle.hasCarryOffset = true;
        }
      }
    }

    handle.target.copy(worldPoint).add(handle.grabOffset);
  }

  function moveGrab(handle, worldPoint, dt) {
    if (!handle || !handle.grabbed) return;
    handle.target.copy(worldPoint).add(handle.grabOffset);

    const item = handle.item;
    const ik = item.ik;
    if (!ik) return;
    const m = ik.rig.map;
    const scale = Math.max(0.1, item.object.scale.x);
    const tgt = handle.target;

    if (handle.part === 'hips' || handle.part === 'chest') {
      const refBone = handle.part === 'hips' ? m.hips : (m.chest || m.spine || m.hips);
      if (refBone) refBone.getWorldPosition(_pt);
      else handle.mesh.getWorldPosition(_pt);

      const dx = tgt.x - _pt.x;
      const dz = tgt.z - _pt.z;
      lockFeetNow(item);

      const k = 1 - Math.exp(-14 * dt);
      if (handle.part === 'chest') {
        ik.torsoPullLean.lerp(_vE.set(
          THREE.MathUtils.clamp(dx * 1.4, -0.45, 0.45),
          THREE.MathUtils.clamp(dz * 1.4, -0.45, 0.45)
        ), k);
      }

      const hipFactor = handle.part === 'chest' ? 0.35 : 0.55;
      const targetX = THREE.MathUtils.clamp(ik.hipDisp.x + dx * hipFactor, -0.085 * scale, 0.085 * scale);
      const targetZ = THREE.MathUtils.clamp(ik.hipDisp.y + dz * hipFactor, -0.085 * scale, 0.085 * scale);
      const prevX = ik.hipDisp.x;
      const prevZ = ik.hipDisp.y;
      ik.hipDisp.x = THREE.MathUtils.lerp(ik.hipDisp.x, targetX, k);
      ik.hipDisp.y = THREE.MathUtils.lerp(ik.hipDisp.y, targetZ, k);
      if (dt > 0.001) ik.hipVel.set((ik.hipDisp.x - prevX) / dt, (ik.hipDisp.y - prevZ) / dt);

      const liftDelta = Math.max(0, worldPoint.y - (handle.grabStartY || worldPoint.y));
      ik.liftOffsetY = THREE.MathUtils.lerp(ik.liftOffsetY, THREE.MathUtils.clamp(liftDelta, 0, 0.48 * scale), k);
      ik.liftVelY = 0;

      if (Math.hypot(dx, dz) > 0.22 * scale) {
        triggerBalanceStep(item, dx, dz, 0.22 * scale);
      }
    } else if (handle.part === 'head' && m.head) {
      m.head.getWorldPosition(_pt);
      const dx = tgt.x - _pt.x;
      const dz = tgt.z - _pt.z;
      lockFeetNow(item);
      ik.torsoPullLean.lerp(_vE.set(
        THREE.MathUtils.clamp(dx * 0.9, -0.35, 0.35),
        THREE.MathUtils.clamp(dz * 0.9, -0.35, 0.35)
      ), 1 - Math.exp(-10 * dt));
      if (Math.hypot(dx, dz) > 0.26 * scale) {
        triggerBalanceStep(item, dx, dz, 0.20 * scale);
      }
    } else if (handle.part === 'leftHand' || handle.part === 'rightHand' || handle.part === 'leftElbow' || handle.part === 'rightElbow') {
      const isLeft = handle.part.startsWith('left');
      const upper = isLeft ? m.leftUpperArm : m.rightUpperArm;
      const fore = isLeft ? m.leftForeArm : m.rightForeArm;
      const hand = isLeft ? m.leftHand : m.rightHand;
      if (upper && fore && hand) {
        upper.getWorldPosition(_vA);
        fore.getWorldPosition(_vB);
        hand.getWorldPosition(_vC);
        const reach = (handle.part.endsWith('Elbow') ? _vA.distanceTo(_vB) : _vA.distanceTo(_vB) + _vB.distanceTo(_vC));
        const pullDist = _vA.distanceTo(tgt);
        if (pullDist > reach * 1.02) {
          lockFeetNow(item);
          const over = Math.min(0.55, (pullDist - reach) / Math.max(0.2, scale));
          _vD.subVectors(tgt, _vA).setY(0);
          if (_vD.lengthSq() > 1e-5) {
            _vD.normalize();
            ik.torsoPullLean.lerp(_vE.set(_vD.x * over * 0.60, _vD.z * over * 0.60), 1 - Math.exp(-10 * dt));
            if (pullDist > reach * 1.15) {
              triggerBalanceStep(item, _vD.x, _vD.z, Math.min(0.24 * scale, over * 0.45 * scale));
            }
          }
          const liftAboveReach = Math.max(0, tgt.y - (_vA.y + reach * 0.92));
          ik.liftOffsetY = THREE.MathUtils.lerp(ik.liftOffsetY, THREE.MathUtils.clamp(liftAboveReach * 0.65, 0, 0.35 * scale), 1 - Math.exp(-10 * dt));
          ik.liftVelY = 0;
        } else {
          ik.torsoPullLean.lerp(_vE.set(0, 0), 1 - Math.exp(-8 * dt));
          ik.liftOffsetY = THREE.MathUtils.lerp(ik.liftOffsetY, 0, 1 - Math.exp(-8 * dt));
        }
      }
    } else if (handle.part === 'leftKnee' || handle.part === 'rightKnee') {
      const isLeft = handle.part.startsWith('left');
      const thigh = isLeft ? m.leftThigh : m.rightThigh;
      if (thigh) {
        thigh.getWorldPosition(_vA);
        const dx = tgt.x - _vA.x;
        const dz = tgt.z - _vA.z;
        if (Math.hypot(dx, dz) > 0.28 * scale) {
          lockFeetNow(item);
          triggerBalanceStep(item, dx, dz, 0.22 * scale);
        }
      }
    }
  }

  function endGrab(handle) {
    if (!handle) return;
    handle.grabbed = false;
    handle.hasCarryOffset = false;
    handle.grabOffset.set(0, 0, 0);
  }

  // Desktop Shift+Click IK Handle OR Any-Body-Part Interaction
  const deskRay = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let deskGrabHandle = null;
  const deskPlane = new THREE.Plane();
  const deskHit = new THREE.Vector3();

  renderer.domElement.addEventListener('pointerdown', (e) => {
    if (renderer.xr.isPresenting || !e.shiftKey || e.button !== 0) return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    deskRay.setFromCamera(pointer, camera);
    const hit = (ikMode ? findGrabHandle(deskRay.ray, null) : null) || findDirectBodyGrab(null, deskRay.ray);
    if (hit) {
      deskGrabHandle = hit.handle;
      const camDir = camera.getWorldDirection(_vE);
      deskPlane.setFromNormalAndCoplanarPoint(camDir.negate(), hit.point);
      beginGrab(deskGrabHandle, hit.point, hit);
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
    reattachCharacter: (item) => {
      detachCharacter(item);
      attachCharacter(item);
    },
    syncProxyFromEngine,
    getViggleRetargetRoot: (item) => item?.ik?.rig?.proxyRoot || item?.object || null,
    flushVSplatSkinning,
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
    update
  };
}