# Changelog

## 1.1.1

- Perbaikan guide onboarding Facy: viewport tidak lagi kosong selama guide
  berjalan (guide tidak lagi menahan render; sebelumnya model bisa hilang
  sampai kamera digerakkan, terutama sesudah rotasi atau baru menambah
  objek). Restart guide di scene yang sudah berisi tidak lagi memaksa
  menambah objek, langkah yang kondisinya sudah terpenuhi tidak lagi
  terlewat sendiri, dan ganti seleksi tidak lagi menyelesaikan langkah
  Material. Kartu guide tidak lagi menutupi sheet Add/Material (menyusut
  jadi bar ramping), lebih ramping di portrait, transisi langkah tidak
  lagi ghosting, dan tombol "Open Settings" menjadi "Open AI agent".
  Guide install pertama kini mulai sesudah UI dan scene selesai dimuat.

## 1.1.0

- Menu More dapat **Mirror…** (salinan / salinan hidup mengikuti edit /
  gabung ke objek, bidang di tengah scene atau di objek), **Array…**
  (jumlah, arah, jarak, putaran tiap salinan), **Place on surface**
  (ketuk permukaan objek lain; hint di viewport memandu), dan
  **Weld points…** (gabung titik berdekatan, hasil dilaporkan).
  Mode Edit dapat tombol **Bevel** untuk face terpilih.
- Duplicate sekarang menduplikat **seluruh seleksi** sekaligus, bergeser
  supaya salinan terlihat, dan grup yang utuh di dalam seleksi ikut
  tersalin — satu Undo. MCP: `facet_duplicate_object` menerima
  `ids` + `offset` + `group`.
- MCP menerima rotasi derajat: `rotationDeg` (add/create/transform) dan
  `rotationStepDeg` (array), alternatif eksklusif dari radian.
- Hasil extrude/inset/bevel menyertakan `sideFaces` (dinding/ring baru);
  weld melaporkan jumlah titik tergabung dan tidak menambah langkah
  Undo bila tidak ada yang berubah.
- `facet_validate` scene besar berjalan per halaman ±15 ribu face lewat
  `nextCursor` (terikat revisi; edit di tengah membuat kursor
  kedaluwarsa), tidak lagi ditolak di atas 15 ribu face.
- Daftar 80 tool MCP dipangkas 96,1 → 84,8 ribu karakter (−12%) tanpa
  membuang peringatan satuan/batas; `?tools=` per grup didokumentasikan.


- Paint: goresan tidak lagi menarik garis lurus melintasi potongan UV saat
  jari pindah sisi objek (pen diangkat di seam, tetap satu Undo). Titik
  `facet_paint_stroke` menerima `break: true` untuk hal yang sama.
  Menyusuri tepi tidak lagi putus-putus (sambungan per-face), segmen yang
  menyeberang tepi disampel di tengah supaya tidak ada strip tak ter-cat,
  dan cat di atas bevel edges tidak lagi melintas ke sisi lain: strip
  bevel kini menempel ke island UV satu sisi (sebelumnya UV strip
  membentang antar-island) dan pengisi sudut bevel tidak lagi menyampel
  titik tengah tekstur. Dab juga diklip ke island face yang disentuh,
  jadi cat di dekat tepi tidak lagi bocor ke island tetangga (dulu bisa
  tembus sedikit ke sisi bawah kubus). Goresan sangat panjang kini
  di-commit per segmen (dulu bisa hilang seluruhnya melewati batas
  5.000 titik), tekstur tidak lagi basi setelah membuka proyek lain, dan
  edit yang menghapus UV kini memberi peringatan di aplikasi.
- Sinkronisasi MCP naik ke protokol v2: **deploy Worker lebih dulu**
  sebelum memakai aplikasi 1.1.0; pasangan aplikasi/Worker beda versi
  ditolak dengan jelas, bukan divergen diam-diam. Place on surface kini
  menaruh alas objek di permukaan (tidak terbenam setengah), dan
  transform pada salinan live-mirror ditolak dengan pesan jelas.
- Tekstur: memasang material bertekstur ke objek tanpa UV (primitif lahir
  tanpa UV, dulu tampil putih polos) sekarang auto-unwrap dalam langkah
  Undo yang sama; hasil tool melaporkan `uvAutoUnwrapped`. Edit topologi
  yang menghapus UV (extrude/inset/subdivide/loop cut) melaporkan
  `uvCleared` + peringatan.
- Snapshot MCP: disimpan chunked seperti dokumen, jadi scene besar bisa
  di-snapshot (sebelumnya mentok 1,9 juta karakter). Batas total 50 MB,
  maks 20; snapshot format lama tetap terbaca. Restore berhenti dengan
  pesan jelas bila backup `auto-pre-restore` gagal disimpan.
- Emissive di viewport: tone mapping global tetap ACES 1.15, tetapi
  material ber-emissive tidak lagi dicuci ACES jadi pucat — material itu
  saja `toneMapped = false` dengan warna dasar diredupkan sebanding
  kekuatan emissive (penuh = hitam, lemah = hampir tidak berubah;
  bertekstur ada lantai 25% supaya pola tekstur tidak hilang). Data
  material dan hasil ekspor tidak berubah.
- Menu More tools: ikon berbeda tiap tool, terkelompok
  Selection/Object/Origin & transform/Mesh/UV, tile ringkas ikon-di-atas-
  label (3 kolom portrait, 4 landscape), tool nonaktif jelas redup.
- Audit pra-rilis: pilihan "Keep mine" saat reconnect tidak lagi kalah
  409 lalu tertimpa scene sesi; batas grup `?tools=` kini ditegakkan
  saat tool dipanggil (bukan hanya disembunyikan) dan
  `facet_preview_animation` tidak lagi berlabel read-only; koordinat
  ekstrem/scale nol ditolak sebelum membekukan atau mengorupsi mesh;
  live-mirror berantai dan edit pada salinan live-mirror ditolak dengan
  pesan jelas; impor glTF/RBXM/OBJ/STL memvalidasi ukuran, indeks, dan
  nilai non-finite sebelum mengalokasi/memasukkan geometri; batch
  JSON-RPC dibatasi 20 item; versionCode kini berlantai versi
  (11000 + nomor run) supaya update monoton lintas repo.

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
