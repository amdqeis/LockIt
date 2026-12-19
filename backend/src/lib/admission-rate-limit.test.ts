import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAdmissionIdentity, checkAdmissionNetwork, recordAdmissionFailure } from "./admission-rate-limit";
import { errorResponse } from "./response";
import { CLIENT_IP_HEADER, getClientIp, resolveClientIp } from "./rate-limit";

test("shared network refills admission capacity independently for each endpoint", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const ip = "192.0.2.31";
  for (let i = 0; i < 160; i++) {
    assert.equal(checkAdmissionNetwork(ip, "validate"), null);
    assert.equal(checkAdmissionNetwork(ip, "join"), null);
    assert.equal(checkAdmissionIdentity(`student:${ip}|${i}`, "join"), null);
  }
  const blocked = checkAdmissionNetwork(ip, "join");
  assert.equal(blocked?.status, 429);
  assert.equal(blocked?.headers.get("ratelimit-limit"), "160");
  assert.deepEqual((await blocked?.json()).error.details, { retryAfter: 1, reason: "network" });
  now += 1000;
  for (let i = 0; i < 80; i++) assert.equal(checkAdmissionNetwork(ip, "join"), null);
  assert.equal(checkAdmissionNetwork(ip, "join")?.status, 429);
  assert.equal(checkAdmissionNetwork(ip, "validate"), null);
});

test("only invalid inputs consume the failed quota shared across admission endpoints", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const ip = "192.0.2.32";
  for (let i = 0; i < 20; i++) {
    assert.equal(checkAdmissionNetwork(ip, "join"), null);
    assert.equal(checkAdmissionNetwork(ip, "validate"), null);
    const invalid = errorResponse("EXAM_NOT_FOUND", "Invalid code", 404);
    assert.equal(recordAdmissionFailure(ip, invalid), invalid);
  }

  const blocked = checkAdmissionNetwork(ip, "validate");
  assert.equal(blocked?.status, 429);
  assert.equal(blocked?.headers.get("retry-after"), "300");
  assert.equal(blocked?.headers.get("ratelimit-limit"), "20");
  assert.equal(blocked?.headers.get("ratelimit-remaining"), "0");
  assert.equal(blocked?.headers.get("ratelimit-reset"), "300");
  assert.deepEqual((await blocked?.json()).error.details, { retryAfter: 300, reason: "failed" });

  now += 300_000;
  assert.equal(checkAdmissionNetwork(ip, "validate"), null);
});

test("device bursts return a distinct error and do not block other identities", async () => {
  const key = "browser:test-device";
  for (let i = 0; i < 8; i++) assert.equal(checkAdmissionIdentity(key, "join"), null);
  const blocked = checkAdmissionIdentity(key, "join");
  assert.equal(blocked?.status, 429);
  assert.equal(blocked?.headers.get("ratelimit-limit"), "8");
  assert.equal((await blocked?.json()).error.details.reason, "identity");
  assert.equal(checkAdmissionIdentity("browser:other-test-device", "join"), null);
  assert.equal(checkAdmissionIdentity(key, "validate"), null);
});

test("client IP resolution consumes only the configured trusted proxy hops", () => {
  const peer = "::ffff:172.19.0.2";
  const chain = "203.0.113.5, 198.51.100.14, 172.19.0.3";
  assert.equal(resolveClientIp(chain, peer, 2), "198.51.100.14");
  assert.equal(resolveClientIp(chain, peer, 0), "172.19.0.2");
  assert.equal(resolveClientIp("198.51.100.14, invalid", peer, 1), "172.19.0.2");
  assert.equal(resolveClientIp("198.51.100.14", peer, 2), "172.19.0.2");
  assert.equal(resolveClientIp("2001:DB8:0000:0000::0012", peer, 1), "2001:db8::12");
  assert.equal(resolveClientIp(undefined, "fe80::abcd%eth0", 0), "fe80::abcd");
  assert.equal(getClientIp(new Headers({ "x-forwarded-for": "198.51.100.14" })), "127.0.0.1");
  assert.equal(getClientIp(new Headers({ [CLIENT_IP_HEADER]: "198.51.100.14" })), "198.51.100.14");
});
