import { handleRead, methodNotAllowed, validateFromRequest } from "@/lib/read-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleRead(request, () => validateFromRequest(request, null));
}

export async function POST(request: Request) {
  const raw = await request.text();
  return handleRead(request, () => validateFromRequest(request, raw));
}

export function PUT() {
  return methodNotAllowed("GET, POST");
}

export function PATCH() {
  return methodNotAllowed("GET, POST");
}

export function DELETE() {
  return methodNotAllowed("GET, POST");
}
