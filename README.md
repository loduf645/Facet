# Facet

Aplikasi modeling 3D untuk Android (ala Blender, versi ringan): mesh engine, texture engine, sculpt, animasi keyframe, impor/ekspor banyak format, dan **server MCP** supaya AI agent bisa ikut membangun model yang sama secara langsung.

- Stack: TypeScript, Three.js, Capacitor 9 (Android), Cloudflare Workers + Durable Objects.
- Dokumen: [`docs/PRD.md`](docs/PRD.md) (lengkap) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/MCP.md`](docs/MCP.md) · [`docs/SELF-HOST.md`](docs/SELF-HOST.md) (tutorial server MCP gratis) · [`docs/RELEASE.md`](docs/RELEASE.md) · [`docs/ROADMAP.md`](docs/ROADMAP.md) · [`docs/DEV-GUIDE.md`](docs/DEV-GUIDE.md)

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
| `android-release.yml` | build AAB/APK bertanda tangan, opsional upload ke Play (track internal) |
| `deploy-mcp.yml` | deploy Worker ke Cloudflare |

Secret yang dibutuhkan dan langkah rilis Play Store ada di [`docs/RELEASE.md`](docs/RELEASE.md).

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
   `pnpm dlx wrangler secret put SESSION_SECRET`.
4. Untuk deploy otomatis dari GitHub Actions, tambahkan secret repo
   `CLOUDFLARE_API_TOKEN` dan `CLOUDFLARE_ACCOUNT_ID`.
5. Di aplikasi: Menu → AI agent (MCP) → masukkan URL Worker-mu →
   Start session. Kirim MCP URL + token agent ke AI agent-mu.

## Status

Rilis stabil 1.1.1 (lihat `CHANGELOG.md`). Terverifikasi live di
perangkat asli:
80 tool MCP (Boolean, edge bevel, grup, layer texture + impor gambar),
guide onboarding, save/open/export langsung ke `Documents/Facet`,
ekspor Roblox sekali-import (OBJ vertex colour + skala stud), `.rbxm`
di Roblox Studio. Unit test 556 hijau.
