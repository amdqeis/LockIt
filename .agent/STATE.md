# EduQuas

- Status: XML Bank Soal selesai; warning fullscreen yang menetap setelah pemulihan juga sudah diperbaiki.
- Pemulihan: Overlay mengikuti recoveryRequired dari server; status nested student dibaca saat sinkronisasi/refresh tanpa mereset jumlah pelanggaran.
- Verifikasi terbaru: Uji fullscreen-recovery.cjs lulus pada Chromium dengan fullscreen asli, mencakup penolakan pemulihan, pelanggaran baru, heartbeat, refresh, dan prioritas kunci pengawas; build/type-check/lint frontend lulus.
- Batas verifikasi: API pengujian fullscreen disimulasikan; belum deploy atau verifikasi produksi. Verifikasi XML sebelumnya memakai PostgreSQL terisolasi dan unggahan nyata sekitar 18,6 MB.
