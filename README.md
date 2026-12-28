# Facet

**Aplikasi modeling 3D gratis untuk Android** — buat model, sculpt,
cat permukaannya, animasikan, lalu ekspor ke Roblox, glTF, OBJ, STL,
dan format lain. Tanpa akun, tanpa iklan, tanpa fitur berbayar.
Opsional: hubungkan AI agent-mu lewat MCP dan bangun model yang sama
bersama-sama secara langsung.

## Unduh

**[Unduh APK terbaru dari GitHub Releases](https://github.com/loduf645/Facet/releases/latest)**
— Android 8.0 ke atas, sekitar 1,3 MB. Pasang, ikuti guide Facy
di dalam aplikasi, dan mulai membuat. Karyamu tersimpan di
`Documents/Facet` di HP-mu sendiri; Facet bekerja penuh offline.

Yang bisa kamu lakukan:

- **Modeling** — tambah bentuk, edit face/edge/titik, box select,
  extrude, bevel, loop cut, Boolean, mirror, array, decimate, repair.
- **Sculpt & paint** — kuas sculpt (smooth/inflate/flatten/pinch),
  cat berlapis yang menyeberang tepi dengan mulus, pipet warna,
  material preset (Chrome, Gold, Glass, Neon, dan lain-lain).
- **Animasi** — keyframe posisi/rotasi/skala dengan timeline.
- **Ekspor** — `.rbxm` + OBJ vertex-colour untuk Roblox Studio,
  glTF/GLB, OBJ, STL; impor format yang sama.
- **AI agent (opsional)** — 82 tool MCP; servernya kamu rakit sendiri
  gratis di Cloudflare (lihat di bawah), tidak ada server pusat dan
  tidak ada data yang dikirim ke kami. Lihat
  [`docs/PRIVACY.md`](docs/PRIVACY.md).

Facet open-source (lisensi MIT). Kode, dokumen teknis, dan panduan
kontribusi ada di bawah untuk yang ingin ikut membangun.

Dokumen teknis: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) ·
[`docs/MCP.md`](docs/MCP.md) · [`docs/SELF-HOST.md`](docs/SELF-HOST.md)
(tutorial server MCP gratis) · [`docs/RELEASE.md`](docs/RELEASE.md) ·
[`docs/DEV-GUIDE.md`](docs/DEV-GUIDE.md) ·
[`CONTRIBUTING.md`](CONTRIBUTING.md)

## Struktur

| Path | Isi |
|---|---|
| `packages/core` | EditMesh (polygon mesh), operasi mesh, triangulasi, primitif |
| `packages/texture` | Kanvas cat berlapis, kuas + undo patch, UV unwrap |
| `packages/sculpt` | Sculpt brush (draw/smooth/inflate/flatten/pinch/grab) |
| `packages/protocol` | Skema perintah (zod), definisi tool MCP, protokol sinkronisasi |
| `packages/io` | OBJ/MTL, STL, GLB/glTF, Roblox `.rbxm`, PNG |
| `packages/anim` | Animation engine: clip, keyframe track, interpolasi (linear/step/ease/bezier), sampling, bake untuk ekspor |
| `packages/decimate` | Decimate engine: kurangi segitiga ke anggaran (LOD, batas mesh Roblox/mobile) |
| `packages/repair` | Repair engine: normal konsisten, buang wajah rusak, tutup lubang kecil |
| `packages/deform` | Deform engine: twist, bend, taper sepanjang sumbu |
| `packages/mask` | Mask engine: mask prosedural (gradient/sphere/facing) untuk membatasi edit |
| `packages/engine` | `FacetDocument`: perintah deterministik, undo/redo, format `.facet` |
| `workers/mcp` | Cloudflare Worker + Durable Object (sesi, MCP, WebSocket sync) |
| `apps/mobile` | Aplikasi (Vite + Three.js) + proyek Android (Capacitor) |

## Mulai cepat

Butuh Node 24 (syarat Capacitor 9) dan pnpm 10.

```bash
pnpm install
pnpm -r typecheck && pnpm -r test
pnpm dev:app          # app di browser (http://localhost:5173), enak untuk iterasi UI
pnpm dev:mcp          # worker lokal (buat dulu workers/mcp/.dev.vars dari .dev.vars.example)
```

Android:

```bash
pnpm --filter @facet/mobile android:sync
pnpm --filter @facet/mobile android:open   # buka di Android Studio
```

## Build lewat GitHub Actions

| Workflow | Fungsi |
|---|---|
| `ci.yml` | typecheck + test + build web di setiap push/PR |
| `android-release.yml` | build APK bertanda tangan dan terbitkan ke GitHub Release (distribusi hanya APK, tanpa Play Store) |
| `deploy-mcp.yml` | deploy Worker ke Cloudflare |

Secret yang dibutuhkan dan langkah rilis ada di [`docs/RELEASE.md`](docs/RELEASE.md).

## Pakai tanpa MCP

Facet bekerja penuh tanpa server: install APK, ikuti guide Facy, model,
warnai, ekspor (OBJ vertex-colour untuk Roblox, glTF, STL, .rbxm).
MCP hanya tambahan untuk yang ingin AI agent ikut membangun.

## Setup server MCP milik sendiri (sekali rakit)

Facet tidak punya server pusat. Jembatan cloud-nya kamu rakit sekali di
akun Cloudflare-mu sendiri; setelah itu ia bekerja sendiri tanpa dirawat.

1. Fork repo ini.
2. Buat akun Cloudflare (gratis), lalu deploy Worker dari `workers/mcp`
   (`pnpm dlx wrangler deploy` di folder itu). Durable Objects terkonfigurasi di
   `wrangler.jsonc`.
3. Set secret `SESSION_SECRET` di Worker (string acak panjang):
   `pnpm dlx wrangler secret put SESSION_SECRET`. Opsional tapi disarankan: set juga `MINT_SECRET` agar hanya kamu yang bisa membuat sesi di servermu, lalu isi nilai yang sama di kolom "Server secret" pada sheet AI agent di aplikasi (detail: docs/SELF-HOST.md).
4. Untuk deploy otomatis dari GitHub Actions, tambahkan secret repo
   `CLOUDFLARE_API_TOKEN` dan `CLOUDFLARE_ACCOUNT_ID`.
5. Di aplikasi: Menu → AI agent (MCP) → masukkan URL Worker-mu →
   Start session. Kirim MCP URL + token agent ke AI agent-mu.

## Status

Rilis stabil 1.3.0 (lihat `CHANGELOG.md`). Terverifikasi live di
perangkat asli:
82 tool MCP (Boolean, edge bevel, grup, layer texture + impor gambar,
sembunyi/kunci objek), guide onboarding, daftar objek, edit titik,
box select, pipet warna, save/open/export langsung ke
`Documents/Facet`, ekspor Roblox sekali-import (OBJ vertex colour +
skala stud), `.rbxm` di Roblox Studio. 621 unit test hijau.
