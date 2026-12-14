import * as THREE from 'three';

/**
 * Character IK, Balance Physics, Viewer Look-At & Facial Lip-Sync (ik.js)
 * - Supports Viggle VSPLAT (86/119/441-joint MetaHuman) & GLB (Mixamo/RPM/Standard)
 * - Always runs AFTER base animation so animations remain prioritized
 * - Handles: Left/Right Hand, Left/Right Elbow, Head, Hips
 */
export function createIKManager(ctx) {
  const {
    scene,
    renderer,
    getItems,
    getSelected,
    getViewerWorldPos,
    onModeChanged
  } = ctx;

  let ikMode = false;
  let lookAtEnabled = true;
  let hoveredHandle = null;

  const handleGroup = new THREE.Group();
  scene.add(handleGroup);

  // Shared geometries/materials for lightweight VR handles
  const sphereGeo = new THREE.SphereGeometry(0.048, 16, 14);
  const HANDLE_COLORS = {
    leftHand: 0x38bdf8,
    rightHand: 0x38bdf8,
    leftElbow: 0x818cf8,
    rightElbow: 0x818cf8,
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
  // 1. Smart Bone & Facial Rig Discovery
  // ------------------------------------------------------------------
  function collectAllBones(root) {
    const bones = [];
    const seen = new Set();
    const addBone = (b) => {
      if (b && !seen.has(b) && (b.isBone || b.isObject3D)) {
        seen.add(b);
        bones.push(b);
      }
    };

    if (Array.isArray(root.bones)) root.bones.forEach(addBone);
    if (Array.isArray(root.joints)) root.joints.forEach(addBone);
    if (root.skeleton?.bones) root.skeleton.bones.forEach(addBone);

    root.traverse((o) => {
      if (o.isBone) addBone(o);
      if (o.skeleton?.bones) o.skeleton.bones.forEach(addBone);
    });
    return bones;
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
    const bones = collectAllBones(root);

    const map = {
      hips: findBone(bones, [/^pelvis$/i, /hips?/i, /pelvis/i, /^root_?jnt$/i]),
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

      leftThigh: findBone(bones, [/thigh_l$/i, /leftupleg/i, /thigh[_.]?l/i]),
      rightThigh: findBone(bones, [/thigh_r$/i, /rightupleg/i, /thigh[_.]?r/i]),

      // MetaHuman 441-joint / Standard Facial Bones
      jaw: findBone(bones, [/^FACIAL_C_Jaw$/i, /facial.*jaw$/i, /^jaw$/i, /jaw_?bone/i, /chin/i]),
      lowerLip: findBone(bones, [/FACIAL_C_LowerLipRotation/i, /FACIAL_C_MouthLowerLip/i, /lower_?lip/i]),
      upperLip: findBone(bones, [/FACIAL_C_UpperLipRaise/i, /FACIAL_C_MouthUpperLip/i, /upper_?lip/i]),
      leftLipCorner: findBone(bones, [/FACIAL_L_LipCorner/i, /lip_?corner_?l/i, /mouth_?l/i]),
      rightLipCorner: findBone(bones, [/FACIAL_R_LipCorner/i, /lip_?corner_?r/i, /mouth_?r/i]),
      eyelids: findAllBones(bones, /FACIAL_[LR]_EyelidUpper|eyelid.*upper|blink/i)
    };

    // GLB Morph target meshes for lip-sync
    const morphMeshes = [];
    root.traverse((o) => {
      if ((o.isMesh || o.isSkinnedMesh) && o.morphTargetDictionary && o.morphTargetInfluences) {
        morphMeshes.push(o);
      }
    });

    const hasFaceBones = !!(map.jaw || map.lowerLip);
    const hasMorphs = morphMeshes.length > 0;
    let rigSummary = `${bones.length} bones`;
    if (hasFaceBones) rigSummary += ' | Face Rig Ready';
    else if (hasMorphs) rigSummary += ' | Morph Face Ready';
    else if (bones.length > 0) rigSummary += ' | Body Rig (head-cadence talk)';
    else rigSummary = 'No skeleton bones detected';

    return { bones, map, morphMeshes, hasFaceBones, hasMorphs, rigSummary };
  }

  // ------------------------------------------------------------------
  // 2. Attach / Detach Character IK State & Handles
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

  function attachCharacter(item) {
    if (!item || item.ik) return;
    const rig = mapCharacterRig(item.object);

    const handles = {};
    if (rig.map.leftUpperArm && rig.map.leftForeArm && rig.map.leftHand) {
      handles.leftHand = createHandle(item, 'leftHand');
      handles.leftElbow = createHandle(item, 'leftElbow');
    }
    if (rig.map.rightUpperArm && rig.map.rightForeArm && rig.map.rightHand) {
      handles.rightHand = createHandle(item, 'rightHand');
      handles.rightElbow = createHandle(item, 'rightElbow');
    }
    if (rig.map.head) handles.head = createHandle(item, 'head');
    if (rig.map.hips) handles.hips = createHandle(item, 'hips');

    const ikState = {
      rig,
      rigSummary: rig.rigSummary,
      handles,
      speech: { open: 0, wide: 0, pucker: 0, energy: 0 },
      animActive: false,
      poseAppliedThisFrame: false,

      // Balance spring physics (hips + torso counter-lean)
      hipDisp: new THREE.Vector2(0, 0),
      hipVel: new THREE.Vector2(0, 0),
      hipGrabOffset: new THREE.Vector2(0, 0),
      hipPushed: false,
      headGrabWeight: 0,

      // Natural periodic blink & talking micro-motion
      blinkTimer: 1.5 + Math.random() * 2.5,
      blinkAmount: 0,
      talkPhase: Math.random() * 6.28
    };

    item.ik = ikState;

    // Hook @viggle/splat-engine-three's post-animation 'update' event so bone overrides
    // happen right after clip evaluation and BEFORE splat skinning!
    if (item.type === 'VSPLAT' && typeof item.object.addEventListener === 'function') {
      const listener = () => {
        if (!item.ik) return;
        applyCharacterPose(item);
        item.ik.poseAppliedThisFrame = true;
      };
      item.object.addEventListener('update', listener);
      ikState.vsplatListener = listener;
    }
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
  // 3. Analytical World-Space Bone Solvers (Rig-Axis Agnostic)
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
  const _desElbow = new THREE.Vector3();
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

  function getCharacterAxes(item) {
    const m = item.ik.rig.map;
    if (m.leftUpperArm && m.rightUpperArm) {
      m.leftUpperArm.getWorldPosition(_vA);
      m.rightUpperArm.getWorldPosition(_vB);
      _charRight.subVectors(_vA, _vB);
      _charRight.y = 0;
      if (_charRight.lengthSq() > 1e-5) {
        _charRight.normalize();
        // (left - right) x Up = character's anatomical forward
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

  // Blend a world-space swing rotation onto a bone on top of its animated local quaternion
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

  // Two-bone analytical arm solver starting from current animated pose
  function solveTwoBoneArm(item, upperBone, foreBone, handBone, handTargetWorld, armWeight, elbowHandle) {
    if (!upperBone || !foreBone || !handBone || armWeight <= 0.005) return;

    upperBone.getWorldPosition(_vA); // shoulder
    foreBone.getWorldPosition(_vB);  // elbow
    handBone.getWorldPosition(_vC);  // wrist

    const L1 = _vA.distanceTo(_vB);
    const L2 = _vB.distanceTo(_vC);
    if (L1 < 0.02 || L2 < 0.02) return;

    _dir1.subVectors(_vB, _vA).normalize();
    _dir2.subVectors(_vC, _vB).normalize();

    const maxReach = (L1 + L2) * 0.992;
    const minReach = Math.abs(L1 - L2) + 0.02;
    const rawDist = _vA.distanceTo(handTargetWorld);
    const d = THREE.MathUtils.clamp(rawDist, minReach, maxReach);

    _toTgt.subVectors(handTargetWorld, _vA).normalize();

    // Natural anatomical elbow pole (back + down + outward), overridden if user grabs elbow!
    getCharacterAxes(item);
    const isLeft = (upperBone === item.ik.rig.map.leftUpperArm);
    const sideSign = isLeft ? 1 : -1;

    if (elbowHandle && elbowHandle.weight > 0.01) {
      _pole.subVectors(elbowHandle.target, _vA);
      // Blend grabbed elbow pole with natural hint
      _vD.copy(_charFwd).multiplyScalar(-0.65).addScaledVector(_up, -0.7).addScaledVector(_charRight, sideSign * 0.35);
      _pole.normalize().lerp(_vD.normalize(), 1 - elbowHandle.weight);
    } else {
      // Blend current animated elbow direction with natural anatomical back-down hint
      _vD.copy(_charFwd).multiplyScalar(-0.65).addScaledVector(_up, -0.70).addScaledVector(_charRight, sideSign * 0.35).normalize();
      _pole.copy(_dir1).lerp(_vD, 0.55).normalize();
    }

    // Orthogonalize pole against shoulder->target axis
    _ortho.copy(_pole).addScaledVector(_toTgt, -_pole.dot(_toTgt));
    if (_ortho.lengthSq() < 1e-5) {
      _ortho.set(0, -1, 0).addScaledVector(_toTgt, -_toTgt.y * -1);
      if (_ortho.lengthSq() < 1e-5) _ortho.set(1, 0, 0);
    }
    _ortho.normalize();

    const cosAlpha = THREE.MathUtils.clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -0.999, 0.999);
    const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));

    _des1.copy(_toTgt).multiplyScalar(cosAlpha).addScaledVector(_ortho, sinAlpha).normalize();
    _desElbow.copy(_vA).addScaledVector(_des1, L1);
    _des2.subVectors(handTargetWorld, _desElbow);
    if (_des2.lengthSq() < 1e-6) _des2.copy(_des1);
    else _des2.normalize();

    // Apply shoulder swing, then recompute elbow->hand to apply forearm swing
    applyWorldSwingToBone(upperBone, _dir1, _des1, armWeight);
    foreBone.getWorldPosition(_vB);
    handBone.getWorldPosition(_vC);
    _dir2.subVectors(_vC, _vB).normalize();
    applyWorldSwingToBone(foreBone, _dir2, _des2, armWeight);
  }

  // ------------------------------------------------------------------
  // 4. Lip-Sync & Natural Blinking (VSPLAT MetaHuman + GLB Morphs)
  // ------------------------------------------------------------------
  const JAW_MORPH_RE = /^(jawopen|mouthopen|viseme_aa|viseme_a|aa|oh|o|mouth_open|v_aa)$/i;
  const WIDE_MORPH_RE = /^(mouthsmile|mouthstretch|viseme_ee|viseme_ih|ee|ih|smile)$/i;
  const PUCKER_MORPH_RE = /^(mouthfunnel|mouthpucker|viseme_ou|viseme_u|ou|u|pucker)$/i;

  function applyFacialLipSync(item) {
    const ik = item.ik;
    const m = ik.rig.map;
    const sp = ik.speech || { open: 0, wide: 0, pucker: 0, energy: 0 };

    // 1) MetaHuman / VSPLAT Jaw & Lip Bones
    if (m.jaw) {
      // MetaHuman jaw opens around local Z or X depending on joint orientation;
      // use negative/positive pitch cleanly (MetaHuman FACIAL_C_Jaw opens by rotating +Z or +X)
      const jawAngle = sp.open * 0.34;
      _euler.set(jawAngle * 0.85, 0, jawAngle * 0.15, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.jaw.quaternion.multiply(_qEuler);
    }
    if (m.lowerLip) {
      _euler.set(sp.open * 0.22 + sp.pucker * 0.10, 0, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.lowerLip.quaternion.multiply(_qEuler);
    }
    if (m.upperLip) {
      _euler.set(-sp.open * 0.08 - sp.wide * 0.08, 0, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.upperLip.quaternion.multiply(_qEuler);
    }
    if (m.leftLipCorner && m.rightLipCorner) {
      const spread = (sp.wide - sp.pucker) * 0.16;
      _euler.set(0, spread, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.leftLipCorner.quaternion.multiply(_qEuler);
      _euler.set(0, -spread, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.rightLipCorner.quaternion.multiply(_qEuler);
    }

    // Subtle eyelid blink
    if (m.eyelids.length > 0 && ik.blinkAmount > 0.01) {
      _euler.set(ik.blinkAmount * 0.42, 0, 0, 'XYZ');
      _qEuler.setFromEuler(_euler);
      for (const lid of m.eyelids) lid.quaternion.multiply(_qEuler);
    }

    // 2) GLB Morph Targets (if present)
    for (const mesh of ik.rig.morphMeshes) {
      const dict = mesh.morphTargetDictionary;
      const inf = mesh.morphTargetInfluences;
      for (const [name, idx] of Object.entries(dict)) {
        if (JAW_MORPH_RE.test(name)) {
          inf[idx] = THREE.MathUtils.clamp(sp.open * 0.95, 0, 1);
        } else if (WIDE_MORPH_RE.test(name)) {
          inf[idx] = THREE.MathUtils.clamp(sp.wide * 0.65, 0, 1);
        } else if (PUCKER_MORPH_RE.test(name)) {
          inf[idx] = THREE.MathUtils.clamp(sp.pucker * 0.70, 0, 1);
        }
      }
    }

    // 3) Subtle natural head talking cadence when speaking (works on all rigs including 86-joint body!)
    if (m.head && sp.energy > 0.04) {
      const nod = Math.sin(ik.talkPhase * 2.2) * sp.energy * 0.045;
      const tilt = Math.cos(ik.talkPhase * 1.3) * sp.energy * 0.03;
      _euler.set(nod, 0, tilt, 'XYZ');
      _qEuler.setFromEuler(_euler);
      m.head.quaternion.multiply(_qEuler);
    }
  }

  // ------------------------------------------------------------------
  // 5. Full Post-Animation Character Pose Pass (Animation Priority!)
  // ------------------------------------------------------------------
  function applyCharacterPose(item) {
    const ik = item.ik;
    if (!ik) return;
    const m = ik.rig.map;
    const scale = Math.max(0.05, item.object.scale.x);

    // Animation-priority cap: when an animation is actively playing,
    // cap IK/LookAt influence so the animation remains primary and readable
    const animCap = ik.animActive ? 0.68 : 0.92;

    item.object.updateMatrixWorld(true);
    getCharacterAxes(item);

    // A) Push & Balance Reaction on Hips + Spine Counter-Lean
    const dispMag = ik.hipDisp.length();
    if (m.hips && dispMag > 0.001) {
      // Convert world X/Z displacement into hips parent local space
      _vA.set(ik.hipDisp.x, -Math.min(0.14 * scale, dispMag * 0.25), ik.hipDisp.y);
      if (m.hips.parent) {
        m.hips.parent.getWorldQuaternion(_qParent);
        const parentScale = m.hips.parent.getWorldScale(_vB);
        _vA.applyQuaternion(_qParent.invert());
        _vA.divide(parentScale);
      }
      m.hips.position.add(_vA);
      m.hips.updateMatrixWorld(true);

      // Counter-balance lean on spine/chest (torso tilts opposite push to keep center of mass balanced)
      const leanStrength = THREE.MathUtils.clamp(dispMag / (0.32 * scale), 0, 1) * 0.28;
      if (leanStrength > 0.002) {
        _vC.set(-ik.hipDisp.x, 0, -ik.hipDisp.y).normalize();
        // World direction leaning slightly away from hip push
        _vD.copy(_up).addScaledVector(_vC, leanStrength).normalize();
        if (m.spine) applyWorldSwingToBone(m.spine, _up, _vD, 0.55);
        if (m.chest) applyWorldSwingToBone(m.chest, _up, _vD, 0.45);
      }
    }

    // B) Viewer Look-At (Neck + Head) OR Grabbed Head Target
    const headHandle = ik.handles.head;
    if (m.head) {
      if (headHandle && headHandle.weight > 0.01) {
        // User grabbed the head: look toward grabbed head offset / aim
        m.head.getWorldPosition(_vA);
        _vB.subVectors(headHandle.target, _vA);
        if (_vB.lengthSq() > 1e-4) {
          _vB.normalize();
          // Blend neck + head gently toward pulled head direction
          _vC.copy(_charFwd).lerp(_vB, 0.65).normalize();
          if (m.neck) applyWorldSwingToBone(m.neck, _charFwd, _vC, headHandle.weight * 0.40);
          applyWorldSwingToBone(m.head, _charFwd, _vC, headHandle.weight * 0.72);
        }
      } else if (lookAtEnabled) {
        const viewerPos = getViewerWorldPos();
        m.head.getWorldPosition(_vA);
        _vB.subVectors(viewerPos, _vA);
        const dist = _vB.length();
        if (dist > 0.15) {
          _vB.divideScalar(dist);
          // Clamp horizontal yaw (±62 deg) and vertical pitch (±32 deg) relative to character forward
          const fwdDot = _vB.dot(_charFwd);
          const rightDot = _vB.dot(_charRight);
          const yaw = THREE.MathUtils.clamp(Math.atan2(rightDot, Math.max(0.05, fwdDot)), -1.08, 1.08);
          const pitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(_vB.y, -0.95, 0.95)), -0.56, 0.56);

          // Only turn if viewer is mostly in front/side hemisphere
          if (fwdDot > -0.35) {
            const cosP = Math.cos(pitch);
            _vC.copy(_charFwd).multiplyScalar(Math.cos(yaw) * cosP)
              .addScaledVector(_charRight, Math.sin(yaw) * cosP)
              .addScaledVector(_up, Math.sin(pitch))
              .normalize();
            const lookW = ik.animActive ? 0.48 : 0.82;
            if (m.neck) applyWorldSwingToBone(m.neck, _charFwd, _vC, lookW * 0.36);
            applyWorldSwingToBone(m.head, _charFwd, _vC, lookW * 0.64);
          }
        }
      }
    }

    // C) Left & Right Arm Two-Bone IK (Hands & Elbows)
    const lh = ik.handles.leftHand;
    const le = ik.handles.leftElbow;
    if (lh && (lh.weight > 0.005 || (le && le.weight > 0.005))) {
      const w = Math.min(animCap, Math.max(lh.weight, (le?.weight || 0) * 0.75));
      if (!lh.grabbed && le && le.grabbed) {
        // If only elbow is grabbed, keep hand near its current animated position
        m.leftHand.getWorldPosition(lh.target);
      }
      solveTwoBoneArm(item, m.leftUpperArm, m.leftForeArm, m.leftHand, lh.target, w, le);
    }

    const rh = ik.handles.rightHand;
    const re = ik.handles.rightElbow;
    if (rh && (rh.weight > 0.005 || (re && re.weight > 0.005))) {
      const w = Math.min(animCap, Math.max(rh.weight, (re?.weight || 0) * 0.75));
      if (!rh.grabbed && re && re.grabbed) {
        m.rightHand.getWorldPosition(rh.target);
      }
      solveTwoBoneArm(item, m.rightUpperArm, m.rightForeArm, m.rightHand, rh.target, w, re);
    }

    // D) Lip-Sync & Blinking on top
    applyFacialLipSync(item);

    // Ensure skeleton matrices match final pose
    item.object.updateMatrixWorld(true);
    if (item.object.skeleton) {
      try { item.object.skeleton.update(); } catch {}
    }
  }

  // ------------------------------------------------------------------
  // 6. Physics & Relaxation Step + Handle Visual Sync
  // ------------------------------------------------------------------
  function stepCharacterPhysics(item, dt) {
    const ik = item.ik;
    if (!ik) return;
    const scale = Math.max(0.05, item.object.scale.x);

    // Talk & Blink timers
    ik.talkPhase += dt * (4.0 + (ik.speech?.energy || 0) * 8.0);
    ik.blinkTimer -= dt;
    if (ik.blinkTimer <= 0) {
      ik.blinkTimer = 2.6 + Math.random() * 3.0;
    }
    ik.blinkAmount = ik.blinkTimer < 0.14 ? Math.sin((ik.blinkTimer / 0.14) * Math.PI) : 0;

    // 1) Relax ungrabbed limb weights smoothly back toward 0 (animation takes back over!)
    for (const h of Object.values(ik.handles)) {
      if (h.grabbed) {
        h.weight = THREE.MathUtils.lerp(h.weight, 1.0, 1 - Math.exp(-16 * dt));
      } else {
        h.weight = THREE.MathUtils.lerp(h.weight, 0.0, 1 - Math.exp(-5.5 * dt));
        if (h.weight < 0.003) h.weight = 0;
      }
    }

    // 2) Hip Balance Spring-Damper Recovery
    const hipsGrabbed = ik.handles.hips?.grabbed;
    if (!hipsGrabbed) {
      // Stiff spring trying to recover center-of-mass balance over feet
      const stiffness = 38.0;
      const damping = 8.4;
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

    // Clamp max sway so character bends realistically instead of flying off feet
    const maxSway = 0.34 * scale;
    if (ik.hipDisp.length() > maxSway) {
      ik.hipDisp.setLength(maxSway);
    }
  }

  function updateHandleVisuals(item) {
    const ik = item.ik;
    if (!ik) return;
    const show = ikMode && item.object.visible;
    const m = ik.rig.map;
    const scale = Math.max(0.1, item.object.scale.x);

    const boneMap = {
      leftHand: m.leftHand,
      rightHand: m.rightHand,
      leftElbow: m.leftForeArm,
      rightElbow: m.rightForeArm,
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
      h.mesh.material.opacity = isGrab || isHover ? 0.95 : 0.72;
      const visualScale = scale * (isGrab ? 1.35 : isHover ? 1.25 : 1.0);
      h.mesh.scale.setScalar(THREE.MathUtils.clamp(visualScale, 0.35, 3.5));
    }
  }

  function update(dt) {
    for (const item of getItems()) {
      if (!item.ik) continue;
      stepCharacterPhysics(item, dt);

      // Apply pose if not already applied inside VSPLAT's 'update' listener this frame
      if (item.object.visible && !item.ik.poseAppliedThisFrame) {
        applyCharacterPose(item);
      }
      item.ik.poseAppliedThisFrame = false;

      updateHandleVisuals(item);
    }
  }

  // ------------------------------------------------------------------
  // 7. VR Grab / Push Interaction API (called by toolbar.js)
  // ------------------------------------------------------------------
  const _pt = new THREE.Vector3();
  const _closest = new THREE.Vector3();

  function findGrabHandle(ray, handWorldPos) {
    if (!ikMode) return null;
    let best = null;
    let bestScore = Infinity;

    for (const item of getItems()) {
      if (!item.ik || !item.object.visible) continue;
      const scale = Math.max(0.1, item.object.scale.x);
      const directRadius = 0.16 * Math.min(2.0, scale);
      const rayRadius = 0.15 * Math.min(2.5, scale);

      for (const h of Object.values(item.ik.handles)) {
        if (!h.mesh.visible) continue;
        h.mesh.getWorldPosition(_pt);

        // 1) Direct hand proximity grab (reach out and grab!)
        if (handWorldPos) {
          const handDist = handWorldPos.distanceTo(_pt);
          if (handDist < directRadius && handDist < bestScore) {
            bestScore = handDist;
            best = {
              handle: h,
              item,
              dist: handDist,
              point: _pt.clone(),
              directHand: true
            };
          }
        }

        // 2) Ray grab from comfortable distance
        const distAlongRay = ray.origin.distanceTo(_pt);
        ray.closestPointToPoint(_pt, _closest);
        const rayPerpDist = _closest.distanceTo(_pt);
        if (rayPerpDist < rayRadius && distAlongRay < 12.0) {
          const score = rayPerpDist + distAlongRay * 0.02;
          if (score < bestScore) {
            bestScore = score;
            best = {
              handle: h,
              item,
              dist: distAlongRay,
              point: _pt.clone(),
              directHand: false
            };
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

    const ik = handle.item.ik;
    if (handle.part === 'hips' && ik) {
      handle.mesh.getWorldPosition(_pt);
      ik.hipGrabOffset.set(
        ik.hipDisp.x - (worldPoint.x - _pt.x),
        ik.hipDisp.y - (worldPoint.z - _pt.z)
      );
    }
  }

  function moveGrab(handle, worldPoint, dt) {
    if (!handle || !handle.grabbed) return;
    handle.target.copy(worldPoint);

    const item = handle.item;
    const ik = item.ik;
    if (!ik) return;
    const m = ik.rig.map;
    const scale = Math.max(0.1, item.object.scale.x);

    // Push & Balance physics reaction when pushing Hips, Head, or over-pulling an Arm!
    if (handle.part === 'hips') {
      handle.mesh.getWorldPosition(_pt);
      const dx = worldPoint.x - _pt.x;
      const dz = worldPoint.z - _pt.z;
      const targetX = THREE.MathUtils.clamp(ik.hipDisp.x + dx * 0.55, -0.34 * scale, 0.34 * scale);
      const targetZ = THREE.MathUtils.clamp(ik.hipDisp.y + dz * 0.55, -0.34 * scale, 0.34 * scale);
      const k = 1 - Math.exp(-14 * dt);
      const prevX = ik.hipDisp.x;
      const prevZ = ik.hipDisp.y;
      ik.hipDisp.x = THREE.MathUtils.lerp(ik.hipDisp.x, targetX, k);
      ik.hipDisp.y = THREE.MathUtils.lerp(ik.hipDisp.y, targetZ, k);
      if (dt > 0.001) {
        ik.hipVel.set((ik.hipDisp.x - prevX) / dt, (ik.hipDisp.y - prevZ) / dt);
      }
    } else if (handle.part === 'head' && m.head) {
      m.head.getWorldPosition(_pt);
      const pushX = (worldPoint.x - _pt.x) * 0.35;
      const pushZ = (worldPoint.z - _pt.z) * 0.35;
      ik.hipVel.x += pushX * 18 * dt;
      ik.hipVel.y += pushZ * 18 * dt;
    } else if ((handle.part === 'leftHand' || handle.part === 'rightHand') && m.leftUpperArm && m.leftForeArm && m.leftHand) {
      const upper = handle.part === 'leftHand' ? m.leftUpperArm : m.rightUpperArm;
      const fore = handle.part === 'leftHand' ? m.leftForeArm : m.rightForeArm;
      const hand = handle.part === 'leftHand' ? m.leftHand : m.rightHand;
      if (upper && fore && hand) {
        upper.getWorldPosition(_vA);
        fore.getWorldPosition(_vB);
        hand.getWorldPosition(_vC);
        const reach = _vA.distanceTo(_vB) + _vB.distanceTo(_vC);
        const pullDist = _vA.distanceTo(worldPoint);
        // If user pulls hand past arm length, pull hips/torso slightly into balance reaction!
        if (pullDist > reach * 1.02) {
          const over = Math.min(0.45 * scale, pullDist - reach);
          _vD.subVectors(worldPoint, _vA).setY(0);
          if (_vD.lengthSq() > 1e-5) {
            _vD.normalize().multiplyScalar(over * 0.45);
            ik.hipDisp.x = THREE.MathUtils.lerp(ik.hipDisp.x, _vD.x, 1 - Math.exp(-8 * dt));
            ik.hipDisp.y = THREE.MathUtils.lerp(ik.hipDisp.y, _vD.z, 1 - Math.exp(-8 * dt));
          }
        }
      }
    }
  }

  function endGrab(handle) {
    if (!handle) return;
    handle.grabbed = false;
  }

  // Optional Desktop Shift+Click IK Handle interaction (non-intrusive with OrbitControls)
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
    const cam = ctx.camera;
    deskRay.setFromCamera(pointer, cam);
    const hit = findGrabHandle(deskRay.ray, null);
    if (hit) {
      deskGrabHandle = hit.handle;
      const camDir = cam.getWorldDirection(_vE);
      deskPlane.setFromNormalAndCoplanarPoint(camDir.negate(), hit.point);
      beginGrab(deskGrabHandle, hit.point);
    }
  });

  window.addEventListener('pointermove', (e) => {
    if (!deskGrabHandle) return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    deskRay.setFromCamera(pointer, ctx.camera);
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
    update
  };
}