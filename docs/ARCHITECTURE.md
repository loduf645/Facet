# Arsitektur

```
apps/mobile (Three.js UI, Capacitor)
   │  perintah          ┌───────────── packages/engine: FacetDocument ─────────────┐
   ├──────────────────► │ execute(cmd) atomik -> Change[] -> undo/redo -> .facet    │
   │                    └──┬──────────┬───────────┬──────────┬──────────────────────┘
   │                   core (mesh)  texture     sculpt   anim (clip/keyframe)   io (OBJ/STL/GLB/rbxm)   decimate (LOD)   repair (cleanup)   deform   mask
   │  WS + HTTP
   ▼
workers/mcp: Worker (router) ─► SessionDO (penulis tunggal, simpan dokumen) ◄─ POST /mcp/:sid (AI agent)
```

## Prinsip

1. **Satu jalur perubahan.** Semua modifikasi = `Command` (zod di `packages/protocol`). UI, MCP, dan sinkronisasi memakai `FacetDocument.execute`.
2. **Deterministik.** Perintah yang sama pada dokumen yang sama menghasilkan hasil yang sama di HP dan Worker, jadi sinkronisasi cukup mengirim perintah, bukan state. Kontrak ini mengasumsikan engine JavaScript yang sama kelasnya (V8 di WebView Android dan di Worker): operasi IEEE-754 yang urutannya sama identik, tetapi fungsi transendental/`Math.hypot` boleh beda 1 ULP antar engine — karena itu jalur perintah menghindari `Math.hypot` untuk keputusan ambang (mis. `weldVertices` memakai jarak kuadrat) dan tidak memakai `Math.random`/`Date.now` sebagai input dokumen (diagnosis GLM P1.3, 19 Des 2026).
3. **Atomik + undo.** Handler mengembalikan closure `Change` (apply/revert); gagal di tengah = tidak ada perubahan. Batas undo 200.
4. **Paket murni.** `core/texture/sculpt/io/engine/protocol` tanpa DOM, jalan di Node dan Worker.

## Engine Beta (paket dan versi)

Setiap paket mengekspor `ENGINE_INFO = { name, version }` (dibaca dari `package.json`, beku). Aturan versi: fitur baru = minor, perbaikan = patch. `FILE_VERSION` (.facet) tetap 1: perintah baru tidak mengubah format file.

| Paket | Versi | Tambahan Beta |
|---|---|---|
| `@facet/core` | 0.2.0 | `proportionalTranslateInPlace` / `proportionalWeights`: edit proporsional (falloff smooth/linear/sharp/constant, spatial hash, tanpa `Math.hypot`) |
| `@facet/texture` | 0.3.1 | 0.2.0: `adjustLayer` (invert, grayscale, brightness, contrast per layer; alpha tidak diubah). 0.3.0: `uvIslands` + `packUVs`: pack ulang island UV ke kotak 0-1 tanpa tumpang tindih (densitas texel sama, tidak pernah mirror, opsi `rotate`, beberapa lebar shelf dicoba, hasil terpadat dipilih). 0.3.1: perbaikan crash "Maximum call stack size exceeded" pada `unwrapSmart`/`packUVs` untuk mesh dengan >125 ribu island (spread `Math.max(...array)` diganti loop; ada tes regresi) |
| `@facet/decimate` | 0.1.0 (baru) | `decimateMesh`: penyederhanaan mesh ke anggaran segitiga/rasio dengan quadric vertex clustering; UV dibuang, material dipertahankan |
| `@facet/repair` | 0.1.0 (baru) | `repairMesh`: orientasi normal konsisten (bagian tertutup mengarah keluar, bagian terbuka mengikuti mayoritas), buang wajah degenerate/duplikat, tutup lubang kecil (hanya bila tutupnya < 50% luas permukaan sekitarnya, jadi border lembaran/mangkuk dibiarkan), buang vertex lepas; mengembalikan laporan |
| `@facet/deform` | 0.1.0 (baru) | `deformMesh`: twist, bend, taper sepanjang satu sumbu bounding box (deterministik, `sinCos` polinomial sendiri; topologi, UV, material tetap). Kualitas mengikuti kerapatan mesh, subdivide dulu untuk lengkung halus |
| `@facet/mask` | 0.1.0 (baru) | `maskWeights`/`applyMask`: mask prosedural per vertex (gradient, sphere, facing; `invert`, `soften` 0-10) yang membatasi sebuah edit. Mask hanya spesifikasi di dalam command, **tidak disimpan di dokumen**, jadi format file tidak berubah |
| `@facet/protocol` | 0.5.0 | 0.3.0: Command `mesh.proportionalTranslate`, `mesh.decimate`, `mesh.repair`, `texture.adjust`, `uv.pack` (+ tool `facet_proportional_move`, `facet_decimate`, `facet_repair_mesh`, `facet_adjust_texture`, `facet_pack_uvs`) dan read-tool `facet_list_tools`, `facet_engine_info`. 0.4.0: command `mesh.deform` (tool `facet_deform_mesh`) dan field opsional `mask` pada `sculpt.stroke`, `mesh.proportionalTranslate`, `mesh.deform`. 0.5.0: command `object.setOrigin` (pivot ke tengah/bawah bounding box, tampilan dan posisi tetap; tool `facet_set_origin`) dan `object.applyTransform` (bake scale dan rotasi ke vertex; scale negatif ganjil membalik winding; tool `facet_apply_transform`) |
| `@facet/engine` | 0.5.0 | Handler `mesh.deform` dan mask (hasil berisi `mask: {full, partial, none}`; mask dihitung pada mesh sebelum edit, lalu hasil edit dicampur per vertex, jadi pada `sculpt.stroke` yang dicampur adalah hasil akhir seluruh stroke, bukan tiap dab). 0.5.0: handler `object.setOrigin` dan `object.applyTransform` (satu langkah undo; tanpa langkah bila tidak ada perubahan; ditolak untuk objek yang punya keyframe karena keyframe menyimpan nilai absolut). Sebelumnya: handler kelima perintah di atas (satu langkah undo masing-masing; `mesh.decimate` dan `mesh.repair` tanpa langkah undo bila tidak ada perubahan), `ENGINES` (daftar versi semua engine) dan `FILE_VERSION` diekspor (nilai tetap 1) |
| `@facet/anim`, `sculpt`, `io` | 0.1.1 | Hanya `ENGINE_INFO` |

**Decimate**: bounding box dibagi grid R^3, vertex dalam satu sel digabung ke titik yang meminimalkan jumlah kuadrat jarak ke bidang-bidang wajahnya (quadric, diregularisasi ke centroid), wajah yang runtuh/duplikat dibuang. R dicari dengan binary search (maks 11 pass) agar hasil <= anggaran. Border terbuka dijaga lewat quadric tepi (`protectBoundary`). Batasan yang diketahui: tidak menjamin manifold, kualitas di bawah edge-collapse pada rasio ekstrem, berjalan sinkron di dalam `execute` (mesh 200 ribu segitiga ~1,3 dtk di sandbox; di HP bisa beberapa detik).

## Sinkronisasi

- Durable Object adalah penulis tunggal dan menetapkan `rev`.
- Aplikasi menerapkan operasinya sendiri secara optimistis (dengan `id`), mengabaikan gema `id` sendiri.
- Celah `rev` -> aplikasi mengunduh ulang dokumen (`GET /api/sessions/:sid/document`).
- Dokumen besar lewat HTTP `PUT/GET` (header `X-Facet-Rev`); WebSocket hanya untuk operasi kecil.
- Perubahan non-perintah (impor/buka/baru) -> `documentReplaced()` mengunggah dokumen.
- Persistensi: DO storage, potongan 500k karakter, alarm debounce 4 dtk.

## Animasi

- Data: `Clip { id, name, duration, fps, loop, tracks[] }`; `Track { objectId, channel: position|rotation|scale, keys[] }`; `Keyframe { time, value: Vec3, interp, bezier? }`. `interp` berlaku untuk segmen dari key ini ke key berikutnya: `linear`, `step`, `ease`, `easeIn`, `easeOut`, `bezier` (handle gaya CSS).
- Rotasi disimpan sebagai Euler XYZ dan diinterpolasi per komponen (bisa berputar > 180 derajat). Konsekuensinya: tidak ada slerp; gimbal lock mungkin terjadi pada pose ekstrem. Ekspor glTF mengubahnya ke quaternion per frame.
- Transform objek di dokumen = pose pada playhead terakhir (seperti Blender). `anim.setTime` menerapkan pose (bukan langkah undo) dan ikut tersinkron; scrub/play di aplikasi memakai `previewPose` lokal (tanpa perintah, tanpa menaikkan `version`) lalu satu `anim.setTime` saat selesai.
- Ekspor glTF/GLB + `clipId`: objek diekspor tanpa baking (node punya TRS), tiap track di-bake per frame ke sampler LINEAR. Format lain (OBJ/STL/rbxm) tidak mengenal animasi dan memakai pose saat ini.
- File `.facet` lama tanpa `clips` tetap bisa dibuka.
- Belum ada: skeleton/skinning, shape key, impor animasi glTF, animasi Roblox (`KeyframeSequence`), penghapusan track otomatis saat objek dihapus sudah ada.

## Format `.facet`

JSON: `{ version, objects[], materials[], textures[], clips[]?, counters }`; mesh = posisi, wajah (poligon), materialIds, UV per-sudut; tekstur = layer RGBA mentah base64 (kompresi tekstur = pekerjaan lanjutan yang diketahui). `counters` tidak pernah turun sehingga ID tidak dipakai ulang.

## Konvensi geometri

Kanan-tangan, Y-up, meter; wajah CCW dari luar; UV (0,0) kiri-bawah (ekspor glTF membalik v); baris piksel 0 = atas; Euler XYZ.

## Format I/O

| Format | Ekspor | Impor | Catatan |
|---|---|---|---|
| OBJ+MTL+PNG | ya | ya | |
| STL | ya | ya | tanpa UV/material |
| GLB / glTF | ya | ya | tekstur belum diimpor (peringatan) |
| `.rbxm` | ya | sebagian | lihat di bawah |
| `.facet` | ya | ya | format native |

**Roblox:** geometri MeshPart ada di aset, bukan di file model. Mode `meshpart` menghasilkan Model berisi MeshPart + OBJ pendamping per objek untuk diunggah lewat 3D Importer Studio. Mode `wedges` (eksperimental, 2 WedgePart per segitiga, maks 5000 segitiga) **belum diuji di Studio**. Impor hanya blok `Part`.
