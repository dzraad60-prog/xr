// splatedit.js: extra objects added on top of a .spz, in the splat file's own coordinates (y points DOWN).
// Use:  const splat = new SplatMesh({ url: './assets/castle.spz' }); scene.add(splat);
//       const edits = await applySplatEdits(splat, 'castle.spz');
//       edits.enableTouch(camera, renderer.domElement);   // optional: drag to make waves
import * as THREE from 'three';

export const SPLAT_EDITS = {
  'castle.spz': [{
    type: 'water', name: 'pool',
    // shape: z, left x, right x, surface height y
    outline: [[8.6,-1.2,2.2,2.15],[9.4,-2.2,3.4,2.18],[12.5,-3.6,4.8,2.28],[16,-5,5.8,2.35],[20,-5.4,5.8,2.38],[23,-3.7,4.5,2.42],
      [27.5,-3.6,4.6,2.46],[32.5,-4.4,5,2.58],[36,-5.1,5.2,2.64],[38,-4.6,4.8,2.66],[39.5,-2.8,3.2,2.67],[40.3,-.6,1.4,2.68]],
    lift: 0.12,                       // how far the water sits above the frozen surface
    material: { shallow: [.12,.55,.52], deep: [.01,.27,.34], skyLow: [.85,.9,.92], skyHigh: [.3,.55,.85], sunDir: [.3,.6,.5], ripple: .022 },
    hideSplats: true                  // hide the frozen pool splats underneath
  }]
};

const vertexShader = `uniform sampler2D h; uniform float t; attribute vec2 size; varying vec3 wp, lp, ln; varying vec2 vu;
float H(vec2 q){ vec2 m=q*size; return texture2D(h,q).r+.012*sin(m.x*5.+m.y*2.+t*2.2)*sin(m.y*4.-t*1.7); }
void main(){ vu=uv; vec2 e=vec2(1./63.,1./191.);
  float dx=(H(uv+vec2(e.x,0.))-H(uv-vec2(e.x,0.)))/(2.*e.x*size.x), dz=(H(uv+vec2(0.,e.y))-H(uv-vec2(0.,e.y)))/(2.*e.y*size.y);
  ln=vec3(-dx,-1.,-dz); vec3 p=position; p.y-=H(uv); lp=p; vec4 w=modelMatrix*vec4(p,1.); wp=w.xyz; gl_Position=projectionMatrix*viewMatrix*w; }`;

const fragmentShader = `uniform float t, ripple; uniform mat4 model; uniform vec3 shallow, deepC, skyLow, skyHigh, sunDir; varying vec3 wp, lp, ln; varying vec2 vu;
vec2 rip(vec2 p){ vec2 g=vec2(0.); for(int i=0;i<12;i++){ float k=float(i), a=k*2.4, f=4.+k*1.3; vec2 d=vec2(cos(a),sin(a)); g+=d*cos(dot(d,p)*f+t*sqrt(f)*1.6+k*7.)*ripple; } return g; }
void main(){ vec2 g=rip(lp.xz); mat3 M=mat3(model);
  vec3 N=normalize(M*(normalize(ln)+vec3(g.x,0.,g.y))), up=normalize(M*vec3(0.,-1.,0.)), V=normalize(cameraPosition-wp), r=reflect(-V,N);
  float f=.03+.97*pow(1.-max(dot(N,V),0.),5.);
  vec3 water=mix(shallow,deepC,smoothstep(0.,.2,min(vu.x,1.-vu.x)));
  vec3 sky=mix(skyLow,skyHigh,clamp(dot(r,up),0.,1.));
  float sun=pow(max(dot(r,normalize(sunDir)),0.),250.);
  gl_FragColor=vec4(mix(water,sky,f)+sun*vec3(1.6,1.4,1.1),1.); }`;

function createWater(splat, cfg) {
  const R = cfg.outline, z0 = R[0][0], z1 = R[R.length-1][0], W = 64, H = 192;
  const at = z => { let i = 0; while (i < R.length-2 && z > R[i+1][0]) i++;
    const a = R[i], b = R[i+1], k = (z-a[0])/(b[0]-a[0]); return [1,2,3].map(n => a[n]+(b[n]-a[n])*k); };

  let cur = new Float32Array(W*H), prev = new Float32Array(W*H);
  const tex = new THREE.DataTexture(cur.slice(), W, H, THREE.RedFormat, THREE.FloatType); tex.needsUpdate = true;
  function drop(u, v, r, s) { const cx = u*(W-1), cy = v*(H-1);
    for (let y = Math.max(1, cy-r|0); y < Math.min(H-1, cy+r+1); y++)
      for (let x = Math.max(1, cx-r|0); x < Math.min(W-1, cx+r+1); x++) {
        const d = Math.hypot(x-cx, y-cy)/r; if (d < 1) cur[y*W+x] -= s*(.5+.5*Math.cos(Math.PI*d)); } }
  function step() { for (let y = 1; y < H-1; y++) for (let x = 1; x < W-1; x++) { const i = y*W+x;
      prev[i] = ((cur[i-1]+cur[i+1]+cur[i-W]+cur[i+W])*.5-prev[i])*.985; } [cur, prev] = [prev, cur]; }

  const geo = new THREE.PlaneGeometry(1, 1, W-1, H-1), P = geo.attributes.position, U = geo.attributes.uv, size = new Float32Array(P.count*2);
  for (let i = 0; i < P.count; i++) { const z = z0+(z1-z0)*U.getY(i), [a, b, y] = at(z);
    P.setXYZ(i, a+(b-a)*U.getX(i), y-cfg.lift, z); size[i*2] = b-a; size[i*2+1] = z1-z0; }
  geo.setAttribute('size', new THREE.BufferAttribute(size, 2));

  const m = cfg.material, v = a => ({ value: new THREE.Vector3(...a) });
  const mat = new THREE.ShaderMaterial({ vertexShader, fragmentShader, side: THREE.DoubleSide,
    uniforms: { h: { value: tex }, t: { value: 0 }, ripple: { value: m.ripple }, model: { value: new THREE.Matrix4() },
      shallow: v(m.shallow), deepC: v(m.deep), skyLow: v(m.skyLow), skyHigh: v(m.skyHigh), sunDir: v(m.sunDir) } });
  const mesh = new THREE.Mesh(geo, mat); mesh.name = cfg.name; mesh.frustumCulled = false;

  let last = performance.now(), acc = 0;
  mesh.onBeforeRender = () => { const now = performance.now(); acc += Math.min(now-last, 100); last = now;
    if (acc < 16) return;
    while (acc >= 16) { acc -= 16; if (Math.random() < .04) drop(Math.random(), Math.random(), 2.5, .12); step(); }
    tex.image.data.set(cur); tex.needsUpdate = true; mat.uniforms.t.value = now/1000; mat.uniforms.model.value.copy(mesh.matrixWorld); };

  if (cfg.hideSplats) {
    const ps = splat.packedSplats, hit = [];
    ps.forEachSplat((i, c, s, q, o, col) => { if (c.z < z0 || c.z > z1) return; const [a, b, y] = at(c.z);
      if (c.x > a && c.x < b && Math.abs(c.y-y) < 1.4 && col.g > col.r*1.15 && col.b > col.r*1.05) hit.push([i, c.clone(), s.clone(), q.clone(), col.clone()]); });
    for (const [i, c, s, q, col] of hit) ps.setSplat(i, c, s, q, 0, col);
    ps.needsUpdate = true;
  }
  splat.add(mesh); // child of the splat, so it follows its position, rotation and scale
  return { mesh, drop };
}

export async function applySplatEdits(splat, name) {
  await splat.initialized;
  const waters = (SPLAT_EDITS[name] || []).filter(e => e.type === 'water').map(e => createWater(splat, e));
  const ray = new THREE.Raycaster();
  // for mouse, VR controllers or hands: pass any world-space ray
  function poke(origin, direction, strength = .3) {
    ray.set(origin, direction);
    for (const w of waters) { const hit = ray.intersectObject(w.mesh)[0]; if (hit) { w.drop(hit.uv.x, hit.uv.y, 4, strength); return true; } }
    return false;
  }
  function enableTouch(camera, el) {
    const p = new THREE.Vector2(), aim = new THREE.Raycaster();
    const on = (e, s) => { const b = el.getBoundingClientRect();
      p.set((e.clientX-b.left)/b.width*2-1, 1-(e.clientY-b.top)/b.height*2); aim.setFromCamera(p, camera); poke(aim.ray.origin, aim.ray.direction, s); };
    el.addEventListener('pointerdown', e => on(e, .45));
    el.addEventListener('pointermove', e => { if (e.buttons) on(e, .14); });
  }
  return { waters, poke, enableTouch };
}
