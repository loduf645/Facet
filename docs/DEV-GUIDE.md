# Panduan pengembangan Facet (untuk kontributor dan AI agent)

File ini sengaja bukan `AGENTS.md` supaya tidak menimpa instruksi bawaan agen yang kamu pakai. Minta agen membacanya sebagai referensi proyek, bukan sebagai pengganti aturan kerjanya.

- Bahasa kode/komentar: Inggris. Dokumen produk: Indonesia.
- Jalankan sebelum commit: `pnpm -r typecheck && pnpm -r test`.
- Node 24, pnpm 10. Jangan ganti versi tanpa alasan (Capacitor 9 butuh Node >= 24).
- **Semua perubahan dokumen scene lewat perintah** di `packages/protocol/src/commands.ts` dan handler di `packages/engine/src/document.ts`. UI, MCP, dan sinkronisasi memakai jalur yang sama; jangan memutasi mesh langsung dari UI.
- Perintah harus **deterministik** (tanpa `Math.random`, tanpa waktu) karena app dan Worker memutar ulang perintah yang sama dan hasilnya harus identik.
- Menambah perintah: skema di `commands.ts` -> definisi tool di `tools.ts` -> handler di `document.ts` -> test di `packages/engine/test` -> tombol/sheet UI bila perlu -> perbarui `docs/MCP.md`.
- Animasi: data dan sampling di `packages/anim` (murni, tanpa DOM). Mengubah pose dokumen hanya lewat `anim.setTime`; jangan menulis `obj.position` dari UI untuk preview selain lewat `doc.previewPose` + `emitPose()`.
- Konvensi: kanan-tangan, Y-up, meter; wajah CCW dari luar; UV (0,0) kiri-bawah; baris piksel 0 = atas; Euler XYZ.
- Paket di `packages/*` tidak boleh mengimpor DOM/Three.js (harus jalan di Worker dan Node).
- Jangan commit: `.dev.vars`, keystore (`*.jks`), `keystore.properties`, token sesi. Secret Worker lewat `wrangler secret put`.
- Cek runtime nyata bila menyentuh Worker (`workers/mcp/scripts/e2e.mjs` terhadap `wrangler dev`) atau viewport (smoke test headless).
