// Local read-only fixtures. Start Next with INTERNAL_BACKEND_URL and NEXT_PUBLIC_BACKEND_URL
// set to http://127.0.0.1:3011, NEXT_PUBLIC_EXAM_PREVIEW=1 and a separate distDir.
const { createServer } = require("node:http");

const grades = ["X", "XI", "XII", "XIII"].map(name => ({ id: "g" + name, name }));
const rooms = grades.slice(0, 3).flatMap(gradeLevel => ["A", "B"].map(letter => ({
  id: gradeLevel.name + letter, name: gradeLevel.name + " " + letter, gradeLevel, gradeLevelId: gradeLevel.id,
})));
const now = Date.now();
const ago = minutes => new Date(now - minutes * 60000).toISOString();
const date = (days, hour) => {
  const d = new Date(now);
  d.setDate(d.getDate() + days);
  d.setHours(hour, 30, 0, 0);
  return d.toISOString();
};
const fixtures = [
  ["Persamaan kuadrat", "Matematika", 0, "active", ago(34)],
  ["Sistem pernapasan", "Biologi", 3, "active", ago(16)],
  ["Analisis teks editorial", "Bahasa Indonesia", 4, "active", ago(5)],
  ["Dinamika rotasi", "Fisika", 2, "draft", date(-2, 8)],
  ["Struktur atom", "Kimia", 1, "draft", ago(25)],
  ["Peluang bersyarat", "Matematika", 5, "draft", new Date((now + new Date(now).setHours(23,59,59,999)) / 2).toISOString()],
  ["Interaksi sosial", "Sosiologi", 0, "draft", date(1, 9)],
  ["Reading comprehension", "Bahasa Inggris", 3, "draft", date(3, 11)],
  ["Latihan genetika", "Biologi", 4, "draft", null],
  ["Fungsi linear", "Matematika", 0, "ended", date(-3, 8)],
  ["Gelombang bunyi", "Fisika", 2, "ended", date(-4, 10)],
  ["Evolusi", "Biologi", 5, "ended", date(-1, 9)],
  ["Teks laporan", "Bahasa Indonesia", 1, "archived", date(-20, 8)],
  ["Momentum dan impuls", "Fisika", 2, "draft", date(4, 8)],
  ["Statistika", "Matematika", 5, "draft", date(5, 10)],
  ["Teks argumentasi", "Bahasa Indonesia", 1, "draft", date(5, 13)],
];
const exams = fixtures.map(([title, subjectName, room, status, scheduledStartAt], index) => {
  const classroom = rooms[room];
  const started = status !== "draft";
  return {
    id: "demo-" + (index + 1), title, subjectName, subjectId: classroom.gradeLevelId + subjectName,
    status, classroom, classroomId: classroom.id, className: classroom.name,
    scheduledStartAt, startTime: started ? scheduledStartAt : null,
    endTime: started ? new Date(Date.parse(scheduledStartAt) + 5400000).toISOString() : null,
    academicYear: "2026/2027", semester: "ganjil", category: "Quiz", durationMinutes: 90, passingScore: 75,
    accessCode: "SIM" + String(index + 1).padStart(3, "0"), settings: {}, violationPolicy: {},
    _count: { questions: scheduledStartAt ? 20 : 0, students: started ? 8 : 0 },
  };
});
const names = ["Alya", "Bima", "Citra", "Damar", "Elok", "Farid", "Gita", "Hana"];
function roster(exam) {
  if (exam.status === "draft") return [];
  return names.map((name, i) => {
    const status = exam.status === "active"
      ? ["active", "active", "waiting", "disconnected", "submitted", "submitted", "accepted", "submitted"][i]
      : "submitted";
    const done = status === "submitted";
    const score = done ? [95, 75, 60, 85, 100, 0, 80, 70][i] : null;
    return {
      id: "p" + i, studentId: "p" + i, name: name + " Simulasi", nisn: String(1000000000 + i), status,
      isLocked: !done && i === 1, answeredCount: done ? 20 : [13, 7, 0, 9][i] || 0, totalQuestions: 20,
      violationCount: i === 1 ? 3 : 0, violationCycleCount: i === 1 ? 3 : 0,
      lastSeen: ago(i === 3 ? 4 : 0), joinedAt: exam.startTime, score, finalScore: score,
      pendingManualCount: done && i === 7 ? 1 : 0, submittedAt: done ? (exam.status === "active" ? ago(1) : exam.endTime) : null,
    };
  });
}
function grouped(items) {
  return rooms.flatMap(room => {
    const list = items.filter(e => e.classroomId === room.id);
    if (!list.length) return [];
    const summary = rows => ({
      totalExams: rows.length, activeExams: rows.filter(e => e.status === "active").length,
      totalCompletedStudents: rows.length * 8, averageScore: 70.625,
    });
    const subjects = [...new Set(list.map(e => e.subjectName))].map(subjectName => {
      const rows = list.filter(e => e.subjectName === subjectName);
      return { subjectId: rows[0].subjectId, subjectName, gradeLevelName: room.gradeLevel.name,
        ...summary(rows), exams: rows.map(e => ({ ...e, completedStudents: 8, averageScore: 70.625, pendingGradingCount: 1 })) };
    });
    return [{ classroomId: room.id, className: room.name, gradeLevelId: room.gradeLevelId,
      gradeLevelName: room.gradeLevel.name, subjects, ...summary(list) }];
  });
}
function read(url) {
  const { pathname: path, searchParams: q } = url;
  const matches = value => value.toLowerCase().includes((q.get("search") || "").toLowerCase());
  const list = exams.filter(e => matches([e.title, e.className, e.subjectName].join(" ")) &&
    ["classroomId", "status", "academicYear", "semester", "category", "className"].every(k => !q.get(k) || e[k] === q.get(k)) &&
    (!q.get("subject") || e.subjectName.includes(q.get("subject"))));
  const ended = list.filter(e => e.status === "ended");
  switch (path) {
    case "/api/auth/me": return { id: "demo", fullName: "Guru Simulasi", role: "TEACHER", isActive: true };
    case "/api/academic/grade-levels": return grades;
    case "/api/academic/classrooms": return rooms;
    case "/api/subjects": return exams.map(e => ({ id: e.subjectId, name: e.subjectName, gradeLevelId: e.classroom.gradeLevelId, _count: { banks: 0 } }));
    case "/api/dashboard/overview": {
      const activeExams = exams.filter(e => e.status === "active");
      const upcomingExams = exams.filter(e => e.status === "draft")
        .sort((a, b) => (a.scheduledStartAt || "Z").localeCompare(b.scheduledStartAt || "Z"));
      return { waiting: 3, ungraded: 6, activeCount: 3, upcomingCount: upcomingExams.length, activeExams, upcomingExams, exams: [...activeExams, ...upcomingExams] };
    }
    case "/api/exams": return q.has("limit") ? { items: list, nextCursor: null } : list;
    case "/api/exams/groups": return { groups: grouped(list) };
    case "/api/dashboard/results/groups": return { groups: grouped(ended) };
    case "/api/dashboard/results": {
      const attempts = ended.flatMap(exam => roster(exam).map(student => ({ exam, student })));
      const matrix = ended.length ? roster(ended[0]).map(({ nisn, name }) => ({
        nisn, name, scores: Object.fromEntries(attempts.filter(a => a.student.nisn === nisn)
          .map(({ exam, student }) => [exam.id, { finalScore: student.finalScore, pendingManualCount: student.pendingManualCount }])),
      })) : [];
      return { attempts, exams: ended, students: matrix, page: 1, total: attempts.length, totalPages: 1 };
    }
  }
  const exam = exams.find(e => path.split("/")[3] === e.id);
  if (!exam) return [];
  const students = roster(exam);
  const count = status => students.filter(s => s.status === status).length;
  if (path.endsWith("/dashboard")) return { exam, serverTime: new Date().toISOString(), overview: {
    totalJoined: students.length, waitingCount: count("waiting"), acceptedCount: count("accepted"),
    activeCount: count("active"), disconnectedCount: count("disconnected"), lockedCount: students.filter(s => s.isLocked).length,
    submittedCount: count("submitted"),
  } };
  if (path.endsWith("/students")) {
    const filtered = students.filter(s => matches(s.name) && ({
      lobby: s.status === "waiting", locked: s.isLocked, completed: s.status === "submitted",
      "in-progress": ["active", "disconnected", "accepted"].includes(s.status),
    }[q.get("filter")] ?? true));
    return { students: filtered, totalPages: 1, totalStudents: filtered.length };
  }
  if (path.endsWith("/violations")) return { events: path.includes("/p1/") ? [1,2,3].map(i => ({
    id: String(i), eventType: "tab_switch", timestamp: ago(i),
  })) : [], warnings: [], admissionHistory: [] };
  if (path.includes("/results/")) {
    const student = students.find(s => path.endsWith("/" + s.id));
    if (!student) return { answers: [] };
    const correctCount = student.finalScore / 5;
    const answers = Array.from({ length: 20 }, (_, i) => {
      const pending = i === 19 && student.pendingManualCount > 0;
      const correct = i < correctCount;
      const n = i + 2;
      const [questionText, key] = exam.subjectName === "Fisika"
        ? [`Gelombang berfrekuensi ${n} Hz memiliki panjang 2 m. Berapa cepat rambatnya dalam m/s?`, n * 2]
        : exam.subjectName === "Biologi"
        ? [`Dalam populasi ${n * 100} individu, 25% memiliki sifat resesif. Berapa jumlahnya?`, n * 25]
        : [`Jika f(x) = 2x + 3, berapa f(${n})?`, n * 2 + 3];
      return { questionId: "q" + i, orderIndex: i, questionText, points: 5, earnedPoints: correct ? 5 : 0,
        selectedOption: String(correct || pending ? key : key + 1), correctAnswer: String(key),
        type: "short_answer", isCorrect: pending ? null : correct };
    });
    return { summary: { ...student, totalPoints: 100, earnedPoints: student.finalScore, correctCount }, answers };
  }
  return exam;
}
createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const allowed = req.method === "GET" && url.pathname.startsWith("/api/");
  res.writeHead(allowed ? 200 : 403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(allowed ? { success: true, data: read(url) }
    : { success: false, error: { message: "Data simulasi hanya dapat dilihat." } }));
}).listen(3011, "127.0.0.1");
