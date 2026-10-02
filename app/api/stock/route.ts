import { NextRequest, NextResponse } from "next/server";
import { getStockData } from "@/lib/finance";

export async function GET(request: NextRequest) {
  try {
    const code = request.nextUrl.searchParams.get("code") ?? "";
    const data = await getStockData(code);
    return NextResponse.json(data, { headers: { "Cache-Control": "public, max-age=120, s-maxage=120" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "查询失败，请稍后重试。" }, { status: 400 });
  }
}
