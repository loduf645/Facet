import { EditMesh } from "./mesh";

/** Axis-aligned cube centered on the origin. */
export function createCube(size = 1): EditMesh {
  const h = size / 2;
  const m = new EditMesh();
  // 0..3 back (z = -h), 4..7 front (z = +h); within each: (-,-), (+,-), (+,+), (-,+)
  m.addVertex([-h, -h, -h]);
  m.addVertex([h, -h, -h]);
  m.addVertex([h, h, -h]);
  m.addVertex([-h, h, -h]);
  m.addVertex([-h, -h, h]);
  m.addVertex([h, -h, h]);
  m.addVertex([h, h, h]);
  m.addVertex([-h, h, h]);
  m.addFace([4, 5, 6, 7]); // +z
  m.addFace([1, 0, 3, 2]); // -z
  m.addFace([5, 1, 2, 6]); // +x
  m.addFace([0, 4, 7, 3]); // -x
  m.addFace([3, 7, 6, 2]); // +y
  m.addFace([0, 1, 5, 4]); // -y
  return m;
}

/** Flat grid in the XZ plane facing +Y. `subdivisions` is the number of quads per side. */
export function createPlane(size = 1, subdivisions = 1): EditMesh {
  const n = Math.max(1, Math.floor(subdivisions));
  const m = new EditMesh();
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      m.addVertex([(i / n - 0.5) * size, 0, (j / n - 0.5) * size]);
    }
  }
  const at = (i: number, j: number) => j * (n + 1) + i;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      m.addFace([at(i, j), at(i, j + 1), at(i + 1, j + 1), at(i + 1, j)]);
    }
  }
  return m;
}

/** UV sphere with pole triangles. */
export function createUVSphere(radius = 0.5, segments = 16, rings = 10): EditMesh {
  const seg = Math.max(3, Math.floor(segments));
  const rg = Math.max(2, Math.floor(rings));
  const m = new EditMesh();
  m.addVertex([0, radius, 0]);
  for (let r = 1; r < rg; r++) {
    const phi = (Math.PI * r) / rg;
    for (let s = 0; s < seg; s++) {
      const theta = (2 * Math.PI * s) / seg;
      m.addVertex([
        radius * Math.sin(phi) * Math.cos(theta),
        radius * Math.cos(phi),
        radius * Math.sin(phi) * Math.sin(theta),
      ]);
    }
  }
  const bottom = m.addVertex([0, -radius, 0]);
  const ring = (r: number, s: number) => 1 + (r - 1) * seg + (((s % seg) + seg) % seg);

  for (let s = 0; s < seg; s++) m.addFace([0, ring(1, s + 1), ring(1, s)]);
  for (let r = 1; r < rg - 1; r++) {
    for (let s = 0; s < seg; s++) {
      m.addFace([ring(r, s), ring(r, s + 1), ring(r + 1, s + 1), ring(r + 1, s)]);
    }
  }
  for (let s = 0; s < seg; s++) m.addFace([ring(rg - 1, s), ring(rg - 1, s + 1), bottom]);
  return m;
}

/** Cylinder along Y with n-gon caps (handy for extruding). */
export function createCylinder(radius = 0.5, height = 1, segments = 16, caps = true): EditMesh {
  const n = Math.max(3, Math.floor(segments));
  const h = height / 2;
  const m = new EditMesh();
  for (let s = 0; s < n; s++) {
    const t = (2 * Math.PI * s) / n;
    m.addVertex([radius * Math.cos(t), -h, radius * Math.sin(t)]);
  }
  for (let s = 0; s < n; s++) {
    const t = (2 * Math.PI * s) / n;
    m.addVertex([radius * Math.cos(t), h, radius * Math.sin(t)]);
  }
  for (let s = 0; s < n; s++) {
    const s1 = (s + 1) % n;
    m.addFace([s, n + s, n + s1, s1]);
  }
  if (caps) {
    m.addFace(Array.from({ length: n }, (_, i) => i)); // bottom (-y)
    m.addFace(Array.from({ length: n }, (_, i) => n + (n - 1 - i))); // top (+y)
  }
  return m;
}

/** Cone along Y: base circle at -height/2, apex at +height/2, n-gon base cap. */
export function createCone(radius = 0.5, height = 1, segments = 16): EditMesh {
  const n = Math.max(3, Math.floor(segments));
  const h = height / 2;
  const m = new EditMesh();
  for (let s = 0; s < n; s++) {
    const t = (2 * Math.PI * s) / n;
    m.addVertex([radius * Math.cos(t), -h, radius * Math.sin(t)]);
  }
  const apex = m.addVertex([0, h, 0]);
  for (let s = 0; s < n; s++) {
    const s1 = (s + 1) % n;
    m.addFace([s, apex, s1]);
  }
  m.addFace(Array.from({ length: n }, (_, i) => i)); // base (-y), as cylinder bottom cap
  return m;
}

/**
 * Torus in the XZ plane (axis Y). `radialSegments` counts around the tube
 * cross-section, `tubularSegments` around the main ring (three.js naming).
 */
export function createTorus(radius = 0.5, tube = 0.2, radialSegments = 12, tubularSegments = 24): EditMesh {
  const rad = Math.max(3, Math.floor(radialSegments));
  const tub = Math.max(3, Math.floor(tubularSegments));
  const m = new EditMesh();
  for (let i = 0; i < tub; i++) {
    const u = (2 * Math.PI * i) / tub;
    for (let j = 0; j < rad; j++) {
      const v = (2 * Math.PI * j) / rad;
      const ring = radius + tube * Math.cos(v);
      m.addVertex([ring * Math.cos(u), tube * Math.sin(v), ring * Math.sin(u)]);
    }
  }
  const at = (i: number, j: number) => ((((i % tub) + tub) % tub) * rad) + (((j % rad) + rad) % rad);
  for (let i = 0; i < tub; i++) {
    for (let j = 0; j < rad; j++) {
      m.addFace([at(i, j), at(i, j + 1), at(i + 1, j + 1), at(i + 1, j)]);
    }
  }
  return m;
}

/**
 * Capsule along Y: cylinder of `length` capped by hemispheres of `radius`
 * (total height length + 2*radius). `rings` is latitude rings per cap.
 */
export function createCapsule(radius = 0.5, length = 1, segments = 16, rings = 6): EditMesh {
  const seg = Math.max(3, Math.floor(segments));
  const rg = Math.max(1, Math.floor(rings));
  const len = Math.max(0, length);
  const m = new EditMesh();
  m.addVertex([0, len / 2 + radius, 0]); // top pole
  // Latitude rows top to bottom: { ring radius, y }.
  const rows: Array<[number, number]> = [];
  for (let k = 1; k <= rg; k++) {
    const a = (k / rg) * (Math.PI / 2); // from +Y axis to equator
    rows.push([radius * Math.sin(a), len / 2 + radius * Math.cos(a)]);
  }
  if (len > 0) rows.push([radius, -len / 2]); // bottom equator
  for (let k = 1; k < rg; k++) {
    const a = (k / rg) * (Math.PI / 2); // from equator toward -Y axis
    rows.push([radius * Math.cos(a), -len / 2 - radius * Math.sin(a)]);
  }
  for (const [ringRadius, y] of rows) {
    for (let s = 0; s < seg; s++) {
      const t = (2 * Math.PI * s) / seg;
      m.addVertex([ringRadius * Math.cos(t), y, ringRadius * Math.sin(t)]);
    }
  }
  const bottom = m.addVertex([0, -len / 2 - radius, 0]);
  const ring = (r: number, s: number) => 1 + r * seg + (((s % seg) + seg) % seg);

  for (let s = 0; s < seg; s++) m.addFace([0, ring(0, s + 1), ring(0, s)]);
  for (let r = 0; r < rows.length - 1; r++) {
    for (let s = 0; s < seg; s++) {
      m.addFace([ring(r, s), ring(r, s + 1), ring(r + 1, s + 1), ring(r + 1, s)]);
    }
  }
  const last = rows.length - 1;
  for (let s = 0; s < seg; s++) m.addFace([ring(last, s), ring(last, s + 1), bottom]);
  return m;
}

/**
 * Solid staircase: `width` along X, total `height`/`depth`, lowest step at
 * +Z rising toward -Z. Side faces are concave n-gons.
 */
export function createStairs(width = 1, height = 1, depth = 1, steps = 4): EditMesh {
  const n = Math.max(1, Math.floor(steps));
  const ds = depth / n;
  const hs = height / n;
  // Profile (z, y), counter-clockwise in the (z, y) plane.
  const profile: Array<[number, number]> = [
    [-depth / 2, -height / 2],
    [depth / 2, -height / 2],
  ];
  for (let i = 1; i <= n; i++) {
    const y = -height / 2 + i * hs;
    profile.push([depth / 2 - (i - 1) * ds, y]); // riser top
    profile.push([depth / 2 - i * ds, y]); // tread back
  }
  const m = new EditMesh();
  for (const x of [-width / 2, width / 2]) {
    for (const [z, y] of profile) m.addVertex([x, y, z]);
  }
  const p = profile.length;
  const left = (i: number) => i;
  const right = (i: number) => p + i;
  m.addFace(profile.map((_, i) => left(i))); // -x side
  m.addFace(profile.map((_, i) => right(p - 1 - i))); // +x side, reversed
  for (let i = 0; i < p; i++) {
    const q = (i + 1) % p;
    m.addFace([left(i), right(i), right(q), left(q)]);
  }
  return m;
}

/**
 * Crystal: elongated octahedron along Y — two apexes joined by a faceted
 * waist ring. `segments` = waist facets (6 reads as a cut gem), `radius` =
 * waist radius, `height` = total height. Apex split 60/40 (longer top).
 */
export function createCrystal(radius = 0.3, height = 1, segments = 6): EditMesh {
  const n = Math.max(3, Math.floor(segments));
  const m = new EditMesh();
  for (let s = 0; s < n; s++) {
    const t = (2 * Math.PI * s) / n;
    m.addVertex([radius * Math.cos(t), 0, radius * Math.sin(t)]);
  }
  const top = m.addVertex([0, height * 0.6, 0]);
  const bottom = m.addVertex([0, -height * 0.4, 0]);
  for (let s = 0; s < n; s++) {
    const s1 = (s + 1) % n;
    m.addFace([s, top, s1]);
    m.addFace([s1, bottom, s]);
  }
  return m;
}
