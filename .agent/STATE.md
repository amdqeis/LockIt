# EduQuas

- Nilai paket soal: hasil, CSV, rekap kelompok, dan riwayat memakai bobot soal yang ditugaskan. Excel dan statistik nilai final mengecualikan peserta yang belum submit atau masih menunggu koreksi.
- Audit nilai: 97 pemeriksaan backend lulus di PostgreSQL terisolasi. Chromium mengunduh CSV dengan nilai 100 dan 80 pada 1440/390 px. Uji hasil, monitoring, dan pengerjaan juga lulus.
- Build frontend/backend, lint, dan type-check lulus. Frontend lokal merespons, tetapi health backend lokal sempat 503 karena koneksi ke PostgreSQL remote timeout. Belum deploy.
- Status: XML Bank Soal selesai; warning fullscreen yang menetap setelah pemulihan juga sudah diperbaiki.
- Dashboard: perpindahan otomatis saat scroll mentok dan blok halaman berikutnya di bagian bawah sudah dihapus.
- Manajemen akademik: kartu kelas menampilkan nama lebih besar dan jumlah mapel aktif di tingkat; shortcut Tambah Mapel berada di kanan tengah dan formulir merangkum mapel yang sudah terdaftar.
- Manajemen akademik: hapus judul duplikat; heading dashboard menjadi satu-satunya judul halaman. Tampilan tingkat kini berupa judul sederhana dengan tombol ikon pensil; breadcrumb menjadi navigasi kembali.
- Shortcut Tambah Mapel pada kartu kini berupa tombol plus bulat; tooltip muncul saat hover atau fokus keyboard.
- Form tambah mapel kini dua kolom: daftar mapel tingkat di kiri, input kanan dengan autocomplete, blok duplikat persis, dan peringatan ejaan mirip; bertumpuk di layar kecil.
- Verifikasi dashboard: lint dan build/type-check frontend lulus; halaman kelas-mapel lokal aktif di port 3000.
- Judul tingkat diperbesar menjadi 24px; ikon pensil kini tepat di samping teks dengan tombol transparan. Build terbaru lulus, frontend/backend lokal merespons HTTP 200.
- Pemulihan: Overlay mengikuti recoveryRequired dari server; status nested student dibaca saat sinkronisasi/refresh tanpa mereset jumlah pelanggaran.
- Verifikasi terbaru: Uji fullscreen-recovery.cjs lulus pada Chromium dengan fullscreen asli, mencakup penolakan pemulihan, pelanggaran baru, heartbeat, refresh, dan prioritas kunci pengawas; build/type-check/lint frontend lulus.
- Batas verifikasi: API pengujian fullscreen disimulasikan; belum deploy atau verifikasi produksi. Verifikasi XML sebelumnya memakai PostgreSQL terisolasi dan unggahan nyata sekitar 18,6 MB.
- Proctoring: Nilai memakai hasil grading API, termasuk bobot/parsial; koreksi manual ditandai sementara. Rata-rata mencakup peserta submitted pada halaman/pencarian aktif.
- Verifikasi nilai: proctoring-score.cjs lulus Chromium 1440/390/320 px dengan API simulasi; score-calculation.test.ts, type-check frontend/backend, dan lint file frontend terkait lulus. Belum diuji pada data produksi.
