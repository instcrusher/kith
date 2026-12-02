import { createFileRoute } from "@tanstack/react-router";

function missingVercelDatabase(): boolean {
  const isVercel = typeof process !== "undefined" &&
    (process.env.VERCEL === "1" || Boolean(process.env.VERCEL_ENV));
  const hasDatabaseUrl = typeof process !== "undefined" && Boolean(process.env.DATABASE_URL?.trim());
  return isVercel && !hasDatabaseUrl;
}

const handle = async ({ request }: { request: Request }): Promise<Response> => {
  // Guard before importing the DB-backed signaling module. That module's local
  // PGLite fallback is for dev only; Vercel must never boot it without Postgres.
  if (missingVercelDatabase()) {
    return new Response(JSON.stringify({
      error: "database_not_configured",
      message: "The signaling database is not configured for this deployment.",
    }), {
      status: 503,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  const { handleSignaling } = await import("@/lib/multiplayer/signaling.server");
  return handleSignaling(request);
};

export const Route = createFileRoute("/api/rtc")({
  server: { handlers: { GET: handle, POST: handle } },
});
