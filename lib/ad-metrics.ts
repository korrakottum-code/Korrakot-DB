import type { ParsedAdName } from "./parser";
import { sumReportingRows, type ReportingTotals } from "./reporting";

/**
 * รวมผลโฆษณา "รายแอด" สำหรับ API ภายนอก (`/api/external/ad-metrics`)
 *
 * แงว (บอทไลน์ทีม marketing) ต้องตอบผู้บริหารได้ว่าแอดตัวไหนได้คนทักคุ้มสุด / แพงสุด
 * branch-metrics ให้ได้แค่ระดับสาขา จึงเพิ่มระดับแอดตรงนี้ เป็นฟังก์ชันบริสุทธิ์ให้ทดสอบได้โดยไม่ต้องมี Postgres หรือ Meta
 * แถวรายวันของแอดเดียวกันถูกรวมด้วย adId (ชื่อแอดอ่านจาก ad_name_cache ล่าสุด จึงเหมือนกันทุกวัน)
 */

export interface AdMetricInput {
  adId: string;
  adName: string;
  campaignId: string;
  parsed: Pick<ParsedAdName, "branch" | "branchCode" | "service" | "serviceCode" | "isParsed">;
  spend: number;
  impressions: number;
  reach: number;
  clicks: number;
  inbox: number;
  depth3: number;
  leads: number;
}

export interface AdMetricRow extends ReportingTotals {
  adId: string;
  adName: string;
  campaignId: string;
  branchCode: string;
  branch: string;
  service: string;
  serviceCode: string;
  days: number;
}

export const AD_METRIC_SORTS = ["spend", "inbox", "cpi", "pctDepth3"] as const;
export type AdMetricSort = (typeof AD_METRIC_SORTS)[number];

export interface AdMetricsOptions {
  branchCode?: string;
  sortBy?: AdMetricSort;
  limit?: number;
  /** แอดที่งบน้อยกว่านี้ไม่ติดอันดับ cpi/pctDepth3 กันแอดงบ 20 บาทที่บังเอิญได้ 3 แชทขึ้นอันดับหนึ่ง */
  minSpend?: number;
}

export interface AdMetricsResult {
  ads: AdMetricRow[];
  totalAds: number;
  totals: ReportingTotals;
}

export function aggregateAdMetrics(rows: AdMetricInput[], options: AdMetricsOptions = {}): AdMetricsResult {
  const branchFilter = options.branchCode?.trim().toUpperCase() || "";
  const buckets = new Map<string, AdMetricInput[]>();
  for (const row of rows) {
    if (branchFilter && row.parsed.branchCode.trim().toUpperCase() !== branchFilter) continue;
    const key = row.adId || row.adName;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(row);
    else buckets.set(key, [row]);
  }

  const all: AdMetricRow[] = [...buckets.values()].map((list) => {
    const first = list[0];
    return {
      adId: first.adId,
      adName: first.adName,
      campaignId: first.campaignId,
      branchCode: first.parsed.isParsed ? first.parsed.branchCode : "",
      branch: first.parsed.isParsed ? first.parsed.branch : "",
      service: first.parsed.isParsed ? first.parsed.service : "",
      serviceCode: first.parsed.isParsed ? first.parsed.serviceCode : "",
      days: list.length,
      ...sumReportingRows(list),
    };
  });

  const sortBy: AdMetricSort = options.sortBy && AD_METRIC_SORTS.includes(options.sortBy) ? options.sortBy : "spend";
  const minSpend = options.minSpend ?? 0;
  const ranked = sortBy === "spend" || sortBy === "inbox"
    ? all
    : all.filter((a) => a.spend >= minSpend && a[sortBy] !== null);
  ranked.sort((a, b) => (b[sortBy] ?? 0) - (a[sortBy] ?? 0) || b.spend - a.spend);

  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  return { ads: ranked.slice(0, limit), totalAds: all.length, totals: sumReportingRows(all) };
}
