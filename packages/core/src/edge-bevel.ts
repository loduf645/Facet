import { add, clamp, distance, dot, lerp, normalize, scale, sub, type Vec2, type Vec3 } from "./math";
import { edgeKey, EditMesh } from "./mesh";

/**
 * True edge bevel: replaces each selected manifold edge with a chamfer strip
 * (or a rounded strip when `segments` > 1), shrinks the adjacent faces, cuts
 * the corners of every other face touching a bevelled vertex, and fills the
 * vertex holes. Pure: the input mesh is not mutated.
 *
 * `width` is in object-local units and is clamped to 45% of the shortest
 * edge incident to a selected endpoint, so strips cannot overlap.
 * Throws on boundary/non-manifold selected edges and on bevelled vertices
 * that touch an open border (the hole there cannot be filled cleanly).
 */
export function bevelEdges(mesh: EditMesh, edges: [number, number][], width: number, segments = 1): EditMesh {
  const seg = clamp(Math.floor(segments) || 1, 1, 8);
  if (!Number.isFinite(width) || width <= 0) throw new Error("Bevel width must be a positive number");
  const selected = new Set<number>();
  for (const [a, b] of edges) {
    if (!Number.isInteger(a) || !Number.isInteger(b) || a === b || a < 0 || b < 0 || a >= mesh.vertexCount || b >= mesh.vertexCount) {
      throw new Error(`Bevel edge [${a}, ${b}] is out of range`);
    }
    selected.add(edgeKey(a, b));
  }
  if (selected.size === 0) return mesh.clone();

  // Edge -> faces using it (with direction), and vertex -> incident edges.
  const edgeFaces = new Map<number, { face: number; from: number; to: number }[]>();
  const incident = new Map<number, Set<number>>();
  mesh.faces.forEach((face, f) => {
    for (let i = 0; i < face.length; i++) {
      const a = face[i];
      const b = face[(i + 1) % face.length];
      const key = edgeKey(a, b);
      const list = edgeFaces.get(key) ?? [];
      list.push({ face: f, from: a, to: b });
      edgeFaces.set(key, list);
      for (const v of [a, b]) {
        const s = incident.get(v) ?? new Set();
        s.add(key);
        incident.set(v, s);
      }
    }
  });

  const bevelledVertices = new Set<number>();
  for (const key of selected) {
    const uses = edgeFaces.get(key);
    if (!uses || uses.length !== 2) {
      throw new Error("Bevel needs manifold edges shared by exactly two faces (boundary and non-manifold edges cannot be bevelled)");
    }
    bevelledVertices.add(uses[0].from);
    bevelledVertices.add(uses[0].to);
  }
  for (const v of bevelledVertices) {
    for (const key of incident.get(v) ?? []) {
      if ((edgeFaces.get(key)?.length ?? 0) !== 2) {
        throw new Error("Bevel vertex touches an open border or non-manifold edge; repair the mesh first");
      }
    }
  }

  // Clamp width so strips from both ends of any incident edge cannot overlap.
  let minLen = Infinity;
  for (const v of bevelledVertices) {
    for (const key of incident.get(v) ?? []) {
      const use = edgeFaces.get(key)![0];
      minLen = Math.min(minLen, distance(mesh.positions[use.from], mesh.positions[use.to]));
    }
  }
  const w = Math.min(width, minLen * 0.45);
  if (!(w > 1e-9)) throw new Error("Bevel width is too small for this mesh");

  const positions: Vec3[] = mesh.positions.map((p) => [...p] as Vec3);
  const originalCount = positions.length;
  const splitCache = new Map<string, number>();
  /** New vertex on edge v->x, `w` away from v. */
  const splitPoint = (v: number, x: number): number => {
    const key = `${v}>${x}`;
    let idx = splitCache.get(key);
    if (idx === undefined) {
      const d = distance(mesh.positions[v], mesh.positions[x]);
      idx = positions.length;
      positions.push(lerp(mesh.positions[v], mesh.positions[x], w / d));
      splitCache.set(key, idx);
    }
    return idx;
  };

  interface CornerPoint { vertex: number; uv: Vec2 | null }
  const outFaces: number[][] = [];
  const outMaterials: number[] = [];
  const outUvs: Vec2[][] | null = mesh.uvs ? [] : null;
  // Per face, per corner: first/last emitted point (bridge strip anchors).
  const cornerAnchors: { first: CornerPoint; last: CornerPoint }[][] = [];

  mesh.faces.forEach((face, f) => {
    const emitted: CornerPoint[] = [];
    const anchors: { first: CornerPoint; last: CornerPoint }[] = [];
    const uvOf = (i: number): Vec2 | null => (mesh.uvs ? mesh.uvs[f][i] : null);
    const lerpUv = (a: Vec2 | null, b: Vec2 | null, t: number): Vec2 | null =>
      a && b ? [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] : null;

    for (let i = 0; i < face.length; i++) {
      const v = face[i];
      const u = face[(i + face.length - 1) % face.length];
      const nxt = face[(i + 1) % face.length];
      const selPrev = selected.has(edgeKey(u, v));
      const selNext = selected.has(edgeKey(v, nxt));
      const points: CornerPoint[] = [];
      const splitUv = (x: number, xi: number): Vec2 | null =>
        lerpUv(uvOf(i), uvOf(xi), w / distance(mesh.positions[v], mesh.positions[x]));

      if (selPrev && selNext) {
        // Inset corner point along the angle bisector, `w` from both edges.
        const du = normalize(sub(mesh.positions[u], mesh.positions[v]));
        const dn = normalize(sub(mesh.positions[nxt], mesh.positions[v]));
        const bisector = normalize(add(du, dn));
        const cosHalf = Math.sqrt(Math.max(0, (1 + dot(du, dn)) / 2));
        const sinHalf = Math.sqrt(Math.max(1e-12, 1 - cosHalf * cosHalf));
        const maxD = 0.9 * Math.min(distance(mesh.positions[v], mesh.positions[u]), distance(mesh.positions[v], mesh.positions[nxt]));
        const d = Math.min(w / sinHalf, maxD);
        const idx = positions.length;
        positions.push(add(mesh.positions[v], scale(bisector, d)));
        // UV via barycentric solve in the corner basis; centroid fallback.
        let uv: Vec2 | null = null;
        if (mesh.uvs) {
          const e1 = sub(mesh.positions[u], mesh.positions[v]);
          const e2 = sub(mesh.positions[nxt], mesh.positions[v]);
          const p = scale(bisector, d);
          const g11 = dot(e1, e1), g12 = dot(e1, e2), g22 = dot(e2, e2);
          const det = g11 * g22 - g12 * g12;
          if (Math.abs(det) > 1e-12) {
            const alpha = (dot(p, e1) * g22 - dot(p, e2) * g12) / det;
            const beta = (dot(p, e2) * g11 - dot(p, e1) * g12) / det;
            const uvV = uvOf(i)!, uvU = uvOf((i + face.length - 1) % face.length)!, uvN = uvOf((i + 1) % face.length)!;
            uv = [
              uvV[0] + alpha * (uvU[0] - uvV[0]) + beta * (uvN[0] - uvV[0]),
              uvV[1] + alpha * (uvU[1] - uvV[1]) + beta * (uvN[1] - uvV[1]),
            ];
          } else {
            uv = uvOf(i);
          }
        }
        points.push({ vertex: idx, uv });
      } else if (selPrev || selNext) {
        const x = selPrev ? nxt : u;
        const xi = selPrev ? (i + 1) % face.length : (i + face.length - 1) % face.length;
        points.push({ vertex: splitPoint(v, x), uv: splitUv(x, xi) });
      } else if (bevelledVertices.has(v)) {
        points.push({ vertex: splitPoint(v, u), uv: splitUv(u, (i + face.length - 1) % face.length) });
        points.push({ vertex: splitPoint(v, nxt), uv: splitUv(nxt, (i + 1) % face.length) });
      } else {
        points.push({ vertex: v, uv: uvOf(i) });
      }
      anchors.push({ first: points[0], last: points[points.length - 1] });
      emitted.push(...points);
    }
    cornerAnchors.push(anchors);
    outFaces.push(emitted.map((p) => p.vertex));
    outMaterials.push(mesh.materialIds[f]);
    if (outUvs) outUvs.push(emitted.map((p) => p.uv ?? [0, 0]));
  });

  // Bridge strips along selected edges.
  const bezier = (p0: Vec3, ctrl: Vec3, p1: Vec3, t: number): Vec3 => {
    const a = lerp(p0, ctrl, t);
    const b = lerp(ctrl, p1, t);
    return lerp(a, b, t);
  };

  // Strip UVs must live in ONE side's island. Lerping UVs from face F's
  // island to face G's island (the old behaviour) made the strip's UV
  // polygon span the atlas: painting the chamfer stamped between islands
  // or on an unrelated face, and the seam test saw shared F-side UVs and
  // never broke, so strokes traversed the texture. Instead the strip
  // extends the chosen side's island outward, perpendicular to the shared
  // edge in UV space, by the bevel width at that island's texel density;
  // the other side becomes a clean seam. The extension is shrunk to fit
  // the gutter (texture border + other islands' bboxes); if nothing fits
  // it degenerates onto the edge itself rather than overlapping.
  const islandBbox = mesh.uvs
    ? mesh.faces.map((_, f) => {
        const uvs = mesh.uvs![f];
        return {
          minU: Math.min(...uvs.map((uv) => uv[0])),
          maxU: Math.max(...uvs.map((uv) => uv[0])),
          minV: Math.min(...uvs.map((uv) => uv[1])),
          maxV: Math.max(...uvs.map((uv) => uv[1])),
        };
      })
    : null;
  interface StripUvPlan {
    sideFace: number;
    frac: number;
    outerA: Vec2;
    outerB: Vec2;
  }
  const planExtension = (sideFace: number, innerA: CornerPoint, innerB: CornerPoint): StripUvPlan | null => {
    if (!mesh.uvs || !islandBbox || !innerA.uv || !innerB.uv) return null;
    const uvA = innerA.uv;
    const uvB = innerB.uv;
    const degenerate: StripUvPlan = { sideFace, frac: 0, outerA: uvA, outerB: uvB };
    const edgeUvLen = Math.hypot(uvB[0] - uvA[0], uvB[1] - uvA[1]);
    const edgePosLen = distance(positions[innerA.vertex], positions[innerB.vertex]);
    if (edgeUvLen < 1e-9 || edgePosLen < 1e-9) return degenerate;
    const need = w * (edgeUvLen / edgePosLen);
    let perp: Vec2 = [-(uvB[1] - uvA[1]) / edgeUvLen, (uvB[0] - uvA[0]) / edgeUvLen];
    const sideUvs = mesh.uvs[sideFace];
    const centroid: Vec2 = [
      sideUvs.reduce((sum, uv) => sum + uv[0], 0) / sideUvs.length,
      sideUvs.reduce((sum, uv) => sum + uv[1], 0) / sideUvs.length,
    ];
    if (perp[0] * (centroid[0] - uvA[0]) + perp[1] * (centroid[1] - uvA[1]) > 0) perp = [-perp[0], -perp[1]];
    for (const frac of [1, 0.75, 0.5, 0.35, 0.25]) {
      const outerA: Vec2 = [uvA[0] + perp[0] * need * frac, uvA[1] + perp[1] * need * frac];
      const outerB: Vec2 = [uvB[0] + perp[0] * need * frac, uvB[1] + perp[1] * need * frac];
      const pts = [uvA, uvB, outerA, outerB];
      const box = {
        minU: Math.min(...pts.map((q) => q[0])),
        maxU: Math.max(...pts.map((q) => q[0])),
        minV: Math.min(...pts.map((q) => q[1])),
        maxV: Math.max(...pts.map((q) => q[1])),
      };
      if (box.minU < -1e-9 || box.minV < -1e-9 || box.maxU > 1 + 1e-9 || box.maxV > 1 + 1e-9) continue;
      const pad = 0.0015;
      const hitsOther = islandBbox.some(
        (b, f) =>
          f !== sideFace &&
          box.minU < b.maxU + pad && box.maxU > b.minU - pad && box.minV < b.maxV + pad && box.maxV > b.minV - pad,
      );
      if (!hitsOther) return { sideFace, frac, outerA, outerB };
    }
    return degenerate;
  };
  for (const key of selected) {
    const [useF, useG] = edgeFaces.get(key)!;
    const a = useF.from;
    const b = useF.to;
    const faceF = mesh.faces[useF.face];
    const faceG = mesh.faces[useG.face];
    const anchor = (face: number[], f: number, v: number, atStart: boolean): CornerPoint => {
      const i = face.indexOf(v);
      return atStart ? cornerAnchors[f][i].first : cornerAnchors[f][i].last;
    };
    // F runs a->b, G runs b->a. Strip anchors: F side and G side at each end.
    const fA = anchor(faceF, useF.face, a, false);
    const fB = anchor(faceF, useF.face, b, true);
    const gA = anchor(faceG, useG.face, a, true);
    const gB = anchor(faceG, useG.face, b, false);
    // Pick the side whose island extension fits best (tie: lower face
    // index, deterministic for replay). UV at profile t stays inside that
    // side's extension; it never lerps toward the other island.
    const planF = planExtension(useF.face, fA, fB);
    const planG = planExtension(useG.face, gA, gB);
    const plan =
      planF && planG
        ? planG.frac > planF.frac || (planG.frac === planF.frac && useG.face < useF.face)
          ? planG
          : planF
        : (planF ?? planG);
    const stripUv = (t: number, atB: boolean): Vec2 | null => {
      if (!plan) return null;
      const inner = plan.sideFace === useF.face ? (atB ? fB.uv : fA.uv) : atB ? gB.uv : gA.uv;
      const outer = atB ? plan.outerB : plan.outerA;
      if (!inner) return null;
      return plan.sideFace === useF.face ? lerpUvPoint(inner, outer, t) : lerpUvPoint(outer, inner, t);
    };
    const profile = (end: number, from: CornerPoint, to: CornerPoint, t: number, uv: Vec2 | null): CornerPoint => {
      if (t === 0) return { vertex: from.vertex, uv };
      if (t === 1) return { vertex: to.vertex, uv };
      const idx = positions.length;
      positions.push(bezier(positions[from.vertex], mesh.positions[end], positions[to.vertex], t));
      return { vertex: idx, uv };
    };
    let prevA = profile(a, fA, gA, 0, stripUv(0, false));
    let prevB = profile(b, fB, gB, 0, stripUv(0, true));
    for (let s = 1; s <= seg; s++) {
      const t = s / seg;
      const curA = profile(a, fA, gA, t, stripUv(t, false));
      const curB = profile(b, fB, gB, t, stripUv(t, true));
      const quad = [prevA, curA, curB, prevB];
      outFaces.push(quad.map((p) => p.vertex));
      outMaterials.push(mesh.materialIds[plan?.sideFace ?? useF.face]);
      if (outUvs) outUvs.push(quad.map((p) => p.uv ?? [0, 0]));
      prevA = curA;
      prevB = curB;
    }
  }

  // Fill vertex holes: boundary loops made only of new vertices.
  const directed = new Map<string, { from: number; to: number; material: number }>();
  outFaces.forEach((face, f) => {
    for (let i = 0; i < face.length; i++) {
      const from = face[i];
      const to = face[(i + 1) % face.length];
      directed.set(`${from}>${to}`, { from, to, material: outMaterials[f] });
    }
  });
  const boundary = new Map<number, { to: number; material: number }[]>();
  for (const e of directed.values()) {
    if (!directed.has(`${e.to}>${e.from}`)) {
      const list = boundary.get(e.from) ?? [];
      list.push({ to: e.to, material: e.material });
      boundary.set(e.from, list);
    }
  }
  const usedBoundary = new Set<string>();
  for (const [start, outs] of boundary) {
    for (const first of outs) {
      if (usedBoundary.has(`${start}>${first.to}`)) continue;
      const loop: number[] = [start];
      let cur = start;
      let material = first.material;
      let ok = true;
      for (let guard = 0; guard < 10_000; guard++) {
        const next = (boundary.get(cur) ?? []).find((e) => !usedBoundary.has(`${cur}>${e.to}`));
        if (!next) { ok = false; break; }
        usedBoundary.add(`${cur}>${next.to}`);
        material = next.material;
        cur = next.to;
        if (cur === start) break;
        loop.push(cur);
        if (guard === 9_999) ok = false;
      }
      if (!ok || loop.length < 3) continue;
      if (!loop.every((v) => v >= originalCount)) continue; // original open border: leave it
      const fill = loop.slice().reverse();
      outFaces.push(fill);
      outMaterials.push(material);
      if (outUvs) {
        // Single-source UVs near one incident island. The old [0.5, 0.5]
        // for every corner made the fill sample the texture centre:
        // painting a corner stamped mid-atlas and the corner stayed bare.
        // Each loop vertex already carries corner UVs in emitted faces;
        // take, per vertex, the candidate closest to the first vertex's
        // first candidate. If any vertex only has far-away candidates the
        // polygon would span islands again, so fall back to a degenerate
        // point at the near cluster's average (flat, but local).
        const candidates = fill.map((v) => {
          const list: Vec2[] = [];
          outFaces.forEach((face, f) => {
            face.forEach((fv, c) => {
              if (fv === v && outUvs[f]?.[c]) list.push(outUvs[f][c]);
            });
          });
          return list;
        });
        const anchor = candidates.find((list) => list.length > 0)?.[0];
        if (!anchor) {
          outUvs.push(fill.map(() => [0, 0] as Vec2));
        } else {
          const chosen = candidates.map((list) =>
            list.length
              ? list.reduce((best, uv) =>
                  Math.hypot(uv[0] - anchor[0], uv[1] - anchor[1]) < Math.hypot(best[0] - anchor[0], best[1] - anchor[1])
                    ? uv
                    : best,
                )
              : anchor,
          );
          const far = chosen.some((uv) => Math.hypot(uv[0] - anchor[0], uv[1] - anchor[1]) > 0.25);
          let area2 = 0;
          chosen.forEach((uv, i) => {
            const nxt = chosen[(i + 1) % chosen.length];
            area2 += uv[0] * nxt[1] - nxt[0] * uv[1];
          });
          if (far || Math.abs(area2) < 1e-9) {
            const near = chosen.filter((uv) => Math.hypot(uv[0] - anchor[0], uv[1] - anchor[1]) <= 0.25);
            const avg: Vec2 = [
              near.reduce((sum, uv) => sum + uv[0], 0) / near.length,
              near.reduce((sum, uv) => sum + uv[1], 0) / near.length,
            ];
            outUvs.push(fill.map(() => avg));
          } else {
            outUvs.push(chosen);
          }
        }
      }
    }
  }

  // Compact unused vertices (truncated original corners).
  const used = new Set<number>();
  for (const face of outFaces) for (const v of face) used.add(v);
  const remap = new Map<number, number>();
  const finalPositions: Vec3[] = [];
  positions.forEach((p, i) => {
    if (used.has(i)) {
      remap.set(i, finalPositions.length);
      finalPositions.push(p);
    }
  });
  const finalFaces = outFaces.map((face) => face.map((v) => remap.get(v)!));
  return new EditMesh(finalPositions, finalFaces, outMaterials, outUvs);
}

function lerpUvPoint(a: Vec2, b: Vec2, t: number): Vec2 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

