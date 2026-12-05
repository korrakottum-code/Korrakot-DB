import assert from "node:assert/strict";
import test from "node:test";

import { aggregateAdMetrics, type AdMetricInput } from "../lib/ad-metrics.ts";

const row = (adId: string, branchCode: string, values: Partial<AdMetricInput> = {}): AdMetricInput => ({
  adId,
  adName: `${branchCode} ${adId}`,
  campaignId: "c1",
  parsed: { branch: branchCode, branchCode, service: "โบท็อกซ์", serviceCode: "B01", isParsed: true },
  spend: 100,
  impressions: 1000,
  reach: 800,
  clicks: 50,
  inbox: 10,
  depth3: 5,
  leads: 0,
  ...values,
});

test("รวมแถวรายวันของแอดเดียวกัน และนับจำนวนวัน", () => {
  const r = aggregateAdMetrics([row("a1", "NMA"), row("a1", "NMA", { spend: 300, inbox: 30 }), row("a2", "UDN")]);
  assert.equal(r.totalAds, 2);
  const a1 = r.ads.find((a) => a.adId === "a1")!;
  assert.equal(a1.spend, 400);
  assert.equal(a1.inbox, 40);
  assert.equal(a1.days, 2);
  assert.equal(a1.cpi, 10);
  assert.equal(r.totals.spend, 500);
});

test("กรองสาขาได้ ไม่สนตัวพิมพ์", () => {
  const r = aggregateAdMetrics([row("a1", "NMA"), row("a2", "UDN")], { branchCode: "nma" });
  assert.deepEqual(r.ads.map((a) => a.adId), ["a1"]);
  assert.equal(r.totalAds, 1);
});

test("เรียงตามค่าแอดต่อคนทัก แพงสุดก่อน และตัดแอดงบน้อยออกจากอันดับ", () => {
  const r = aggregateAdMetrics(
    [
      row("cheap", "NMA", { spend: 100, inbox: 20 }),
      row("pricey", "NMA", { spend: 500, inbox: 5 }),
      row("tiny", "NMA", { spend: 10, inbox: 0 }),
      row("small", "NMA", { spend: 20, inbox: 1 }),
    ],
    { sortBy: "cpi", minSpend: 50 }
  );
  assert.deepEqual(r.ads.map((a) => a.adId), ["pricey", "cheap"]);
  assert.equal(r.totalAds, 4);
});

test("แอดที่ชื่ออ่านไม่ออกยังนับ แต่ไม่ใส่สาขา", () => {
  const r = aggregateAdMetrics([
    { ...row("x", "???"), parsed: { branch: "", branchCode: "", service: "", serviceCode: "", isParsed: false } },
  ]);
  assert.equal(r.ads[0].branch, "");
  assert.equal(r.ads[0].spend, 100);
});

test("จำกัดจำนวนได้ไม่เกิน 200", () => {
  const rows = Array.from({ length: 250 }, (_, i) => row(`a${i}`, "NMA", { spend: i + 1 }));
  assert.equal(aggregateAdMetrics(rows, { limit: 999 }).ads.length, 200);
  assert.equal(aggregateAdMetrics(rows, { limit: 3 }).ads[0].adId, "a249");
});
