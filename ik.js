

import * as THREE from 'three';

/**
 * Character IK (Arms, Elbows, Knees, Feet, Head, Hips, Any Body Joint),
 * Swing-Twist Decomposition + Anatomical Hinge/Cone Limits (Zero Twisting),
 * Floor-Locked Flat Feet & Stance-Anchored Stepping (Zero Doll-Sliding),
 * Live Runtime Viggle VSPLAT Skeleton/Pose/GPU-Skinning Bridge,
 * Viewer Look-At, & Facial Lip-Sync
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
    onDesktopGrab,
    viggleModule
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
  // 1. Deep Structural Discovery for GLB & Viggle VSPLAT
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

  function getAllKeysAndGetters(obj) {
    const keys = new Set();
    let cur = obj;
    let depth = 0;
    while (cur && cur !== Object.prototype && depth < 5) {
      for (const k of Object.getOwnPropertyNames(cur)) {
        if (k === 'constructor' || k.startsWith('__')) continue;
        keys.add(k);
      }
      cur = Object.getPrototypeOf(cur);
      depth++;
    }
    return Array.from(keys);
  }

  function safeGetProp(obj, key) {
    try {
      const val = obj[key];
      return typeof val === 'function' ? undefined : val;
    } catch {
      return undefined;
    }
  }

  function readVec3FromAny(v, out) {
    if (!v) return false;
    if (typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number') {
      out.set(v.x, v.y, v.z);
      return true;
    }
    if ((Array.isArray(v) || ArrayBuffer.isView(v)) && v.length >= 3 && typeof v[0] === 'number') {
      out.set(v[0], v[1], v[2]);
      return true;
    }
    const buf = v.data || v.elements || v._data;
    if (buf && buf.length >= 3) {
      out.set(buf[0], buf[1], buf[2]);
      return true;
    }
    return false;
  }

  function writeVec3ToAny(v, src) {
    if (!v) return false;
    if (typeof v.set === 'function') { v.set(src.x, src.y, src.z); return true; }
    if (typeof v.x === 'number') { v.x = src.x; v.y = src.y; v.z = src.z; return true; }
    if ((Array.isArray(v) || ArrayBuffer.isView(v)) && v.length >= 3) {
      v[0] = src.x; v[1] = src.y; v[2] = src.z; return true;
    }
    const buf = v.data || v.elements || v._data;
    if (buf && buf.length >= 3) {
      buf[0] = src.x; buf[1] = src.y; buf[2] = src.z; return true;
    }
    return false;
  }

  function readQuatFromAny(q, out) {
    if (!q) return false;
    if (typeof q.x === 'number' && typeof q.y === 'number' && typeof q.z === 'number' && typeof q.w === 'number') {
      out.set(q.x, q.y, q.z, q.w);
      return true;
    }
    if ((Array.isArray(q) || ArrayBuffer.isView(q)) && q.length >= 4 && typeof q[0] === 'number') {
      out.set(q[0], q[1], q[2], q[3]);
      return true;
    }
    const buf = q.data || q.elements || q._data;
    if (buf && buf.length >= 4) {
      out.set(buf[0], buf[1], buf[2], buf[3]);
      return true;
    }
    return false;
  }

  function writeQuatToAny(q, src) {
    if (!q) return false;
    if (typeof q.set === 'function') { q.set(src.x, src.y, src.z, src.w); return true; }
    if (typeof q.x === 'number') { q.x = src.x; q.y = src.y; q.z = src.z; q.w = src.w; return true; }
    if ((Array.isArray(q) || ArrayBuffer.isView(q)) && q.length >= 4) {
      q[0] = src.x; q[1] = src.y; q[2] = src.z; q[3] = src.w; return true;
    }
    const buf = q.data || q.elements || q._data;
    if (buf && buf.length >= 4) {
      buf[0] = src.x; buf[1] = src.y; buf[2] = src.z; buf[3] = src.w; return true;
    }
    return false;
  }

  function readMat4FromAny(m, outMat) {
    if (!m) return false;
    if (m.isMatrix4) { outMat.copy(m); return true; }
    const buf = m.data || m.elements || m._data || (ArrayBuffer.isView(m) || Array.isArray(m) ? m : null);
    if (buf && buf.length >= 16 && typeof buf[0] === 'number') {
      outMat.fromArray(buf);
      return true;
    }
    return false;
  }

  function writeMat4ToAny(m, srcMat) {
    if (!m) return false;
    if (m.isMatrix4) { m.copy(srcMat); return true; }
    const buf = m.data || m.elements || m._data || (ArrayBuffer.isView(m) || Array.isArray(m) ? m : null);
    if (buf && buf.length >= 16) {
      srcMat.toArray(buf);
      return true;
    }
    return false;
  }

  function looksLikeJointList(arr) {
    if (!Array.isArray(arr) || arr.length < 4) return false;
    let hits = 0;
    for (let i = 0; i < Math.min(arr.length, 80); i++) {
      const s = typeof arr[i] === 'string' ? arr[i] : arr[i]?.name;
      if (typeof s === 'string' && BONE_NAME_HINT_RE.test(s)) hits++;
    }
    return hits >= 2;
  }

  function collectAllBonesAndSkeletons(root) {
    const bones = [];
    const seenBones = new Set();
    const skeletons = new Set();
    const boneTextures = new Set();
    const skinTargets = new Set();
    const engineBoneLinks = new Map();
    const visitedObjs = new Set();

    let viggleCharacter = null;
    let viggleArmature = null;
    let viggleSkeleton = null;
    let vigglePose = null;
    let viggleSplat = null;
    const discoveredJointLists = [];
    const discoveredMatArrays = [];
    const discoveredQuatArrays = [];
    const discoveredVecArrays = [];
    const discoveredParentArrays = [];
    const shaderUniformBoneMats = [];
    const nameIndexMaps = []; // Map<string, number> or plain { name: idx }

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

    const classifyArray = (source, key, val) => {
      if (!val) return;
      if (looksLikeJointList(val)) {
        discoveredJointLists.push({ source, key, arr: val });
      }
      if (Array.isArray(val) && val.length >= 10) {
        const first = val[0];
        if (first && typeof first === 'object') {
          const buf = first.data || first.elements || first._data;
          if (first.isMatrix4 || (buf && buf.length === 16) || (ArrayBuffer.isView(first) && first.length === 16)) {
            discoveredMatArrays.push({ source, key, arr: val });
          } else if (typeof first.w === 'number' && typeof first.x === 'number' && typeof first.z === 'number') {
            discoveredQuatArrays.push({ source, key, arr: val });
          } else if (typeof first.x === 'number' && typeof first.y === 'number' && typeof first.z === 'number' && first.w === undefined) {
            discoveredVecArrays.push({ source, key, arr: val });
          } else if (typeof first === 'number' && /parent/i.test(key)) {
            discoveredParentArrays.push({ source, key, arr: val });
          }
        } else if (typeof first === 'number' && /parent/i.test(key)) {
          discoveredParentArrays.push({ source, key, arr: val });
        }
      } else if (ArrayBuffer.isView(val)) {
        if (/parent/i.test(key) && val.length >= 8) {
          discoveredParentArrays.push({ source, key, arr: val });
        } else if (val instanceof Float32Array) {
          if (/mat|skin|world|bind|transform/i.test(key) && val.length >= 128 && val.length % 16 === 0) {
            discoveredMatArrays.push({ source, key, arr: val });
          } else if (/rot|quat/i.test(key) && val.length >= 32 && val.length % 4 === 0) {
            discoveredQuatArrays.push({ source, key, arr: val });
          } else if (/pos|trans|loc/i.test(key) && val.length >= 24 && val.length % 3 === 0) {
            discoveredVecArrays.push({ source, key, arr: val });
          }
        }
      }
    };

    const inspectDeep = (obj, depth = 0, path = 'root') => {
      if (!obj || typeof obj !== 'object' || visitedObjs.has(obj) || depth > 5) return;
      if (obj.isTexture || obj.isBufferGeometry || obj.isBufferAttribute || obj === scene || obj === renderer) return;
      visitedObjs.add(obj);

      if (obj.isSkeleton || (Array.isArray(obj.bones) && typeof obj.update === 'function')) {
        skeletons.add(obj);
        if (obj.boneTexture) boneTextures.add(obj.boneTexture);
      }

      if (
        obj.skin || obj.updateSkinning || obj.updateMatrices || obj.computeWorldMatrices ||
        obj.updateWorldMatrices || obj.applyPose || obj.updatePose || obj.syncPose ||
        obj.updateJoints || obj.upload || obj.computeSkinning || obj.setPose || obj.writePose
      ) {
        skinTargets.add(obj);
      }

      if (/character/i.test(path) && !viggleCharacter && (obj.armature || obj.pose || obj.skeleton || typeof obj.play === 'function')) {
        viggleCharacter = obj;
      }
      if (/armature/i.test(path) && !viggleArmature) viggleArmature = obj;
      if (/skeleton/i.test(path) && !viggleSkeleton) viggleSkeleton = obj;
      if (/pose/i.test(path) && !vigglePose) vigglePose = obj;
      if (/splat/i.test(path) && !viggleSplat && obj !== root) viggleSplat = obj;

      if (typeof obj.bone === 'function' || typeof obj.joint === 'function' || typeof obj.getBone === 'function' || typeof obj.getJoint === 'function') {
        for (const fnName of ['joint', 'getJoint', 'getBone', 'bone', 'findByName']) {
          if (typeof obj[fnName] === 'function') {
            for (const jn of STANDARD_JOINT_NAMES) {
              try {
                const j = obj[fnName](jn);
                if (j && typeof j === 'object') {
                  addNode(j, jn);
                  linkEngineBone(jn, j);
                }
              } catch {}
            }
          }
        }
      }

      const keys = getAllKeysAndGetters(obj);
      for (const k of keys) {
        if (k === 'parent' || (k === 'children' && obj.isObject3D) || k === 'scene' || k === 'renderer' || k === 'camera') continue;
        const val = safeGetProp(obj, k);
        if (!val || typeof val !== 'object') continue;

        if (val.isDataTexture || val.isTexture) {
          if (/bone|skin|pose|joint|mat|arm/i.test(k) || (val.image?.data instanceof Float32Array && val.image.data.length >= 16 * 16)) {
            boneTextures.add(val);
          }
          continue;
        }

        if (Array.isArray(val) || ArrayBuffer.isView(val)) {
          classifyArray(obj, k, val);
          if (Array.isArray(val) && val.length > 0 && val.length < 600 && typeof val[0] === 'object' && val[0]?.name) {
            for (const item of val) {
              if (item?.name) {
                addNode(item);
                linkEngineBone(item.name, item);
              }
            }
          }
          continue;
        }

        if (val instanceof Map) {
          let numMapHits = 0;
          val.forEach((v, mk) => {
            if (typeof mk === 'string') {
              if (typeof v === 'number' && BONE_NAME_HINT_RE.test(mk)) numMapHits++;
              else if (v && typeof v === 'object') {
                addNode(v, mk);
                linkEngineBone(mk, v);
              }
            }
          });
          if (numMapHits >= 4) nameIndexMaps.push(val);
          continue;
        }

        // Plain dictionary { pelvis: 0, ... }
        if (!val.isObject3D && Object.keys(val).length >= 10 && Object.keys(val).length < 600) {
          const sampleKeys = Object.keys(val).slice(0, 20);
          if (sampleKeys.filter((sk) => BONE_NAME_HINT_RE.test(sk) && typeof val[sk] === 'number').length >= 3) {
            nameIndexMaps.push(val);
            continue;
          }
        }

        if (
          /^(character|_character|armature|_armature|skeleton|_skeleton|pose|_pose|rig|_rig|skin|_skin|entity|_entity|splat|_splat|mesh|_mesh|impl|_impl|core|_core|state|_state|anim|_anim|mixer|_mixer)$/i.test(k) ||
          depth < 2
        ) {
          inspectDeep(val, depth + 1, `${path}.${k}`);
        }
      }
    };

    inspectDeep(root, 0, 'root');
    if (root.character) viggleCharacter ||= root.character;
    if (viggleCharacter?.armature) viggleArmature ||= viggleCharacter.armature;
    if (viggleArmature?.skeleton) viggleSkeleton ||= viggleCharacter?.armature?.skeleton || viggleArmature.skeleton;
    if (viggleCharacter?.pose) vigglePose ||= viggleCharacter.pose;
    if (viggleArmature?.pose) vigglePose ||= viggleArmature.pose;

    // Synthesize joint name array from Map / dictionary / Skeleton getter if needed
    if (discoveredJointLists.length === 0 && nameIndexMaps.length > 0) {
      const m = nameIndexMaps[0];
      const names = [];
      if (m instanceof Map) m.forEach((idx, name) => { names[idx] = name; });
      else for (const [name, idx] of Object.entries(m)) { if (typeof idx === 'number') names[idx] = name; }
      if (names.length >= 4) discoveredJointLists.push({ source: viggleSkeleton || viggleArmature || root, key: 'nameIndexMap', arr: names });
    }

    // Also probe Skeleton method-based joints (boneName(i) / name(i) / count / numBones)
    if (discoveredJointLists.length === 0 && viggleSkeleton) {
      const cnt = viggleSkeleton.count ?? viggleSkeleton.numBones ?? viggleSkeleton.jointCount ?? viggleSkeleton.length ?? 0;
      const fn = viggleSkeleton.boneName || viggleSkeleton.jointName || viggleSkeleton.nameOf || viggleSkeleton.getName;
      if (cnt >= 10 && typeof fn === 'function') {
        const names = [];
        for (let i = 0; i < cnt; i++) {
          try { names.push(fn.call(viggleSkeleton, i)); } catch { names.push(`joint_${i}`); }
        }
        if (looksLikeJointList(names)) discoveredJointLists.push({ source: viggleSkeleton, key: 'skeletonMethod', arr: names });
      }
    }

    root.traverse((o) => {
      if (o.skeleton) inspectDeep(o.skeleton, 1, 'mesh.skeleton');
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const mat of mats) {
        if (mat?.uniforms) {
          for (const [uName, u] of Object.entries(mat.uniforms)) {
            if (!u) continue;
            const uv = u.value;
            if (uv && (uv.isDataTexture || uv.isTexture)) {
              const isBoneTex = /bone|skin|pose|joint|mat|arm/i.test(uName) ||
                (uv.image?.data instanceof Float32Array && uv.image.data.length >= 16 * 16);
              if (isBoneTex) {
                boneTextures.add(uv);
                shaderUniformBoneMats.push({ material: mat, key: uName, tex: uv });
              }
            } else if (Array.isArray(uv) || uv instanceof Float32Array) {
              if (/bone|skin|pose|joint|mat/i.test(uName) || (uv instanceof Float32Array && uv.length >= 16 * 16 && uv.length % 16 === 0)) {
                shaderUniformBoneMats.push({ material: mat, key: uName, arr: uv });
              }
            }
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

    const vsplatBridge = buildVSplatBridge(root, bones, engineBoneLinks, {
      character: viggleCharacter,
      armature: viggleArmature,
      skeleton: viggleSkeleton,
      pose: vigglePose,
      splat: viggleSplat,
      discoveredJointLists,
      discoveredMatArrays,
      discoveredQuatArrays,
      discoveredVecArrays,
      discoveredParentArrays,
      shaderUniformBoneMats,
      boneTextures: Array.from(boneTextures),
      skinTargets: Array.from(skinTargets)
    });

    return {
      bones,
      skeletons: Array.from(skeletons),
      boneTextures: Array.from(boneTextures),
      skinTargets: Array.from(skinTargets),
      engineBoneLinks,
      vsplatBridge,
      diag: {
        charKeys: viggleCharacter ? getAllKeysAndGetters(viggleCharacter) : null,
        armKeys: viggleArmature ? getAllKeysAndGetters(viggleArmature) : null,
        skelKeys: viggleSkeleton ? getAllKeysAndGetters(viggleSkeleton) : null,
        poseKeys: vigglePose ? getAllKeysAndGetters(vigglePose) : null,
        jointLists: discoveredJointLists.map((d) => `${d.key}(${d.arr.length})`),
        matArrays: discoveredMatArrays.map((d) => `${d.key}(${d.arr.length})`),
        uniforms: shaderUniformBoneMats.map((u) => u.key),
        viggleExports: viggleModule ? Object.keys(viggleModule) : null
      }
    };
  }

  function buildVSplatBridge(root, bones, engineBoneLinks, info) {
    const {
      character, armature, skeleton, pose, splat,
      discoveredJointLists, discoveredMatArrays, discoveredQuatArrays,
      discoveredVecArrays, discoveredParentArrays, shaderUniformBoneMats,
      boneTextures, skinTargets
    } = info;

    if (!character && !armature && !skeleton && !pose && discoveredJointLists.length === 0 && engineBoneLinks.size === 0) {
      return null;
    }

    let jointListRec =
      discoveredJointLists.find((d) => d.source === skeleton) ||
      discoveredJointLists.find((d) => d.source === armature) ||
      discoveredJointLists.sort((a, b) => b.arr.length - a.arr.length)[0] ||
      null;

    const jointCount = jointListRec ? jointListRec.arr.length : 0;
    const parentArr =
      discoveredParentArrays.find((d) => d.arr.length === jointCount)?.arr ||
      discoveredParentArrays[0]?.arr || null;

    let runtimeCapturedPose = null;

    const getPoseObj = () => {
      if (runtimeCapturedPose) return runtimeCapturedPose;
      return character?.pose || armature?.pose || root?.pose || pose || character?.getPose?.() || null;
    };

    const matchArr = (list, re, excludeRe) =>
      list.find((d) => re.test(d.key) && (!excludeRe || !excludeRe.test(d.key)) && (d.arr.length === jointCount || d.arr.length === jointCount * 16 || d.arr.length === jointCount * 4 || d.arr.length === jointCount * 3))?.arr || null;

    const rotArrRef = () => {
      const p = getPoseObj();
      if (p) {
        const direct = p.localRotations || p.rotations || p.quaternions || p.rot || p._rotations;
        if (direct) return direct;
      }
      return matchArr(discoveredQuatArrays, /rot|quat/i);
    };
    const posArrRef = () => {
      const p = getPoseObj();
      if (p) {
        const direct = p.localPositions || p.positions || p.translations || p.pos || p._positions;
        if (direct) return direct;
      }
      return matchArr(discoveredVecArrays, /pos|trans/i);
    };
    const worldMatArrRef = () => {
      const p = getPoseObj();
      if (p) {
        const direct = p.worldMatrices || p.worlds || p.world || p.matrices || p._worldMatrices;
        if (direct) return direct;
      }
      return matchArr(discoveredMatArrays, /world|pose|global/i, /inv|bind|skin/i);
    };
    const localMatArrRef = () => {
      const p = getPoseObj();
      if (p) {
        const direct = p.localMatrices || p.locals || p.local || p._localMatrices;
        if (direct) return direct;
      }
      return matchArr(discoveredMatArrays, /local/i, /inv|bind|skin|world/i);
    };
    const invBindArr =
      matchArr(discoveredMatArrays, /inv.?bind|inverse.?bind/i) ||
      skeleton?.invBindMatrices || skeleton?.inverseBindMatrices || null;
    const skinMatArr =
      matchArr(discoveredMatArrays, /skin/i, /inv/i) ||
      character?.skinMatrices || armature?.skinMatrices || null;

    const bridgedJoints = [];
    const _vTmp = new THREE.Vector3();
    const _qTmp = new THREE.Quaternion();
    const _sTmp = new THREE.Vector3();
    const _mTmp = new THREE.Matrix4();
    const _mParentInv = new THREE.Matrix4();
    const _mLocal = new THREE.Matrix4();
    const _mWorld = new THREE.Matrix4();

    if (bones.length === 0 && jointCount > 0) {
      const mirrorRoot = new THREE.Group();
      mirrorRoot.name = 'VSPLAT_MIRROR_RIG';
      root.add(mirrorRoot);

      const jArr = jointListRec.arr;
      for (let i = 0; i < jointCount; i++) {
        const item = jArr[i];
        const jName = typeof item === 'string' ? item : (item?.name || `joint_${i}`);
        const links = engineBoneLinks.get(String(jName).toLowerCase());
        const node = (item && typeof item === 'object') ? item : (links ? links[0] : null);

        let pIdx = -1;
        if (parentArr && i < parentArr.length) pIdx = parentArr[i];
        else if (typeof skeleton?.parent === 'function') { try { pIdx = skeleton.parent(i); } catch {} }
        else if (typeof skeleton?.parentIndex === 'function') { try { pIdx = skeleton.parentIndex(i); } catch {} }
        else if (typeof item?.parentIndex === 'number') pIdx = item.parentIndex;
        else if (typeof item?.parent === 'number') pIdx = item.parent;

        const bone = new THREE.Bone();
        bone.name = jName;
        bridgedJoints.push({ index: i, name: jName, bone, node, parentIdx: pIdx, mirrored: true, invBind: null });
        bones.push(bone);
      }

      for (let i = 0; i < bridgedJoints.length; i++) {
        const rec = bridgedJoints[i];
        if (rec.parentIdx >= 0 && rec.parentIdx < bridgedJoints.length && rec.parentIdx !== i) {
          bridgedJoints[rec.parentIdx].bone.add(rec.bone);
        } else if (rec.node?.parent && typeof rec.node.parent === 'object') {
          const pRec = bridgedJoints.find((r) => r.node === rec.node.parent || r.name === rec.node.parent.name);
          if (pRec && pRec !== rec) pRec.bone.add(rec.bone);
          else mirrorRoot.add(rec.bone);
        } else {
          mirrorRoot.add(rec.bone);
        }
      }
    } else if (bones.length > 0) {
      const nameToIdx = new Map();
      if (jointListRec) {
        jointListRec.arr.forEach((it, i) => {
          const n = typeof it === 'string' ? it : it?.name;
          if (n) nameToIdx.set(n, i);
        });
      }
      bones.forEach((bone, i) => {
        const idx = nameToIdx.has(bone.name) ? nameToIdx.get(bone.name) : i;
        const links = bone.name ? engineBoneLinks.get(String(bone.name).toLowerCase()) : null;
        bridgedJoints.push({
          index: idx, name: bone.name, bone, node: links ? links[0] : null,
          parentIdx: -1, mirrored: false, invBind: null
        });
      });
    } else {
      return null;
    }

    function readRestOrCurrentPoseIntoBones(isInit = false) {
      const activePose = getPoseObj();
      const rotArr = rotArrRef();
      const posArr = posArrRef();
      const locMatArr = localMatArrRef();
      const wrdMatArr = worldMatArrRef();

      for (let i = 0; i < bridgedJoints.length; i++) {
        const rec = bridgedJoints[i];
        if (!rec.mirrored) continue;

        let gotLoc = false;

        if (activePose) {
          if (typeof activePose.getLocalRotation === 'function' || typeof activePose.getRotation === 'function') {
            try {
              const rq = activePose.getLocalRotation?.(rec.index) ?? activePose.getRotation?.(rec.index) ?? activePose.getRotation?.(rec.name);
              if (readQuatFromAny(rq, _qTmp) && _qTmp.lengthSq() > 1e-6) {
                rec.bone.quaternion.copy(_qTmp).normalize();
                gotLoc = true;
              }
            } catch {}
          }
          if (typeof activePose.getLocalPosition === 'function' || typeof activePose.getPosition === 'function') {
            try {
              const rp = activePose.getLocalPosition?.(rec.index) ?? activePose.getPosition?.(rec.index) ?? activePose.getPosition?.(rec.name);
              if (readVec3FromAny(rp, _vTmp)) rec.bone.position.copy(_vTmp);
            } catch {}
          }
          if (!gotLoc && typeof activePose.getLocal === 'function') {
            try {
              const m = activePose.getLocal(rec.index);
              if (readMat4FromAny(m, _mLocal)) {
                _mLocal.decompose(_vTmp, _qTmp, _sTmp);
                rec.bone.position.copy(_vTmp);
                rec.bone.quaternion.copy(_qTmp).normalize();
                rec.bone.scale.copy(_sTmp);
                gotLoc = true;
              }
            } catch {}
          }
        }

        if (!gotLoc && rotArr) {
          if (rotArr instanceof Float32Array && rotArr.length >= (rec.index + 1) * 4) {
            _qTmp.set(rotArr[rec.index * 4], rotArr[rec.index * 4 + 1], rotArr[rec.index * 4 + 2], rotArr[rec.index * 4 + 3]);
            if (_qTmp.lengthSq() > 1e-6) { rec.bone.quaternion.copy(_qTmp).normalize(); gotLoc = true; }
          } else if (rotArr[rec.index] && readQuatFromAny(rotArr[rec.index], _qTmp) && _qTmp.lengthSq() > 1e-6) {
            rec.bone.quaternion.copy(_qTmp).normalize();
            gotLoc = true;
          }
        }
        if (posArr) {
          if (posArr instanceof Float32Array && posArr.length >= (rec.index + 1) * 3) {
            rec.bone.position.set(posArr[rec.index * 3], posArr[rec.index * 3 + 1], posArr[rec.index * 3 + 2]);
          } else if (posArr[rec.index] && readVec3FromAny(posArr[rec.index], _vTmp)) {
            rec.bone.position.copy(_vTmp);
          }
        }

        if (!gotLoc && locMatArr) {
          let okM = false;
          if (locMatArr instanceof Float32Array && locMatArr.length >= (rec.index + 1) * 16) {
            _mLocal.fromArray(locMatArr, rec.index * 16);
            okM = true;
          } else if (locMatArr[rec.index]) {
            okM = readMat4FromAny(locMatArr[rec.index], _mLocal);
          }
          if (okM) {
            _mLocal.decompose(_vTmp, _qTmp, _sTmp);
            rec.bone.position.copy(_vTmp);
            rec.bone.quaternion.copy(_qTmp).normalize();
            rec.bone.scale.copy(_sTmp);
            gotLoc = true;
          }
        }

        if (!gotLoc && rec.node) {
          const nq = rec.node.getLocalRotation?.() || rec.node.localRotation || rec.node.quaternion || rec.node.rotation || rec.node.rot || rec.node.restRotation;
          const np = rec.node.getLocalPosition?.() || rec.node.localPosition || rec.node.position || rec.node.pos || rec.node.restPosition;
          if (readQuatFromAny(nq, _qTmp) && _qTmp.lengthSq() > 1e-6) {
            rec.bone.quaternion.copy(_qTmp).normalize();
            gotLoc = true;
          }
          if (readVec3FromAny(np, _vTmp)) rec.bone.position.copy(_vTmp);
        }

        if (!gotLoc && wrdMatArr) {
          let okW = false;
          if (wrdMatArr instanceof Float32Array && wrdMatArr.length >= (rec.index + 1) * 16) {
            _mWorld.fromArray(wrdMatArr, rec.index * 16);
            okW = true;
          } else if (wrdMatArr[rec.index]) {
            okW = readMat4FromAny(wrdMatArr[rec.index], _mWorld);
          }
          if (okW) {
            if (rec.parentIdx >= 0 && rec.parentIdx < bridgedJoints.length) {
              const pOk = (wrdMatArr instanceof Float32Array)
                ? (_mParentInv.fromArray(wrdMatArr, rec.parentIdx * 16), true)
                : readMat4FromAny(wrdMatArr[rec.parentIdx], _mParentInv);
              if (pOk) _mLocal.copy(_mParentInv).invert().multiply(_mWorld);
              else _mLocal.copy(_mWorld);
            } else {
              _mLocal.copy(_mWorld);
            }
            _mLocal.decompose(_vTmp, _qTmp, _sTmp);
            rec.bone.position.copy(_vTmp);
            rec.bone.quaternion.copy(_qTmp).normalize();
            rec.bone.scale.copy(_sTmp);
          }
        }

        if (!gotLoc && isInit && skeleton) {
          if (typeof skeleton.restLocal === 'function' || typeof skeleton.getRestLocal === 'function') {
            try {
              const rm = skeleton.restLocal?.(rec.index) || skeleton.getRestLocal?.(rec.index);
              if (readMat4FromAny(rm, _mLocal)) {
                _mLocal.decompose(_vTmp, _qTmp, _sTmp);
                rec.bone.position.copy(_vTmp);
                rec.bone.quaternion.copy(_qTmp).normalize();
              }
            } catch {}
          }
        }

        if (isInit && invBindArr) {
          const ib = new THREE.Matrix4();
          if (invBindArr instanceof Float32Array && invBindArr.length >= (rec.index + 1) * 16) {
            ib.fromArray(invBindArr, rec.index * 16);
            rec.invBind = ib;
          } else if (invBindArr[rec.index] && readMat4FromAny(invBindArr[rec.index], ib)) {
            rec.invBind = ib;
          }
        }
      }

      root.updateMatrixWorld(true);

      if (isInit) {
        const rootInv = new THREE.Matrix4().copy(root.matrixWorld).invert();
        for (const rec of bridgedJoints) {
          if (!rec.invBind) {
            const restLocalWorld = new THREE.Matrix4().multiplyMatrices(rootInv, rec.bone.matrixWorld);
            rec.invBind = restLocalWorld.invert();
          }
        }
      }
    }

    function writePoseAndSkinToEngine(bonesToPush) {
      const pushSet = new Set(bonesToPush);
      const activePose = getPoseObj();
      const rotArr = rotArrRef();
      const posArr = posArrRef();
      const locMatArr = localMatArrRef();
      const wrdMatArr = worldMatArrRef();

      root.updateMatrixWorld(true);
      const rootInv = new THREE.Matrix4().copy(root.matrixWorld).invert();

      for (let i = 0; i < bridgedJoints.length; i++) {
        const rec = bridgedJoints[i];
        const b = rec.bone;

        if (pushSet.has(b)) {
          if (activePose) {
            try { activePose.setLocalRotation?.(rec.index, b.quaternion); } catch {}
            try { activePose.setRotation?.(rec.index, b.quaternion); } catch {}
            try { activePose.setLocalPosition?.(rec.index, b.position); } catch {}
            try { activePose.setPosition?.(rec.index, b.position); } catch {}
            if (typeof activePose.setLocal === 'function') {
              try {
                const mTarget = activePose.getLocal?.(rec.index);
                _mLocal.compose(b.position, b.quaternion, b.scale);
                if (mTarget && writeMat4ToAny(mTarget, _mLocal)) activePose.setLocal(rec.index, mTarget);
              } catch {}
            }
          }
          if (rotArr) {
            if (rotArr instanceof Float32Array && rotArr.length >= (rec.index + 1) * 4) {
              rotArr[rec.index * 4] = b.quaternion.x;
              rotArr[rec.index * 4 + 1] = b.quaternion.y;
              rotArr[rec.index * 4 + 2] = b.quaternion.z;
              rotArr[rec.index * 4 + 3] = b.quaternion.w;
            } else if (rotArr[rec.index]) {
              writeQuatToAny(rotArr[rec.index], b.quaternion);
            }
          }
          if (posArr) {
            if (posArr instanceof Float32Array && posArr.length >= (rec.index + 1) * 3) {
              posArr[rec.index * 3] = b.position.x;
              posArr[rec.index * 3 + 1] = b.position.y;
              posArr[rec.index * 3 + 2] = b.position.z;
            } else if (posArr[rec.index]) {
              writeVec3ToAny(posArr[rec.index], b.position);
            }
          }
          if (locMatArr) {
            _mLocal.compose(b.position, b.quaternion, b.scale);
            if (locMatArr instanceof Float32Array && locMatArr.length >= (rec.index + 1) * 16) {
              _mLocal.toArray(locMatArr, rec.index * 16);
            } else if (locMatArr[rec.index]) {
              writeMat4ToAny(locMatArr[rec.index], _mLocal);
            }
          }
          if (rec.node && rec.node !== b) {
            if (typeof rec.node.setLocalRotation === 'function') {
              try { rec.node.setLocalRotation(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w); } catch {
                try { rec.node.setLocalRotation(b.quaternion); } catch {}
              }
            }
            if (typeof rec.node.setLocalPosition === 'function') {
              try { rec.node.setLocalPosition(b.position.x, b.position.y, b.position.z); } catch {
                try { rec.node.setLocalPosition(b.position); } catch {}
              }
            }
            writeQuatToAny(rec.node.localRotation || rec.node.quaternion || rec.node.rot, b.quaternion);
            writeVec3ToAny(rec.node.localPosition || rec.node.position || rec.node.pos, b.position);
            if ('dirtyLocal' in rec.node) rec.node.dirtyLocal = true;
            if ('dirtyWorld' in rec.node) rec.node.dirtyWorld = true;
          }
        }

        _mWorld.multiplyMatrices(rootInv, b.matrixWorld);
        if (wrdMatArr) {
          if (wrdMatArr instanceof Float32Array && wrdMatArr.length >= (rec.index + 1) * 16) {
            _mWorld.toArray(wrdMatArr, rec.index * 16);
          } else if (wrdMatArr[rec.index]) {
            writeMat4ToAny(wrdMatArr[rec.index], _mWorld);
          }
        }
        if (rec.invBind) {
          _mTmp.multiplyMatrices(_mWorld, rec.invBind);
          if (skinMatArr) {
            if (skinMatArr instanceof Float32Array && skinMatArr.length >= (rec.index + 1) * 16) {
              _mTmp.toArray(skinMatArr, rec.index * 16);
            } else if (skinMatArr[rec.index]) {
              writeMat4ToAny(skinMatArr[rec.index], _mTmp);
            }
          }
          for (const u of shaderUniformBoneMats) {
            if (u.tex?.image?.data instanceof Float32Array && u.tex.image.data.length >= (rec.index + 1) * 16) {
              _mTmp.toArray(u.tex.image.data, rec.index * 16);
              u.tex.needsUpdate = true;
            } else if (u.arr instanceof Float32Array && u.arr.length >= (rec.index + 1) * 16) {
              _mTmp.toArray(u.arr, rec.index * 16);
            } else if (Array.isArray(u.arr) && u.arr[rec.index]?.isMatrix4) {
              u.arr[rec.index].copy(_mTmp);
            }
          }
        }
      }

      if (activePose && typeof character?.setPose === 'function') {
        try { character.setPose(activePose); } catch {}
      }
      if (armature) {
        try { armature.applyPose?.(activePose); } catch {}
        try { armature.update?.(); } catch {}
        try { armature.updateMatrices?.(); } catch {}
        try { armature.computeWorldMatrices?.(); } catch {}
      }
      if (character) {
        try { character.applyPose?.(activePose); } catch {}
        try { character.updateSkinning?.(); } catch {}
        try { character.skin?.(); } catch {}
      }
      if (splat) {
        try { splat.update?.(); } catch {}
        try { splat.skin?.(); } catch {}
      }
      for (const tex of boneTextures) {
        try { tex.needsUpdate = true; } catch {}
      }
      for (const t of skinTargets) {
        for (const fn of ['updateSkinning', 'skin', 'applyPose', 'uploadBones', 'upload', 'updateMatrices']) {
          if (typeof t[fn] === 'function') { try { t[fn](); } catch {} }
        }
      }
    }

    readRestOrCurrentPoseIntoBones(true);
    return {
      hasMirroredJoints: bridgedJoints.some((r) => r.mirrored),
      jointCount: bridgedJoints.length,
      captureRuntimePose: (p) => { if (p && typeof p === 'object') runtimeCapturedPose = p; },
      syncFromEngine: () => readRestOrCurrentPoseIntoBones(false),
      syncToEngine: writePoseAndSkinToEngine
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
    const { bones, skeletons, boneTextures, skinTargets, engineBoneLinks, vsplatBridge, diag } = collectAllBonesAndSkeletons(root);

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
      rightHand: findBone(bones, [/^hand_r$/i, /righthand$/i, /hand[_.]?r$/i, /wrist[_.]?r$/i]),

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

    return { bones, skeletons, boneTextures, skinTargets, engineBoneLinks, vsplatBridge, diag, map, morphMeshes, hasFaceBones, hasMorphs, hasLegs, rigSummary };
  }

  // ------------------------------------------------------------------
  // 2. Attach / Detach Character & Bone Axis Calibration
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

  function flushVSplatSkinning(item) {
    const obj = item.object;
    const ik = item.ik;
    if (!obj || !ik) return;
    if (item.type !== 'VSPLAT' || ik.rig.isProxy) return;

    const bonesToPush = ik.rig.bones.filter((b) => dirtyBones.has(b));
    if (!bonesToPush.length) return;

    for (const b of bonesToPush) {
      if (b.matrixAutoUpdate === false && typeof b.updateMatrix === 'function') b.updateMatrix();
      b.matrixWorldNeedsUpdate = true;
    }
    obj.updateMatrixWorld(true);

    ik.rig.vsplatBridge?.syncToEngine(bonesToPush);

    for (const sk of ik.rig.skeletons) {
      try {
        sk.update();
        if (sk.boneTexture) sk.boneTexture.needsUpdate = true;
      } catch {}
    }

    for (const b of bonesToPush) dirtyBones.delete(b);
  }

  const _calA = new THREE.Vector3();
  const _calB = new THREE.Vector3();
  const _calFwd = new THREE.Vector3();
  const _calRight = new THREE.Vector3();
  const _calUp = new THREE.Vector3(0, 1, 0);
  const _calQ = new THREE.Quaternion();

  function calibrateCharacterAxes(item, rig) {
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

    const boneAxisLocal = new Map();
    const limbUpLocal = new Map();
    const footUpLocal = new Map();

    const recordBoneAxes = (bone, childBone, prefWorldUp) => {
      if (!bone) return;
      bone.getWorldPosition(_calA);
      let dirW = new THREE.Vector3(0, -1, 0);
      if (childBone) {
        childBone.getWorldPosition(_calB);
        if (_calB.distanceToSquared(_calA) > 1e-6) dirW.subVectors(_calB, _calA).normalize();
      } else if (bone.parent) {
        bone.parent.getWorldPosition(_calB);
        if (_calA.distanceToSquared(_calB) > 1e-6) dirW.subVectors(_calA, _calB).normalize();
      }
      let upW = prefWorldUp.clone().addScaledVector(dirW, -prefWorldUp.dot(dirW));
      if (upW.lengthSq() < 1e-4) {
        upW.crossVectors(fwdWorld, dirW);
        if (upW.lengthSq() < 1e-4) upW.set(0, 0, 1);
      }
      upW.normalize();
      bone.getWorldQuaternion(_calQ);
      const invQ = _calQ.invert();
      boneAxisLocal.set(bone, dirW.clone().applyQuaternion(invQ).normalize());
      limbUpLocal.set(bone, upW.clone().applyQuaternion(invQ).normalize());
    };

    recordBoneAxes(m.spine, m.chest || m.neck, fwdWorld);
    recordBoneAxes(m.chest, m.neck || m.head, fwdWorld);
    recordBoneAxes(m.neck, m.head, fwdWorld);
    recordBoneAxes(m.head, null, fwdWorld);
    recordBoneAxes(m.leftUpperArm, m.leftForeArm, fwdWorld);
    recordBoneAxes(m.leftForeArm, m.leftHand, fwdWorld);
    recordBoneAxes(m.rightUpperArm, m.rightForeArm, fwdWorld);
    recordBoneAxes(m.rightForeArm, m.rightHand, fwdWorld);
    recordBoneAxes(m.leftThigh, m.leftCalf, fwdWorld);
    recordBoneAxes(m.leftCalf, m.leftFoot, fwdWorld);
    recordBoneAxes(m.rightThigh, m.rightCalf, fwdWorld);
    recordBoneAxes(m.rightCalf, m.rightFoot, fwdWorld);

    if (m.leftFoot) {
      m.leftFoot.getWorldQuaternion(_calQ);
      footUpLocal.set(m.leftFoot, _calUp.clone().applyQuaternion(_calQ.clone().invert()).normalize());
    }
    if (m.rightFoot) {
      m.rightFoot.getWorldQuaternion(_calQ);
      footUpLocal.set(m.rightFoot, _calUp.clone().applyQuaternion(_calQ.clone().invert()).normalize());
    }

    return { charLocalFwd, headLocalFwd, boneAxisLocal, limbUpLocal, footUpLocal };
  }

  function addVSplatProxyRig(item, rig) {
    const m = rig.map;
    const bones = [];
    const addBone = (name, parent, x, y, z) => {
      const bone = new THREE.Bone();
      bone.name = name;
      bone.userData.ikProxy = true;
      bone.position.set(x, y, z);
      (parent || item.object).add(bone);
      bones.push(bone);
      return bone;
    };
    const hips = addBone('ikProxyHips', null, 0, 0.88, 0);
    m.hips = hips;
    m.spine = addBone('ikProxySpine', hips, 0, 0.18, 0);
    m.chest = addBone('ikProxyChest', m.spine, 0, 0.22, 0);
    m.neck = addBone('ikProxyNeck', m.chest, 0, 0.17, 0);
    m.head = addBone('ikProxyHead', m.neck, 0, 0.14, 0);
    m.leftShoulder = addBone('ikProxyLeftShoulder', m.chest, -0.17, 0.06, 0);
    m.leftUpperArm = addBone('ikProxyLeftUpperArm', m.leftShoulder, -0.12, 0, 0);
    m.leftForeArm = addBone('ikProxyLeftForeArm', m.leftUpperArm, -0.23, 0, 0);
    m.leftHand = addBone('ikProxyLeftHand', m.leftForeArm, -0.20, 0, 0);
    m.rightShoulder = addBone('ikProxyRightShoulder', m.chest, 0.17, 0.06, 0);
    m.rightUpperArm = addBone('ikProxyRightUpperArm', m.rightShoulder, 0.12, 0, 0);
    m.rightForeArm = addBone('ikProxyRightForeArm', m.rightUpperArm, 0.23, 0, 0);
    m.rightHand = addBone('ikProxyRightHand', m.rightForeArm, 0.20, 0, 0);
    m.leftThigh = addBone('ikProxyLeftThigh', hips, -0.10, -0.08, 0);
    m.leftCalf = addBone('ikProxyLeftCalf', m.leftThigh, 0, -0.40, 0);
    m.leftFoot = addBone('ikProxyLeftFoot', m.leftCalf, 0, -0.38, 0.04);
    m.leftToe = addBone('ikProxyLeftToe', m.leftFoot, 0, 0, -0.12);
    m.rightThigh = addBone('ikProxyRightThigh', hips, 0.10, -0.08, 0);
    m.rightCalf = addBone('ikProxyRightCalf', m.rightThigh, 0, -0.40, 0);
    m.rightFoot = addBone('ikProxyRightFoot', m.rightCalf, 0, -0.38, 0.04);
    m.rightToe = addBone('ikProxyRightToe', m.rightFoot, 0, 0, -0.12);
    rig.bones.push(...bones);
    rig.isProxy = true;
    rig.hasLegs = true;
    rig.rigSummary = `Proxy rig (${rig.diag?.skelKeys?.join(',') || 'no skel'})`;
    item.object.updateMatrixWorld(true);
  }

  function attachCharacter(item) {
    if (!item || item.ik) return;
    const rig = mapCharacterRig(item.object);
    if (item.type === 'VSPLAT') {
      console.log('[VSPLAT Inspect]', item.name, rig.diag, 'bones:', rig.bones.length);
      if (rig.bones.length === 0) addVSplatProxyRig(item, rig);
    }
    const { charLocalFwd, headLocalFwd, boneAxisLocal, limbUpLocal, footUpLocal } = calibrateCharacterAxes(item, rig);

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
      boneAxisLocal,
      limbUpLocal,
      footUpLocal,
      speech: { open: 0, wide: 0, pucker: 0, energy: 0 },
      animActive: false,

      headSpring: { disp: new THREE.Vector3(), vel: new THREE.Vector3() },
      torsoSpring: { disp: new THREE.Vector3(), vel: new THREE.Vector3() },
      torsoPullLean: new THREE.Vector2(0, 0),
      hipDisp: new THREE.Vector2(0, 0),
      hipVel: new THREE.Vector2(0, 0),
      liftOffsetY: 0,
      liftVelY: 0,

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
        t: 0,
        dur: 0.34,
        side: 'left',
        startRoot: new THREE.Vector3(),
        targetRoot: new THREE.Vector3(),
        startFoot: new THREE.Vector3(),
        targetFoot: new THREE.Vector3(),
        plantedFoot: new THREE.Vector3()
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

    if (item.type === 'VSPLAT') {
      const obj = item.object;
      const ch = obj.character;
      const onUpdateCb = (...args) => {
        if (!item.ik) return;
        for (const a of args) {
          if (a && typeof a === 'object' && !a.isObject3D) {
            rig.vsplatBridge?.captureRuntimePose(a);
          }
        }
        rig.vsplatBridge?.syncFromEngine();
        applyCharacterPose(item, true, 0.016);
      };
      if (typeof obj.on === 'function' && !obj._ikUpdateHooked) {
        obj._ikUpdateHooked = true;
        obj.on('update', onUpdateCb);
      } else if (typeof obj.addEventListener === 'function' && !obj._ikUpdateHooked) {
        obj._ikUpdateHooked = true;
        obj.addEventListener('update', onUpdateCb);
      }
      if (ch && typeof ch.skin === 'function' && !ch._ikHooked) {
        const origSkin = ch.skin.bind(ch);
        ch._ikHooked = true;
        ch.skin = (...args) => {
          if (item.ik) applyCharacterPose(item, false, 0.016);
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
  // 3. Swing-Twist Decomposition + Zero-Twist 2-Bone Limb Solver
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
  const _qRel = new THREE.Quaternion();
  const _qSwing = new THREE.Quaternion();
  const _qTwist = new THREE.Quaternion();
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
  const _swingAxis = new THREE.Vector3();
  const _projV = new THREE.Vector3();

  function getCharacterAxes(item) {
    const ik = item.ik;
    item.object.getWorldQuaternion(_qWorld);
    _charFwd.copy(ik.charLocalFwd).applyQuaternion(_qWorld).setY(0);
    if (_charFwd.lengthSq() < 1e-5) _charFwd.set(0, 0, 1);
    else _charFwd.normalize();
    _charRight.crossVectors(_up, _charFwd).normalize();
  }

  const dirtyBones = new Set();

  function commitBoneTransform(bone) {
    dirtyBones.add(bone);
    if (bone.matrixAutoUpdate === false && typeof bone.updateMatrix === 'function') {
      bone.updateMatrix();
    }
    bone.matrixWorldNeedsUpdate = true;
  }

  function signedAngleAround(vFrom, vTo, axis) {
    _vD.copy(vFrom).addScaledVector(axis, -vFrom.dot(axis));
    _vE.copy(vTo).addScaledVector(axis, -vTo.dot(axis));
    if (_vD.lengthSq() < 1e-8 || _vE.lengthSq() < 1e-8) return 0;
    _vD.normalize();
    _vE.normalize();
    return Math.atan2(_calA.crossVectors(_vD, _vE).dot(axis), THREE.MathUtils.clamp(_vD.dot(_vE), -1, 1));
  }

  function clampSwingAndTwistFromBase(item, bone, maxSwingRad, maxTwistRad) {
    const ik = item.ik;
    const baseQ = ik?.boneBase.get(bone)?.base || ik?.restQ.get(bone);
    if (!baseQ) return;

    _qRel.copy(baseQ).invert().multiply(bone.quaternion).normalize();
    if (_qRel.w < 0) _qRel.set(-_qRel.x, -_qRel.y, -_qRel.z, -_qRel.w);

    const axis = ik?.boneAxisLocal?.get(bone);
    if (axis) {
      const dot = _qRel.x * axis.x + _qRel.y * axis.y + _qRel.z * axis.z;
      _projV.copy(axis).multiplyScalar(dot);
      _qTwist.set(_projV.x, _projV.y, _projV.z, _qRel.w);
      const tLen = _qTwist.length();
      if (tLen > 1e-6) _qTwist.divideScalar(tLen);
      else _qTwist.identity();

      _qSwing.copy(_qRel).multiply(_qTwist.clone().invert()).normalize();
      if (_qSwing.w < 0) _qSwing.set(-_qSwing.x, -_qSwing.y, -_qSwing.z, -_qSwing.w);

      const swingAng = 2 * Math.acos(THREE.MathUtils.clamp(_qSwing.w, -1, 1));
      if (swingAng > maxSwingRad && swingAng > 1e-5) {
        _qDelta.identity().slerp(_qSwing, maxSwingRad / swingAng);
        _qSwing.copy(_qDelta);
      }

      if (_qTwist.w < 0) _qTwist.set(-_qTwist.x, -_qTwist.y, -_qTwist.z, -_qTwist.w);
      const twistAng = 2 * Math.acos(THREE.MathUtils.clamp(_qTwist.w, -1, 1));
      if (twistAng > maxTwistRad && twistAng > 1e-5) {
        _qDelta.identity().slerp(_qTwist, maxTwistRad / twistAng);
        _qTwist.copy(_qDelta);
      }

      bone.quaternion.copy(baseQ).multiply(_qSwing).multiply(_qTwist).normalize();
    } else {
      const angle = 2 * Math.acos(THREE.MathUtils.clamp(_qRel.w, -1, 1));
      if (angle > maxSwingRad && angle > 1e-5) {
        _qDelta.identity().slerp(_qRel, maxSwingRad / angle);
        bone.quaternion.copy(baseQ).multiply(_qDelta).normalize();
      }
    }
  }

  function applyWorldSwingToBone(bone, fromDirWorld, toDirWorld, weight, fallbackAxis = null) {
    if (!bone || weight <= 0.001) return;
    if (fromDirWorld.lengthSq() < 1e-6 || toDirWorld.lengthSq() < 1e-6) return;

    _qAnimLocal.copy(bone.quaternion);
    bone.getWorldQuaternion(_qWorld);

    const dot = THREE.MathUtils.clamp(fromDirWorld.dot(toDirWorld), -1, 1);
    if (dot < -0.996) {
      if (fallbackAxis && fallbackAxis.lengthSq() > 1e-5) {
        _swingAxis.copy(fallbackAxis).normalize();
      } else {
        _swingAxis.crossVectors(fromDirWorld, _up);
        if (_swingAxis.lengthSq() < 1e-5) _swingAxis.set(1, 0, 0);
        _swingAxis.normalize();
      }
      _qDelta.setFromAxisAngle(_swingAxis, Math.PI * 0.98);
    } else {
      _qDelta.setFromUnitVectors(fromDirWorld, toDirWorld);
    }

    _qWorld.premultiply(_qDelta);

    if (bone.parent) {
      bone.parent.getWorldQuaternion(_qParent);
      _qTargetLocal.copy(_qParent).invert().multiply(_qWorld);
    } else {
      _qTargetLocal.copy(_qWorld);
    }
    bone.quaternion.copy(_qAnimLocal).slerp(_qTargetLocal, THREE.MathUtils.clamp(weight, 0, 1)).normalize();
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

    const maxReach = (L1 + L2) * 0.985;
    const minReach = Math.max(Math.abs(L1 - L2) + 0.06, (L1 + L2) * 0.30);
    const rawDist = _vA.distanceTo(endTargetWorld);
    const d = THREE.MathUtils.clamp(rawDist, minReach, maxReach);

    if (rawDist < 1e-5) return;
    _toTgt.subVectors(endTargetWorld, _vA).divideScalar(rawDist);

    getCharacterAxes(item);
    const sideSign = isLeft ? 1 : -1;

    if (isLeg) {
      const backward = -_toTgt.dot(_charFwd);
      if (backward > 0.62) _toTgt.addScaledVector(_charFwd, backward - 0.62).normalize();
    } else {
      const behind = -_toTgt.dot(_charFwd);
      if (behind > 0.50) _toTgt.addScaledVector(_charFwd, behind - 0.50).normalize();
    }

    if (midHandle && midHandle.weight > 0.01) {
      _pole.subVectors(midHandle.target, _vA).normalize();
    } else if (isLeg) {
      _pole.copy(_charFwd).multiplyScalar(0.95).addScaledVector(_charRight, sideSign * 0.16).normalize();
    } else {
      const relY = endTargetWorld.y - _vA.y;
      const overheadBlend = THREE.MathUtils.clamp(relY / (L1 + L2) * 0.8, 0, 1);
      const outAmt = 0.52;
      const downAmt = THREE.MathUtils.lerp(-0.70, -0.15, overheadBlend);
      const backAmt = THREE.MathUtils.lerp(-0.55, 0.14, overheadBlend);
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
      _fbPole.copy(_charRight).multiplyScalar(sideSign * 0.80).addScaledVector(_charFwd, isLeg ? 0.68 : -0.60);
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

    const hingeDot = THREE.MathUtils.clamp(_des1.dot(_des2), -1, 1);
    const bendAxis = _foreLat.crossVectors(_des1, _des2);
    if (bendAxis.dot(_ortho) > 0.05) {
      _des2.copy(_des1);
    } else if (hingeDot < -0.82) {
      _des2.copy(_des1).multiplyScalar(-0.82).addScaledVector(_ortho, -Math.sqrt(1 - 0.82 * 0.82)).normalize();
    }

    const hingeCross = _foreLat.crossVectors(_toTgt, _ortho);

    applyWorldSwingToBone(rootBone, _dir1, _des1, limbWeight, hingeCross);
    clampSwingAndTwistFromBase(item, rootBone, isLeg ? 1.50 : 2.05, isLeg ? 0.32 : 0.78);
    commitBoneTransform(rootBone);

    midBone.getWorldPosition(_vB);
    endBone.getWorldPosition(_vC);
    _dir2.subVectors(_vC, _vB).normalize();
    applyWorldSwingToBone(midBone, _dir2, _des2, limbWeight, hingeCross);

    const localUp = ik.limbUpLocal?.get(midBone);
    if (localUp && _foreLat.lengthSq() > 1e-5) {
      _foreLat.normalize();
      _foreRefUp.crossVectors(_foreLat, _des2).normalize();
      midBone.getWorldQuaternion(_qWorld);
      _foreActualUp.copy(localUp).applyQuaternion(_qWorld).normalize();
      const maxRoll = isLeg ? 0.15 : 0.75;
      const rawRoll = THREE.MathUtils.clamp(signedAngleAround(_foreRefUp, _foreActualUp, _des2), -maxRoll, maxRoll);

      let smoothRoll = rawRoll;
      if (!isLeg) {
        const sideKey = isLeft ? 'left' : 'right';
        if (ik.hasForeRoll[sideKey]) {
          const prevR = ik.prevForeRoll[sideKey];
          const stepDelta = THREE.MathUtils.clamp(rawRoll - prevR, -0.10, 0.10);
          smoothRoll = THREE.MathUtils.clamp(prevR + stepDelta * (1 - Math.exp(-12 * dt)), -maxRoll, maxRoll);
        }
        ik.prevForeRoll[sideKey] = smoothRoll;
        ik.hasForeRoll[sideKey] = true;
      } else {
        smoothRoll = 0;
      }

      const actualAngle = signedAngleAround(_foreRefUp, _foreActualUp, _des2);
      const excess = actualAngle - smoothRoll;
      if (Math.abs(excess) > 0.02) {
        _qDelta.setFromAxisAngle(_des2, -excess * 0.85);
        midBone.getWorldQuaternion(_qWorld);
        _qWorld.premultiply(_qDelta);
        if (midBone.parent) {
          midBone.parent.getWorldQuaternion(_qParent);
          midBone.quaternion.copy(_qParent).invert().multiply(_qWorld).normalize();
        } else {
          midBone.quaternion.copy(_qWorld).normalize();
        }
        commitBoneTransform(midBone);
      }
    }
    clampSwingAndTwistFromBase(item, midBone, 2.45, isLeg ? 0.18 : 0.78);
    commitBoneTransform(midBone);

    if (isLeg && !midHandle?.grabbed) {
      const footUpL = ik.footUpLocal?.get(endBone);
      if (footUpL) {
        endBone.getWorldQuaternion(_qWorld);
        _vD.copy(footUpL).applyQuaternion(_qWorld).normalize();
        if (_vD.dot(_up) > 0.35) {
          applyWorldSwingToBone(endBone, _vD, _up, limbWeight * 0.75);
          clampSwingAndTwistFromBase(item, endBone, 0.65, 0.25);
          commitBoneTransform(endBone);
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // 4. Stance-Anchored Balance Recovery Step
  // ------------------------------------------------------------------
  const _stepDir = new THREE.Vector3();
  const _stepLF = new THREE.Vector3();
  const _stepRF = new THREE.Vector3();
  const _stepNew = new THREE.Vector3();
  const _stepMidBefore = new THREE.Vector3();
  const _stepMidAfter = new THREE.Vector3();

  function triggerBalanceStep(item, dirX, dirZ, stepDist = 0.26, force = false) {
    const ik = item?.ik;
    if (!ik) return false;
    const m = ik.rig.map;
    if (!m.leftFoot || !m.rightFoot) return false;
    const now = performance.now();
    const bs = ik.balanceStep;
    const scale = Math.max(0.1, item.object.scale.x);
    if (bs.active || (now - ik.lastStepMs) < (force ? 900 : 1800)) return false;
    if (!force && ik.hipDisp.length() < 0.16 * scale) return false;

    const len = Math.hypot(dirX, dirZ);
    if (len < 1e-4) return false;
    _stepDir.set(dirX / len, 0, dirZ / len);
    const stride = THREE.MathUtils.clamp(stepDist, 0.18 * scale, 0.38 * scale);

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

    bs.startRoot.copy(item.object.position);
    const desired = new THREE.Vector3(bs.startRoot.x + shiftX, bs.startRoot.y, bs.startRoot.z + shiftZ);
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
    bs.dur = 0.34;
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
  // 6. Post-Animation Character Pose Pass
  // ------------------------------------------------------------------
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

    const limbAnimCap = ik.animActive ? 0.85 : 0.98;
    const lookAnimCap = ik.animActive ? 0.78 : 0.90;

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

    const dispMag = ik.hipDisp.length();
    const leanMag = ik.torsoPullLean.length();
    const torsoMag = ik.torsoSpring.disp.length();

    if (m.hips) applyHipOffset(item, m.hips, dispMag, scale);

    if (torsoMag > 0.002 || dispMag > 0.002 || leanMag > 0.002) {
      const totalLeanX = THREE.MathUtils.clamp(ik.torsoSpring.disp.x + ik.torsoPullLean.x - ik.hipDisp.x * 0.50, -0.40, 0.40);
      const totalLeanZ = THREE.MathUtils.clamp(ik.torsoSpring.disp.z + ik.torsoPullLean.y - ik.hipDisp.y * 0.50, -0.40, 0.40);
      _vD.copy(_up).add(new THREE.Vector3(totalLeanX, 0, totalLeanZ)).normalize();
      if (m.spine) {
        applyWorldSwingToBone(m.spine, _up, _vD, ik.animActive ? 0.48 : 0.64);
        clampSwingAndTwistFromBase(item, m.spine, 0.45, 0.25);
      }
      if (m.chest) {
        applyWorldSwingToBone(m.chest, _up, _vD, ik.animActive ? 0.42 : 0.58);
        clampSwingAndTwistFromBase(item, m.chest, 0.42, 0.25);
      }
    }

    const bs = ik.balanceStep;
    const lf = ik.handles.leftFoot;
    const lk = ik.handles.leftKnee;
    const rf = ik.handles.rightFoot;
    const rk = ik.handles.rightKnee;
    const pl = ik.plant;

    let anyGrab = ik.bodyHandles.size > 0;
    if (!anyGrab) {
      for (const k in ik.handles) { if (ik.handles[k].grabbed) { anyGrab = true; break; } }
    }
    const lifted = ik.liftOffsetY > 0.03 * scale;
    const disturbed = bs.active || anyGrab || dispMag > 0.002 || torsoMag > 0.006 || leanMag > 0.006;

    if (lifted) {
      pl.L = null; pl.R = null; pl.calmT = 0;
    } else if (disturbed) {
      pl.calmT = 0;
      if (hasLegL && !pl.L) pl.L = _footLPos.clone();
      if (hasLegR && !pl.R) pl.R = _footRPos.clone();
    } else {
      pl.calmT += dt;
      if (pl.calmT > 0.35) { pl.L = null; pl.R = null; }
    }

    if (bs.active && hasLegL && hasLegR) {
      const tau = THREE.MathUtils.clamp(bs.t / bs.dur, 0, 1);
      const liftArc = Math.sin(tau * Math.PI) * 0.095 * scale;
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
          solveTwoBoneLimb(item, m.leftThigh, m.leftCalf, m.leftFoot, _vA, 0.72, null, true, true, dt);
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
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, _vA, 0.72, null, true, false, dt);
        } else if (pl.R) {
          solveTwoBoneLimb(item, m.rightThigh, m.rightCalf, m.rightFoot, pl.R, 1.0, null, true, false, dt);
        }
      }
    }

    const headHandle = ik.handles.head;
    if (m.head) {
      m.head.getWorldQuaternion(_qWorld);
      _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();

      if (headHandle && headHandle.weight > 0.01) {
        m.head.getWorldPosition(_vA);
        _vB.subVectors(headHandle.target, _vA);
        if (_vB.lengthSq() > 1e-4) {
          _vB.normalize();
          if (m.neck) {
            applyWorldSwingToBone(m.neck, _curHeadFwd, _vB, headHandle.weight * 0.42);
            clampSwingAndTwistFromBase(item, m.neck, 0.45, 0.25);
          }
          m.head.getWorldQuaternion(_qWorld);
          _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();
          applyWorldSwingToBone(m.head, _curHeadFwd, _vB, headHandle.weight * 0.78);
          clampSwingAndTwistFromBase(item, m.head, 0.68, 0.35);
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
          const yaw = THREE.MathUtils.clamp(Math.atan2(rightDot, Math.max(0.05, fwdDot)) + ik.headSpring.disp.x, -1.02, 1.02);
          const pitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(_vB.y, -0.95, 0.95)) + ik.headSpring.disp.y, -0.50, 0.50);

          if (fwdDot > -0.78) {
            const cosP = Math.cos(pitch);
            _vC.copy(_charFwd).multiplyScalar(Math.cos(yaw) * cosP)
              .addScaledVector(_charRight, Math.sin(yaw) * cosP)
              .addScaledVector(_up, Math.sin(pitch))
              .normalize();

            if (m.neck) {
              applyWorldSwingToBone(m.neck, _curHeadFwd, _vC, lookAnimCap * 0.36);
              clampSwingAndTwistFromBase(item, m.neck, 0.42, 0.25);
            }
            m.head.getWorldQuaternion(_qWorld);
            _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();
            applyWorldSwingToBone(m.head, _curHeadFwd, _vC, lookAnimCap * 0.72);
            clampSwingAndTwistFromBase(item, m.head, 0.68, 0.35);
          }
        }
      } else if (ik.headSpring.disp.lengthSq() > 1e-5) {
        _vC.copy(_curHeadFwd)
          .addScaledVector(_charRight, ik.headSpring.disp.x)
          .addScaledVector(_up, ik.headSpring.disp.y)
          .normalize();
        if (m.neck) {
          applyWorldSwingToBone(m.neck, _curHeadFwd, _vC, 0.35);
          clampSwingAndTwistFromBase(item, m.neck, 0.42, 0.25);
        }
        m.head.getWorldQuaternion(_qWorld);
        _curHeadFwd.copy(ik.headLocalFwd).applyQuaternion(_qWorld).normalize();
        applyWorldSwingToBone(m.head, _curHeadFwd, _vC, 0.68);
        clampSwingAndTwistFromBase(item, m.head, 0.68, 0.35);
      }
    }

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

    for (const h of ik.bodyHandles.values()) {
      if (h.weight > 0.005) solveBodyChain(item, h, h.weight);
    }

    applyFacialLipSync(item);

    endPose(item);
    if (shouldFlushSkin) flushVSplatSkinning(item);
  }

  // ------------------------------------------------------------------
  // 7. Spring Physics, Step Completion & Handle Visuals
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

    ik.pushAccum.multiplyScalar(Math.exp(-5.0 * dt));
    stepSpring3(ik.headSpring.disp, ik.headSpring.vel, 85.0, 14.0, dt, 0.42);
    stepSpring3(ik.torsoSpring.disp, ik.torsoSpring.vel, 62.0, 12.0, dt, 0.35);

    const bs = ik.balanceStep;
    if (bs.active) {
      bs.t += dt;
      const tau = THREE.MathUtils.clamp(bs.t / bs.dur, 0, 1);
      const s = tau * tau * tau * (10 + tau * (-15 + 6 * tau));
      item.object.position.lerpVectors(bs.startRoot, bs.targetRoot, s);
      if (tau >= 1) {
        bs.active = false;
        item.object.position.copy(bs.targetRoot);
        ik.hipDisp.multiplyScalar(0.20);
        ik.hipVel.set(0, 0);
        const swingFoot = bs.targetFoot.clone();
        const stanceFoot = bs.plantedFoot.clone();
        ik.plant.L = bs.side === 'left' ? swingFoot : stanceFoot;
        ik.plant.R = bs.side === 'left' ? stanceFoot : swingFoot;
        ik.plant.calmT = 0;
      }
    }

    for (const [part, h] of Object.entries(ik.handles)) {
      const touched =
        (part === 'leftHand' && ik.handTouchTimer.left > 0) ||
        (part === 'rightHand' && ik.handTouchTimer.right > 0) ||
        (part === 'leftKnee' && ik.kneeTouchTimer.left > 0) ||
        (part === 'rightKnee' && ik.kneeTouchTimer.right > 0);

      if (h.grabbed || touched) {
        h.weight = THREE.MathUtils.lerp(h.weight, touched ? 0.88 : 1.0, 1 - Math.exp(-18 * dt));
      } else {
        h.weight = THREE.MathUtils.lerp(h.weight, 0.0, 1 - Math.exp(-5.5 * dt));
        if (h.weight < 0.003) h.weight = 0;
      }
    }

    for (const [bone, h] of ik.bodyHandles) {
      if (h.grabbed) {
        h.weight = THREE.MathUtils.lerp(h.weight, 1.0, 1 - Math.exp(-18 * dt));
      } else {
        h.weight = THREE.MathUtils.lerp(h.weight, 0.0, 1 - Math.exp(-5.5 * dt));
        if (h.weight < 0.003) ik.bodyHandles.delete(bone);
      }
    }

    const anyGrabbed = ik.handles.leftHand?.grabbed || ik.handles.rightHand?.grabbed || ik.handles.hips?.grabbed || ik.handles.head?.grabbed;
    if (!anyGrabbed) {
      ik.torsoPullLean.lerp(_vE.set(0, 0), 1 - Math.exp(-7.5 * dt));
      if (ik.liftOffsetY > 0.001 || Math.abs(ik.liftVelY) > 0.001) {
        ik.liftVelY -= 9.81 * scale * dt;
        ik.liftOffsetY += ik.liftVelY * dt;
        if (ik.liftOffsetY <= 0) {
          ik.liftOffsetY = 0;
          ik.liftVelY = 0;
        }
      }
    }

    if (!ik.handles.hips?.grabbed) {
      const stiffness = 46.0;
      const damping = 10.5;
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

    const maxSway = 0.16 * scale;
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
      if (item.object.visible) {
        item.ik.rig.vsplatBridge?.syncFromEngine();
      }
      stepCharacterPhysics(item, dt);

      if (item.object.visible) {
        applyCharacterPose(item, true, dt);
      }

      updateHandleVisuals(item);
    }
  }

  // ------------------------------------------------------------------
  // 8. Character Collision Capsules & Hand Touch Physics
  // ------------------------------------------------------------------
  const _capA = new THREE.Vector3();
  const _capB = new THREE.Vector3();

  function getCharacterBodyCapsules(item) {
    const out = [];
    if (!item?.ik || !item.object.visible || item.classification !== 'character') return out;
    item.ik.rig.vsplatBridge?.syncFromEngine();
    item.object.updateMatrixWorld(true);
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
      _touchNormal.copy(contactNormal).negate().multiplyScalar(Math.max(0.010, pen * 1.40));
    } else {
      _touchNormal.set(0, 0, 0);
    }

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
      getCharacterAxes(item);
      const rDot = _pushVec.dot(_charRight);
      const fDot = _pushVec.dot(_charFwd);
      ik.headSpring.vel.x = THREE.MathUtils.clamp(ik.headSpring.vel.x + rDot * 34.0, -4.0, 4.0);
      ik.headSpring.vel.y = THREE.MathUtils.clamp(ik.headSpring.vel.y + (fDot * 20.0 + _pushVec.y * 24.0), -3.5, 3.5);
      if (speed > 0.90) {
        ik.torsoSpring.vel.x += _pushVec.x * 14.0;
        ik.torsoSpring.vel.z += _pushVec.z * 14.0;
      }
    } else if (part === 'torso') {
      ik.torsoSpring.vel.x = THREE.MathUtils.clamp(ik.torsoSpring.vel.x + _pushVec.x * 24.0, -3.5, 3.5);
      ik.torsoSpring.vel.z = THREE.MathUtils.clamp(ik.torsoSpring.vel.z + _pushVec.z * 24.0, -3.5, 3.5);

      const intoDot = contactNormal ? Math.max(0, -handVel.dot(contactNormal)) : speed;
      if (intoDot > 0.78 || pen > 0.038) {
        ik.hipVel.x += handVel.x * 3.6 * dt;
        ik.hipVel.y += handVel.z * 3.6 * dt;
        ik.pushAccum.x += _pushVec.x * 0.70;
        ik.pushAccum.y += _pushVec.z * 0.70;

        const accumMag = ik.pushAccum.length();
        if (intoDot > 1.15 || accumMag > 0.15 * scale) {
          const sx = intoDot > 1.15 ? handVel.x : ik.pushAccum.x;
          const sz = intoDot > 1.15 ? handVel.z : ik.pushAccum.y;
          if (triggerBalanceStep(item, sx, sz, Math.min(0.38 * scale, (0.20 + intoDot * 0.14) * scale))) {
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
  const _ccdE = new THREE.Vector3();
  const _ccdJ = new THREE.Vector3();
  const _ccdFrom = new THREE.Vector3();
  const _ccdTo = new THREE.Vector3();
  const _rtQ = new THREE.Quaternion();
  const _rtQ2 = new THREE.Quaternion();
  const _rtV = new THREE.Vector3();
  const _rtV2 = new THREE.Vector3();

  const GRAB_SKIP_RE = /finger|thumb|index|middle|ring|pinky|pinkie|toe|ball|facial|jaw|lip|eyelid|brow|cheek|nose|eye|tongue|teeth|twist|helper|corrective/i;
  const PART_BONE_KEY = {
    leftHand: 'leftHand', rightHand: 'rightHand',
    leftElbow: 'leftForeArm', rightElbow: 'rightForeArm',
    leftKnee: 'leftCalf', rightKnee: 'rightCalf',
    leftFoot: 'leftFoot', rightFoot: 'rightFoot',
    head: 'head', hips: 'hips'
  };

  function handleBone(handle) {
    if (!handle) return null;
    if (handle.bone) return handle.bone;
    const m = handle.item?.ik?.rig?.map;
    const key = PART_BONE_KEY[handle.part];
    return (m && key) ? (m[key] || null) : null;
  }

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
      const dx = THREE.MathUtils.clamp((_grip.x - item.object.position.x) * 0.15, -0.15 * scale, 0.15 * scale);
      const dz = THREE.MathUtils.clamp((_grip.z - item.object.position.z) * 0.15, -0.15 * scale, 0.15 * scale);
      ik.hipDisp.set(dx, dz);
      return;
    }
    if (handle.part === 'bone') return;

    if (handle.part === 'hips' && m.hips) {
      m.hips.getWorldPosition(_pt);
      const dx = _grip.x - _pt.x;
      const dz = _grip.z - _pt.z;
      const targetX = THREE.MathUtils.clamp(ik.hipDisp.x + dx * 0.55, -0.16 * scale, 0.16 * scale);
      const targetZ = THREE.MathUtils.clamp(ik.hipDisp.y + dz * 0.55, -0.16 * scale, 0.16 * scale);
      const k = 1 - Math.exp(-14 * dt);
      const prevX = ik.hipDisp.x;
      const prevZ = ik.hipDisp.y;
      ik.hipDisp.x = THREE.MathUtils.lerp(ik.hipDisp.x, targetX, k);
      ik.hipDisp.y = THREE.MathUtils.lerp(ik.hipDisp.y, targetZ, k);
      if (dt > 0.001) ik.hipVel.set((ik.hipDisp.x - prevX) / dt, (ik.hipDisp.y - prevZ) / dt);

      const liftDelta = Math.max(0, _grip.y - (handle.grabStartY || _grip.y));
      ik.liftOffsetY = THREE.MathUtils.lerp(ik.liftOffsetY, THREE.MathUtils.clamp(liftDelta, 0, 0.45 * scale), k);
      ik.liftVelY = 0;

      if (Math.hypot(dx, dz) > 0.26 * scale && liftDelta < 0.06 * scale) {
        triggerBalanceStep(item, dx, dz, 0.26 * scale, false);
      }
    } else if (handle.part === 'head' && m.head) {
      m.head.getWorldPosition(_pt);
      const dx = _grip.x - _pt.x;
      const dz = _grip.z - _pt.z;
      ik.torsoSpring.vel.x += dx * 8.0 * dt;
      ik.torsoSpring.vel.z += dz * 8.0 * dt;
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
          const over = Math.min(0.40, (pullDist - reach) / Math.max(0.2, scale));
          _vD.subVectors(_grip, _vA).setY(0);
          if (_vD.lengthSq() > 1e-5) {
            _vD.normalize();
            ik.torsoPullLean.lerp(_vE.set(_vD.x * over * 0.45, _vD.z * over * 0.45), 1 - Math.exp(-10 * dt));
            if (pullDist > reach + 0.34 * scale) {
              triggerBalanceStep(item, _vD.x, _vD.z, 0.26 * scale, true);
            }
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

  function solveBodyChain(item, h, w) {
    const end = h.bone;
    if (!end || !h.chain.length) return;
    for (let iter = 0; iter < 3; iter++) {
      for (const j of h.chain) {
        end.getWorldPosition(_ccdE);
        j.getWorldPosition(_ccdJ);
        _ccdFrom.subVectors(_ccdE, _ccdJ);
        _ccdTo.subVectors(h.target, _ccdJ);
        if (_ccdFrom.lengthSq() < 1e-8 || _ccdTo.lengthSq() < 1e-8) continue;
        applyWorldSwingToBone(j, _ccdFrom.normalize(), _ccdTo.normalize(), w * 0.40);
        clampSwingAndTwistFromBase(item, j, 0.65, 0.22);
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

  const deskRay = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let deskGrabHandle = null;
  const deskPlane = new THREE.Plane();
  const deskHit = new THREE.Vector3();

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

