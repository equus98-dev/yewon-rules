export const runtime = "edge";

export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { createPool } from "@/lib/db";

const PUBLIC_CACHE_HEADERS = {
  "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
};

export async function GET(request: Request) {
  let pool: any;
  try {
    pool = createPool();
    const { searchParams } = new URL(request.url);
    const query = (searchParams.get("query") || "").trim();
    const initialSound = searchParams.get("initialSound") || "";
    const announcementNumber = searchParams.get("announcementNumber") || "";
    const enactmentStart = searchParams.get("enactmentStart") || "";
    const enactmentEnd = searchParams.get("enactmentEnd") || "";
    const revisionType = searchParams.get("revisionType") || "";
    const categoryId = searchParams.get("categoryId") || "";
    const departmentId = searchParams.get("departmentId") || "";
    const scope = searchParams.get("scope") || "current";
    const options = searchParams.get("options") || "all";
    const cacheHeaders = searchParams.get("t") ? undefined : PUBLIC_CACHE_HEADERS;

    if (!query) {
      const conditions: string[] = [];
      const values: any[] = [];
      let idx = 1;

      if (scope === "current") {
        conditions.push(`r.status = 'EFFECTIVE'`);
      }
      if (initialSound) {
        conditions.push(`r."initialSound" = $${idx++}`);
        values.push(initialSound);
      }
      if (categoryId) {
        if (categoryId.startsWith("virtual-")) {
          const parentName = categoryId.replace("virtual-", "");
          conditions.push(`c.name LIKE $${idx++}`);
          values.push(`${parentName}%`);
        } else {
          conditions.push(`r."categoryId" = $${idx++}`);
          values.push(categoryId);
        }
      }
      if (departmentId) {
        conditions.push(`r."departmentId" = $${idx++}`);
        values.push(departmentId);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

      const revConds: string[] = [];
      const revValues: any[] = [];
      let revIdx = idx;
      if (announcementNumber) {
        revConds.push(`"announcementNumber" LIKE $${revIdx++}`);
        revValues.push(`%${announcementNumber}%`);
      }
      if (enactmentStart) {
        revConds.push(`"enactmentDate" >= $${revIdx++}`);
        revValues.push(new Date(enactmentStart));
      }
      if (enactmentEnd) {
        revConds.push(`"enactmentDate" <= $${revIdx++}`);
        revValues.push(new Date(enactmentEnd));
      }
      if (revisionType) {
        revConds.push(`"revisionType" = $${revIdx++}`);
        revValues.push(revisionType);
      }

      let finalWhereClause = whereClause;
      if (revConds.length > 0) {
        const revSubQuery = `EXISTS (SELECT 1 FROM "Revision" rev WHERE rev."ruleId" = r.id AND ${revConds.join(" AND ")})`;
        finalWhereClause = conditions.length > 0 ? `${whereClause} AND ${revSubQuery}` : `WHERE ${revSubQuery}`;
      }

      // 1) 규정 기본 정보 조회 (상관 서브쿼리 완전 제거)
      const rulesRes = await pool.query(
        `SELECT
          r.id, r.title, r."ruleNumber", r."initialSound", r.status, r."categoryId", r."departmentId",
          c.name AS "categoryName", d.name AS "departmentName"
         FROM "Rule" r
         LEFT JOIN "Category" c ON r."categoryId" = c.id
         LEFT JOIN "Department" d ON r."departmentId" = d.id
         ${finalWhereClause}
         ORDER BY r.title ASC`,
        [...values, ...revValues]
      );

      if (rulesRes.rows.length === 0) {
        return NextResponse.json([], { headers: cacheHeaders });
      }

      // 2) 규정별 최신 Revision 1회 일괄 조회 (테이블 1회 스캔으로 N+1 제거)
      const latestRevRes = await pool.query(
        `SELECT "ruleId", "versionName", "enactmentDate", "createdAt", "announcementNumber", "revisionType"
         FROM (
           SELECT "ruleId", "versionName", "enactmentDate", "createdAt", "announcementNumber", "revisionType",
                  ROW_NUMBER() OVER (PARTITION BY "ruleId" ORDER BY version DESC) AS rn
           FROM "Revision"
         )
         WHERE rn = 1`
      );
      const revMap = new Map<string, any>();
      for (const rev of latestRevRes.rows) {
        revMap.set(rev.ruleId, rev);
      }

      // 3) 규정 원문 HWP/PDF 첨부파일 1회 일괄 조회
      const attRes = await pool.query(
        `SELECT "ruleId", "fileUrl", "fileType", title
         FROM "Attachment"
         WHERE ("fileType" LIKE '%hwp%' OR title LIKE '%.hwp' OR "fileType" LIKE '%pdf%' OR title LIKE '%.pdf')
           AND title NOT LIKE '%서식%' AND title NOT LIKE '%별표%' AND title NOT LIKE '%별지%'`
      );
      const hwpMap = new Map<string, string>();
      const pdfMap = new Map<string, string>();
      for (const att of attRes.rows) {
        const ft = (att.fileType || "").toLowerCase();
        const tt = (att.title || "").toLowerCase();
        if (!hwpMap.has(att.ruleId) && (ft.includes("hwp") || tt.endsWith(".hwp"))) {
          hwpMap.set(att.ruleId, att.fileUrl);
        }
        if (!pdfMap.has(att.ruleId) && (ft.includes("pdf") || tt.endsWith(".pdf"))) {
          pdfMap.set(att.ruleId, att.fileUrl);
        }
      }

      const mergedRows = rulesRes.rows.map((r: any) => {
        const latestRev = revMap.get(r.id);
        return {
          ...r,
          latestVersionName: latestRev?.versionName || null,
          enactmentDate: latestRev?.enactmentDate || null,
          createdAt: latestRev?.createdAt || null,
          announcementNumber: latestRev?.announcementNumber || null,
          revisionType: latestRev?.revisionType || null,
          hwpUrl: hwpMap.get(r.id) || null,
          pdfUrl: pdfMap.get(r.id) || null,
        };
      });

      const sortedRows = mergedRows.sort((a: any, b: any) => {
        if (!a.ruleNumber && !b.ruleNumber) return 0;
        if (!a.ruleNumber) return 1;
        if (!b.ruleNumber) return -1;
        const partsA = a.ruleNumber.split("-").map(Number);
        const partsB = b.ruleNumber.split("-").map(Number);
        for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
          const valA = partsA[i] || 0;
          const valB = partsB[i] || 0;
          if (valA !== valB) return valA - valB;
        }
        return 0;
      });

      return NextResponse.json(sortedRows, { headers: cacheHeaders });
    }

    const optionList = options.split(",");
    const isAll = optionList.includes("all") || optionList.length === 0;
    const likeQuery = `%${query}%`;

    // 공통 필터 조건 파라미터화
    const buildFilterClause = (startIdx: number) => {
      const conds: string[] = [];
      const params: any[] = [];
      let pIdx = startIdx;
      if (scope === "current") {
        conds.push(`r.status = 'EFFECTIVE'`);
      }
      if (categoryId) {
        if (categoryId.startsWith("virtual-")) {
          conds.push(`c.name LIKE $${pIdx++}`);
          params.push(`${categoryId.replace("virtual-", "")}%`);
        } else {
          conds.push(`r."categoryId" = $${pIdx++}`);
          params.push(categoryId);
        }
      }
      if (departmentId) {
        conds.push(`r."departmentId" = $${pIdx++}`);
        params.push(departmentId);
      }
      return {
        sql: conds.length > 0 ? `AND ${conds.join(" AND ")}` : "",
        params,
      };
    };

    const filter = buildFilterClause(2);

    let titleMatches: any[] = [];
    if (isAll || optionList.includes("title")) {
      const r = await pool.query(
        `WITH latest_rev AS (
          SELECT "ruleId", "versionName", "enactmentDate", "createdAt", "announcementNumber",
                 ROW_NUMBER() OVER (PARTITION BY "ruleId" ORDER BY version DESC) AS rn
          FROM "Revision"
         )
         SELECT
          r.id, r.title, r."ruleNumber", r.status,
          c.name AS "categoryName", d.name AS "departmentName",
          lr."versionName" AS "latestVersionName",
          lr."enactmentDate",
          lr."createdAt",
          lr."announcementNumber"
         FROM "Rule" r
         LEFT JOIN "Category" c ON r."categoryId" = c.id
         LEFT JOIN "Department" d ON r."departmentId" = d.id
         LEFT JOIN latest_rev lr ON lr."ruleId" = r.id AND lr.rn = 1
         WHERE (r.title LIKE $1 OR r."ruleNumber" LIKE $1) ${filter.sql}
         ORDER BY r.title ASC`,
        [likeQuery, ...filter.params]
      );
      titleMatches = r.rows;
    }

    let bodyMatches: any[] = [];
    if (isAll || optionList.includes("body")) {
      const revJoinCond = scope === "current" ? `ON a."revisionId" = rev.id AND rev.rn = 1` : `ON a."revisionId" = rev.id`;
      const r = await pool.query(
        `WITH latest_rev AS (
          SELECT id, "ruleId", "versionName", "enactmentDate", "createdAt",
                 ROW_NUMBER() OVER (PARTITION BY "ruleId" ORDER BY version DESC) AS rn
          FROM "Revision"
         )
         SELECT
          a.id AS "articleId", a."articleNumber", a.title AS "articleTitle", a."contentText",
          r.id, r.title, r."ruleNumber", r.status,
          c.name AS "categoryName", d.name AS "departmentName",
          rev."versionName" AS "latestVersionName", rev."enactmentDate", rev."createdAt"
         FROM "Article" a
         JOIN latest_rev rev ${revJoinCond}
         JOIN "Rule" r ON rev."ruleId" = r.id
         LEFT JOIN "Category" c ON r."categoryId" = c.id
         LEFT JOIN "Department" d ON r."departmentId" = d.id
         WHERE a."contentText" LIKE $1 ${filter.sql}
         ORDER BY a."articleNumber" ASC
         LIMIT 200`,
        [likeQuery, ...filter.params]
      );
      bodyMatches = r.rows.map((art: any) => {
        const text = art.contentText || "";
        const lowerText = text.toLowerCase();
        const lowerQuery = query.toLowerCase();
        const index = lowerText.indexOf(lowerQuery);
        const start = Math.max(0, index - 30);
        const end = Math.min(text.length, index + query.length + 50);
        const snippet = (start > 0 ? "..." : "") + text.substring(start, end) + (end < text.length ? "..." : "");
        return {
          id: art.id,
          title: art.title,
          ruleNumber: art.ruleNumber,
          categoryName: art.categoryName,
          departmentName: art.departmentName,
          articleTitle: `제${art.articleNumber}조 (${art.articleTitle})`,
          snippet,
          enactmentDate: art.enactmentDate,
          latestVersionName: art.latestVersionName,
          createdAt: art.createdAt,
        };
      });
    }

    let attachmentMatches: any[] = [];
    if (isAll || optionList.includes("attachment")) {
      const r = await pool.query(
        `WITH latest_rev AS (
          SELECT "ruleId", "versionName", "enactmentDate", "createdAt",
                 ROW_NUMBER() OVER (PARTITION BY "ruleId" ORDER BY version DESC) AS rn
          FROM "Revision"
         )
         SELECT
          a.id, a.title, a."fileUrl", a."fileType",
          r.id AS "ruleId", r.title AS "ruleTitle", r."ruleNumber",
          c.name AS "categoryName", d.name AS "departmentName",
          lr."versionName" AS "latestVersionName",
          lr."enactmentDate",
          lr."createdAt"
         FROM "Attachment" a
         JOIN "Rule" r ON a."ruleId" = r.id
         LEFT JOIN "Category" c ON r."categoryId" = c.id
         LEFT JOIN "Department" d ON r."departmentId" = d.id
         LEFT JOIN latest_rev lr ON lr."ruleId" = r.id AND lr.rn = 1
         WHERE a.title LIKE $1 ${filter.sql}
         ORDER BY a.title ASC
         LIMIT 200`,
        [likeQuery, ...filter.params]
      );
      attachmentMatches = r.rows;
    }

    const responseData = { isGrouped: true, titleMatches, bodyMatches, attachmentMatches };
    // HWP 특수문자 깨짐(󰂛) 방지 및 불필요한 '개정전문사항' 문구 완벽 제거
    const cleanData = JSON.parse(JSON.stringify(responseData).replace(/󰂛/g, "·").replace(/\s*개정전문사항/g, ""));
    return NextResponse.json(cleanData, { headers: cacheHeaders });
  } catch (error: any) {
    console.error("[Search API Error]:", error);
    return NextResponse.json({ error: error.message || "Internal Server Error" }, { status: 400 });
  } finally {
    if (pool) await pool.end();
  }
}
