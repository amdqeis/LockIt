import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import { NextRequest } from "next/server";

process.env.JWT_ACCESS_SECRET = "students-test-access-secret";
process.env.JWT_REFRESH_SECRET = "students-test-refresh-secret";
process.env.STUDENT_SESSION_SECRET = "students-test-session-secret";

type StudentRow = { id: string; classroomId: string; nisn: string; name: string; createdAt: Date; updatedAt: Date };
type ClassRow = { id: string; name: string; gradeLevelId: string; isArchived: boolean; gradeLevel: { id: string; name: string; isArchived: boolean } };

const classRows: ClassRow[] = [
  { id: "class-1", name: "X-1", gradeLevelId: "grade-1", isArchived: false, gradeLevel: { id: "grade-1", name: "X", isArchived: false } },
  { id: "class-2", name: "X-2", gradeLevelId: "grade-1", isArchived: false, gradeLevel: { id: "grade-1", name: "X", isArchived: false } },
  { id: "class-archived", name: "X-Arsip", gradeLevelId: "grade-1", isArchived: true, gradeLevel: { id: "grade-1", name: "X", isArchived: false } },
];
let students: StudentRow[] = [];
let teacherRole: "ADMIN" | "TEACHER" = "ADMIN";
let lastFindManyArgs: any = null;
let lastClassroomFindManyArgs: any = null;

function attachClass(student: StudentRow) {
  const classroom = classRows.find(row => row.id === student.classroomId)!;
  return { ...student, classroom };
}

const fakePrisma = {
  teacher: {
    findUnique: async ({ where }: any) => ({ id: where.id, isActive: true, role: teacherRole, sessionVersion: "1" }),
  },
  classroom: {
    findUnique: async ({ where }: any) => classRows.find(row => row.id === where.id) ?? null,
    findMany: async (args: any) => {
      lastClassroomFindManyArgs = args;
      if (args.where?.id?.in) return classRows.filter(row => args.where.id.in.includes(row.id) && !row.isArchived && !row.gradeLevel.isArchived);
      return classRows.map(row => ({ ...row, _count: { students: students.filter(student => student.classroomId === row.id).length, exams: 0 }, exams: [] }));
    },
    count: async ({ where }: any) => where.students ? 2 : 3,
  },
  classroomStudent: {
    findMany: async (args: any) => {
      lastFindManyArgs = args;
      return students.filter(row => !args.where?.classroomId || row.classroomId === args.where.classroomId).map(attachClass);
    },
    count: async () => students.length,
    findUnique: async ({ where }: any) => {
      const found = where.id ? students.find(row => row.id === where.id) : students.find(row => row.classroomId === where.classroomId_nisn.classroomId && row.nisn === where.classroomId_nisn.nisn);
      return found ? attachClass(found) : null;
    },
    findFirst: async ({ where }: any) => students.find(row => row.id !== where.id?.not && row.classroomId === where.classroomId && row.nisn === where.nisn) ?? null,
    create: async ({ data }: any) => {
      const now = new Date();
      const created = { ...data, id: `student-${students.length + 1}`, createdAt: now, updatedAt: now };
      students.push(created);
      return attachClass(created);
    },
    createMany: async ({ data, skipDuplicates }: { data: Array<Pick<StudentRow, "nisn" | "name" | "classroomId">>; skipDuplicates: boolean }) => {
      const previous = students.length;
      for (const row of data) {
        if (skipDuplicates && students.some(student => student.classroomId === row.classroomId && student.nisn === row.nisn)) continue;
        students.push({ ...row, id: `student-${students.length + 1}`, createdAt: new Date(), updatedAt: new Date() });
      }
      return { count: students.length - previous };
    },
    update: async ({ where, data }: any) => {
      const row = students.find(student => student.id === where.id)!;
      Object.assign(row, data, { updatedAt: new Date() });
      return attachClass(row);
    },
    delete: async ({ where }: any) => {
      const index = students.findIndex(row => row.id === where.id);
      if (index < 0) throw new Error("missing row");
      return attachClass(students.splice(index, 1)[0]);
    },
    deleteMany: async ({ where }: any) => {
      const previous = students.length;
      students = students.filter(row => row.classroomId !== where.classroomId || row.nisn !== where.nisn);
      return { count: previous - students.length };
    },
    upsert: async ({ where, create, update }: any) => {
      const existing = students.find(student => student.classroomId === where.classroomId_nisn.classroomId && student.nisn === where.classroomId_nisn.nisn);
      let row: StudentRow;
      if (existing) {
        row = existing;
        Object.assign(row, update, { updatedAt: new Date() });
      } else {
        const now = new Date();
        row = { ...create, id: `student-${students.length + 1}`, createdAt: now, updatedAt: now };
        students.push(row);
      }
      return attachClass(row);
    },
  },
  $transaction: async (operations: Promise<unknown>[]) => Promise.all(operations),
};

(globalThis as unknown as { prisma: unknown }).prisma = fakePrisma;

const routeModules = Promise.all([
  import("./route"),
  import("./[id]/route"),
  import("../../academic/classrooms/[id]/students/route"),
  import("../../academic/classrooms/[id]/students/template/route"),
  import("../../academic/classrooms/route"),
  import("@/lib/auth"),
]);

async function token(role: "ADMIN" | "TEACHER") {
  teacherRole = role;
  const [, , , , , auth] = await routeModules;
  return auth.generateAccessToken({ teacherId: role === "ADMIN" ? "admin-1" : "teacher-1", email: `${role.toLowerCase()}@example.invalid`, fullName: role, role });
}

async function request(method = "GET", url = "http://localhost/api/admin/students", role?: "ADMIN" | "TEACHER", body?: unknown, form?: FormData) {
  const headers = new Headers();
  if (role) headers.set("authorization", `Bearer ${await token(role)}`);
  if (body !== undefined) headers.set("content-type", "application/json");
  return new NextRequest(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(form ? { body: form as never } : {}) });
}

async function responseBody(response: Response) {
  return response.json() as Promise<{ success: boolean; data?: any; error?: { code: string; message: string } }>;
}

function reset() {
  students = [{ id: "student-1", classroomId: "class-1", nisn: "1234567890", name: "Alya Putri", createdAt: new Date("2026-01-01T00:00:00Z"), updatedAt: new Date("2026-01-01T00:00:00Z") }];
  lastFindManyArgs = null;
  lastClassroomFindManyArgs = null;
}

test("roster and student endpoints reject unauthenticated and TEACHER requests", async () => {
  reset();
  const [collection, item, roster, template] = await routeModules;
  const checks: Array<(req: NextRequest, context?: any) => Promise<Response>> = [
    collection.GET,
    collection.POST,
    item.PUT,
    item.DELETE,
    roster.GET,
    roster.POST,
    roster.PUT,
    roster.DELETE,
    template.GET,
  ];
  for (const handler of checks) {
    const context = { params: Promise.resolve({ id: "student-1" }) };
    const unauthenticated = await handler(await request("GET"), context);
    assert.equal(unauthenticated.status, 401);
    const forbidden = await handler(await request("GET", "http://localhost/api/admin/students", "TEACHER"), context);
    assert.equal(forbidden.status, 403);
  }
});

test("GET lists paginated students with filters, active summary, and private cache headers", async () => {
  reset();
  const [collection] = await routeModules;
  const response = await collection.GET(await request("GET", "http://localhost/api/admin/students?page=2&limit=10&search=Alya&gradeLevelId=grade-1&classroomId=class-1", "ADMIN"));
  const body = await responseBody(response);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(body.data.data[0].classroomName, "X-1");
  assert.equal(body.data.data[0].gradeLevelName, "X");
  assert.deepEqual(body.data.meta, { total: 1, page: 2, limit: 10, totalPages: 1 });
  assert.deepEqual(body.data.summary, { totalStudents: 1, activeClassrooms: 3, emptyClassrooms: 1 });
  assert.equal(lastFindManyArgs.skip, 10);
  assert.equal(lastFindManyArgs.take, 10);
  assert.equal(lastFindManyArgs.where.classroom.is.gradeLevelId, "grade-1");
  assert.deepEqual(lastFindManyArgs.where.OR, [
    { nisn: { contains: "Alya" } },
    { name: { contains: "Alya", mode: "insensitive" } },
  ]);
});

test("POST validates NISN, duplicate class membership, archived classes, and creates a student", async () => {
  reset();
  const [collection] = await routeModules;
  const invalid = await collection.POST(await request("POST", "http://localhost/api/admin/students", "ADMIN", { classroomId: "class-1", nisn: "123", name: "Alya" }));
  assert.equal(invalid.status, 400);

  const duplicate = await collection.POST(await request("POST", "http://localhost/api/admin/students", "ADMIN", { classroomId: "class-1", nisn: "1234567890", name: "Alya lain" }));
  assert.equal(duplicate.status, 409);

  const archived = await collection.POST(await request("POST", "http://localhost/api/admin/students", "ADMIN", { classroomId: "class-archived", nisn: "2222222222", name: "Nisa Putri" }));
  assert.equal(archived.status, 409);

  const created = await collection.POST(await request("POST", "http://localhost/api/admin/students", "ADMIN", { classroomId: "class-2", nisn: "2222222222", name: " Nisa Putri " }));
  const body = await responseBody(created);
  assert.equal(created.status, 201);
  assert.equal(body.data.name, "Nisa Putri");
  assert.equal(body.data.classroomName, "X-2");
  assert.equal(students.length, 2);
});

test("PUT edits and moves a student, rejects duplicate NISN, and returns 404 for missing records", async () => {
  reset();
  students.push({ id: "student-2", classroomId: "class-2", nisn: "9999999999", name: "Bima", createdAt: new Date(), updatedAt: new Date() });
  const [, item] = await routeModules;

  const conflict = await item.PUT(await request("PUT", "http://localhost/api/admin/students/student-1", "ADMIN", { classroomId: "class-2", nisn: "9999999999" }), { params: Promise.resolve({ id: "student-1" }) });
  assert.equal(conflict.status, 409);

  const update = await item.PUT(await request("PUT", "http://localhost/api/admin/students/student-1", "ADMIN", { classroomId: "class-2", name: "Alya Rahma" }), { params: Promise.resolve({ id: "student-1" }) });
  const body = await responseBody(update);
  assert.equal(update.status, 200);
  assert.equal(body.data.classroomId, "class-2");
  assert.equal(body.data.name, "Alya Rahma");

  const missing = await item.PUT(await request("PUT", "http://localhost/api/admin/students/missing", "ADMIN", { name: "Nama Baru" }), { params: Promise.resolve({ id: "missing" }) });
  assert.equal(missing.status, 404);
});

test("DELETE removes only the requested student record", async () => {
  reset();
  const [, item] = await routeModules;
  const response = await item.DELETE(await request("DELETE", "http://localhost/api/admin/students/student-1", "ADMIN"), { params: Promise.resolve({ id: "student-1" }) });
  assert.equal(response.status, 200);
  assert.deepEqual(await responseBody(response), { success: true, data: { deleted: true } });
  assert.equal(students.length, 0);
});

test("ADMIN can import valid roster rows and download the class template", async () => {
  reset();
  const [, , roster, template] = await routeModules;
  const saved = await roster.PUT(await request("PUT", "http://localhost/api/academic/classrooms/class-1/students", "ADMIN", {
    students: [
      { nisn: "1234567890", name: "Alya Rahma" },
      { nisn: "2222222222", name: "Citra Lestari" },
    ],
  }), { params: Promise.resolve({ id: "class-1" }) });
  const savedBody = await responseBody(saved);
  assert.equal(saved.status, 200);
  assert.deepEqual(savedBody.data, { saved: 2, added: 1, updated: 1 });
  assert.equal(students.find(student => student.nisn === "1234567890")?.name, "Alya Rahma");

  const downloaded = await template.GET(await request("GET", "http://localhost/api/academic/classrooms/class-1/students/template", "ADMIN"), { params: Promise.resolve({ id: "class-1" }) });
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get("content-type") || "", /spreadsheetml\.sheet/);
  assert.match(downloaded.headers.get("content-disposition") || "", /template_siswa_X-1\.xlsx/);
});

test("class roster Excel preview enforces the 5 MB file limit", async () => {
  reset();
  const [, , roster] = await routeModules;
  const form = new FormData();
  form.set("file", new File([new Uint8Array(5 * 1024 * 1024 + 1)], "roster.xlsx"));
  const req = await request("POST", "http://localhost/api/academic/classrooms/class-1/students", "ADMIN", undefined, form);
  const response = await roster.POST(req, { params: Promise.resolve({ id: "class-1" }) });
  assert.equal(response.status, 413);
  assert.equal((await responseBody(response)).error?.code, "FILE_TOO_LARGE");
});

test("class roster Excel preview rejects more than 5,000 valid rows and accepts valid template rows", async () => {
  reset();
  const [, , roster] = await routeModules;
  const makeWorkbookFile = async (rowCount: number) => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Daftar Siswa");
    sheet.addRow(["NISN", "Nama"]);
    for (let index = 1; index <= rowCount; index++) sheet.addRow([String(index).padStart(10, "0"), `Siswa ${index}`]);
    const bytes = await workbook.xlsx.writeBuffer();
    return new File([bytes], "roster.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  };

  const validForm = new FormData();
  validForm.set("file", await makeWorkbookFile(2));
  const validResponse = await roster.POST(await request("POST", "http://localhost/api/academic/classrooms/class-1/students", "ADMIN", undefined, validForm), { params: Promise.resolve({ id: "class-1" }) });
  const validBody = await responseBody(validResponse);
  assert.equal(validResponse.status, 200);
  assert.equal(validBody.data.validCount, 2);

  const oversizedRowsForm = new FormData();
  oversizedRowsForm.set("file", await makeWorkbookFile(5001));
  const oversizedRowsResponse = await roster.POST(await request("POST", "http://localhost/api/academic/classrooms/class-1/students", "ADMIN", undefined, oversizedRowsForm), { params: Promise.resolve({ id: "class-1" }) });
  assert.equal(oversizedRowsResponse.status, 400);
  assert.equal((await responseBody(oversizedRowsResponse)).error?.code, "ROW_LIMIT_EXCEEDED");
});

test("classroom list includes student counts for the database page selectors", async () => {
  reset();
  const [, , , , classrooms] = await routeModules;
  const response = await classrooms.GET(await request("GET", "http://localhost/api/academic/classrooms", "ADMIN"));
  const body = await responseBody(response);
  assert.equal(response.status, 200);
  assert.equal(body.data[0]._count.students, 1);
  assert.equal(lastClassroomFindManyArgs.include._count.select.students, true);
});

test("bulk creation saves students across classes and preserves existing roster entries", async () => {
  reset();
  const [collection] = await routeModules;
  const rows = [
    { classroomId: "class-1", nisn: "1234567890", name: "Nama pengganti" },
    { classroomId: "class-1", nisn: "0123456789", name: "Siswa baru" },
    { classroomId: "class-2", nisn: "1234567890", name: "Siswa kelas lain" },
  ];
  const url = "http://localhost/api/admin/students";
  const invalidDestination = await collection.POST(await request("POST", url, "ADMIN", { students: [...rows, { ...rows[0], classroomId: "class-archived" }] }));
  assert.equal(invalidDestination.status, 409);
  assert.equal(students.length, 1);

  const response = await collection.POST(await request("POST", url, "ADMIN", { students: rows }));
  assert.equal(response.status, 201);
  assert.deepEqual((await responseBody(response)).data, { added: 2, skipped: 1 });
  assert.equal(students[0].name, "Alya Putri");
  assert.equal(students[1].nisn, "0123456789");
});
