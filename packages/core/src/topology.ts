import { directedEdgeKey, edgeKey, type EditMesh } from "./mesh";

export interface Topology {
  /** Undirected edge key -> faces using that edge (in face order). */
  edgeFaces: Map<number, number[]>;
  /** Vertex -> faces containing it. */
  vertexFaces: number[][];
  /** Vertex -> vertices connected to it by an edge. */
  vertexNeighbors: number[][];
}

/** Derives half-edge-style adjacency from the polygon list. Rebuild after any topology change. */
export function buildTopology(mesh: EditMesh): Topology {
  const edgeFaces = new Map<number, number[]>();
  const vertexFaces: number[][] = mesh.positions.map(() => []);
  const neighborSets: Set<number>[] = mesh.positions.map(() => new Set<number>());

  mesh.faces.forEach((face, f) => {
    for (let i = 0; i < face.length; i++) {
      const a = face[i];
      const b = face[(i + 1) % face.length];
      vertexFaces[a].push(f);
      const key = edgeKey(a, b);
      const list = edgeFaces.get(key);
      if (list) list.push(f);
      else edgeFaces.set(key, [f]);
      neighborSets[a].add(b);
      neighborSets[b].add(a);
    }
  });

  return { edgeFaces, vertexFaces, vertexNeighbors: neighborSets.map((s) => [...s]) };
}

/** Edge keys used by exactly one face. */
export function boundaryEdges(topo: Topology): number[] {
  const out: number[] = [];
  for (const [key, faces] of topo.edgeFaces) if (faces.length === 1) out.push(key);
  return out;
}

/**
 * True when every edge is shared by exactly two faces that traverse it in opposite
 * directions — i.e. the mesh is a closed, consistently oriented surface.
 */
export function isWatertight(mesh: EditMesh): boolean {
  const directed = new Map<number, number>();
  for (const face of mesh.faces) {
    for (let i = 0; i < face.length; i++) {
      const key = directedEdgeKey(face[i], face[(i + 1) % face.length]);
      directed.set(key, (directed.get(key) ?? 0) + 1);
    }
  }
  for (const face of mesh.faces) {
    for (let i = 0; i < face.length; i++) {
      const a = face[i];
      const b = face[(i + 1) % face.length];
      if (directed.get(directedEdgeKey(a, b)) !== 1) return false;
      if (directed.get(directedEdgeKey(b, a)) !== 1) return false;
    }
  }
  return mesh.faces.length > 0;
}

/** Euler characteristic V - E + F, counting only vertices that are used by a face. */
export function eulerCharacteristic(mesh: EditMesh): number {
  const topo = buildTopology(mesh);
  let usedVertices = 0;
  for (const faces of topo.vertexFaces) if (faces.length > 0) usedVertices++;
  return usedVertices - topo.edgeFaces.size + mesh.faces.length;
}
