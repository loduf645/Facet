# Changelog

## Belum dirilis — kandidat 1.3.1

- Ekspor GLB/glTF dari menu aplikasi kini menyertakan animasi klip aktif
  (bisa dimatikan di sheet Export); sebelumnya hanya ekspor lewat AI agent
  yang membawa animasi.
- Model hasil ekspor GLB/glTF kini sehalus di aplikasi: bola dan silinder
  tidak lagi tampak bersegi, rusuk kubus tetap tajam.
- Ekspor Roblox mode MeshPart menyertakan varian tekstur (`-textured.obj` +
  `-texture.png`) untuk objek ber-UV yang semua sisinya memakai satu
  tekstur, agar detail cat utuh lewat TextureID; jalur warna per titik
  yang lama tetap ada. Langkahnya ada di README-roblox.txt hasil ekspor.
- Decimate dan Smooth kini memberi tahu bila UV terhapus, sama seperti
  edit topologi lain.

## 1.3.0 — Desember 2026

Stabilisasi + kenyamanan: karyamu lebih aman di sesi AI, dan layar
pertama lebih masuk akal.

**Lebih aman**
- Edit yang diakui server MCP kini sudah tertulis ke penyimpanan dulu;
  kegagalan tulis dilaporkan jujur, bukan diakui palsu. Snapshot yang
  disimpan bersamaan tidak bisa saling menimpa, restore berhenti bila
  scene berubah di tengah jalan, dan sesi yang diakhiri tidak bisa
  bangkit lagi.
- File proyek rusak atau tidak wajar ditolak lebih tegas, dan autosave
  yang rusak tidak lagi hilang diam-diam: salinannya disimpan ke
  `Documents/Facet/recovered-autosave.facet` dan kamu diberi tahu.
- Server MCP lebih tahan penyalahgunaan: batas sesi global per hari,
  batas operasi kanal aplikasi, dan secret pemilik opsional
  (`MINT_SECRET`) supaya URL server saja tidak cukup untuk membuat sesi.

**Lebih nyaman**
- Scene kosong mode Object menampilkan tiga langkah nyata (Add a
  shape · Import · Open) alih-alih deretan tombol mati, dan aplikasi
  menampilkan indikator memuat saat memulihkan scene sebelumnya.
- Indikator "Autosaved HH.MM" di bawah nama proyek; menu menampilkan
  versi dan tautan privasi; istilah Decimate/Weld/Unwrap kini
  berpenjelasan bahasa polos.

**Baru**
- Agen AI bisa mengimpor tekstur dari PNG base64 atau URL HTTPS
  (didekode + diskala di server), dan ekspor Roblox memperingatkan
  material ber-transmission agar Transparency diatur manual.
- Snap bisa dipilih 0,1/0,25/0,5/1 m (More → Snap step); pilihan Axis
  tampil semua, bukan siklus ketuk.
- Pencarian di daftar Objects untuk scene besar; Frame all di menu
  More; template "Starter scene · floor + cube" di Add object.

## 1.2.0 — Desember 2026

Pembaruan terbesar sejak rilis pertama: mengedit jadi lebih terasa
seperti aplikasi modeling sungguhan, dan karyamu lebih aman.

**Baru**
- **Daftar objek (Objects)** — semua objek dalam satu daftar: pilih,
  pilih banyak, sembunyikan, kunci, ganti nama, hapus. Objek
  tersembunyi tidak tampil dan tidak ikut ekspor; objek terkunci
  tidak bisa diubah siapa pun — termasuk AI agent lewat MCP, termasuk
  lewat material, cat, dan animasinya — sampai kamu buka kuncinya.
- **Edit titik (Points)** di mode Edit — ketuk titik untuk memilih,
  seret untuk memindahkannya, kunci sumbu X/Y/Z, Soft drag supaya
  bentuk melengkung halus mengikuti titik, dan Weld untuk menyatukan
  titik yang berdekatan.
- **Box select** — seret kotak mengelilingi face, edge, atau titik
  untuk memilih banyak sekaligus.
- **Pipet warna (Pick colour)** di Paint — ketuk model untuk mengambil
  warna aslinya, bukan warna bayangannya.
- **Geser lebih presisi** — kunci sumbu Axis dengan garis panduan,
  Snap 0,25 m ke grid, dan banyak objek terpilih bisa digeser bersama
  dalam satu Undo.

**Lebih nyaman**
- Panel Transform dan Material tidak lagi menutupi model; Scale bisa
  per sumbu, "All" menjaga proporsi, dan nilai slider bisa diketuk
  untuk diketik persis. Di landscape panel Transform muat utuh tanpa
  scroll.
- Tombol Back Android berperilaku seperti yang kamu harapkan: menutup
  dialog/panel/guide dan membatalkan mode sebelum keluar aplikasi.
- Guide Facy sekarang sampai ke Paint; Boolean lebih mudah ditemukan;
  preset Material jadi chip yang tidak menutup panel; daftar proyek
  menampilkan tanggal; HUD tidak lagi menampilkan angka debug.

**Karyamu lebih aman**
- Backup sebelum scene diganti kini jujur bila gagal, download scene
  sesi AI ber-backup bila edit lokalmu terancam, menutup dialog
  pilihan sesi menjeda sync alih-alih menimpa, dan edit yang belum
  terkonfirmasi server tidak lagi hilang diam-diam saat koneksi putus.
- Save/ekspor meminta konfirmasi sebelum menimpa file; autosave yang
  rusak memberi tahu dan menunjuk jalan pemulihan, bukan membuka
  scene kosong diam-diam.
- Sesi MCP benar-benar terhapus saat kamu mengakhirinya, dan hanya
  aktivitas terautentikasi yang memperpanjang umur sesi — janji
  hapus-otomatis di kebijakan privasi kini ditepati kode.
- Ekspor Roblox `.rbxm` membawa warna catmu di OBJ pendampingnya
  (vertex colours, tanpa file MTL yatim), dan objek bernama sama
  tidak lagi saling menimpa file ekspornya.
- File impor yang terlalu besar ditolak dengan penjelasan sebelum
  membuat aplikasi kehabisan memori.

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
