import { health, methodNotAllowed } from "@/lib/read-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET() {
  return health();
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
