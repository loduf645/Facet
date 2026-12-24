# PRD: Facet

Versi 0.3 · Status: beta Android berjalan (terakhir beta-43, 22 Des 2026); gelombang rilis 1-5 selesai (friksi MCP, gerbang bukti, modeling inti, Boolean+grup, texture layer+performa) plus perbaikan save/open/export ke Documents/Facet; evaluasi akhir pra-1.0 di `docs/EVALUASI-AKHIR-1.0.md`. Beta **belum ditutup**: `1.0.0` = baseline stabil + rilis/close-beta, dan keputusan menutup beta ada di Qerix setelah tes di HP-nya.

## 1. Visi

Modeler 3D yang benar-benar nyaman di layar sentuh, bukan port desktop. Cukup kuat untuk membuat aset low/mid-poly, mengecatnya, dan mengekspornya ke game engine atau Roblox; dan terbuka untuk AI agent sebagai "rekan kerja" lewat MCP.

## 2. Target pengguna

1. **Pembuat aset game/Roblox** yang ingin memodel cepat di HP/tablet.
2. **Hobiis / pelajar 3D** yang belum siap dengan kompleksitas Blender.
3. **Pengguna AI-agent** yang ingin menyuruh agen membangun/memperbaiki model sambil mengawasi hasilnya.

## 3. Tujuan dan non-tujuan

Tujuan v1: modeling poligon dasar, sculpt ringan, cat tekstur berlapis, UV otomatis, animasi keyframe transform objek, impor/ekspor OBJ/STL/GLB/glTF/rbxm, undo/redo andal, MCP.
Non-tujuan v1: rigging/skinning, shape key, simulasi, render path-tracing, node shader, modifier stack penuh, `.blend`, kolaborasi multi-manusia, iOS.

## 4. Fitur per engine

**Mesh (`core`)** primitif (cube, plane, UV sphere, cylinder); extrude, inset, subdivide, Catmull-Clark, loop cut, hapus/balik wajah, weld, geser vertex; validasi, normal, volume, topologi (watertight, boundary).
**Texture (`texture`)** layer + blend mode, kuas (ukuran/kekerasan/opasitas/warna), fill, checker, undo patch per goresan, UV unwrap planar/box/smart.
**Sculpt (`sculpt`)** draw, smooth, inflate, flatten, pinch, grab dengan falloff.
**Animasi (`anim`)** clip dengan durasi/fps/loop; keyframe posisi, rotasi, skala per objek; interpolasi linear, step, ease, easeIn, easeOut, bezier; sampling deterministik; bake per frame untuk ekspor. UI: tab **Animate** dengan pemilih clip, play/pause, scrubber, penanda keyframe, tombol Key (semua/posisi/rotasi/skala), hapus key, auto-key saat menggeser objek, pengaturan clip. Ekspor: GLB/glTF beranimasi. MCP: 8 tool animasi + `facet_get_animation`. Kriteria terima: kunci pose, scrub menginterpolasi, play tidak mengubah versi dokumen, undo menelusuri keyframe, ekspor GLB memuat animasi, clip bertahan lewat autosave (semua terverifikasi di smoke test).
**Di luar v1 (lihat roadmap M2b):** skeleton + skinning + weight paint, shape key, kurva bezier yang bisa diedit di layar (v1 hanya preset/handle lewat MCP), pemindahan/penyalinan banyak key sekaligus, impor animasi glTF, ekspor animasi Roblox.
**IO (`io`)** lihat ARCHITECTURE.
**Dokumen (`engine`)** objek + transform, material (warna, kekasaran, metalik, tekstur), slot per wajah, undo/redo, serialisasi.

## 5. UX mobile

- Mode layar: **Object / Edit / Sculpt / Paint / Animate** sebagai tab bawah (landscape pendek: rel kiri); strip alat kontekstual; FAB untuk tambah objek (disembunyikan di Sculpt/Paint).
- Gestur: 1 jari pada objek terpilih = aksi alat (Move/sculpt/paint); 1 jari di ruang kosong, di tepi kiri/kanan layar, atau tahan-lalu-seret = orbit — jadi orbit tetap bisa walau model memenuhi layar dan Move menyala. 2 jari = pinch zoom + pan (**bukan** orbit); jari kedua yang datang di tengah stroke meng-commit stroke itu, tidak membatalkannya. Tap = pilih (toleransi 14 px / 600 ms).
- Orientasi: bebas berputar (tidak dikunci; di Android 16+ layar besar mengabaikan kunci orientasi untuk targetSdk 36+). Portrait = tab di bawah; landscape pendek (tinggi <= 600 px) = tab jadi rel kiri, timeline dua baris dengan tombol ikon saja. Layout landscape baru diuji lewat screenshot Chromium 915x412, belum di perangkat.
- Target sentuh >= 44 px (termasuk checkbox lewat baris labelnya, tombol landscape, slider, hue picker); sheet bawah untuk properti (transform, material, unwrap, ekspor); tema gelap. Slider Transform dan metallic/roughness/opacity material memberi preview langsung pada objek/material ter-render saat digeser dan commit sekali saat dilepas (1 langkah undo per gestur), pola yang sama dengan colour picker.
- Autosave + pulihkan sesi (termasuk slot scene sebelumnya dan nama proyek; flush saat app ke background, kegagalan tulis diberitahu); berbagi file lewat Share Android. Ekspor Roblox memperingatkan objek di atas 20.000 segitiga (batas MeshPart) dan menawarkan decimate ke 19.500 di tempat.
- Kriteria: tiap alat utama bisa dipakai satu tangan; 30+ fps pada 100k segitiga di perangkat menengah (target, belum diukur).

## 6. MCP / AI agent

Lihat `MCP.md`. Total **80 tool** (54 perintah + 26 baca/utilitas). Kebutuhan: agen bisa membaca scene, menjalankan semua perintah modeling, mengimpor OBJ, mengekspor, undo/redo; pengguna melihat hasil real-time; sesi aman (token, rate limit), bisa dicabut/diputar. Perintah bersifat strict (field tak dikenal ditolak) dan idempotent terhadap retry. Kriteria terima: cek e2e Worker lulus; agen membangun objek yang tampil di app.

## 7. Arsitektur

Lihat `ARCHITECTURE.md`. Monorepo pnpm; TypeScript strict; Capacitor 9; Worker + Durable Object (SQLite).

## 8. Build, rilis

GitHub Actions (CI, Android release, deploy MCP). Play Store lewat AAB bertanda tangan + Play App Signing. Detail di `RELEASE.md`. Gerbang rilis (signing, email/URL privasi, Data safety, closed testing, keputusan tutup beta/tag `1.0.0`) milik Qerix. Ekspor R2 **dicabut** dan tidak ditambahkan lagi tanpa diminta Qerix (mengaktifkannya memaksa kartu kredit/billing); ekspor tetap lokal lewat Share/file.

## 9. Kebutuhan non-fungsional

Performa (viewport 60 fps interaksi, sculpt tidak memblokir UI), memori (tekstur <= 2048 px default), offline penuh kecuali MCP, privasi (dokumen hanya meninggalkan HP bila pengguna membuat sesi AI), aksesibilitas (kontras, label aria), lokalisasi (UI Inggris dulu; Indonesia M2).

## 10. Pengujian

Unit (vitest) per paket; e2e Worker (`workers/mcp/scripts/e2e.mjs`); smoke aplikasi headless (Chromium, viewport Pixel 7); manual di perangkat (daftar periksa: gestur, impor/ekspor, Share, lanjut dari autosave, sesi MCP). Menambah fitur = menambah test.

## 11. Metrik

Retensi D7, jumlah model diekspor/pengguna, crash-free sessions (Play Console), proporsi sesi memakai AI agent, latensi tool MCP p95 < 500 ms.

## 12. Milestone

Lihat `ROADMAP.md`.

## 13. Pertanyaan terbuka

- Model monetisasi (gratis, iklan, atau berbayar) dan implikasinya pada MCP hosting (biaya DO).
- OAuth untuk MCP: kapan dan provider apa.
- Kompresi tekstur dan batas ukuran dokumen di perangkat murah.
- Struktur percepatan sculpt (BVH vs spatial hash) untuk mesh > 200k.
- Nama sah/merek "Facet" belum dicek ketersediaannya di Play Store dan merek dagang.

## 14. Risiko dan hal yang belum terverifikasi

| Risiko | Status | Mitigasi |
|---|---|---|
| Build Gradle Android belum pernah dijalankan | terverifikasi 19 Des 2026 (run #4: AAB+APK unsigned terbangun; upload artifact gagal kuota storage Actions) | bebaskan kuota artifact, lalu uji perangkat |
| Workflow Actions belum pernah dijalankan | CI + `android-release.yml` jalan 19 Des 2026; `deploy-mcp.yml` belum | jalankan `deploy-mcp.yml` sekali manual |
| Performa WebView di perangkat low-end | belum diukur | profiling M1, batas poligon |
| `.rbxm` di Roblox Studio | hanya diuji oleh pembaca sendiri | uji manual; mode wedge eksperimental |
| MCP hanya bearer token | diperkeras 19 Des 2026 (patch GLM: token query ditolak, Origin browser ditolak, rate limit 150 tool-call/menit/sesi, allowBackup=false); OAuth tetap rencana | OAuth di M4 |
| Animasi: rotasi Euler per komponen (gimbal lock), timeline layar kecil, tidak ada editor kurva | diketahui | quaternion opsional + graph editor di M2b |
| Animasi glTF diuji hanya lewat struktur JSON sendiri, belum di viewer lain (Blender, three.js editor) | belum diuji | buka hasil ekspor di Blender/gltf-viewer sebelum rilis |
| Biaya Worker/DO bila sesi banyak | belum dihitung | TTL 3 hari, batas ukuran, rate limit per sesi (19 Des 2026), WAF |
| Temuan diagnosis GLM 19 Des 2026 (P1.2/P1.3/P2.2-P2.4/P3.2/P3.3/P3.5/P3.6/P4.2/P4.3/P4.5/P5.2-P5.6) | diperbaiki di patch GLM 19 Des 2026, lihat docs/IMPLEMENTASI-PATCH-GLM.md; belum terverifikasi di perangkat asli/e2e Worker | uji perangkat + jalankan e2e Worker setelah deploy |
| Kebijakan Play (akun baru: closed testing, privasi) | eksternal | lihat RELEASE.md |
