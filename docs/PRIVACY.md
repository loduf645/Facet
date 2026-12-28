# Kebijakan Privasi Facet

Terakhir diperbarui: 28 Desember 2026

Facet adalah aplikasi pemodelan 3D untuk Android. Kebijakan ini menjelaskan data apa yang diproses aplikasi dan kapan data meninggalkan perangkatmu.

## Data yang tetap di perangkat

Secara bawaan, Facet bekerja sepenuhnya offline. Model 3D, tekstur, animasi, dan autosave sesi tersimpan hanya di penyimpanan lokal perangkatmu. Facet tidak memiliki akun pengguna, tidak memasang analitik atau pelacak iklan, dan tidak mengumpulkan data pribadi seperti nama, email, lokasi, atau kontak.

Proyek yang kamu simpan dan file yang kamu ekspor (OBJ, STL, GLB/glTF, .rbxm, .facet) ditulis ke folder publik `Documents/Facet` di perangkatmu agar bisa kamu kelola dengan file manager; file hanya dibagikan ke aplikasi lain bila kamu sendiri memilih menu Share project. Gambar yang kamu impor sebagai layer texture dibaca dari galeri atas pilihanmu dan menjadi bagian dari dokumen model.

## Fitur AI agent (MCP) — opsional

Facet memiliki fitur opsional yang menghubungkan aplikasi ke server MCP agar AI agent dapat ikut membangun model yang sama. Fitur ini hanya aktif bila kamu sendiri membuat sesi dari menu **AI agent** di aplikasi.

Saat sesi aktif:

- Dokumen model yang sedang terbuka (geometri, material, tekstur, animasi) dikirim ke server MCP yang kamu tentukan, dan perubahan dari AI agent diterapkan kembali ke aplikasi.
- Server menyimpan dokumen sesi selama sesi berlangsung agar aplikasi dan AI agent tetap sinkron. Sesi yang tidak aktif selama 3 hari dihapus otomatis; kamu juga dapat mengakhiri sesi kapan saja dari aplikasi, yang menghapus dokumennya dari server.
- Token sesi disimpan di perangkatmu dan dipakai hanya untuk mengautentikasi sesi tersebut.
- Alamat IP perangkatmu terlihat oleh server sebagai bagian normal dari koneksi jaringan, dan dipakai untuk pembatasan laju pembuatan sesi.
- Snapshot yang kamu atau agen simpan selama sesi ikut tersimpan di server dan terhapus saat sesi berakhir.
- Bila agen mengimpor tekstur dari URL, server mengambil gambar itu dari host pihak ketiga yang ditunjuk agen; host tersebut melihat alamat IP server, bukan perangkatmu.

Bila kamu tidak pernah membuat sesi AI agent, tidak ada data model yang meninggalkan perangkatmu.

## Izin Android

Facet meminta izin internet hanya untuk fitur AI agent di atas. Aplikasi tidak meminta izin lokasi, kamera, mikrofon, atau kontak.

## Perubahan kebijakan

Perubahan pada kebijakan ini akan diumumkan melalui pembaruan dokumen ini beserta tanggal berlakunya.

## Kontak

Pertanyaan tentang privasi: loduf16@gmail.com
