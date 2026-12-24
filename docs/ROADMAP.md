# Roadmap

**M0 (selesai, kode ada):** engine mesh/tekstur/sculpt, IO, dokumen+undo, Worker MCP, aplikasi dasar, CI.
**M0.5 (selesai, kode ada):** animation engine tahap 1: clip + keyframe transform, tab Animate, tool MCP animasi, ekspor GLB beranimasi.
**Beta engine (berjalan, lihat `docs/RISET-ENGINE-BETA.md`):**
- Selesai: `ENGINE_INFO` di semua paket; core 0.2.0 edit proporsional (`mesh.proportionalTranslate`, bagian M2); texture 0.3.0 penyesuaian layer (`texture.adjust`) dan UV pack (`uv.pack`); engine baru `@facet/decimate` 0.1.0 (`mesh.decimate`), `@facet/repair` 0.1.0 (`mesh.repair`), `@facet/deform` 0.1.0 (`mesh.deform`: twist/bend/taper) dan `@facet/mask` 0.1.0 (mask prosedural gradient/sphere/facing untuk sculpt, edit proporsional, deform); perintah `object.setOrigin` dan `object.applyTransform`; tool MCP `facet_list_tools`, `facet_engine_info`, `facet_deform_mesh`, `facet_set_origin`, `facet_apply_transform`; protocol/engine 0.5.0.
- Berikutnya (urut prioritas riset): (1) deform lanjutan: array radial, simetri radial; (2) mask untuk cat (saat ini hanya sculpt, edit proporsional, deform) dan mask yang bisa disimpan (butuh `FILE_VERSION` 2 + migrasi); (3) seleksi vertex di UI (lalu edit proporsional dan UI mask); (4) edge-collapse decimate bila kualitas clustering kurang.
- UI selesai: menu "More tools" (Center origin, Origin to bottom, Apply transform, Pack UVs, Repair mesh, Decimate, Deform) dan tombol Adjust di mode Paint. Belum: UI edit proporsional (aplikasi belum punya tool pindah-vertex) dan UI mask.

**M1 Android beta (berjalan, terakhir beta-43):** build Gradle sukses di CI, beta terbit berkala untuk tes di HP Qerix. Audit close-beta gelombang-1 (friction: hide-UI/FAB, paint lazy, autosave backup+flush, guide, colour picker commit-sekali, render idle berhenti, edit offline, lisensi MIT, guard Smooth/Subdivide, toast dedup+Undo, MCP strict) selesai dan terbit sebagai beta-22; gelombang-2 (in-place paint/sculpt, codec tekstur, idempotency MCP, arbitrase gestur orbit, preview slider, target sentuh/a11y, penyelarasan docs) dikerjakan lokal setelahnya dan menunggu tes HP sebelum beta berikutnya. Signing keystore release sudah terpasang dan terbukti (beta-43 AAB/APK bertanda tangan). Sisa M1 adalah gerbang rilis milik Qerix: Play App Signing (bila jalur Play), email/URL privasi, Data safety, closed testing, lalu keputusan tutup beta — `1.0.0` berarti baseline stabil + rilis, bukan sekadar nomor berikutnya. Ekspor R2 dicabut (memaksa billing) dan tidak masuk roadmap lagi tanpa diminta Qerix.
**M2 Kualitas modeling:** sebagian selesai di gelombang rilis 3-5 (seleksi edge, edge bevel, mirror live/apply, surface snap, Boolean, grup/multi-select, sculpt spatial grid). Sisa: seleksi vertex penuh, proportional edit UI, dynamic topology, modifier stack (pasca-1.0).
**M2b Animasi lanjutan:**
1. Graph editor / handle bezier di layar, pilih dan geser banyak key, salin-tempel pose, onion skin sederhana.
2. Skeleton: bone + hierarki, weight paint (pakai kuas yang ada), pose mode, IK sederhana; ekspor skin + animasi glTF.
3. Shape key / morph target.
4. Impor animasi glTF; ekspor animasi Roblox (`KeyframeSequence`).
5. Opsi rotasi quaternion, beberapa clip dalam satu ekspor, penghapusan track yatim saat objek dihapus.
**M3 Tekstur:** impor tekstur glTF/OBJ, mipmap + kompresi, layer mask, bake normal/AO sederhana, kuas stensil.
**M4 MCP matang:** OAuth 2.1 (dynamic client registration), resource `facet://scene`, tool streaming, snapshot/render PNG untuk agen visual, izin per-tool (read-only token).
**M5 Format:** impor `.rbxm` penuh (MeshPart + CFrame rotasi), FBX/USDZ ekspor, verifikasi mode wedge di Roblox Studio.
**M6 Kolaborasi:** banyak klien manusia di satu sesi, kursor/seleksi bersama.
