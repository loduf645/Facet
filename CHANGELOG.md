# Changelog

## 1.0.0 — rilis stabil pertama

Facet adalah aplikasi modeling 3D untuk Android: mesh, texture paint
berlapis, sculpt, animasi keyframe, impor/ekspor banyak format, dan
server MCP agar AI agent ikut membangun model yang sama secara langsung.

### Modeling
- Seleksi face dan edge, extrude/inset/loop cut/subdivide, edge bevel
  sungguhan (strip segmen 1–8, watertight), face bevel, smooth, weld,
  repair mesh, decimate ke anggaran segitiga, deform twist/bend/taper.
- Boolean destruktif union/subtract/intersect (BSP CSG, hasil
  watertight terverifikasi, material + UV ikut, satu undo).
- Mirror live (copy mengikuti source) dan mirror apply, surface snap,
  grup + multi-select + statistik per grup, array, proportional edit.
- Primitif hemat dengan estimasi segitiga: cube, sphere, cylinder,
  plane, cone, torus, capsule, stairs, crystal.

### Texture & material
- Paint berlayer: tambah/hapus/urut/rename, visible, opacity, blend
  mode, layer aktif untuk kuas; impor gambar dari galeri sebagai layer
  terikat UV dan ikut ekspor GLB.
- Material PBR: preset, clearcoat, kaca transmission, depth layer.

### File & format
- Save/open/export langsung ke `Documents/Facet` (tanpa share sheet);
  daftar proyek tersimpan di dalam aplikasi; Share project eksplisit.
- Impor OBJ, STL, GLB/glTF, Roblox `.rbxm`; ekspor OBJ, GLB/glTF, STL,
  `.rbxm` (MeshPart + peringatan batas segitiga Roblox).
- Autosave dua slot bergantian dengan fallback, backup scene sebelum
  diganti, load file atomik (file rusak tidak menyentuh scene aktif).

### AI agent (MCP)
- 80 tool MCP (54 perintah + 26 baca/utilitas) lewat Cloudflare Worker
  self-host: batch atomik, idempotency, snapshot, validasi berkategori,
  measure ringkas, konvensi kamera terdokumentasi.

### Performa
- Sculpt spatial grid, decimate pencarian sempit, resolusi adaptif
  saat orbit, overlay edge berambang, HUD ms/frame.

### Batasan yang diketahui
- Tekstur gambar di dalam file GLB/glTF dan `.mtl` pendamping OBJ
  tidak diimpor (geometri + faktor material saja).
- Belum ada modifier stack, rigging, PBR map baking, instancing —
  direncanakan pasca-1.0.
- Scene sangat berat (>±80 ribu segitiga + kaca transmission) terasa
  di GPU HP kelas menengah; decimate disarankan.

Kebijakan privasi: https://loduf645.github.io/Facet/PRIVACY
Kontak: loduf16@gmail.com
