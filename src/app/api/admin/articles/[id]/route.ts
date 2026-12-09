export const runtime = "edge";

export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { createPool } from "@/lib/db";

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string    }> }
) {
  let pool;
  try {
    pool = createPool();
    const { id  } = await params;
    const body = (await request.json()) as any;
    const { contentText, contentJson, contentHtml, title, chapter, section } = body;

    const cJsonStr = typeof contentJson === 'string' ? contentJson : (contentJson ? JSON.stringify(contentJson) : "{}");
    
    // 1. 현재 조항 내용 조회 (수정 전)
    const oldArtRes = await pool.query(
      `SELECT * FROM "Article" WHERE id = $1`,
      [id]
    );
    const oldArt = oldArtRes.rows[0];
    if (!oldArt) {
      return NextResponse.json({ error: "수정할 조항을 DB에서 찾을 수 없습니다." }, { status: 404 });
    }

    // 2. 과거 내용을 보존하기 위해 ArticleComparison 테이블의 note 필드 활용
    await pool.query(
      `INSERT INTO "ArticleComparison" (id, "revisionId", "beforeArticleId", "afterArticleId", note, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
      [crypto.randomUUID(), oldArt.revisionId, null, id, `[단순오타수정전본문]${oldArt.contentHtml ? oldArt.contentHtml : oldArt.contentText}`]
    );

    const newText = contentText !== undefined ? contentText : oldArt.contentText;
    let finalJsonStr = cJsonStr;
    // 클라이언트 캐시 등으로 contentText만 변경되고 contentJson이 수정 전 값 그대로 들어온 경우 자동 동기화
    if (
      contentText !== undefined &&
      oldArt.contentText !== newText &&
      (!contentJson || cJsonStr === oldArt.contentJson)
    ) {
      finalJsonStr = JSON.stringify({ paragraphs: [newText] });
    }

    let newHtml = contentHtml !== undefined ? contentHtml : oldArt.contentHtml;
    if (
      contentHtml === undefined &&
      contentText !== undefined &&
      oldArt.contentText !== newText
    ) {
      const isHtmlContent = /<(table|p|div|br|ul|ol|li|span|strong|em)\b/i.test(newText || "");
      newHtml = isHtmlContent ? newText : null;
    }

    // 3. 본래 조항(Article) 덮어쓰기 업데이트
    await pool.query(
      `UPDATE "Article" SET "contentText" = $1, "contentJson" = $2, "contentHtml" = $7, title = COALESCE($4, title), chapter = COALESCE($5, chapter), section = COALESCE($6, section), "updatedAt" = NOW() WHERE id = $3`,
      [newText, finalJsonStr, id, title || null, chapter || null, section || null, newHtml]
    );

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error("[Admin Article API Error]:", error);
    return NextResponse.json({ error: error.message || "Internal Server Error" }, { status: 400 });
  } finally {
    if (pool) await pool.end();
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string    }> }
) {
  let pool;
  try {
    pool = createPool();
    const { id  } = await params;
    
    // 단순오타수정 연혁 조회 (note 필드에 저장된 텍스트 파싱)
    const historyRes = await pool.query(
      `SELECT id, "createdAt", note
       FROM "ArticleComparison"
       WHERE "afterArticleId" = $1 AND note LIKE '[단순오타수정전본문]%'
       ORDER BY "createdAt" DESC`,
      [id]
    );

    const history = historyRes.rows.map((row: any) => ({
      id: row.id,
      createdAt: row.createdAt,
      beforeText: row.note.replace('[단순오타수정전본문]', '')
    }));

    return NextResponse.json({ history });
  } catch (error: any) {
    console.error("[Admin Article History API Error]:", error);
    return NextResponse.json({ error: error.message || "Internal Server Error" }, { status: 400 });
  } finally {
    if (pool) await pool.end();
  }
}
