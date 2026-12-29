# Roadmap

Diperbarui 29 Desember 2026. Rilis publik terakhir **v1.3.0** (28 Des 2026,
GitHub Release, hanya `app-release.apk`). Facet gratis penuh dan open-source;
distribusi GitHub Release saja (tanpa Google Play, tanpa AAB/APK debug);
ekspor R2 dicabut dan tidak masuk roadmap lagi tanpa diminta Qerix.

## Sudah rilis

- **1.0.0–1.1.1:** aplikasi 3D modeling Android (TypeScript/Three.js/Capacitor),
  engine mesh/tekstur/sculpt, dokumen + undo, MCP di Cloudflare Workers
  (self-host, protokol v2), guide Facy, ekspor OBJ/glTF/GLB/STL/.rbxm.
- **1.2.0:** edit vertex tahap dasar (Points), Boolean ditemukan di UI, guide
  sampai Paint, vertex colours ekspor Roblox memanggang tekstur cat.
- **1.3.0:** stabilisasi + UX (scene kosong, autosave, menu About/privasi,
  Snap step, Axis dialog, pencarian Objects, Frame all, starter scene),
  guardrail pertumbuhan mesh, `MINT_SECRET` Worker, impor tekstur PNG/URL
  lewat MCP. 621 tes, 82 tool MCP.

## Gelombang usulan kualitas modeling (29 Des 2026)

Urutan hasil evaluasi source 1.3.0; tiap gelombang berhenti di gerbang
tes + uji HP Qerix sebelum rilis apa pun.

1. **Kandidat 1.3.1 — ekspor tidak rusak:** klip animasi ikut ekspor
   GLB/glTF dari menu aplikasi; normal crease 40° yang sama antara viewport
   dan ekspor glTF; varian tekstur `.rbxm` aditif (`-textured.obj` +
   `-texture.png` untuk TextureID, di samping OBJ vertex-colour lama);
   peringatan UV terhapus untuk decimate/smooth.
2. **Kandidat 1.4.0 — modeling tidak merusak cat:** UV dipertahankan
   extrude/inset/subdivide/loop cut; extrude per-face (mode opsional);
   inset satu area; fill lubang/bridge/extrude edge; kamera ortografik +
   tampak Depan/Samping/Atas; gambar referensi lokal.
3. **Kandidat 1.5.0 — hasil lebih keren:** Mode Pamer (cahaya/latar/PNG/
   putar 360°); isi cat per bagian + gradasi; bayangan otomatis (AO bake
   sebagai layer multiply); material prosedural siap pakai.
4. **Kandidat 1.6.0+:** tool tabung/kurva; simetri edit; peta
   roughness/metal/normal; remesh (terakhir, gerbang prototipe performa HP).

Keputusan terbuka: bahasa Indonesia di aplikasi (ID-saja vs toggle EN/ID),
sebelum UI gelombang 3 ditulis.

## Antrean lama (diringkas dari roadmap sebelum 1.3.0)

- **Rigging (M2b):** skeleton/bone, weight paint, pose mode, ekspor skin
  glTF; graph editor animasi; shape key/morph target; impor animasi glTF;
  ekspor animasi Roblox (`KeyframeSequence`); rotasi quaternion, multi-klip
  dalam satu ekspor, pembersihan track yatim. Hanya bila ada permintaan
  nyata.
- **VFX:** rencana VFX yang sudah ada tidak berubah oleh gelombang di atas.
- **M3 Tekstur lanjutan:** layer mask, kuas stensil (sebagian terserap
  gelombang 3), mipmap + kompresi.
- **M4 MCP matang:** OAuth 2.1, resource `facet://scene`, izin per-tool.
- **M5 Format:** impor `.rbxm` penuh (MeshPart + CFrame rotasi), FBX/USDZ
  ekspor, verifikasi mode wedge di Roblox Studio.
- **M6 Kolaborasi:** banyak klien manusia dalam satu sesi.

Fitur besar di luar gelombang usulan tetap ditahan sampai ada permintaan
pengguna nyata atau perintah Qerix.
