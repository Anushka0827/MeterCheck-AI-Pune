import * as T from "../vendor/three.module.js";
const canvas = document.getElementById("auto3d"),
  renderer = new T.WebGLRenderer({ canvas, alpha: true, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.7));
const scene = new T.Scene(),
  car = new T.Group(),
  camera = new T.PerspectiveCamera(34, 1, 0.1, 100);
scene.add(car);
const light = new T.DirectionalLight(0xffffff, 3);
light.position.set(4, 7, 5);
scene.add(light, new T.HemisphereLight(0xfffaff, 0xcbd5e8, 2));
const rim = new T.DirectionalLight(0xbcdcff, 2);
rim.position.set(-4, 3, -4);
scene.add(rim);
const black = 0x17191c,
  yellow = 0xffb600,
  steel = 0x89939d,
  rubber = 0x101013;
function piece(geo, color, x, y, z) {
  let m = new T.Mesh(
    geo,
    new T.MeshStandardMaterial({ color, metalness: 0.23, roughness: 0.33 }),
  );
  m.position.set(x, y, z);
  car.add(m);
  return m;
}
function box(x, y, z, w, h, d, c) {
  return piece(new T.BoxGeometry(w, h, d), c, x, y, z);
}
function oval(x, y, z, w, h, d, c) {
  const m = piece(new T.SphereGeometry(1, 36, 22), c, x, y, z);
  m.scale.set(w, h, d);
  return m;
}
function rod(a, b, r, c) {
  const v = new T.Vector3(...a),
    u = new T.Vector3(...b),
    m = piece(
      new T.CylinderGeometry(r, r, v.distanceTo(u), 16),
      c,
      ...v.clone().lerp(u, 0.5).toArray(),
    );
  m.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), u.sub(v).normalize());
  return m;
}
function wheel(x, z) {
  piece(new T.TorusGeometry(0.258, 0.099, 18, 44), rubber, x, 0.36, z);
  rod([x, 0.36, z - 0.105], [x, 0.36, z + 0.105], 0.195, steel);
  for (let side of [-1, 1]) {
    oval(x, 0.36, z + side * 0.11, 0.135, 0.135, 0.023, black);
    oval(x, 0.36, z + side * 0.13, 0.065, 0.065, 0.027, steel);
    for (let j = 0; j < 5; j++)
      oval(
        x + 0.104 * Math.cos(j * 1.257),
        0.36 + 0.104 * Math.sin(j * 1.257),
        z + side * 0.13,
        0.015,
        0.015,
        0.014,
        steel,
      );
  }
}
wheel(1.08, 0);
box(-0.17, 0.56, 0, 2.12, 0.22, 1.35, black);
box(-0.77, 1.12, 0, 1.02, 1, 1.42, black);
box(-1.18, 1.58, 0, 0.21, 1.02, 1.42, black);
box(-0.77, 1.29, 0, 1, 0.1, 1.44, yellow);
oval(-0.18, 2.09, 0, 1.35, 0.235, 0.88, black);
box(-0.18, 2.035, 0, 2.26, 0.15, 1.43, black);
box(-0.19, 1.95, 0, 2.29, 0.055, 1.45, yellow);
oval(0.91, 1.02, 0, 0.54, 0.5, 0.73, yellow);
oval(0.94, 0.791, 0, 0.53, 0.29, 0.7, black);
oval(1.12, 0.62, 0, 0.394, 0.152, 0.21, yellow);
box(0.245, 0.98, 0, 0.45, 0.13, 0.66, black);
box(0.042, 1.19, 0, 0.09, 0.47, 0.64, black);
for (let s of [-1, 1]) {
  wheel(-0.84, s * 0.64);
  rod([-0.27, 0.6, s * 0.68], [-0.27, 2, s * 0.68], 0.035, steel);
  rod([0.92, 1.1, s * 0.63], [0.82, 2, s * 0.63], 0.052, black);
  rod([1.04, 1.32, s * 0.56], [0.87, 1.68, s * 0.91], 0.017, steel);
  oval(0.87, 1.68, s * 0.91, 0.062, 0.118, 0.085, black);
  oval(1.315, 0.989, s * 0.34, 0.116, 0.135, 0.122, steel);
  oval(1.365, 0.995, s * 0.34, 0.092, 0.105, 0.103, 0xfff4ca);
  oval(1.186, 1.205, s * 0.475, 0.052, 0.048, 0.055, 0xe86a0c);
  rod([-0.33, 0.45, s * 0.717], [0.65, 0.45, s * 0.717], 0.034, steel);
  rod([-0.35, 1.25, s * 0.71], [0.04, 1.25, s * 0.71], 0.023, steel);
  box(-0.83, 1.57, s * 0.714, 0.63, 0.34, 0.024, 0x364854);
}
const glass = box(1.067, 1.625, 0, 0.09, 0.728, 1.195, 0x344653);
glass.rotation.z = 0.38;
rod([1.23, 1.31, -0.63], [1.23, 1.31, 0.63], 0.042, black);
rod([1.216, 1.4, 0.41], [1.08, 1.75, -0.19], 0.019, black);
box(1.468, 0.82, 0, 0.03, 0.11, 0.406, yellow);
box(0.58, 2.273, 0, 0.25, 0.139, 0.43, yellow);
const pad = document.createElement("canvas");
pad.width = pad.height = 256;
const ctx = pad.getContext("2d"),
  grad = ctx.createRadialGradient(128, 128, 0, 128, 128, 128);
grad.addColorStop(0, "#10172599");
grad.addColorStop(1, "#10172500");
ctx.fillStyle = grad;
ctx.fillRect(0, 0, 256, 256);
const shadow = new T.Mesh(
  new T.PlaneGeometry(4.6, 2.86),
  new T.MeshBasicMaterial({
    map: new T.CanvasTexture(pad),
    transparent: true,
    depthWrite: false,
  }),
);
shadow.rotation.x = -Math.PI / 2;
car.add(shadow);
const path = new T.CatmullRomCurve3(
  [
    [-5, 0, -2],
    [-2, 0, -1.65],
    [-1.3, 0, 1.36],
    [1.4, 0, 1.28],
    [3, 0, -1],
    [5, 0, -1.2],
  ].map((a) => new T.Vector3(...a)),
);
scene.add(
  new T.Mesh(
    new T.TubeGeometry(path, 100, 0.014, 8),
    new T.MeshBasicMaterial({ color: 0x2563eb }),
  ),
);
let cursor = 0,
  frame = 0;
const reduced = matchMedia("(prefers-reduced-motion:reduce)").matches;
function draw() {
  frame = 0;
  const w = canvas.clientWidth,
    h = canvas.clientHeight;
  if (!w || !h) return;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
  const t = reduced ? 0 : scrollY / innerHeight;
  car.rotation.y = -0.69 + t * 1.29 + cursor * 0.17;
  const dist = Math.max(5.1, 5.95 / camera.aspect);
  camera.position.set(0, 1.14 + dist * 0.245, dist);
  camera.lookAt(0, 1.14, 0);
  renderer.render(scene, camera);
}
function request() {
  if (!frame) frame = requestAnimationFrame(draw);
}
new ResizeObserver(request).observe(canvas);
addEventListener("scroll", request, { passive: true });
if (!reduced)
  addEventListener("pointermove", (e) => {
    cursor = e.clientX / innerWidth - 0.5;
    request();
  });
draw();
