const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const origin = process.env.EDUQUAS_TEST_FRONTEND_URL || "http://localhost:3000";
const grades = ["X", "XI", "XII", "XL"].map(name => ({ id: "g" + name, name }));
const exams = [
  { id: "late", status: "draft", scheduledStartAt: new Date(Date.now() + 7200000).toISOString() },
  { id: "ended", status: "ended" },
  { id: "draft", status: "draft" },
  { id: "past", status: "draft", scheduledStartAt: new Date(Date.now() - 60000).toISOString() },
  { id: "archived", status: "archived" },
  { id: "active", status: "active" },
  { id: "soon", status: "draft", scheduledStartAt: new Date(Date.now() + 3600000).toISOString() },
].map(exam => ({ ...exam, title: "Ujian " + exam.id }));

function group(grade, room, items) {
  return {
    gradeLevelId: "g" + grade, gradeLevelName: grade, classroomId: room, className: grade + " " + room,
    totalExams: items.length, activeExams: items.filter(e => e.status === "active").length,
    subjects: [{ subjectId: "m", subjectName: "Matematika", exams: items }],
  };
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium", headless: true });
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/**", route => {
      const data = {
        "/api/auth/me": { id: "t1", role: "TEACHER", fullName: "Guru Uji", isActive: true },
        "/api/academic/grade-levels": grades,
        "/api/exams": { items: [], nextCursor: null },
        "/api/exams/groups": { groups: [
          group("X", "A", exams.slice(0, 5)), group("XI", "B", [exams[5]]), group("X", "C", [exams[6]]),
        ] },
      }[new URL(route.request().url()).pathname] || [];
      return route.fulfill({ json: { success: true, data } });
    });
    await page.clock.install();
    await page.goto(origin + "/dashboard/ujian");
    const agenda = page.getByRole("complementary", { name: "Agenda ujian" });
    const choose = name => agenda.getByRole("button", { name, exact: true }).click();
    const active = agenda.getByRole("region", { name: "Berlangsung" });
    const titles = () => agenda.locator("strong").allTextContents();
    const cards = page.locator("button.drilldown-card");
    await agenda.getByText("Ujian active").waitFor();
    await cards.nth(3).waitFor();
    const link = agenda.getByRole("link").first();
    assert.equal(await link.getAttribute("href"), "/dashboard/monitoring?exam=active&gradeLevelId=gXI&classroomId=B");
    assert.equal(await active.getByRole("link").count(), 1);
    assert.equal(await agenda.locator("time").count(), 2);

    for (const width of [1440, 1280, 1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const panel = await agenda.boundingBox();
      const first = await cards.first().boundingBox();
      const second = await cards.nth(1).boundingBox();
      if (width >= 1024) {
        assert(Math.abs(panel.width - first.width) < 1);
        assert(Math.abs(panel.y - first.y) < 1 && panel.x < first.x && second.x > first.x);
      } else {
        assert(panel.y + panel.height <= first.y + 1);
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.equal(await agenda.evaluate(el => el.scrollWidth > el.clientWidth), false);
      assert.deepEqual(await titles(), ["Ujian active", "Ujian soon", "Ujian late"]);
      await choose("X");
      assert.deepEqual(await titles(), ["Ujian soon", "Ujian late"]);
      await choose("XII");
      assert.equal(await agenda.getByText(/Tidak ada ujian/).count(), 2);
      await choose("Semua");
      assert.equal(await cards.count(), 4);
      assert.equal(new URL(page.url()).searchParams.has("gradeLevelId"), false);
      console.log("PASS", width, "panel", Math.round(panel.width), "card", Math.round(first.width));
    }

    exams[6].status = "active";
    exams[5].status = "ended";
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await agenda.getByText("Ujian active").waitFor({ state: "detached", timeout: 5000 });
    assert.deepEqual(await titles(), ["Ujian soon", "Ujian late"]);
    assert.equal(await active.getByRole("link").count(), 1);
    exams[6].status = "ended";
    await page.clock.fastForward(31000);
    await agenda.getByText("Ujian soon").waitFor({ state: "detached", timeout: 5000 });
    assert.deepEqual(await titles(), ["Ujian late"]);
    await cards.first().click();
    await page.locator(".class-box-card").first().waitFor();
    assert.equal(await agenda.count(), 0);
    assert.deepEqual(errors, []);
    console.log("PASS status refresh and grade navigation");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
