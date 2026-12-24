# Facet MCP: AI agent ikut membangun

Facet menjalankan server MCP di Cloudflare Workers. Aplikasi membuka **sesi**; agen AI terhubung ke sesi yang sama dan memanggil tool. Perubahan agen muncul langsung di layar HP, dan sebaliknya.

## Alur

1. Di aplikasi: menu > **AI agent** > buat sesi. Aplikasi menampilkan URL MCP, token, perintah siap-salin.
2. Salin ke klien MCP (Claude Code, Claude Desktop, Cursor, dll.).
3. Agen memanggil `facet_get_scene` lalu mulai membangun.

## Konfigurasi klien

Claude Code:

```bash
claude mcp add --transport http facet https://<worker>.workers.dev/mcp/<sessionId> \
  --header "Authorization: Bearer <token>"
```

Token hanya diterima lewat header `Authorization: Bearer` — token di query string ditolak (tercatat di log proxy/riwayat), dan request berheader `Origin` (browser) ditolak di endpoint MCP. Batas laju: maks 150 `tools/call` per menit per sesi (batch dihitung per perintah di dalamnya) (HTTP 429 bila terlampaui).

## Tool

Total 80 tool: 54 perintah + 26 baca/utilitas.

Perintah (mengubah dokumen, satu langkah undo masing-masing): `facet_add_object`, `facet_create_mesh`, `facet_delete_object`, `facet_rename_object`, `facet_duplicate_object`, `facet_transform_object`, `facet_extrude_faces`, `facet_inset_faces`, `facet_subdivide`, `facet_loop_cut`, `facet_delete_faces`, `facet_move_vertices`, `facet_flip_normals`, `facet_weld_vertices`, `facet_create_material`, `facet_update_material`, `facet_assign_material`, `facet_set_material_texture`, `facet_unwrap_uv`, `facet_create_texture`, `facet_paint_stroke`, `facet_fill_texture`, `facet_adjust_texture` (invert/grayscale/brightness/contrast), `facet_sculpt_stroke`, `facet_proportional_move` (pindah vertex dengan falloff), `facet_decimate` (kurangi segitiga ke anggaran/rasio; UV dibuang, jalankan ulang `facet_unwrap_uv`), `facet_repair_mesh` (perbaiki normal, wajah rusak, lubang kecil), `facet_pack_uvs` (pack ulang island UV tanpa tumpang tindih; butuh UV), `facet_deform_mesh` (twist/bend/taper sepanjang sumbu; subdivide dulu untuk hasil halus), `facet_set_origin` (pivot ke tengah/bawah tanpa mengubah tampilan), `facet_apply_transform` (bake scale/rotasi ke vertex; keduanya ditolak untuk objek beranimasi).

Mask opsional (`mask`) pada `facet_sculpt_stroke`, `facet_proportional_move`, `facet_deform_mesh`: `{kind:"gradient", axis, from, to}`, `{kind:"sphere", center, radius, softness?}` atau `{kind:"facing", direction, threshold?, softness?}`, plus `invert` dan `soften` (0-10). Koordinat object-local; mask tidak disimpan di file; hasil menyertakan `mask: {full, partial, none}`.

Tool penemuan: `facet_list_tools` (daftar tool sesi ini; filter `group` read/build/mesh/anim/io/other atau `query`; `includeSchemas`), `facet_engine_info` (versi engine, versi format file, versi server). Keduanya ada di grup `read`; `facet_pack_uvs`, `facet_decimate`, `facet_repair_mesh`, `facet_proportional_move`, `facet_deform_mesh` di grup `mesh`; `facet_adjust_texture`, `facet_set_origin`, `facet_apply_transform` di grup `build`.

Animasi: `facet_create_clip`, `facet_update_clip`, `facet_delete_clip`, `facet_set_keyframe`, `facet_key_object`, `facet_delete_keyframe`, `facet_move_keyframe`, `facet_set_time`. Waktu dalam detik; rotasi = Euler XYZ radian dan diinterpolasi per komponen (4*PI = dua putaran penuh). `facet_set_time` memindahkan playhead dan meninggalkan pose hasil sampling pada objek (bukan langkah undo).

Baca/utilitas: `facet_get_scene`, `facet_get_mesh`, `facet_get_animation` (daftar clip, atau keyframe + pose pada waktu t), `facet_import_obj`, `facet_export` (glb/gltf + `clipId` = animasi ikut), `facet_undo`, `facet_redo`.

Tool lain (cari lewat `facet_list_tools`): `facet_mirror_object`, `facet_array_object`, `facet_bevel_faces`, `facet_bevel_edges`, `facet_place_on_surface`, `facet_boolean` (union/subtract/intersect dua solid tertutup; hasil menggantikan objek pertama, objek kedua dikonsumsi kecuali `keepOther`), `facet_group_create`/`facet_group_delete`/`facet_group_set_objects` + `facet_groups` (statistik per grup), `facet_texture_add_layer`/`delete_layer`/`move_layer`/`update_layer` (visible/opacity/blend) + `facet_texture_import_image` (base64 RGBA seukuran tekstur, layer baru di atas; terpetakan via UV dan ikut ekspor GLB), `facet_set_keyframes`, `facet_anim_preset`, `facet_preview_animation`, `facet_batch` (atomik, satu undo), `facet_snapshot`, `facet_validate`, `facet_measure`, `facet_get_changes`, `facet_screenshot`, `facet_get_camera`, `facet_set_camera`, `facet_select_object`, `facet_get_selection`, `facet_query_faces`, `facet_pick`, `facet_notify`, `facet_ask`. Beberapa tool (mis. `facet_sculpt_stroke`, `facet_set_camera`, `facet_select_object`, tool tekstur) belum masuk grup mana pun, sehingga tidak muncul di sesi yang dibatasi `?tools=`.

Skema lengkap: `packages/protocol/src/tools.ts` (dikirim otomatis lewat `tools/list`).
Sesi bisa dibatasi per grup tool lewat query `?tools=read,build,mesh,anim,io`
pada URL MCP: tool di luar grup tidak muncul di `tools/list` dan ditolak
bila dipanggil langsung. Catatan jujur: query ini bukan batas otorisasi —
tokennya sama, jadi siapa pun yang memegang URL+token bisa melepas query-nya.
Untuk agent yang benar-benar hanya boleh membaca, jangan beri token sesi
utama. Konteks daftar tool penuh ±85 ribu karakter, jadi batasi grup bila
klien mendukungnya.

Catatan 1.1.0:

- Rotasi menerima alternatif derajat di lapisan MCP: `rotationDeg` pada
  `facet_add_object`/`facet_create_mesh`/`facet_transform_object` dan
  `rotationStepDeg` pada `facet_array_object`. Beri salah satu saja
  (radian atau derajat); perintah internal tetap radian.
- `facet_duplicate_object` menerima `ids` (banyak objek, satu undo),
  `offset`, dan `group:true` (grup yang semua anggotanya ikut diduplikat
  ikut tersalin; grup parsial tidak). Hasil `{id, ids, groupIds?}`.
- Hasil extrude/inset/bevel menyertakan `sideFaces` (dinding/ring baru)
  selain `selectFaces`; `includeSelectFaces:false` mengembalikan hitungan.
  `facet_weld_vertices` melaporkan `merged` + hitungan sebelum/sesudah.
- `facet_validate` scene besar berjalan per halaman ±15 ribu face:
  panggil ulang dengan `nextCursor` dari hasil sebelumnya sampai `null`.
  Kursor terikat revisi dokumen — edit di tengah halaman membuat kursor
  kedaluwarsa dan validate harus diulang dari awal.

## Koordinat & kamera

Sumbu dunia: **Y ke atas**, satuan meter, rotasi Euler XYZ radian.
Preset kamera screenshot/pick adalah sumbu dunia, bukan arah hadap model:

- `front`: kamera di **+Z** melihat ke -Z (bidang XY, +X ke kanan).
- `side`: kamera di **+X** melihat ke -X.
- `top`: kamera di **+Y** melihat ke bawah (-Z ke atas frame).
- `perspective`: dari arah (+X, +Y, +Z).

Model yang dibangun menghadap +X akan terlihat dari samping pada view
`front` — itu konvensi, bukan bug. `facet_add_object`/`facet_create_mesh`
menerima `position`/`rotation`/`scale` awal dalam satu panggilan;
`facet_measure` punya mode `summary`; operasi topologi menerima
`includeSelectFaces:false` untuk hasil ringkas.

## Keamanan

- ID sesi `<acak>.<HMAC>`; HMAC diverifikasi sebelum menyentuh Durable Object.
- Token disimpan sebagai hash SHA-256; dapat diputar lewat `POST /api/sessions/:sid/rotate`.
- Batas: 20 sesi baru/IP/jam, dokumen maks 25 MB, body MCP maks 12 MB, sesi nganggur 3 hari dihapus.
- Perintah gagal tidak mengubah apa pun (atomik) dan mengembalikan error terstruktur.
- Rekomendasi produksi: aturan WAF/Rate Limiting Cloudflare pada `/api/sessions`.
- **Belum ada OAuth**; hanya bearer statis. Lihat roadmap.

## Transport

Streamable HTTP, mode JSON tanpa-state: hanya `POST`; `GET` mengembalikan 405. Metode: `initialize`, `ping`, `tools/list`, `tools/call`.
