import { test } from "node:test";
import assert from "node:assert/strict";
import { buildEewHeadline } from "../src/utils/eewHeadline";
import { APP_CHANGELOG } from "../src/utils/changelog";

test("警報・第3報・発表時刻・続報ありを文字で出す", () => {
  const h = buildEewHeadline({
    isWarn: true,
    serial: 3,
    isFinal: false,
    issueTime: "2026/12/27 18:01:14",
  });
  assert.equal(h.kindLabel, "緊急地震速報（警報）");
  assert.equal(h.reportLabel, "第3報");
  assert.equal(h.issueTimeLabel, "発表 18:01:14");
  assert.equal(h.followUpLabel, "続報が出る場合があります");
});

test("予報・最終報は報数と最終報を併記する", () => {
  const h = buildEewHeadline({ isWarn: false, serial: "5", isFinal: true, issueTime: "07:58:42" });
  assert.equal(h.kindLabel, "緊急地震速報（予報）");
  assert.equal(h.reportLabel, "第5報（最終報）");
  assert.match(h.followUpLabel, /最終報/);
});

test("区分が未確定なら予報と断定しない", () => {
  const h = buildEewHeadline({ serial: 1, issueTime: "2026-12-27T09:00:00.000Z" });
  assert.equal(h.kindLabel, "緊急地震速報（区分不明）");
  assert.equal(h.issueTimeLabel, "発表 18:00:00");
});

test("取消と時刻不明をそのまま出す", () => {
  const h = buildEewHeadline({ isWarn: true, cancelled: true, serial: 2, issueTime: "不明" });
  assert.equal(h.kindLabel, "緊急地震速報（取消）");
  assert.equal(h.reportLabel, "取消");
  assert.equal(h.issueTimeLabel, "発表時刻不明");
  assert.equal(h.followUpLabel, "取り消し済みです");
});

test("不正な報数・時刻は断定しない", () => {
  const h = buildEewHeadline({ isWarn: false, serial: "abc", issueTime: "25:99:99" });
  assert.equal(h.reportLabel, "報数不明");
  assert.equal(h.issueTimeLabel, "発表時刻不明");
});

test("更新履歴は新しい版が先頭で、項目が空でない", () => {
  assert.equal(APP_CHANGELOG[0].version, "2.0.2.50");
  for (const entry of APP_CHANGELOG) {
    assert.match(entry.version, /^\d+\.\d+\.\d+\.\d+$/);
    assert.ok(entry.items.length > 0);
    for (const item of entry.items) assert.ok(item.trim().length > 0);
  }
});
