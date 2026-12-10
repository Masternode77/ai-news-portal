import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SITE_VERIFICATION,
  invalidVerificationFields,
  verificationMeta,
  verificationRobotsLines,
  type SiteVerification,
} from "../src/lib/site-verification.ts";

const none: SiteVerification = { google: "", naver: "", daum: "" };

test("shipped ownership tokens are empty or well-formed (a typo would silently drop the tag)", () => {
  assert.deepEqual(invalidVerificationFields(SITE_VERIFICATION), []);
});

test("verificationMeta renders google then naver, and nothing for empty values", () => {
  assert.deepEqual(verificationMeta(none), []);
  assert.deepEqual(verificationMeta({ ...none, google: "AbC-12_xyz789", naver: "0123456789abcdef0123" }), [
    { name: "google-site-verification", content: "AbC-12_xyz789" },
    { name: "naver-site-verification", content: "0123456789abcdef0123" },
  ]);
});

test("malformed tokens are dropped at render time and reported by invalidVerificationFields", () => {
  const bad: SiteVerification = { google: 'x" onload="alert(1)', naver: "short", daum: "DaumWebMasterTool:missing-hash-prefix" };
  assert.deepEqual(verificationMeta(bad), []);
  assert.deepEqual(verificationRobotsLines(bad), []);
  assert.deepEqual(invalidVerificationFields(bad), ["google", "naver", "daum"]);
});

test("verificationRobotsLines passes the Daum line through as issued, single-line only", () => {
  assert.deepEqual(verificationRobotsLines(none), []);
  assert.deepEqual(verificationRobotsLines({ ...none, daum: "#DaumWebMasterTool:0123abcd:pin42" }), ["#DaumWebMasterTool:0123abcd:pin42"]);
  assert.deepEqual(verificationRobotsLines({ ...none, daum: "#DaumWebMasterTool:a\nDisallow: /" }), []);
});
