# Keputusan

### 2026-12-21 — Image-based CI/CD EduQuas
- Keputusan: Tetapkan image Compose ke GHCR dan wajibkan `IMAGE_TAG`; kirim `NEXT_PUBLIC_BACKEND_URL` sebagai Docker build arg dari GitHub Actions Variables, sementara rahasia backend dibaca dari env runtime server.
- Keputusan: Kecualikan env dari konteks kedua image, hapus image prune, dan periksa alamat IP VPS sebelum menjalankan deploy.
- Alasan: Tag wajib memilih image untuk commit yang sedang dirilis; build arg URL publik tersedia saat Next.js membundel frontend; guard host dan retensi image lama menjaga target serta rollback.
- Ditolak: Fallback `latest`, menyalin file env ke image, atau pruning image lama saat deploy.

### 2026-11-08 — Penanda soal dan navigasi ujian
- Keputusan: Penanda “Periksa lagi” disimpan berdasarkan ujian dan siswa di browser; navigasi ponsel berbentuk deretan horizontal.
- Alasan: Siswa dapat kembali ke soal yang ditandai tanpa perubahan kontrak backend dan tetap memiliki ruang baca di ponsel.
- Ditolak: Menyimpan penanda sebagai jawaban atau menambah skema dan endpoint baru.

### 2026-11-09 — Pengumpulan dan hasil ujian
- Keputusan: Pengumpulan hanya tersedia di akhir soal dan meminta dua konfirmasi; halaman selesai memakai riwayat browser yang sudah membatasi nilai dan review.
- Alasan: Siswa dapat memeriksa soal yang belum dijawab dan hasil mengikuti izin pengawas.
- Ditolak: Menyimpan izin atau nilai sebagai keputusan sisi klien dan menambahkan label pilihan visual.

### 2026-11-09 — Popup pada ponsel
- Keputusan: Popup memakai tinggi viewport, konten bergulir yang mengikuti tinggi header, dan tombol aksi bertumpuk.
- Alasan: Judul panjang dan tombol tetap dapat digunakan pada layar sempit.
- Ditolak: Menghitung ruang konten berdasarkan tinggi header tetap.

### 2026-11-09 — Layout ringkasan soal
- Keputusan: Tampilkan ringkasan status dan navigasi di samping soal pada desktop, serta deretan nomor di atas soal pada ponsel.
- Alasan: Mengikuti referensi pengguna dan menjaga navigasi tetap dapat digunakan pada layar sempit.
- Ditolak: Timer berwarna mencolok dan pengumpulan sebelum soal terakhir.

### 2026-11-09 — Feedback pilihan dan progres
- Keputusan: Tampilkan pilihan terpilih dengan garis tegas, progress bar soal terisi, dan ikon panah pada navigasi serta pengumpulan.
- Alasan: Mengikuti referensi dan membuat pilihan serta langkah berikutnya lebih mudah dikenali.
- Ditolak: Label huruf tambahan pada pilihan dan progres yang tidak mencerminkan jawaban terisi.

### 2026-11-09 — Bilah kontrol soal
- Keputusan: Gabungkan navigasi nomor, progres, dan penanda pada bilah soal; mode semua soal mempertahankan penanda pada setiap soal.
- Alasan: Mengikuti referensi sambil mempertahankan akses penanda di kedua mode.
- Ditolak: Bilah yang hanya dapat digunakan pada mode satu soal.

### 2026-11-09 — Dashboard dan salinan bank soal
- Keputusan: Pakai cookie HttpOnly untuk sesi guru, folder mata pelajaran bersama, dan salin soal dari bank melalui transaksi dengan pemeriksaan revisi.
- Alasan: Menjaga sesi, menghindari penimpaan edit bersama, dan mempertahankan isi ujian ketika bank berubah.
- Ditolak: Token di localStorage dan membuat ujian dari isi soal yang dikirim bebas oleh browser.

### 2026-11-09 — Insiden fokus peserta
- Keputusan: Gabungkan blur dan perubahan visibilitas selama satu kehilangan fokus menjadi satu insiden; catat shortcut devtools dan keluar fullscreen hanya jika diaktifkan.
- Alasan: Mengikuti kebijakan ujian yang dipilih tanpa menghitung dua event browser untuk perpindahan yang sama.
- Ditolak: Menyatakan kehilangan fokus sebagai bukti screenshot atau menghitung reconnect sebagai pelanggaran.

### 2026-11-09 — Rekap, XML, dan antrean insiden
- Keputusan: Filter dan pagination rekap dikerjakan server; XML divalidasi server dan menyertakan media terkelola; insiden tertunda disimpan per peserta dengan ID yang tetap.
- Alasan: Membatasi data yang dimuat, memvalidasi cadangan sebelum impor, dan memungkinkan pengiriman ulang tanpa menghitung insiden dua kali.
- Ditolak: Memuat seluruh rekap di browser, mengunduh gambar dari URL eksternal, dan membuat ID baru setiap retry.

### 2026-11-09 — Overview mengikuti Example
- Keputusan: Gunakan komposisi kartu, gradien, dan panel aktivitas dari DESIGN/Example dengan angka serta daftar dari API dashboard.
- Alasan: Mempertahankan referensi visual yang diminta tanpa menampilkan grafik atau aktivitas yang direkayasa.
- Ditolak: Menyalin data keuangan dan grafik contoh sebagai data ujian.

### 2026-11-09 — Navigasi dashboard
- Keputusan: Pertahankan shell dan autentikasi guru dalam layout dashboard bersama, dengan indikator menu aktif Framer Motion.
- Alasan: Perpindahan URL tetap mempertahankan konteks dan tidak memuat ulang sesi; indikator bergerak mengikuti Example.
- Ditolak: Membuat ulang dashboard dan meminta sesi pada setiap halaman menu.

### 2026-11-09 — Cache ringkasan dashboard
- Keputusan: Gunakan Redis opsional selama 10 detik untuk ringkasan, dipisahkan per guru dan admin, dengan fallback PostgreSQL.
- Alasan: Mengurangi query berulang tanpa mencampur data antarguru atau membuat kegagalan Redis menghentikan dashboard.
- Ditolak: Men-cache monitoring, jawaban, status kunci, atau token sesi.

### 2026-11-09 — Akses cepat dan navigasi akhir halaman
- Keputusan: Pencarian memakai daftar menu dan API ujian, notifikasi memakai ringkasan pekerjaan, serta tarikan lanjutan di akhir halaman membuka menu berikutnya dengan tautan yang bisa diakses keyboard.
- Alasan: Mempertahankan fungsi nyata dan menyediakan cara navigasi untuk perangkat sentuh, mouse, dan keyboard.
- Ditolak: Notifikasi buatan dan perpindahan otomatis ketika dialog terbuka atau pengguna sedang mengisi input.

### 2026-11-09 — Editor bank soal in-place 3-tahap dan rollover tahun ajaran
- Keputusan: Editor bank soal diubah dari pop up modal menjadi tampilan in-place 3-tahap (Buat Soal, Pratinjau Siswa, Konfirmasi Unggah) dengan live preview split di sisi kanan, navigator nomor compact, CTA simbol-saja tanpa teks panjang, dan pita simbol matematika Mathway; aksi pratinjau bank dari tabel tetap berupa pop up modal; form ujian menghapus input teks tahun ajaran manual (otomatis kalender akademik); aksi rollover tahun ajaran khusus admin mengarsipkan massal ujian non-archived.
- Alasan: Guru mendapatkan ruang kerja yang leluasa tanpa batasan dialog modal, formula KaTeX dan tata letak siswa dapat dipratinjau langsung secara interaktif, kontrol lebih hemat tempat, dan tahun ajaran terkelola secara otomatis tanpa kesalahan ketik manual.
- Ditolak: Membiarkan editor bank soal di dalam dialog sempit, mewajibkan input teks tahun ajaran manual di form ujian, dan menghapus ujian secara destruktif saat pergantian tahun ajaran.

### 2026-11-09 — Penyesuaian skala font size dashboard mengikuti referensi Example
- Keputusan: Skala tipografi dashboard guru disesuaikan ke standar compact `DESIGN/Example/src/styles.css` (base 11px-12px, heading utama 26px, section head 20px, subhead/card title 15px-16px, button 11px tinggi 40px, field label 11px, helper/muted 9px-10px, tags/badges 8px-9px).
- Alasan: Mengembalikan tampilan dashboard agar proporsional, rapi, dan identik dengan desain referensi Example tanpa elemen teks yang tampak kebesaran.
- Ditolak: Mempertahankan base font 14px warisan umum yang membuat komponen dan tabel menjadi terlalu renggang dan melebar.

### 2026-11-09 — Revisi antarmuka Add Soal bank soal sesuai mockup visual
- Keputusan: Mengadopsi struktur visual mockup secara presisi: Top nav dengan tombol kembali dan horizontal 3-step wizard di tengah; banner metadata bank soal dengan badge ungu muda, judul bank dengan tombol pensil edit inline, serta metadata mata pelajaran, jumlah butir soal, dan tanggal pembaruan; layout grid split 2 kolom ("Buat Soal Baru" di kiri dan "Pratinjau Soal" di kanan); kolom kiri memuat dropdown jenis soal, input bobot dengan suffix Poin, rich editor terintegrasi toolbar (Paragraf, B, I, U, list, lampiran gambar, dan toggle pita rumus Mathway Eq), baris opsi jawaban dengan stepper kuantitas opsi, drag handle, input teks, tombol hapus, dan highlight border/background ungu pada opsi kunci jawaban terpilih, serta footer aksi (Simpan & Tambah Soal Lagi, Batal, Simpan Soal); kolom kanan memuat header dengan device switcher desktop/mobile dan pratinjau lembar soal siswa berbingkai rapi yang menyorot kunci jawaban berwarna ungu.
- Alasan: Memberikan pengalaman kerja penyusunan butir soal yang bersih, modern, dan selaras 100% dengan rancangan visual yang diinstruksikan oleh pengguna.
- Ditolak: Mempertahankan tata letak lama satu kolom sempit dan memisahkan toolbar rumus di luar alur pengeditan pertanyaan.

### 2026-11-09 — Redesain antarmuka Exam Proctoring sesuai mockup visual
- Keputusan: Mengadopsi struktur tampilan Exam Proctoring modern secara penuh: Top bar dengan badge hijau Live dan tombol End Proctoring hitam; kartu banner ujian dengan mortarboard icon, judul/kelas ujian, quiz code yang dapat disalin, serta widget waktu mundur (Time Remaining capsule); 5 kartu ringkasan metrik statistik (Total Students, Taking Quiz, Completed, Flagged, Average Score); layout split 2 kolom: sisi kiri memuat filter tabs (All, In Progress, Completed, Flagged), search bar, dan grid 3-kolom kartu siswa (avatar, nama, status pill, progres soal/nilai/pelanggaran, riwayat aktivitas/pelanggaran terkini, tombol Unlock dan Kick Participant); sisi kanan memuat panel Live Event Feed dengan filter tab (All, Lobby, Violations, Status, System) dan timeline bergaris; serta pop-up kartu melayang Lobby Requests dengan tombol View, Approve, dan Reject langsung.
- Alasan: Pengawas ujian mendapatkan visibilitas integritas akademik yang komprehensif, interaktif, dan modern sesuai spesifikasi mockup yang diberikan pengguna, tanpa menghilangkan kompatibilitas alur drawer modal tindakan peserta.
- Ditolak: Mempertahankan tata letak daftar pengawasan lama yang kaku dan teks status yang terpisah.

### 2026-11-09 — Perbaikan penempatan kontrol rumus matematika dan box persamaan
- Keputusan: Di dalam area teks editor pertanyaan, node persamaan hanya menampilkan box input rumus murni (`math-field`) tanpa label teks "Persamaan", tanpa ikon tombol tambahan di dalam teks, dan tanpa pita ribbon di bawahnya. Tombol Simbol Keyboard (toggle keyboard virtual MathLive) dan tombol Garis Tiga (menu opsi / LaTeX) dipindahkan ke toolbar header editor, diletakkan sejajar berdampingan langsung dengan tombol `Eq`. Pita kategori rumus Mathway (`Dasar`, `Operator`, `Simbol & Yunani`, `Aljabar & Kalkulus`, `Kurung & Matriks`, `LaTeX`) beserta tombol simbolnya tetap mekar di bawah toolbar header editor, dan simbol yang dipilih di header langsung masuk ke box rumus aktif yang sedang difokuskan oleh pengguna.
- Alasan: Mencegah area pengetikan soal menjadi penuh dan berantakan akibat pita simbol ganda di dalam teks, menjaga kerapian dokumen soal, serta memudahkan guru menyisipkan dan memanipulasi rumus matematika langsung dari bilah alat di atas.
- Ditolak: Menumpuk pita tab dan tombol simbol di dalam inline node view teks pertanyaan serta membiarkan tombol kontrol virtual keyboard terisolasi di dalam kotak teks.

### 2026-11-09 — Penonjolan visibilitas tombol dan akses cepat Buat Ujian
- Keputusan: Mengubah posisi tombol primer "Buat ujian" di halaman Daftar Ujian menjadi yang pertama (paling kiri di bilah aksi) mendahului tombol administratif "Mulai Tahun Ajaran Baru"; menghapus selector CSS bergaris bawah (`text-decoration: underline`) yang merusak tampilan tombol aksi primer dan sekunder; menambahkan tombol aksi langsung "Buat ujian" di kartu Ringkasan Ujian dan Ujian Aktif pada halaman Beranda (Overview) dengan query param auto-open (`/dashboard/ujian?create=true`); serta menyertakan tombol aksi primer berukuran besar pada tampilan daftar kosong (empty state).
- Alasan: Guru dan administrator dapat menemukan tombol pembuatan ujian secara instan dari halaman mana pun tanpa merasa tersembunyi atau terdorong ke sudut tersembunyi, serta tampilan tombol kembali bersih dan proporsional tanpa garis bawah tautan yang mengganggu.
- Ditolak: Menempatkan tombol administratif rollover di depan tombol pembuatan ujian harian dan membiarkan halaman beranda tanpa pintasan pembuatan ujian langsung.

### 2026-11-09 — Aksi langsung tombol Eq untuk menyisipkan kotak persamaan inline murni
- Keputusan: Tombol `Eq` pada bilah toolbar editor pertanyaan diubah perilakunya agar ketika diklik langsung menyisipkan box kotak tipis inline di dalam teks dan mengaktifkan kursor persamaan di dalamnya; seluruh ikon internal bawaan MathLive (`virtual-keyboard-toggle` dan `menu-toggle`) disembunyikan menggunakan CSS shadow parts sehingga box di dalam teks benar-benar murni kotak tipis tanpa simbol apa pun; serta pita simbol kategori Mathway di header tetap mekar agar guru dapat memilih simbol yang langsung disuntikkan ke dalam kotak persamaan aktif.
- Alasan: Memenuhi ekspektasi interaksi pengguna di mana klik tombol `Eq` langsung menghasilkan wadah pengetikan persamaan di dalam paragraf tanpa langkah perantara tambahan dan tanpa elemen dekoratif pengganggu di dalam kotak teks.
- Ditolak: Membatasi klik tombol `Eq` hanya sebagai toggle pita formula di header tanpa menyisipkan kotak persamaan ke dalam teks.

### 2026-11-09 — Penanganan validasi skema pembuatan dan pembaruan ujian
- Keputusan: Mengubah skema validasi Zod backend (`createExamSchema` di `/api/exams` dan `updateExamSchema` di `/api/exams/[id]`) agar menerima nilai `null` pada kolom opsional (`description`, `className`, `academicYear`, `semester`, `category`, `categoryNumber`, `scheduledStartAt`, `passingScore`, `bankId`, `bankRevision`, `questionIds`); mengizinkan format waktu ISO dengan offset zona waktu (`datetime({ offset: true })`); mengganti validasi strict UUID menjadi `z.string().min(1)` untuk fleksibilitas ID; menyertakan detail nama kolom yang gagal pada pesan respons 400; serta menyelaraskan sanitasi payload di sisi frontend (`Exams.tsx`).
- Alasan: Frontend mengirimkan `null` ketika deskripsi, nomor kategori, atau jadwal tidak diisi oleh guru, yang sebelumnya ditolak oleh backend karena skema `description: z.string().optional()` hanya mengizinkan `undefined` dan menolak `null`, memicu galat "Data ujian tidak valid".
- Ditolak: Memaksa frontend mengirimkan string kosong yang melanggar batasan `min(1)` atau membiarkan pesan kesalahan validasi tanpa rincian kolom yang bermasalah.

### 2026-11-09 — Arsitektur data caching SWR zero-dependency, intelligent prefetch, dan skeleton context-aware
- Keputusan: Menggunakan modul client-side cache internal (`data-cache.ts`) berbasis in-flight deduplication dan stale-while-revalidate tanpa menambah dependensi baru; prefetch rute dan data berbasis hover, keyboard focus, touch, dan idle background scheduling (`requestIdleCallback`); transisi halaman Framer Motion berdasar token gerak terpadu; serta mengganti seluruh indikator teks statis ("Memuat...") dengan varian skeleton context-aware (Dashboard, Ujian, Bank Soal, Proctoring, Hasil, Sesi Ujian Siswa).
- Alasan: Menjaga ukuran bundle tetap ringan tanpa conflict React 19, mencegah cumulative layout shift, memastikan navigasi antarmenu terasa instan (0ms dari cache), serta memenuhi standar aksesibilitas dan reduced-motion.
- Ditolak: Memasang dependensi eksternal tambahan (TanStack Query/SWR) dan menggunakan spinner layar penuh generik di setiap navigasi menu.

### 2026-11-09 — Penyesuaian antarmuka Exam Proctoring sesuai mockup visual Pulse
- Keputusan: Mengubah komposisi dan styling dashboard pengawasan ujian: Banner atas hanya memuat metadata ujian di kiri dan kode kuis di kanan; baris 5 kartu metrik memindahkan Time Remaining ke kartu ke-5 dengan latar hitam kontras tinggi dan font angka tabular digital; grid 3 kolom kartu siswa membedakan status dengan background dan border tematik (`is-completed` berlatar hijau muda dengan box nilai `proctor-completed-box` dan tombol `View Results`, `is-locked` berlatar merah muda dengan pill locked solid dan tombol `Unlock` aktif, `is-warning` beraksen kuning amber, serta `is-progress` beraksen hijau); Live Event Feed menampilkan timeline kegiatan real-time; serta pop-up kartu melayang Lobby Requests menyertakan 3 aksi langsung (View, Approve, Reject).
- Alasan: Menyelaraskan 100% tata letak dan hierarki visual dengan gambar referensi desain pengguna, memperjelas pembacaan status kritis siswa tanpa navigasi terpisah, dan menjaga seluruh alur aksi pengawas tetap bekerja normal.
- Ditolak: Menyimpan widget hitung mundur di dalam banner atas dan menggunakan warna kartu siswa seragam yang menyulitkan pengawas mengenali siswa yang selesai atau terkunci secara cepat.

### 2026-11-09 — Perbaikan ikon filter horizontal dan penataan kotak pencarian peserta
- Keputusan: Mengubah path SVG ikon `sliders` pada `Dashboard.tsx` dari slider vertikal menjadi slider horizontal (tiga garis horizontal kontinu dengan knob penggeser vertikal di posisi selang-seling) sesuai rancangan mockup; serta menambahkan aturan reset spesifisitas tinggi pada `.staff-app .proctor-search-box input` di `dashboard.css` (`border: 0 !important; background: transparent !important; padding: 0 !important; height: 100% !important; min-height: unset !important; border-radius: 0 !important;`).
- Alasan: Ikon filter di mockup menggunakan representasi horizontal adjustment lines, dan input pencarian sebelumnya terpengaruh style global `.staff-app input` yang menyisipkan border sekunder serta tinggi 40px berlebih.
- Ditolak: Membiarkan ikon vertikal default atau mengubah border container luar menjadi transparan.


### 2026-11-09 — Penilaian parsial multi-select dan rincian poin per soal
- Keputusan: Mengimplementasikan penilaian parsial untuk tipe soal `multi_select` dengan rumus penalti `max(0, (opsi_benar_dipilih / x * 100) - (opsi_salah_dipilih / n * 100)) * points / 100`, dihitung secara dinamis dari jawaban tersimpan (`selectedOption`) dan kunci jawaban (`correctAnswer` + `options`) tanpa migrasi skema database. Di antarmuka review siswa dan detail jawaban guru, sertakan perolehan poin dan poin maksimal per soal (misal `Poin: 2.5 / 10`) serta badge status (benar, sebagian benar, belum benar, menunggu penilaian guru).
- Alasan: Memberikan penilaian yang adil dan akurat terhadap pemahaman siswa tanpa membiarkan pemilihan seluruh opsi mendapat skor penuh, sekaligus menjaga konsistensi nilai di seluruh ringkasan, riwayat, rekapitulasi matriks, dan ekspor CSV untuk percobaan lama maupun baru.
- Ditolak: Mengubah skema database `Answer.isCorrect` menjadi float (skema tetap boolean/null) dan menerapkan penalti pada opsi benar yang tidak dipilih.

### 2026-11-09 — Trigger CI/CD hanya pada branch production
- Keputusan: Workflow `.github/workflows/deploy.yml` hanya berjalan pada event `push` ke branch `production`.
- Alasan: Menjalankan pipeline dan deploy produksi hanya ketika perubahan masuk ke branch rilis yang dituju.
- Ditolak: Trigger `pull_request`, push ke `integration`, atau branch lain karena berada di luar permintaan trigger khusus production.

### 2026-11-09 — Deploy production paralel dengan CI
- Keputusan: Menghapus `needs: ci` dari job `deploy` dan mengganti nama langkah deploy agar tidak mengklaim commit sudah diverifikasi CI.
- Alasan: Push ke `production` langsung memulai deploy tanpa menunggu backend test atau job CI lainnya; CI tetap berjalan paralel.
- Ditolak: Menonaktifkan tes backend atau seluruh job CI karena pipeline tetap perlu memberi hasil pemeriksaan kualitas.

### 2026-11-09 — Hapus database disposable dari workflow deploy
- Keputusan: Menghapus seluruh job `ci` dari workflow production, termasuk PostgreSQL `eduquas_test`, URL database lokal, kredensial dummy, dan langkah test/build terkait; deployment tetap hanya berjalan pada push `production`.
- Alasan: Workflow deployment tidak boleh membuat atau memakai database test lokal; migrasi dijalankan oleh Docker Compose di server dengan `backend/.env` production.
- Ditolak: Mengarahkan test ke database production karena test dapat mengubah atau menghapus data asli.

### 2026-11-09 — Satu database runtime PostgreSQL dan tanpa seed demo production
- Keputusan: Compose menonaktifkan Redis cache dan menghapus servicenya; deploy memakai `--remove-orphans` agar container Redis lama dilepas setelah deployment berhasil. Backend hanya membaca `DATABASE_URL`, dan seed demo ditolak di production serta memerlukan opt-in eksplisit di lingkungan lain.
- Alasan: Menjaga satu-satunya penyimpanan data aplikasi tetap PostgreSQL yang diatur oleh `backend/.env`, tanpa membuat datastore atau akun/ujian dummy di production.
- Ditolak: Menghapus volume media/upload yang bukan database dan menyimpan file aplikasi; menghubungkan proses build ke database production.

### 2026-11-09 — Reset schema PostgreSQL production yang disetujui pengguna
- Keputusan: Mengosongkan schema `public` pada database `eduquas` secara transaksional, lalu menjalankan `bootstrap-database.mjs` setelah baseline hash cocok; seed demo tidak dijalankan.
- Alasan: Riwayat/checksum deployment tidak cocok dan migration pertama memerlukan tabel lama (`students`), sehingga replay migration dari schema kosong bukan jalur bootstrap yang valid.
- Ditolak: Mengubah checksum `_prisma_migrations` secara manual atau menjalankan `migrate reset`; prosedur bootstrap repo menjaga schema saat ini dan mencatat tujuh migration baseline dengan benar.

### 2026-11-10 — Opsi Ingat Saya dan auto-forward halaman utama
- Keputusan: Menyediakan opsi "Ingat saya" pada login guru/admin yang memperpanjang masa berlaku refresh token dan cookie menjadi 30 hari persistent (dibanding 24 jam session cookie jika tidak dicentang). Pada rute "/", gunakan Next.js middleware di server dan guard di client untuk langsung me-redirect guru ke "/dashboard" jika memiliki sesi guru, serta siswa yang berstatus ujian aktif ("active"/"disconnected" dan exam "active") langsung ke "/exam/session".
- Alasan: Guru tidak perlu login berulang saat membuka browser kembali dan tidak diarahkan ke portal siswa ketika mengakses root domain; siswa yang berada di tengah pengerjaan ujian terlindungi dari kedipan formulir kode ujian dan langsung kembali ke sesi pengerjaannya.
- Ditolak: Menyimpan status remember me di localStorage klien, atau me-redirect siswa hanya berdasarkan kepemilikan cookie tanpa memverifikasi keaktifan sesi ujian di server.

### 2026-11-10 — Icon web favicon dan app icon dari logo EduQuas
- Keputusan: Mengekstrak simbol resmi EduQuas dari `eduquas-logo.png` menjadi icon berpusat pada kanvas persegi dengan padding 6% dan latar transparan. Disimpan sebagai `favicon.ico` multi-ukuran (16/32/48 px), `icon.png` (512x512), dan `apple-icon.png` (180x180) di level App Router (`frontend/src/app`) dan `frontend/public`, serta didaftarkan pada metadata RootLayout.
- Alasan: Menghilangkan icon kosong/default pada tab browser, bookmark, dan perangkat mobile dengan format standar Next.js App Router yang kompatibel di semua peramban.
- Ditolak: Memakai SVG generik pihak ketiga atau logo horizontal penuh yang akan mengecil dan tidak terbaca di ukuran favicon 16x16.

### 2026-11-10 — Hierarki akademik, akses kolaboratif, backup & restore, dan identitas siswa
- Keputusan: Mengadopsi hierarki Tingkat (`GradeLevel`) → Mata Pelajaran (`Subject`) → Bank Soal (`QuestionBank`), dengan Ujian (`Exam`) terikat ke satu Rombel (`Classroom`) dan satu Mata Pelajaran. Guru dan Admin memiliki akses kolaboratif penuh ke seluruh data; `teacherId` digunakan untuk atribusi pembuat/pengubah. Sesi ujian peserta mengingat nama dan NISN via cookie `studentBrowser` (`GET /api/student-profile`) dengan prefill otomatis yang tetap dapat diedit. Backup & restore dijalankan oleh koordinator asinkron tunggal menggunakan `pg_dump -Fc` / `pg_restore`, proteksi mode pemeliharaan HTTP 503, safety snapshot darurat, pembatalan sesi instan via rotasi `sessionVersion`, serta pencegahan backup saat ada ujian aktif.
- Alasan: Menghilangkan ambiguitas materi lintas tingkat (misal Matematika X vs XI), memungkinkan kolaborasi guru tanpa sekat kepemilikan kaku, mencegah inkonsistensi data saat backup/restore, dan mempercepat proses masuk ujian siswa tanpa membatasi perbaikan identitas.
- Ditolak: Menambahkan `gradeLevelId` redundan pada QuestionBank (tingkat diturunkan dari Subject); sistem penugasan izin per-ujian yang rumit; backup otomatis berkala tanpa pengawasan; serta menimpa input siswa saat identitas diedit secara manual.

### 2026-11-10 — Penguncian layar dan jawaban tertunda
- Keputusan: Status kunci sesi mengendalikan dialog modal browser yang tidak dapat ditutup siswa; antrean jawaban dicoba kembali setelah sinkronisasi menyatakan sesi terbuka.
- Alasan: Fokus keyboard dan dialog pengumpulan harus mengikuti status kunci, sedangkan jawaban yang belum terkirim harus bertahan saat koneksi atau status berubah.
- Ditolak: Lapisan visual tanpa pengendalian fokus dan pengiriman ulang jawaban sebelum status sesi diperbarui.

### 2026-11-10 — Segmented capsule tingkat, layout cards overview, dan modal mata pelajaran
- Keputusan: Mengganti filter teks tingkat dengan segmented capsule switcher (wadah kapsul putih rounded-full dengan tombol aktif hitam pekat sesuai referensi visual); menyusun layout Kelas & Mata Pelajaran dengan 4 kartu metrik statistik (Total Kelas, Mata Pelajaran, Bank Soal, Ujian Terkait) dan grid 2 kolom berdampingan ala Overview; mengganti form inline mata pelajaran dengan tombol aksi primer "+ Tambah Mata Pelajaran" yang membuka dialog pop-up modal; serta mengganti frasa teknis "Hierarki Kelas" di seluruh dashboard dengan istilah umum sekolah ("Per Kelas", "Semua Ujian").
- Alasan: Menghilangkan kebingungan pengguna terhadap form inline yang tampak terkunci, pemilihan tingkat langsung memfilter seluruh konten secara instan, kartu informatif memberikan gambaran lengkap kapasitas tingkat, dan bahasa antarmuka ramah pengguna sekolah.
- Ditolak: Mempertahankan form input inline di dalam kartu mata pelajaran dan menggunakan dropdown filter tingkat bertingkat.

### 2026-11-10 — Standarisasi segmented capsule lintas modul, peletakan tombol kanan, dan larangan teks visual "MEMUAT DATA"
- Keputusan: Menerapkan segmented capsule switcher pemilihan tingkat (X, XI, XII) secara seragam ke modul Bank Soal, Ujian, dan Monitoring serta menghapus filter teks kaku; meletakkan seluruh tombol aksi utama di sisi kanan baris segmented capsule (.grade-capsule-right); menambahkan animasi transisi Framer Motion saat perpindahan tingkat dan tab; serta menetapkan aturan wajib: dilarang menampilkan teks visual statis "MEMUAT DATA" atau "Memuat..." di layar pengguna. Setiap pemuatan data harus menggunakan animated loading screen (shimmer skeleton atau pulsing spinner ring) dengan teks penjelas terisolasi khusus pembaca layar (sr-only).
- Alasan: Menyelaraskan hierarki dan estetika dashboard sesuai gambar referensi pengguna, menata tombol aksi agar mudah diakses di sisi kanan, serta memberikan umpan balik pemuatan data yang modern, halus, dan bebas kedipan teks kaku.
- Ditolak: Menampilkan teks statis "Memuat data...", membiarkan tombol aksi utama terpisah dari baris tingkat, dan menggunakan filter bertingkat konvensional.

### 2026-11-10 — Penyelarasan motion spring Framer Motion dan shared-layout segmented capsule
- Keputusan: Mengadopsi motion tokens resmi dari DESIGN/MOTION_GUIDE.md (softSpring: stiffness 270, damping 31, mass 0.95; spring: stiffness 420, damping 34; press: stiffness 580, damping 30); mengganti mekanisme switch tingkat (X, XI, XII) dan tab status/mode di seluruh dashboard (AcademicManagement, Banks, Exams, Monitoring, Results) menggunakan LayoutGroup dan shared layoutId (.grade-capsule-thumb, .staff-segment-thumb, .proctor-filter-thumb) dengan tactile press scale 0.96; mengupgrade MotionButton dengan token spring press dan scale hover/tap; serta menambahkan transisi AnimatePresence pada accordion data lama.
- Alasan: Menghilangkan pergantian instan tanpa animasi pada switcher tingkat sehingga thumb hitam meluncur mulus (smooth spring glide) antar-kapsul pill sesuai rancangan gerak Aurora UI dan spesifikasi desain.
- Ditolak: Menggunakan transisi CSS biasa tanpa perhitungan layoutId bounding box dinamis yang menyebabkan thumb tidak dapat meluncur antar-elemen button yang berbeda ukuran.

### 2026-11-10 — Penghapusan filter tingkat, navigasi Box per Kelas, dan perbaikan visibilitas hasil ujian
- Keputusan: Menghapus seluruh filter tingkat (grade selector strip dan switcher capsule tingkat) di seluruh modul dashboard dan menggantikannya dengan navigasi Box per Kelas (grid kartu informatif per kelas yang langsung dapat diklik untuk membuka detail); pada modul Hasil Ujian (`/dashboard/hasil`), query backend diperluas agar mencakup status ujian `active`, `ended`, dan `archived`, enum mode mendukung `hierarchy`, serta mapping respons groups dipadukan dengan tampilan detail hasil dan ekspor CSV kelas terpilih.
- Alasan: Pengguna sekolah berpikir dalam entitas kelas nyata bukan filter tingkat berjenjang yang menyembunyikan data; ujian yang baru selesai dikerjakan siswa berstatus active harus langsung muncul di menu Hasil tanpa menunggu guru mengakhiri ujian manual; dan antarmuka per box per kelas memberikan ringkasan statistik yang informatif dan akses satu klik yang intuitif.
- Ditolak: Mempertahankan filter tingkat kaku yang membatasi tampilan konten dan memblokir ujian aktif dari rekapan hasil.

### 2026-11-10 — Navigasi bertingkat dan cakupan ekspor hasil
- Keputusan: Mengganti pintu masuk per kelas dengan card tingkatan, lalu card kelas pada lima tab; mapel dan bank soal tetap menjadi katalog bersama per tingkat. Ekspor hasil dikelompokkan per tingkat/mapel dan memakai ID kelas atau ujian, dengan penanganan khusus data lama tanpa pemetaan.
- Alasan: Mengikuti alur dan referensi visual yang dipilih pengguna, tetap menyediakan kelas kosong dan mencegah hasil kelas bernama sama tercampur.
- Ditolak: Menyimpan kepemilikan bank soal per kelas atau memakai nama kelas sebagai identitas untuk kelas yang sudah terpetakan.

### 2026-11-11 — Pengawasan ujian terpadu, workspace bersama, dan pemilihan soal tiga mode
- Keputusan: Pengawasan web menggunakan siklus pelanggaran berjenjang (siklus 1 peringatan jeda, siklus 2+ layar hitam pemulihan via `/api/exam-session/recover` dengan validasi visible/focus/fullscreen); penggabungan sinyal tab_switch/window_blur/fullscreen_exit dalam window 350ms menjadi 1 pelanggaran; shortcut screenshot menaikkan sanksi kunci server idempoten tanpa hitung ganda; geometri split screen dideteksi dari jendela sempit non-fullscreen stabil tanpa menghukum resize murni; shared component `ExamWorkspace` diekstrak untuk melayani mode pengerjaan, review peserta (`/exam/review/[studentId]`), dan preview tersimpan guru (`/dashboard/preview/exam/[id]` dan `bank/[id]`); pemilihan soal dipecah menjadi manual, acak sekali per ujian (dengan preview & tombol acak ulang), dan acak per peserta yang snapshot-nya menyimpan seluruh kandidat dan penugasan soal dikunci stabil di database.
- Alasan: Menutup celah kecurangan berbasis web tanpa menghukum perilaku normal sistem operasi/browser (seperti pergeseran keyboard virtual, rotasi, zoom, atau multievent Alt-Tab), menyatukan kode rendering soal antar-layanan, serta memberikan fleksibilitas evaluasi bagi guru dengan integritas penilaian yang konsisten di semua jalur reporting.
- Ditolak: Menilai resize sendirian sebagai pelanggaran, menerima klaim IP dari klien, mereset hitungan pelanggaran saat kembali fullscreen, dan membiarkan penugasan soal berubah-ubah saat peserta melakukan refresh atau unlock.

### 2026-11-11 — Penyatuan card ujian berlangsung dan akan datang pada Monitoring dan Overview
- Keputusan: Menghapus tab switcher tersegmentasi 'Berlangsung / Persiapan' di Monitoring dan menggantinya dengan card terpadu 'Aktivitas Monitoring Ujian' yang memuat dua kolom simultan (Ujian Sedang Berlangsung dan Ujian yang Akan Datang) lengkap dengan nama mapel, kelas, jumlah peserta/jadwal, kode akses, dan tombol aksi langsung; menyelaraskan kartu hero Overview (`.overview-hero`) dari sekadar angka tunggal menjadi grid kartu informatif yang menampilkan daftar ujian aktif dan ujian mendatang; serta pada drilldown monitoring tingkat dan kelas, informasi kedua status disajikan bersamaan tanpa perlu berpindah tab.
- Alasan: Meningkatkan keterbacaan dan kecepatan navigasi guru dalam mengawasi ujian yang sedang berjalan sekaligus mempersiapkan ujian berikutnya tanpa friksi klik tab berulang.
- Ditolak: Mempertahankan tab switcher eksklusif yang menyembunyikan ujian aktif saat melihat persiapan atau sebaliknya, dan membiarkan kartu hero Overview hanya berupa angka metrik kosong.

### 2026-11-11 — Pemindahan build image Docker ke CI dan arsitektur immutable tag di VPS
- Keputusan: Memindahkan proses build image Docker sepenuhnya ke GitHub Actions (`ghcr.io/amdqeis/lockit/...`) dengan Docker Buildx, tag `sha-<short-sha>` dan `latest`, serta cache layer `type=gha`; VPS hanya menjalankan `docker compose pull` dan `docker compose up -d`; `docker-compose.yml` memakai `image:` dengan logging rotation `max-size: 10m`, `max-file: 3`; menambahkan dispatch manual dengan input `image_tag` untuk rollback instan.
- Alasan: Menghilangkan penumpukan build cache Docker (~10 GB) di disk VPS, mempercepat deployment di server produksi, menjamin image bersifat immutable untuk rollback deterministik, dan mencegah disk penuh akibat log kontainer yang tidak dirotasi.
- Ditolak: Mempertahankan `docker compose build` di VPS, menjalankan `docker system prune -a --volumes` yang berisiko menghapus volume data aplikasi, dan menggunakan tag `latest` tanpa kontrol tag SHA.

### 2026-11-11 — Penyederhanaan alur Bank Soal berbasis Tingkat dan Mata Pelajaran
- Keputusan: Menghapus drilldown kelas pada modul Bank Soal (`/dashboard/bank-soal`) dan menggantinya langsung dengan grid kartu Mata Pelajaran per tingkat; menghapus seluruh teks redundan "bank bersama" pada kartu maupun banner; menyelaraskan navigasi breadcrumb ke hierarki Tingkatan / Tingkat / Mata Pelajaran.
- Alasan: Bank soal berelasi dengan mata pelajaran dan berlaku untuk keseluruhan tingkat, bukan entitas kelas spesifik; menampilkan pilihan kelas membingungkan guru karena seluruh kelas dalam satu tingkat mengakses bank soal yang sama persis.
- Ditolak: Mempertahankan drilldown per kelas pada modul bank soal dengan status duplikat bank bersama di tiap kartu kelas.

### 2026-11-11 — Penghapusan seluruh elemen dan kartu data perlu dipetakan
- Keputusan: Menghapus seluruh elemen UI, kartu drilldown, tombol collapsible, dan styling yang berkaitan dengan "Data yang perlu dipetakan" / data lama tidak terpetakan di modul Manajemen Akademik (`/dashboard/kelas-mapel`), Ujian (`/dashboard/ujian`), Monitoring (`/dashboard/monitoring`), dan Hasil Ujian (`/dashboard/hasil`). Menghapus CSS dead-code terkait legacy mapping di `dashboard.css`.
- Alasan: Semua data akademik (tingkat, kelas, mata pelajaran, ujian, dan bank soal) telah terstruktur dan ditetapkan sedari awal dalam relasi hierarki, sehingga kartu penanganan data tidak terpetakan menjadi redundan dan mengacaukan antarmuka pengguna.
- Ditolak: Mempertahankan kartu penanganan khusus 'Perlu dipetakan' di halaman manajemen dan drilldown statistik.


### 2026-11-16 — XML bank soal langsung tersimpan dan kompatibel
- Keputusan: Pertahankan XML EduQuas v1 (payload base64-json) dan pembaca XML lama; validasi ekspor dengan aturan impor yang sama. Impor baru menyimpan bank, soal, dan catatan media dalam satu transaksi, dengan pembersihan file baru jika gagal.
- Alasan: Format yang ada menjaga konten rumus terstruktur dan lampiran tanpa dependensi tambahan; penyimpanan langsung mengikuti pilihan pengguna. Impor ulang tetap idempoten dan tidak menimpa edit atau menyimpan draf lama otomatis.
- Ditolak: Mengganti format menjadi Moodle pada perbaikan ini, menebak kunci jawaban, menyimpan soal sebagian, dan menganggap uji fungsi route cukup untuk membuktikan unggahan besar. Batas file tetap 20 MB, dengan buffer transport 21 MB di kedua aplikasi agar multipart tidak terpotong.

### 2026-11-16 — Status warning setelah pemulihan fullscreen
- Keputusan: recoveryRequired dari server menentukan overlay pemulihan; baca status dari student pada respons sesi/waiting dengan fallback untuk kontrak lama.
- Alasan: Jumlah pelanggaran tetap tersimpan setelah pemulihan, sehingga ambang jumlah tidak dapat dipakai sebagai penanda bahwa sesi masih harus dipulihkan.
- Ditolak: Mereset jumlah pelanggaran atau menutup overlay hanya berdasarkan keberhasilan fullscreen tanpa konfirmasi pemulihan server. Kunci pengawas tetap memiliki prioritas.

### 2026-11-16 — Nilai pada proctoring
- Keputusan: Kartu memakai score dari grading backend dengan rincian poin; nilai yang menunggu koreksi manual diberi label sementara tanpa predikat huruf. Rata-rata dilabeli sesuai halaman/pencarian yang dimuat.
- Alasan: Jumlah soal terisi tidak menunjukkan kebenaran jawaban, bobot, atau nilai parsial; API yang sama sudah menghitungnya sesuai penugasan soal siswa.
- Ditolak: Menghitung nilai dari progres pengerjaan, mengasumsikan nilai hilang sebagai nol, atau menyebut rata-rata halaman sebagai rata-rata seluruh ujian.

### 2026-12-14 — Gunakan underline bawaan StarterKit
- Keputusan: Hapus import dan registrasi `@tiptap/extension-underline` terpisah dari EquationEditor; gunakan underline yang sudah disediakan StarterKit.
- Alasan: Paket ekstensi terpisah tidak ada di manifest, sementara StarterKit versi terpasang sudah mendaftarkan underline secara bawaan. Ini memperbaiki build tanpa menambah dependency dan tetap mempertahankan fitur format garis bawah.
- Ditolak: Menambah dependency hanya untuk extension yang sudah termasuk di StarterKit.

### 2026-12-14 — Ringkasan mata pelajaran pada kartu kelas
- Keputusan: Kartu kelas menampilkan nama kelas lebih besar, jumlah mata pelajaran aktif yang tersedia untuk tingkat tersebut, jumlah ujian, dan tombol Tambah mapel yang membuka formulir tingkat terkait.
- Alasan: Mata pelajaran dimiliki tingkat dan dipakai bersama oleh kelas-kelas di tingkat itu; menampilkan jumlah khusus per kelas akan memberi kesan relasi data yang tidak ada.
- Ditolak: Menghitung mata pelajaran sebagai milik kelas atau menghapus jumlah ujian dari ringkasan kartu.

### 2026-12-14 — Shortcut mapel dan daftar yang sudah tersedia
- Keputusan: Hilangkan jumlah ujian dari kartu kelas, pindahkan tombol Tambah Mapel ke sisi kanan tengah, dan tampilkan nama mata pelajaran aktif pada formulir tambah.
- Alasan: Kartu fokus pada tingkat dan mata pelajaran; daftar yang sudah ada membantu guru mengenali mata pelajaran yang belum terdaftar sebelum menambah.
- Ditolak: Mempertahankan jumlah ujian dan menempatkan shortcut di bagian bawah kartu; membuka formulir tanpa ringkasan mata pelajaran yang sudah terdaftar.

### 2026-12-14 — Form mata pelajaran dua kolom dan autocomplete
- Keputusan: Tampilkan daftar vertikal mapel di kolom kiri dan form tambah di kanan; gunakan datalist untuk saran, blok nama aktif yang sama, dan beri peringatan untuk nama yang sangat mirip.
- Alasan: Saran dari data tingkat yang sama membantu mengurangi typo dan duplikasi tanpa menambah dependency atau menebak katalog mapel baru.
- Ditolak: Menampilkan mapel sebagai chip tanpa susunan daftar dan mengandalkan error konflik server setelah submit.

### 2026-12-14 — Pembagi nilai mengikuti paket soal peserta
- Keputusan: Rekap, CSV, dan riwayat menghitung nilai dari penugasan yang tersimpan. Peserta lama tanpa penugasan tetap memakai soal ujian. Excel menahan nilai yang belum final seperti CSV per ujian.
- Alasan: Peserta bisa menerima lima dari sepuluh soal kandidat; hanya poin maksimum dari lima soal itu yang berlaku, termasuk soal yang dibiarkan kosong.
- Ditolak: Memakai bobot seluruh kandidat atau menebak paket dari jawaban yang tersimpan karena soal kosong akan hilang dari pembagi.

### 2026-12-15 — Pin Alpine untuk client PostgreSQL backup
- Keputusan: Gunakan `node:22-alpine3.22` pada backend agar `postgresql16-client` tetap tersedia.
- Alasan: Build production gagal setelah tag bergulir `node:22-alpine` pindah ke Alpine 3.23, yang tidak lagi menyediakan paket versi 16. Versi client 16 dipertahankan untuk alur backup dan restore.
- Ditolak: Mengganti ke client PostgreSQL 17/18 tanpa memastikan kompatibilitas dump dan restore dengan database production.

### 2026-12-15 — Shortcut dari kartu kelas
- Keputusan: Tautan Bank Soal membawa filter tingkat; Ujian dan Hasil membawa filter tingkat serta kelas.
- Alasan: Bank soal melekat pada mata pelajaran tingkat, sementara ujian dan hasil mendukung penyaringan per kelas.
- Ditolak: Meneruskan `classroomId` ke Bank Soal karena bank dipakai bersama kelas pada tingkat yang sama.

### 2026-12-15 — Identitas pilihan saat penilaian
- Pencocokan kunci bank dan jawaban tersimpan memakai pilihan pada salinan soal ujian. Kunci bank mengutamakan ID, sedangkan jawaban tersimpan mengutamakan label.
- Penyimpanan jawaban memakai label. Pilihan dengan ID dan label berbeda dapat dinilai dari data yang sudah tersimpan.
- Migrasi format jawaban dipertimbangkan dan ditolak karena data yang diperlukan sudah tersedia pada salinan soal dan jawaban.

### 2026-12-15 — Hierarki mengikuti query URL
- Keputusan: Baca tingkat dan kelas terpilih langsung dari `useSearchParams`.
- Alasan: Navigasi client-side ke Ujian perlu membuka kelas yang dituju dari shortcut tanpa bergantung pada state awal komponen.
- Ditolak: Menyalin query ke state lokal lewat effect karena menimbulkan render tambahan dan dapat tertinggal saat URL berubah.

### 2026-12-15 — Perbarui pilihan hierarki saat klik
- Keputusan: Gunakan state lokal untuk merespons klik tingkat/kelas segera; inisialisasi state dari query URL dan pulihkan dari URL saat browser kembali.
- Alasan: Perubahan URL lewat History API saja tidak memicu pembaruan tampilan hierarki secara langsung.
- Ditolak: Menjadikan `useSearchParams` satu-satunya state karena kartu tidak selalu rerender setelah klik.

### 2026-12-15 — Jadwal terdekat pada kartu kelas
- Keputusan: Tampilkan ujian berstatus draft dengan jadwal masa depan paling awal untuk setiap kelas.
- Alasan: Jadwal draft mendatang adalah ujian berikut yang perlu disiapkan; ujian aktif bukan jadwal mendatang.
- Ditolak: Menghitung semua ujian atau menampilkan jadwal yang sudah lewat sebagai ujian terdekat.

### 2026-12-15 — Ringkasan detail kelas
- Keputusan: Ganti panel daftar kelas pada detail kelas dengan folder mapel dan daftar bank soal, lalu tampilkan jadwal ujian terdekat di panel samping.
- Alasan: Pada halaman detail, daftar kelas yang hanya mengulang kelas terpilih kurang berguna; bank mengikuti mapel tingkat dan jadwal ujian mengikuti kelas.
- Ditolak: Mengubah kepemilikan mapel menjadi per kelas sebagai bagian dari perubahan tata letak.

### 2026-12-15 — Kelompok status ujian per mapel
- Keputusan: Urutkan bagian Berlangsung, Persiapan, lalu Selesai; tampilkan ujian selesai terbaru dan lipat sisanya bersama arsip.
- Alasan: Ujian aktif dan draf tetap mudah ditemukan tanpa memenuhi halaman dengan riwayat lama.
- Ditolak: Menyembunyikan semua ujian selesai atau menaruh status selesai di atas ujian yang masih berjalan.

### 2026-12-15 — Editor rumus pada pertanyaan
- Keputusan: Pengguna merakit rumus di panel Sisipkan Rumus dan memasukkannya sebagai node rumus yang sudah didukung editor.
- Alasan: Kotak isian terlihat sebelum rumus masuk ke soal, dan rumus lama tetap bisa dibuka sebagai konten yang dapat diedit.
- Ditolak: Menambah tombol ikon langsung untuk setiap struktur rumus karena pilihan sulit dibedakan pada toolbar.

### 2026-12-15 — Gambar dan rumus pada pilihan jawaban
- Keputusan: Gunakan editor ringkas dengan galeri rumus yang sama dan media bank soal yang sudah ada.
- Alasan: Pilihan dapat memuat teks, gambar, dan rumus bersama dengan format yang sudah dibaca pratinjau dan ujian.
- Ditolak: Menyunting opsi dengan input teks biasa yang menulis ulang seluruh dokumen rumus.

### 2026-12-15 — Impor XML langsung ke bank terpilih
- Keputusan: Tombol impor berada di baris bank; soal XML ditambahkan ke bank tersebut setelah dialog menampilkan tingkat, mapel, dan judul bank. Hash unik per bank mencegah file yang sama ditambahkan berulang.
- Alasan: Tujuan harus jelas dan pengulangan unggah tidak boleh menggandakan soal.
- Ditolak: Memilih mapel umum saat impor lalu membuat bank baru dari XML.

### 2026-12-15 — Bilah simbol rumus
- Keputusan: Kembalikan pengeditan rumus langsung di posisi kursor dan tampilkan struktur serta operator sebagai tombol simbol kecil.
- Alasan: Rumus dapat diketik dan diubah sambil melihat teks sekitarnya, dengan ruang yang cukup di editor pilihan jawaban.
- Ditolak: Mempertahankan panel terpisah dengan kartu berlabel besar dan tombol konfirmasi sisip.

### 2026-12-15 — Pulihkan riwayat migrasi production
- Keputusan: Simpan kembali SQL historis penilaian dan revisi jawaban sesuai checksum production, lalu cocokkan model Prisma serta snapshot bootstrap.
- Alasan: Production sudah menerapkan kedua migrasi. Pemeriksaan riwayat harus mengenali keduanya agar migrasi impor XML dapat berjalan.
- Ditolak: Mengubah catatan migrasi pada database production atau melonggarkan pemeriksaan checksum.

### 2026-12-15 — Daftar ujian tanpa kotak bertingkat
- Keputusan: Gunakan pemisah horizontal tipis untuk grup status dan tiap baris ujian pada ringkasan hierarki.
- Alasan: Daftar tetap mudah dipindai tanpa memenuhi ruang dengan panel berbingkai.
- Ditolak: Mempertahankan kartu berbingkai untuk grup dan item ujian.

### 2026-12-15 — Validasi paket acak dan identitas opsi
- Jumlah soal per peserta dihitung dari aturan yang sama di ringkasan dan penugasan. Paket Acak sekali dipilih saat menyimpan dan API memeriksa jumlahnya agar semua peserta memakai paket yang sudah disimpan.
- Jawaban peserta mendahulukan label yang tampil, sementara penilaian tetap membaca kunci sebagai ID. Bank memeriksa keduanya saat disimpan agar builder, browser, dan penilaian merujuk ke opsi yang sama.
- Alternatif yang ditolak adalah memperbaiki hitungan tampilan saja, mengambil ulang paket saat ujian berjalan, atau mengubah paket peserta yang sudah ditugaskan.

### 2026-12-16 — Roster kelas, kode numerik, dan lease browser
- Keputusan: Daftar siswa disimpan per kelas dengan NISN unik di kelas tersebut. Guru/admin dapat mengelola manual atau impor Excel melalui pratinjau dan simpan eksplisit.
- Keputusan: Kode ujian baru enam digit numerik, dapat diubah guru, dan dikosongkan saat ujian berakhir atau diarsipkan.
- Keputusan: PostgreSQL menyimpan satu lease unik per NISN. Perpindahan browser membutuhkan 60 detik tanpa heartbeat dan persetujuan pengawas; persetujuan mencabut token lama.
- Alasan: Validasi kelas dan kepemilikan sesi harus konsisten lintas proses backend. Kode ujian dapat digunakan ulang setelah status terminal tanpa mengubah riwayat ujian.
- Ditolak: Mengandalkan memori proses atau cookie browser saja untuk mencegah sesi ganda, serta menghapus roster saat file impor tidak memuat sebagian siswa.

### 2026-12-16 — Database siswa khusus Administrator
- Keputusan: Pusatkan daftar, perubahan, pemindahan, penghapusan, dan impor roster pada `/dashboard/siswa`; batasi menu serta seluruh endpoint pengelolaan roster hanya untuk `ADMIN`.
- Alasan: Roster memuat NISN dan nama. Akses pengelolaannya mengikuti keputusan terbaru, sedangkan validasi masuk ujian tetap membaca tabel roster yang sama.
- Ditolak: Akses bersama guru/admin melalui Kelas & Mapel karena menyebarkan data pribadi dan mempertahankan dua tempat pengelolaan.
- Tidak perlu migrasi baru karena `ClassroomStudent` sudah tersedia pada skema project.

### 2026-12-16 — Uji integrasi pada PostgreSQL lokal
- Keputusan: Jalankan migrasi pending dan tes API pada database sementara lokal yang hanya berisi skema serta riwayat migrasi; jangan ubah database lokal utama sebelum migrasi data disetujui.
- Alasan: Migrasi roster juga menormalkan kode ujian lama dan membentuk lease browser. Kloning tanpa data aplikasi memungkinkan pemeriksaan endpoint nyata tanpa mengubah data kerja lokal.
- Ditolak: Menjalankan migrasi tersebut langsung ke database lokal utama sebagai bagian dari tes tanpa konfirmasi.

### Tambah Siswa melalui tabel
- Keputusan: Satukan input manual dan tempel data Excel di tabel Tambah Siswa. Cocokkan tingkat dan kelas dengan daftar aktif sebelum menyimpan batch.
- Alasan: Satu batch bisa memuat siswa dari beberapa kelas. Duplikat NISN di kelas yang sama dilewati dan dilaporkan agar data lama tidak tertimpa.
- Ditolak: Memanggil API tambah berkali-kali per baris atau memakai alur unggah XLSX per kelas untuk menyimpan tabel lintas kelas.

### Pengecekan NISN sebelum kode ujian
- Keputusan: Pencarian awal hanya menerima NISN yang terdaftar pada kelas dan tingkat aktif. Respons sukses cukup berisi status terdaftar, dengan kuota permintaan terpisah dari tahap kode dan join.
- Alasan: Siswa dapat mengoreksi NISN lebih awal. Kecocokan dengan kelas ujian dan identitas siswa tetap diperiksa setelah kode dimasukkan.
- Ditolak: Menampilkan nama atau kelas dari pengecekan NISN saja.

### Konsistensi pindah sesi dan cache
- Keputusan: Evaluasi lease, heartbeat dan reservasi pengawas dalam satu transaksi serializable dengan perubahan JWT dan identitas browser. Persetujuan memuat waktu permintaan yang sedang ditampilkan pengawas.
- Alasan: Browser lama, browser tujuan, heartbeat dan persetujuan dapat berjalan bersamaan. Permintaan atau token yang sudah digantikan tidak boleh memperoleh sesi kembali lewat join atau riwayat.
- Keputusan: Beranda yang dapat mengarahkan pengguna berdasarkan cookie dirender per permintaan. Respons API sesi dan redirect pribadi menyertakan `no-store` untuk mencegah pemakaian ulang respons oleh cache bersama.
# 2026-12-19 — Pembatas admisi pada satu proses

- Gunakan token bucket per jaringan dan tahap admisi serta batasi handler admisi aktif menjadi 32. Browser mencoba kembali pembatasan jaringan dan kapasitas dengan jitter hingga 30 detik.
- Pilihan ini mengurangi antrean mendadak tanpa menambahkan layanan baru. Batas tetap 450 per menit ditolak karena menahan satu sekolah melewati target 30 detik. Parameter masih membutuhkan validasi alur penuh pada host sasaran.

### 2026-12-19 — Batch autosave berversi, submit atomik, dan kunci per-peserta
- Keputusan: Gunakan batch autosave `POST /api/exam-session/answer` (maksimal 50 edit per batch dengan `editId`/`baseEditId` dan upsert set-based SQL) serta submit atomik opsional `{edits}` pada `POST /api/exam-session/submit` yang menyimpan sisa edit, status `submitted`, dan satu `grading_jobs` dalam satu transaksi dengan pengecekan deadline berbasis waktu PostgreSQL sesudah kunci baris peserta (`lockExamStudent`). Ganti transaksi `Serializable` pada proctoring/recover dengan kunci per-peserta dan `maxWait: 15_000`, selaraskan Engine.IO `pingInterval`/`pingTimeout` menjadi `25s`/`20s`, serta gunakan `connection_limit=10` pada satu proses.
- Alasan: Menghilangkan error `P2028`/SSI lintas peserta, kehilangan jawaban tertunda saat submit, konflik versi diam-diam, dan putus koneksi socket tak terduga pada beban 1.000 peserta tanpa menambah Redis/message broker atau migrasi skema baru.
- Ditolak: Tetap memakai `Serializable` global pada proctoring/recover, upsert Prisma per-soal di dalam loop, memindahkan antrean ke layanan eksternal baru, atau menurunkan `connection_limit` ke 2–6 (memicu antrean 429 pada `reconnect_join`).

### 2026-12-20 — Status agenda ujian

- Agenda dan kartu tingkat memakai respons `/api/exams/groups` yang sama agar daftar lengkap meski tabel dipaginasi. Jadwal mendatang hanya mencakup draf dengan waktu mulai di masa depan.
- Status berlangsung mengikuti server karena waktu jadwal saja tidak membuktikan ujian sudah dimulai. Pemeriksaan berkala berhenti saat tab tersembunyi atau guru membuka detail untuk membatasi permintaan.

### 2026-12-20 — Waktu pada Overview

- Keterlambatan lintas tanggal mengikuti hari kalender lokal agar konsisten dengan Hari ini dan Besok. Durasi 24 jam penuh dapat mengurangi angka satu hari jika jam jadwal lebih siang daripada waktu sekarang.

### 2026-12-20 — Filter jadwal Overview

- Ambil tingkat dari relasi kelas dengan cadangan relasi mata pelajaran. Menebak dari nama kelas tidak andal untuk data lama.
- Beberapa pilihan pada kategori yang sama memperluas hasil. Antar kategori harus sama-sama cocok agar kelas dan mapel dapat mempersempit pilihan tingkat.

### 2026-12-20 — Pratinjau ujian
- Gunakan fixture HTTP lokal tanpa seed agar data simulasi tidak masuk ke database bersama. Jalankan dari frontend dengan `TZ=Asia/Jakarta node tests/exam-preview.cjs` dan di terminal terpisah `NEXT_PUBLIC_EXAM_PREVIEW=1 NEXT_PUBLIC_BACKEND_URL=http://127.0.0.1:3011 INTERNAL_BACKEND_URL=http://127.0.0.1:3011 EDUQUAS_FRONTEND_DIST_DIR=.next-pull-ring npm exec -- next dev -H 127.0.0.1 -p 3010`.
