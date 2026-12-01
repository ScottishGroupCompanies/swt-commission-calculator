import { handleRead, methodNotAllowed, repSummary } from "@/lib/read-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params?: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] || "";
  return value || "";
}

export function GET(request: Request, context: Context) {
  const params = new URL(request.url).searchParams;
  return handleRead(request, async () => {
    const routeParams = context.params ? await context.params : {};
    return repSummary(one(routeParams.rep), params);
  });
}

export function POST() {
  return methodNotAllowed();
}

export function PUT() {
  return methodNotAllowed();
}

export function PATCH() {
  return methodNotAllowed();
}

export function DELETE() {
  return methodNotAllowed();
}
