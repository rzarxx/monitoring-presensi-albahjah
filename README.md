# Monitoring Presensi Al-Bahjah

Dashboard web untuk memantau presensi karyawan dari mesin sidik jari ZKTeco. Aplikasi ini membantu operator melihat log kehadiran, mengelola data karyawan dan admin, melakukan sinkronisasi mesin, serta mengunduh laporan.

## Fitur utama

- Dasbor pemantauan log scan dan ringkasan kehadiran hari ini.
- Sinkronisasi data pengguna dan log dari mesin ZKTeco.
- Status koneksi mesin absensi tanpa mengekspos IP internal ke browser.
- Pengelolaan karyawan dan pemetaan UID perangkat.
- Pengelolaan akun admin dengan peran `superadmin`, `sdm`, dan `admin`.
- Pembatasan data per departemen untuk peran manager.
- Catatan izin/cuti, laporan Excel, dan halaman cetak PDF.
- Login berbasis cookie JWT dan proteksi rute aplikasi.

## Teknologi

- Next.js 16 (App Router) dan React 19
- MySQL melalui `mysql2`
- ZKTeco melalui `node-zklib`
- Tailwind CSS 4 dan Recharts
- PM2 untuk menjalankan proses production

## Persyaratan

- Node.js 20 atau lebih baru
- npm
- MySQL 8 atau yang kompatibel
- Akses jaringan dari server aplikasi ke mesin ZKTeco

## Instalasi lokal

1. Clone repository lalu pasang dependensi.

   ```bash
   git clone https://github.com/rzarxx/monitoring-presensi-albahjah.git
   cd monitoring-presensi-albahjah
   npm ci
   ```

2. Buat file environment dari template.

   ```bash
   cp .env.example .env
   ```

   Pada Windows PowerShell gunakan:

   ```powershell
   Copy-Item .env.example .env
   ```

3. Isi `.env` dengan kredensial database, alamat mesin, akun bootstrap, dan `JWT_SECRET` yang kuat. Jangan pernah commit file `.env`.

4. Siapkan database kosong lalu buat tabel awal.

   ```bash
   node scripts/init-db.js
   ```

   > Peringatan: perintah ini menghapus tabel `admins`, `employees`, `attendance_logs`, dan `leaves` pada database yang dikonfigurasi. Gunakan hanya pada database baru atau setelah backup terverifikasi.

   Siapkan tabel pembatas login tanpa menghapus data:

   ```bash
   npm run migrate:auth-security
   ```

5. Jalankan mode pengembangan.

   ```bash
   npm run dev
   ```

   Buka `http://localhost:3000` lalu masuk memakai akun yang telah dibuat.

## Memperbarui peran akun

Untuk database lama yang belum menerima peran kepala divisi atau kepala subdivisi, backup database lalu jalankan migrasi berikut setelah memperbarui kode:

```bash
npm run migrate:admin-roles
```

Migrasi mempertahankan data akun dan dapat dijalankan ulang. Akun database memerlukan hak `ALTER` pada tabel `admins`. Migrasi tidak menggunakan `scripts/init-db.js`.

## Mengaktifkan jam hadir manual

Setelah backup database dan memperbarui kode, jalankan `npm run migrate:manual-attendance` sebelum menjalankan versi baru. Migrasi menambahkan kolom pada tabel `leaves`, mempertahankan data lama, dan dapat dijalankan ulang. Akun database memerlukan hak `ALTER`. Hanya Super Admin dapat menyimpan atau mengubah hadir manual; jam masuk wajib dan jam keluar opsional pada tanggal yang sama. Hadir manual yang memiliki jam masuk tampil sama seperti tap mesin pada seluruh dashboard (riwayat, Aktivitas Terkini, angka pindaian, daftar belum tap), profil, Excel, dan PDF. Asalnya tidak hilang: catatan tetap berada di tabel `leaves` beserta `manual_by` (akun pencatat) dan catatannya, tidak disisipkan ke `attendance_logs`. Untuk koreksi, Super Admin membuka profil Pejuang, memilih **Beri Keterangan**, lalu menyimpan ulang pada tanggal yang sama; bila sudah ada tap mesin, isi hanya jam yang dikoreksi. Untuk hari yang baru punya satu jam (tap mesin atau input), Super Admin memakai tombol **Isi Jam Keluar**, atau **Isi Jam Masuk** bila tap yang tercatat sebenarnya tap pulang. Keduanya ada di Riwayat Kehadiran dan profil. Jam itu dihitung seperti satu tap tambahan, sedangkan tap mesin tidak berubah. Tombol ini juga tersedia bila jarak tap pertama dan terakhir paling lama 30 menit, karena dianggap tap ganda saat masuk (`DOUBLE_TAP_MINUTES` di `lib/attendance-rules.js`). Jam mesin di luar itu tidak dapat ditimpa. Tap mesin yang muncul kemudian menggantikan jam catatan yang paling dekat, sedangkan jam satunya tetap dipakai; bila tap mesin sudah lengkap (masuk dan keluar), seluruhnya memakai data mesin. Isian yang akan menghapus catatan lama (jam atau keterangan lain) meminta persetujuan dulu.

## Mengaktifkan multi-mesin

Untuk database yang sudah berisi data, lakukan backup database terlebih dahulu. Kemudian jalankan migrasi non-destruktif berikut satu kali:

```bash
npm run migrate:devices
```

Migrasi membuat segment, perangkat, dan pemetaan pengguna perangkat. Semua log lama dipertahankan dan dipetakan ke mesin `LEGACY-01`; tidak ada tabel presensi yang dihapus. Setelah itu, masuk sebagai Super Admin ke menu **Mesin** untuk membuat segment dan menambahkan perangkat Solution X105 atau X103. Data dasbor, sinkronisasi, statistik, serta ekspor dipilih per mesin.

## Kompatibilitas firmware dan pemulihan scan

Setelah deployment pembaruan kompatibilitas, jalankan migrasi berikut satu kali:

```bash
npm run migrate:device-profiles
```

Menu **Mesin** kemudian menyediakan profil data untuk setiap perangkat:

- **Otomatis** adalah pilihan awal yang aman.
- **Modern** digunakan perangkat yang mengirim user 72-byte dan log 40-byte.
- **Legacy** digunakan perangkat lama yang mengirim user 28-byte dan log 16-byte.

Jangan mengubah firmware atau menghapus data mesin untuk mengatasi koneksi. Uji kesiapan lebih dahulu, pilih profil hanya untuk mesin yang gagal membaca data, lalu lakukan sinkronisasi penuh satu kali. Jendela pemulihan default 72 jam membuat scan terlambat ditarik ulang dengan aman; duplikasi ditolak oleh database.

## Konfigurasi environment

| Variabel | Kegunaan |
| --- | --- |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Koneksi MySQL. |
| `ZK_IP`, `ZK_PORT` | Alamat mesin ZKTeco. |
| `MOCK_ZK` | Gunakan `true` hanya untuk data contoh lokal. |
| `ADMIN_USER`, `ADMIN_PASSWORD` | Akun bootstrap saat tabel admin belum berisi data. Gunakan nilai yang kuat. |
| `JWT_SECRET` | Kunci penandatanganan sesi JWT; wajib unik dan rahasia. |
| `NEXT_PUBLIC_APP_URL` | URL publik aplikasi, misalnya `https://absensi.example.org`. Nilai ini dipakai saat build untuk metadata publik. |
| `APP_ORIGIN` | Origin HTTPS publik yang diizinkan untuk permintaan browser yang mengubah data, misalnya `https://absensi.example.org`. Harus cocok dengan alamat yang dipakai pengguna; header proxy tidak menentukan origin tepercaya. |
| `SYNC_CRON_TOKEN` | Token rahasia khusus cron server untuk memulai sinkronisasi incremental. Jangan gunakan atau ekspos sebagai token pengguna. |

## Cara menggunakan

1. Masuk ke halaman `/login`.
2. Pada dasbor, periksa status mesin dan gunakan **Sinkronkan** untuk menarik log terbaru.
3. Kelola UID, nama, dan departemen karyawan melalui menu **Karyawan**.
4. Superadmin dapat mengelola akun melalui menu **Admin**.
5. Filter dan unduh laporan dari dasbor dalam format Excel atau PDF.
6. Super Admin dapat membuka menu **Aktivitas** untuk memeriksa riwayat sinkronisasi dan error mesin tanpa akses terminal.

## Sinkronisasi terjadwal dan log operasional

Setelah deployment, jalankan migrasi non-destruktif berikut satu kali untuk membuat tabel audit operasional:

```bash
npm run migrate:operations
```

Lalu jadwalkan cron Linux setiap 15 menit. Simpan token hanya pada file environment yang dapat dibaca root, lalu gunakan nilainya sebagai header `Authorization`; jangan menaruh token dalam repository atau browser.

```cron
*/15 * * * * curl --fail --silent --show-error --max-time 30 -X POST https://presensi.example.org/api/cron/sync -H "Authorization: Bearer TOKEN_RAHASIA_CRON" -H "Content-Type: application/json" --data '{}'
```

Endpoint ini selalu menjalankan sync incremental untuk semua mesin aktif dan menggabungkan pemanggilan cron yang bertumpuk ke job yang sedang berjalan. Interval 15 menit adalah titik awal yang aman; naikkan menjadi 30 menit bila satu siklus belum selesai sebelum jadwal berikutnya. Jangan kembalikan auto-sync saat login, karena login banyak pengguna dapat memicu pembacaan mesin berulang.

## Struktur proyek

```text
app/                 Halaman Next.js, komponen, dan API route handlers
app/api/             Endpoint autentikasi, sinkronisasi, laporan, dan data
app/components/      Shell dashboard, modal, grafik, dan metrik
lib/                 Koneksi MySQL, sesi, dan integrasi ZKTeco
scripts/init-db.js   Inisialisasi ulang skema database (destruktif)
public/              Logo dan aset publik
proxy.js             Proteksi rute berbasis sesi JWT
```

## Build dan menjalankan production

Build menghasilkan bundle production di `.next`:

```bash
npm run build
npm run start
```

Untuk server yang menggunakan PM2, jangan menjalankan `npm run start` secara manual jika proses sudah dikelola PM2. Setelah perubahan source:

```bash
npm run build
pm2 restart presensi --update-env
pm2 status presensi
```

Lakukan hard refresh pada browser setelah deploy agar aset lama dari cache tidak tampil.

## Keamanan operasional

- Sebelum menjalankan versi baru, jalankan `npm run migrate:auth-security` pada database aplikasi dan atur `APP_ORIGIN`. Login mengembalikan 503 sampai tabel proteksi tersedia; konfigurasi origin produksi yang salah juga menolak perubahan data. Jalankan migrasi sebelum mengganti proses aplikasi dan pastikan hak database aplikasi dapat membaca dan menulis tabel tersebut.
- Setelah pembaruan, seluruh pengguna perlu masuk kembali. Reset atau perubahan password membatalkan sesi akun yang sudah diterbitkan.
- Proteksi aplikasi membatasi 10 percobaan login per akun dalam 15 menit dan disimpan bersama di MySQL. Akun dapat sementara terkunci oleh percobaan orang lain. Tambahkan pembatasan per IP pada reverse proxy atau penyedia edge untuk membatasi percobaan terhadap banyak akun sekaligus; jangan mempercayai header IP yang dapat dikirim langsung oleh klien.
- Periksa bahwa reverse proxy menghapus header `X-Forwarded-*` dari klien dan mengatur nilainya sendiri, hanya menerima host publik yang sah, serta meneruskan HTTPS ke aplikasi. Uji login dan perubahan data melalui domain publik sebelum membuka akses kembali.
- Simpan semua kredensial hanya di `.env`; file tersebut sengaja diabaikan Git.
- Paket SheetJS untuk ekspor disimpan sebagai `vendor/xlsx-0.20.3.tgz` dari CDN resmi agar instalasi memakai versi yang diperbaiki dan tidak bergantung pada CDN saat build. Periksa advisori SheetJS secara berkala karena versi baru tidak dipublikasikan ke registry npm.
- Gunakan `JWT_SECRET` acak yang panjang dan ganti akun bootstrap sebelum aplikasi dipakai.
- Pastikan aplikasi memakai HTTPS. Cookie sesi production harus diamankan pada konfigurasi deployment.
- Jangan menjalankan `scripts/init-db.js` pada database production tanpa backup yang dapat dipulihkan.
- Batasi akses jaringan mesin ZKTeco hanya dari server aplikasi yang diperlukan.

## Perintah yang tersedia

| Perintah | Kegunaan |
| --- | --- |
| `npm run dev` | Menjalankan server pengembangan. |
| `npm run lint` | Memeriksa aturan ESLint. |
| `npm run build` | Membuat build production. |
| `npm run start` | Menjalankan build production secara langsung. |
| `npm run migrate:devices` | Menambahkan skema multi-mesin tanpa menghapus log lama. |
| `npm run migrate:operations` | Menambahkan tabel log operasional non-destruktif. |
| `npm run migrate:device-profiles` | Menambahkan profil firmware dan jendela pemulihan scan per mesin. |

## Lisensi

Belum ada lisensi publik yang ditetapkan. Hubungi pemilik repository sebelum menggunakan atau mendistribusikan ulang proyek ini.
