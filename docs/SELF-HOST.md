# Self-host server MCP Facet (gratis, ±10 menit)

Facet tidak punya server pusat dan tidak ada plan berbayar: server MCP
berjalan di akun Cloudflare **milikmu sendiri** (paket gratis cukup).
Kamu yang memegang URL, token, dan datanya.

Yang dibutuhkan: akun Cloudflare gratis, Node.js 24, pnpm 10.

## 1. Clone dan pasang

```bash
git clone https://github.com/loduf645/Facet.git
cd Facet
pnpm install
```

## 2. Login Cloudflare

```bash
cd workers/mcp
pnpm exec wrangler login
```

Browser terbuka untuk otorisasi; setujui.

## 3. Buat secret sesi

```bash
openssl rand -hex 32 | pnpm exec wrangler secret put SESSION_SECRET
```

Di Windows tanpa openssl, buat string acak 64 karakter heksadesimal
dengan cara lain lalu jalankan `pnpm exec wrangler secret put
SESSION_SECRET` dan tempel nilainya. Secret ini tidak pernah masuk
repo; menggantinya membatalkan semua sesi aktif.

Opsional tapi disarankan — secret pemilik untuk pembuatan sesi:

Buat nilainya dulu dan simpan salinannya (secret Cloudflare tidak bisa
dibaca kembali, dan aplikasi harus mengisi nilai yang sama persis):

```bash
openssl rand -hex 32        # salin hasilnya
pnpm exec wrangler secret put MINT_SECRET   # tempel nilai yang sama
```

Bila diset, aplikasi harus mengisi nilai yang sama di kolom
**Server secret** (menu AI agent) sebelum bisa membuat sesi. Tanpa
secret ini, siapa pun yang tahu URL Worker-mu bisa membuat sesi dan
memakai kuota gratis Cloudflare-mu (dibatasi 20 sesi/IP/jam dan 500
sesi/hari per Worker, tapi tetap kuotamu). Perlakukan URL Worker
sebagai semi-rahasia: jangan tampilkan di screenshot/stream.

## 4. Deploy

```bash
pnpm exec wrangler deploy
```

Catat URL yang tampil, bentuknya
`https://facet-mcp.<akunmu>.workers.dev`.

## 5. Hubungkan aplikasi

1. Buka Facet di HP: menu > **AI agent**.
2. Isi URL Worker dari langkah 4, lalu buat sesi. Aplikasi menampilkan
   URL MCP sesi, token, dan perintah siap-salin.
3. Salin perintahnya ke klien MCP kamu (Claude Code, Claude Desktop,
   Cursor, dan sejenisnya). Contoh Claude Code:

```bash
claude mcp add --transport http facet https://facet-mcp.<akunmu>.workers.dev/mcp/<sessionId> \
  --header "Authorization: Bearer <token>"
```

4. Minta agen memanggil `facet_get_scene`, lalu mulai membangun.
   Perubahan agen muncul langsung di layar HP, dan sebaliknya.

## Catatan

- Token hanya diterima lewat header `Authorization: Bearer`; jangan
  bagikan token sesi ke orang lain.
- Batas bawaan: 150 `tools/call`/menit per sesi, 20 sesi baru/IP/jam,
  maks 500 sesi baru/hari per Worker, sesi nganggur 3 hari dihapus otomatis.
- Deploy ulang setelah update kode: `pnpm exec wrangler deploy` lagi
  dari `workers/mcp`.
- Detail tool dan keamanan: [`MCP.md`](MCP.md).
