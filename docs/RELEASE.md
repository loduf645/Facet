# Rilis: Cloudflare + GitHub Release

## A. Deploy Worker MCP (sekali, manual)

```bash
cd workers/mcp
pnpm exec wrangler login
openssl rand -hex 32 | pnpm exec wrangler secret put SESSION_SECRET
pnpm exec wrangler deploy
```

Catat URL `https://facet-mcp.<akun>.workers.dev`. Pengguna mengetik URL ini di aplikasi (menu > AI agent). Modelnya self-host per pengguna: kolom URL di aplikasi sengaja netral, bukan menunjuk server pengembang.

Deploy berikutnya otomatis lewat `deploy-mcp.yml`. Secret GitHub: `CLOUDFLARE_API_TOKEN` (template "Edit Cloudflare Workers"), `CLOUDFLARE_ACCOUNT_ID`.
`SESSION_SECRET` tidak pernah masuk repo; mengganti nilainya membatalkan semua sesi aktif.

## B. Keystore Android (sekali)

```bash
keytool -genkeypair -v -keystore facet-upload.jks -alias facet -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 facet-upload.jks   # isi untuk secret
```

Simpan `.jks` dan passwordnya di tempat aman di luar repo (kehilangan = tidak bisa memperbarui aplikasi, kecuali memakai Play App Signing, yang sangat disarankan: ini hanya *upload key*).

Secret GitHub: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`.

## C. GitHub Release (jalur distribusi resmi)

1. Push tag `v<versi>` (mis. `v1.1.0`): workflow **Android release**
   membangun APK release bertanda tangan, lalu membuat
   GitHub Release non-prerelease dengan catatan dari `CHANGELOG.md`
   (bagian teratas). **AAB dan APK debug sengaja tidak dipublikasikan** (keputusan
   pemilik: AAB bisa dirilis ulang ke Play oleh pihak lain; APK debug
   tidak lagi berguna sejak signing rilis stabil) dan build tag
   gagal bila secret keystore kosong, supaya APK unsigned tidak terbit.
   `versionName` = tag tanpa huruf `v`; `versionCode` deterministik dari
   versi (tag `v1.3.0` → 13000; beta manual 129xx, di bawah rilisnya
   tapi di atas rilis sebelumnya). Tag wajib sama dengan versi
   `apps/mobile/package.json` dan judul teratas `CHANGELOG.md`, dan
   publikasi apa pun (tag maupun beta manual) menolak jalan tanpa
   secret keystore supaya APK unsigned tidak pernah terbit.
2. **Deploy Worker MCP lebih dulu** sebelum mengumumkan APK baru:
   protokol sinkronisasi naik ke v2 di 1.1.0, aplikasi lama akan ditolak
   Worker baru dan aplikasi baru ditolak Worker lama — ketidakcocokan
   gagal dengan jelas, bukan divergen diam-diam.
3. Build uji tanpa tag: jalankan workflow manual dengan
   `upload_release` dicentang (terbit sebagai prerelease `beta-<run>`).
4. Kebijakan privasi publik: https://loduf645.github.io/Facet/PRIVACY
   (GitHub Pages dari repo publik; sumber `docs/PRIVACY.md`).
5. Google Play bukan jalur distribusi saat ini; input `upload_to_play`
   dipertahankan bila keputusan berubah.

## D. Sebelum rilis publik

- ~~Ganti ikon/splash bawaan Capacitor~~ — selesai: ikon adaptif vektor + splash XML di `apps/mobile/android/app/src/main/res` (repo teks-saja, tanpa PNG). `gradle-wrapper.jar` ter-commit di repo; workflow Android hanya memverifikasinya — jangan generate ulang (sumber kegagalan run awal).
- Uji di perangkat asli (performa sculpt, gestur, berbagi file).
- Naikkan `targetSdk` sesuai syarat Play terbaru.
