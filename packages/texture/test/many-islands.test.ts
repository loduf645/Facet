import { describe, expect, it } from "vitest";
import { EditMesh, type Vec3 } from "@facet/core";
import { packUVs, unwrapSmart } from "../src";

/** Disconnected triangles: every face is its own UV island. */
function soup(n: number): EditMesh {
  const pos: Vec3[] = [];
  const faces: number[][] = [];
  for (let i = 0; i < n; i++) {
    const x = (i % 400) * 2;
    const z = Math.floor(i / 400) * 2;
    const b = pos.length;
    pos.push([x, 0, z], [x + 1, 0, z], [x, 0, z + 1]);
    faces.push([b, b + 1, b + 2]);
  }
  return new EditMesh(pos, faces);
}

// Regression: Math.max(...array) over more than ~125k islands used to throw "Maximum call stack size exceeded".
describe("meshes with a very large number of UV islands", () => {
  const N = 130_000;

  it("unwrapSmart handles one island per face", { timeout: 30_000 }, () => {
    const uvs = unwrapSmart(soup(N));
    expect(uvs.length).toBe(N);
    for (const f of uvs.slice(0, 50)) for (const uv of f) expect(uv[0] >= 0 && uv[0] <= 1 && uv[1] >= 0 && uv[1] <= 1).toBe(true);
  });

  it("packUVs handles one island per face", { timeout: 30_000 }, () => {
    const m = soup(N);
    m.uvs = m.faces.map((f) => f.map((v) => [m.positions[v][0] / 800, m.positions[v][2] / 800] as [number, number]));
    const res = packUVs(m);
    expect(res.islands).toBe(N);
    expect(res.uvs.length).toBe(N);
  });
});
