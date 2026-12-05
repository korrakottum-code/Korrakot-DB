import { NextRequest, NextResponse, after } from "next/server";
import { requireExternalApiAuth } from "@/lib/external-auth";
import { consumeApiRateLimit } from "@/lib/rate-limit";
import { validateExternalDateRangeQuery } from "@/lib/request-validation";
import { fetchAccounts } from "@/lib/meta";
import { dedupeAccounts, dedupeInsights } from "@/lib/dedupe";
import { deleteServerCache, getServerCache } from "@/lib/server-cache";
import {
  getEffectiveSettlingWindow,
  logSyncError,
  readInsightRows,
  recentWindowState,
  splitDateRange,
} from "@/lib/insights-store";
import { syncRange } from "@/lib/insights-sync";
import { parseAdName } from "@/lib/parser";
import { hydrateParserConfig } from "@/lib/parser-config-store";
import { AD_METRIC_SORTS, aggregateAdMetrics, type AdMetricSort } from "@/lib/ad-metrics";

/**
 * API สำหรับระบบภายนอก (แงว บอทไลน์ทีม marketing) ดึงผลโฆษณา **รายแอด**
 * — ต่างจาก branch-metrics ที่รวมเป็นรายสาขา ใช้ตอบว่าแอดตัวไหนได้คนทักคุ้ม / แพงสุด
 *
 * GET /api/external/ad-metrics?since=2026-11-01&until=2026-11-30[&branch=NMA][&sortBy=cpi][&limit=20][&minSpend=500]
 * Header: Authorization: Bearer <EXTERNAL_API_KEY | EXTERNAL_API_KEY_NGAEW>   (คีย์เดียวกับ ads-spend)
 *
 * → { since, until, currency: "THB", asOf, sortBy, totalAds, totals,
 *     ads: [ { adId, adName, campaignId, branchCode, branch, service, serviceCode, days, ...metrics } ] }
 *
 * sortBy: spend (ค่าเริ่ม) | inbox | cpi (แพงสุดก่อน) | pctDepth3 (คุยจริงมากสุดก่อน)
 * minSpend ใช้กับ cpi/pctDepth3 กันแอดงบน้อยที่บังเอิญได้คนทักขึ้นอันดับ (ค่าเริ่ม 0)
 * นับทุกแอด ไม่ตัดเพจหลัก/IG เหมือน branch-metrics ผู้เรียกกรองด้วย branch เอง
 *
 * ความสดและการ sync เหมือน branch-metrics ทุกอย่าง (Postgres ก่อน, Meta เบื้องหลังไม่เกินชั่วโมงละครั้ง)
 * เป็น read-only ทั้งหมด ไม่มีคำสั่งแก้แคมเปญหรือเปลี่ยนงบใน Meta
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const HOUR_MS = 60 * 60 * 1000;
const CACHE_TTL_MS = HOUR_MS;
const CACHE_STALE_TTL_MS = 6 * HOUR_MS;
const RECENT_SYNC_MAX_AGE_MS = HOUR_MS;
const ACCOUNTS_CACHE_TTL_MS = 10 * 60 * 1000;
const ACCOUNTS_STALE_TTL_MS = 24 * 60 * 60 * 1000;

export async function GET(req: NextRequest) {
  const denied = requireExternalApiAuth(req);
  if (denied) return denied;

  const rate = consumeApiRateLimit(req.headers, "external-ad-metrics", 120, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "เรียกข้อมูลบ่อยเกินไป" },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
    );
  }

  const validation = validateExternalDateRangeQuery(req.nextUrl.searchParams);
  if (!validation.ok) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }
  const { since, until } = validation.value;

  const params = req.nextUrl.searchParams;
  const sortParam = params.get("sortBy") ?? "spend";
  if (!AD_METRIC_SORTS.includes(sortParam as AdMetricSort)) {
    return NextResponse.json({ error: `sortBy รองรับ ${AD_METRIC_SORTS.join(", ")}` }, { status: 400 });
  }
  const sortBy = sortParam as AdMetricSort;
  const branch = (params.get("branch") ?? "").trim();
  if (branch && !/^[A-Za-z0-9_-]{1,20}$/.test(branch)) {
    return NextResponse.json({ error: "branch ต้องเป็นรหัสสาขา เช่น NMA" }, { status: 400 });
  }
  const limit = Number(params.get("limit") ?? 50);
  const minSpend = Number(params.get("minSpend") ?? 0);
  if (!Number.isFinite(limit) || !Number.isFinite(minSpend) || minSpend < 0) {
    return NextResponse.json({ error: "limit และ minSpend ต้องเป็นตัวเลข" }, { status: 400 });
  }

  const tokens = [
    process.env.META_ACCESS_TOKEN,
    process.env.META_ACCESS_TOKEN_2,
    process.env.META_ACCESS_TOKEN_3,
  ].filter(Boolean) as string[];

  if (tokens.length === 0) {
    return NextResponse.json({ error: "No META_ACCESS_TOKEN configured" }, { status: 500 });
  }

  try {
    const asOf = new Date();

    // ใช้ branch map ชุดเดียวกับหน้าเว็บภายใน (DB > branch-config.json > hardcode)
    await hydrateParserConfig();

    const accountResults = await Promise.all(
      tokens.map((token, tokenIndex) =>
        getServerCache(`accounts:${tokenIndex}`, ACCOUNTS_CACHE_TTL_MS, () => fetchAccounts(token), false, {
          staleTtlMs: ACCOUNTS_STALE_TTL_MS,
        })
      )
    );
    const accounts = dedupeAccounts(accountResults.flatMap((r) => r.value.accounts));
    const accountIds = accounts.map((a) => a.id);

    const settlingWindowDays = await getEffectiveSettlingWindow();
    const { recentDates } = splitDateRange(since, until, asOf, settlingWindowDays);
    const recentState = await recentWindowState(accountIds, recentDates, RECENT_SYNC_MAX_AGE_MS);
    const deferSync = recentState.covered && !recentState.fresh;

    // เก็บแถวรายแอดก่อนกรอง/เรียง ต่อช่วงวันที่ ผู้เรียกเปลี่ยน sortBy/branch ได้โดยไม่ต้องอ่านฐานซ้ำ
    const cacheKey = `external-ad-metrics:${since}:${until}`;

    if (deferSync) {
      after(async () => {
        try {
          await Promise.all(
            tokens.map((token) => syncRange(token, accountIds, since, until, asOf, { settlingWindowDays }))
          );
          deleteServerCache(cacheKey);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn("[external-ad-metrics background-sync] failed:", message);
          await logSyncError(`external-ad-metrics ${since}..${until}`, message);
        }
      });
    }

    const cached = await getServerCache(
      cacheKey,
      CACHE_TTL_MS,
      async () => {
        await Promise.all(
          tokens.map((token) =>
            syncRange(token, accountIds, since, until, asOf, { skipRecent: deferSync, settlingWindowDays })
          )
        );
        const stored = dedupeInsights(await readInsightRows(accountIds, since, until));
        return stored.map((row) => ({
          adId: row.adId,
          adName: row.adName,
          campaignId: row.campaignId,
          parsed: parseAdName(row.adName),
          spend: row.spend,
          impressions: row.impressions,
          reach: row.reach,
          clicks: row.clicks,
          inbox: row.inbox,
          depth3: row.depth3,
          leads: row.leads,
        }));
      },
      false,
      { staleTtlMs: CACHE_STALE_TTL_MS }
    );

    return NextResponse.json(
      {
        since,
        until,
        currency: "THB",
        asOf: asOf.toISOString(),
        sortBy,
        ...aggregateAdMetrics(cached.value, { branchCode: branch, sortBy, limit, minSpend }),
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";
    await logSyncError(`external-ad-metrics ${since}..${until}`, message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
