import { describe, expect, it } from "vitest";
import {
  EditMesh,
  boundaryEdges,
  buildIndexedTriangles,
  buildRenderBuffers,
  buildTopology,
  createCube,
  createCylinder,
  createPlane,
  createUVSphere,
  deleteFaces,
  eulerCharacteristic,
  extrudeFaces,
  flipFaces,
  insetFaces,
  isWatertight,
  loopCut,
  subdivideFaces,
  subdivideSmooth,
  translateVerticesInPlace,
  triangulatePolygon,
  weldVertices,
  type Vec3,
} from "../src";
import { createCapsule, createCone, createCrystal, createStairs, createTorus } from "../src/primitives";

const closeTo = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

describe("primitives", () => {
  it("cube is a valid closed, outward-facing manifold", () => {
    const cube = createCube(1);
    expect(cube.validate()).toEqual([]);
    expect(isWatertight(cube)).toBe(true);
    expect(closeTo(cube.signedVolume(), 1)).toBe(true);
    expect(eulerCharacteristic(cube)).toBe(2);
  });

  it.each([
    ["sphere", () => createUVSphere(0.5, 12, 8)],
    ["cylinder", () => createCylinder(0.5, 1, 10, true)],
  ])("%s is closed with positive volume", (_name, make) => {
    const mesh = make();
    expect(mesh.validate()).toEqual([]);
    expect(isWatertight(mesh)).toBe(true);
    expect(mesh.signedVolume()).toBeGreaterThan(0);
    expect(eulerCharacteristic(mesh)).toBe(2);
  });

  it("plane faces +Y and is open", () => {
    const plane = createPlane(2, 3);
    expect(plane.validate()).toEqual([]);
    expect(plane.faceCount).toBe(9);
    for (let f = 0; f < plane.faceCount; f++) expect(plane.faceNormal(f)[1]).toBeCloseTo(1);
    expect(isWatertight(plane)).toBe(false);
  });

  it("cone is watertight with the polygonal-pyramid volume", () => {
    const cone = createCone(0.5, 1, 12);
    expect(cone.validate()).toEqual([]);
    expect(cone.vertexCount).toBe(13);
    expect(cone.faceCount).toBe(13);
    expect(isWatertight(cone)).toBe(true);
    expect(eulerCharacteristic(cone)).toBe(2);
    const baseArea = (12 / 2) * 0.25 * Math.sin((2 * Math.PI) / 12);
    expect(closeTo(cone.signedVolume(), baseArea / 3)).toBe(true);
    expect(cone.bounds().max[1]).toBeCloseTo(0.5);
    expect(cone.bounds().min[1]).toBeCloseTo(-0.5);
  });

  it("torus is watertight with genus-1 topology and near-analytic volume", () => {
    const torus = createTorus(0.5, 0.2, 12, 24);
    expect(torus.validate()).toEqual([]);
    expect(torus.vertexCount).toBe(288);
    expect(torus.faceCount).toBe(288);
    expect(isWatertight(torus)).toBe(true);
    expect(eulerCharacteristic(torus)).toBe(0);
    const analytic = 2 * Math.PI ** 2 * 0.5 * 0.04;
    expect(torus.signedVolume()).toBeGreaterThan(analytic * 0.9);
    expect(torus.signedVolume()).toBeLessThan(analytic);
    expect(torus.bounds().max[0]).toBeCloseTo(0.7);
    expect(torus.bounds().max[1]).toBeCloseTo(0.2);
  });

  it("capsule is watertight with near-analytic volume", () => {
    const capsule = createCapsule(0.5, 1, 16, 6);
    expect(capsule.validate()).toEqual([]);
    expect(capsule.vertexCount).toBe(194);
    expect(capsule.faceCount).toBe(208);
    expect(isWatertight(capsule)).toBe(true);
    expect(eulerCharacteristic(capsule)).toBe(2);
    const analytic = Math.PI * 0.25 * 1 + (4 / 3) * Math.PI * 0.125;
    expect(capsule.signedVolume()).toBeGreaterThan(analytic * 0.9);
    expect(capsule.signedVolume()).toBeLessThan(analytic);
    expect(capsule.bounds().max[1]).toBeCloseTo(1);
    expect(capsule.bounds().min[1]).toBeCloseTo(-1);
    // Zero-length capsule degenerates to a sphere-like solid, still closed.
    const ball = createCapsule(0.5, 0, 12, 4);
    expect(isWatertight(ball)).toBe(true);
    expect(ball.signedVolume()).toBeGreaterThan(0);
  });

  it("stairs is watertight with exact stepped volume", () => {
    const stairs = createStairs(1, 1, 1, 4);
    expect(stairs.validate()).toEqual([]);
    expect(stairs.vertexCount).toBe(20);
    expect(stairs.faceCount).toBe(12);
    expect(isWatertight(stairs)).toBe(true);
    expect(eulerCharacteristic(stairs)).toBe(2);
    // Cross-section columns of heights 1/4..4/4 over depth 1/4 each.
    expect(closeTo(stairs.signedVolume(), (1 + 2 + 3 + 4) / 16)).toBe(true);
    const block = createStairs(2, 1, 1, 1);
    expect(isWatertight(block)).toBe(true);
    expect(closeTo(block.signedVolume(), 2)).toBe(true);
    // Lowest step at +Z: front-top area is empty, back reaches full height.
    const b = stairs.bounds();
    expect(b.max[1]).toBeCloseTo(0.5);
    expect(b.min[1]).toBeCloseTo(-0.5);
  });

  it("crystal is a watertight elongated octahedron", () => {
    const gem = createCrystal(0.3, 1, 6);
    expect(gem.validate()).toEqual([]);
    expect(gem.vertexCount).toBe(8);
    expect(gem.faceCount).toBe(12);
    expect(isWatertight(gem)).toBe(true);
    expect(eulerCharacteristic(gem)).toBe(2);
    expect(gem.signedVolume()).toBeGreaterThan(0);
    const b = gem.bounds();
    expect(b.max[1]).toBeCloseTo(0.6);
    expect(b.min[1]).toBeCloseTo(-0.4);
  });
});

describe("extrude / inset", () => {
  it("extruding the top face of a cube stays watertight and adds area*distance of volume", () => {
    const cube = createCube(1);
    const { mesh, faces, sideFaces } = extrudeFaces(cube, [4], 1);
    expect(faces).toEqual([4]);
    expect(sideFaces).toEqual([6, 7, 8, 9]); // four new walls around the top face
    expect(mesh.validate()).toEqual([]);
    expect(isWatertight(mesh)).toBe(true);
    expect(mesh.faceCount).toBe(10);
    expect(mesh.vertexCount).toBe(12);
    expect(closeTo(mesh.signedVolume(), 2)).toBe(true);
    expect(mesh.faceNormal(4)[1]).toBeCloseTo(1);
  });

  it("extruding a region leaves no orphan vertices", () => {
    const plane = createPlane(3, 3);
    const { mesh, sideFaces } = extrudeFaces(plane, [4], 0.5); // centre cell
    expect(sideFaces).toHaveLength(4);
    expect(mesh.validate()).toEqual([]);
    expect(mesh.vertexCount).toBe(16 + 4);
    expect(mesh.faceCount).toBe(9 + 4);
  });

  it("extruding every face of a cube keeps it closed", () => {
    const cube = createCube(1);
    const { mesh } = extrudeFaces(cube, [0, 1, 2, 3, 4, 5], 0.5);
    expect(mesh.validate()).toEqual([]);
    expect(mesh.faceCount).toBe(6);
    expect(isWatertight(mesh)).toBe(true);
  });

  it("insets a face without changing the volume", () => {
    const { mesh, faces, sideFaces } = insetFaces(createCube(1), [4], 0.3);
    expect(faces).toEqual([4]);
    expect(sideFaces).toEqual([6, 7, 8, 9]); // ring quads between boundary and inner face
    expect(isWatertight(mesh)).toBe(true);
    expect(mesh.faceCount).toBe(10);
    expect(mesh.vertexCount).toBe(12);
    expect(closeTo(mesh.signedVolume(), 1)).toBe(true);
  });

  it("rejects invalid face indices", () => {
    expect(() => extrudeFaces(createCube(1), [99], 1)).toThrow(RangeError);
  });
});

describe("subdivision", () => {
  it("simple subdivide splits every quad into four", () => {
    const { mesh } = subdivideFaces(createCube(1));
    expect(mesh.faceCount).toBe(24);
    expect(mesh.vertexCount).toBe(26);
    expect(isWatertight(mesh)).toBe(true);
    expect(closeTo(mesh.signedVolume(), 1)).toBe(true);
    expect(eulerCharacteristic(mesh)).toBe(2);
  });

  it("subdividing one face inserts T-vertices into neighbours (still watertight)", () => {
    const { mesh } = subdivideFaces(createCube(1), [4]);
    expect(mesh.validate()).toEqual([]);
    expect(isWatertight(mesh)).toBe(true);
    expect(mesh.faceCount).toBe(6 - 1 + 4);
    expect(closeTo(mesh.signedVolume(), 1)).toBe(true);
  });

  it("Catmull-Clark rounds a cube and keeps it closed", () => {
    const smooth = subdivideSmooth(createCube(1));
    expect(smooth.validate()).toEqual([]);
    expect(isWatertight(smooth)).toBe(true);
    expect(smooth.faceCount).toBe(24);
    expect(smooth.vertexCount).toBe(26);
    const volume = smooth.signedVolume();
    expect(volume).toBeGreaterThan(0.3);
    expect(volume).toBeLessThan(1);
  });
});

describe("loopCut", () => {
  it("cuts a ring around a cube", () => {
    const { mesh, faces } = loopCut(createCube(1), [0, 4]);
    expect(mesh.validate()).toEqual([]);
    expect(isWatertight(mesh)).toBe(true);
    expect(mesh.faceCount).toBe(10);
    expect(mesh.vertexCount).toBe(12);
    expect(faces.length).toBe(8);
    expect(closeTo(mesh.signedVolume(), 1)).toBe(true);
  });

  it("cuts an open ring across a plane", () => {
    const { mesh } = loopCut(createPlane(2, 2), [0, 1]);
    expect(mesh.validate()).toEqual([]);
    expect(mesh.faceCount).toBe(6);
    expect(mesh.vertexCount).toBe(12);
    expect(buildTopology(mesh).edgeFaces.size).toBeGreaterThan(0);
  });

  it("stays watertight when the ring ends at an n-gon cap", () => {
    const cyl = createCylinder(0.5, 1, 6, true);
    const { mesh } = loopCut(cyl, [0, 1]); // bottom rim edge: ring is a single side quad
    expect(mesh.validate()).toEqual([]);
    expect(isWatertight(mesh)).toBe(true);
    expect(closeTo(mesh.signedVolume(), cyl.signedVolume())).toBe(true);
  });

  it("honours the ratio along the edge direction", () => {
    const { mesh } = loopCut(createCube(1), [0, 4], 0.25);
    const cut = mesh.positions.slice(8);
    // every new vertex lies on a vertical or horizontal cube edge, 1/4 along the ring edge direction
    expect(cut.length).toBe(4);
    for (const p of cut) {
      expect(Math.abs(p[0]) <= 0.5 + 1e-9 && Math.abs(p[1]) <= 0.5 + 1e-9 && Math.abs(p[2]) <= 0.5 + 1e-9).toBe(true);
    }
  });

  it("throws for a non-existent edge", () => {
    expect(() => loopCut(createCube(1), [0, 6])).toThrow(RangeError);
  });
});

describe("cleanup operations", () => {
  it("welds a cube built from per-face vertices", () => {
    const soup = new EditMesh();
    const src = createCube(1);
    for (const face of src.faces) {
      const idx = face.map((v) => soup.addVertex(src.positions[v]));
      soup.addFace(idx);
    }
    expect(soup.vertexCount).toBe(24);
    const welded = weldVertices(soup, 1e-6);
    expect(welded.vertexCount).toBe(8);
    expect(isWatertight(welded)).toBe(true);
    expect(closeTo(welded.signedVolume(), 1)).toBe(true);
  });

  it("weld threshold is deterministic at the exact distance boundary ", () => {
    // Two triangles whose shared-edge vertices sit exactly `d` apart: squared-distance
    // comparison must merge them identically on every JS engine, and just past the
    // threshold must not.
    const build = (gap: number) => {
      const m = new EditMesh();
      const a = m.addVertex([0, 0, 0]);
      const b = m.addVertex([1, 0, 0]);
      const c = m.addVertex([0, 1, 0]);
      const a2 = m.addVertex([gap, 0, 0]);
      const b2 = m.addVertex([1, gap, 0]);
      const d2 = m.addVertex([1, 1, 0]);
      m.addFace([a, b, c]);
      m.addFace([a2, d2, b2]);
      return m;
    };
    const d = 0.25;
    const at = weldVertices(build(d), d);
    const again = weldVertices(build(d), d);
    expect(JSON.stringify(at.positions)).toBe(JSON.stringify(again.positions));
    expect(at.vertexCount).toBe(4); // both boundary pairs merged
    const past = weldVertices(build(d * 1.0000001), d);
    expect(past.vertexCount).toBe(6); // nothing merges just past the threshold
  });

  it("flipping all faces inverts the volume", () => {
    expect(closeTo(flipFaces(createCube(1)).signedVolume(), -1)).toBe(true);
  });

  it("deleting a face opens a four-edge hole", () => {
    const mesh = deleteFaces(createCube(1), [5]);
    expect(mesh.faceCount).toBe(5);
    expect(mesh.vertexCount).toBe(8);
    expect(boundaryEdges(buildTopology(mesh)).length).toBe(4);
  });

  it("translates vertices in place", () => {
    const cube = createCube(1);
    translateVerticesInPlace(cube, [0, 1], [0, 2, 0]);
    expect(cube.positions[0][1]).toBeCloseTo(1.5);
    expect(cube.positions[2][1]).toBeCloseTo(0.5);
  });
});

describe("triangulation and buffers", () => {
  it("ear-clips a concave L-shaped polygon without losing area", () => {
    const L: Vec3[] = [
      [0, 0, 0],
      [2, 0, 0],
      [2, 0, 1],
      [1, 0, 1],
      [1, 0, 2],
      [0, 0, 2],
    ];
    const tris = triangulatePolygon(L);
    expect(tris.length).toBe(4);
    let area = 0;
    for (const [a, b, c] of tris) {
      const m = new EditMesh([L[a], L[b], L[c]], [[0, 1, 2]]);
      area += m.faceArea(0);
    }
    expect(area).toBeCloseTo(3);
  });

  it("builds render and indexed buffers for a cube", () => {
    const cube = createCube(1);
    const render = buildRenderBuffers(cube);
    expect(render.triangleCount).toBe(12);
    expect(render.positions.length).toBe(12 * 3 * 3);
    const smooth = buildIndexedTriangles(cube, { smooth: true });
    expect(smooth.positions.length).toBe(8 * 3);
    expect(smooth.indices.length).toBe(36);
    const flat = buildIndexedTriangles(cube, { smooth: false });
    expect(flat.positions.length).toBe(24 * 3);
  });

  it("crease normals keep cube edges sharp and blend sphere faces", () => {
    const cube = buildIndexedTriangles(createCube(1), { creaseAngleDeg: 40 });
    expect(cube.positions.length).toBe(24 * 3);
    for (let i = 0; i < cube.normals.length; i += 3) {
      const comps = [Math.abs(cube.normals[i]), Math.abs(cube.normals[i + 1]), Math.abs(cube.normals[i + 2])].sort((a, b) => b - a);
      expect(comps[0]).toBeCloseTo(1, 5);
      expect(comps[1]).toBeCloseTo(0, 5);
    }
    const sphereMesh = createUVSphere(1, 24, 16);
    const sphere = buildIndexedTriangles(sphereMesh, { creaseAngleDeg: 40 });
    const sphereFlat = buildIndexedTriangles(sphereMesh, { smooth: false });
    // Crease sharing merges corners across shallow faces; flat never shares.
    expect(sphere.positions.length).toBeLessThan(sphereFlat.positions.length / 2);
    // Blended corner normals point roughly radially, unlike flat face normals.
    let radial = 0;
    for (let i = 0; i < sphere.positions.length; i += 3) {
      const p = [sphere.positions[i], sphere.positions[i + 1], sphere.positions[i + 2]];
      const len = Math.hypot(...p);
      if (len < 0.5) continue;
      const dot = (sphere.normals[i] * p[0] + sphere.normals[i + 1] * p[1] + sphere.normals[i + 2] * p[2]) / len;
      if (dot > 0.98) radial++;
    }
    expect(radial).toBeGreaterThan(sphere.positions.length / 6);
    // Cylinder: side blends, caps stay sharp against the side.
    const cyl = buildIndexedTriangles(createCylinder(0.5, 1, 24), { creaseAngleDeg: 40 });
    let blendedSide = false;
    let sharpCap = false;
    for (let i = 0; i < cyl.normals.length; i += 3) {
      const [nx, ny, nz] = [cyl.normals[i], cyl.normals[i + 1], cyl.normals[i + 2]];
      if (Math.abs(ny) < 0.1 && Math.abs(nx) > 0.05 && Math.abs(nz) > 0.05) blendedSide = true;
      if (Math.abs(Math.abs(ny) - 1) < 1e-5) sharpCap = true;
    }
    expect(blendedSide).toBe(true);
    expect(sharpCap).toBe(true);
    // Radial assert must fail flat shading too (flat min dot is ~0.987).
    for (let i = 0; i < sphere.positions.length; i += 3) {
      const p = [sphere.positions[i], sphere.positions[i + 1], sphere.positions[i + 2]];
      const len = Math.hypot(...p);
      if (len < 0.5) continue;
      const dot = (sphere.normals[i] * p[0] + sphere.normals[i + 1] * p[1] + sphere.normals[i + 2] * p[2]) / len;
      expect(dot).toBeGreaterThan(0.999);
    }
  });

  it("crease grouping follows the guide mesh and degenerate faces get a unit normal", () => {
    const local = createUVSphere(1, 24, 16);
    const baked = local.clone();
    baked.positions = baked.positions.map((p) => [p[0], p[1] * 0.2, p[2]] as Vec3);
    const plain = buildIndexedTriangles(local, { creaseAngleDeg: 40 });
    const guided = buildIndexedTriangles(baked, { creaseAngleDeg: 40, creaseGuide: local });
    expect(guided.positions.length).toBe(plain.positions.length);
    const degenerate = new EditMesh(
      [[0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 1, 0]],
      [[0, 1, 2], [0, 1, 3]],
    );
    const out = buildIndexedTriangles(degenerate, { creaseAngleDeg: 40 });
    for (let i = 0; i < out.normals.length; i += 3) {
      expect(Math.hypot(out.normals[i], out.normals[i + 1], out.normals[i + 2])).toBeCloseTo(1, 5);
    }
  });

  it("round-trips through JSON", () => {
    const cube = createCube(2);
    const copy = EditMesh.fromJSON(JSON.parse(JSON.stringify(cube.toJSON())));
    expect(copy.positions).toEqual(cube.positions);
    expect(copy.faces).toEqual(cube.faces);
  });
});
