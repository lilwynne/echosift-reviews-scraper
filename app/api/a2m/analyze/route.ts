import { NextResponse } from "next/server";
import { DEFAULT_A2M_RESOURCE_PATH } from "@/lib/a2m/config";
import { handleA2MResourceRequest } from "@/lib/a2m/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type PostBody = {
  url?: unknown;
  language?: unknown;
};

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const result = await handleA2MResourceRequest({
    paymentProofHeader: request.headers.get("payment-proof"),
    resourceId: DEFAULT_A2M_RESOURCE_PATH,
    url: searchParams.get("url") ?? undefined,
    language: searchParams.get("language") ?? undefined
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers
  });
}

export async function POST(request: Request) {
  const { searchParams } = new URL(request.url);
  const rawBody = await request.text();
  let body: PostBody = {};

  if (rawBody.trim()) {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return NextResponse.json(
          {
            error: {
              code: "INVALID_JSON",
              message: "请求体必须是有效的 JSON 对象。"
            }
          },
          { status: 400, headers: { "Cache-Control": "no-store" } }
        );
      }
      body = parsed as PostBody;
    } catch {
      return NextResponse.json(
        {
          error: {
            code: "INVALID_JSON",
            message: "请求体必须是有效的 JSON。"
          }
        },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
  }

  const result = await handleA2MResourceRequest({
    paymentProofHeader: request.headers.get("payment-proof"),
    resourceId: DEFAULT_A2M_RESOURCE_PATH,
    url: body.url ?? searchParams.get("url") ?? undefined,
    language: body.language ?? searchParams.get("language") ?? undefined
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers
  });
}
