import { timingSafeEqual } from "node:crypto";

// Whether the request carries `Authorization: Bearer <CRON_SECRET>`. An unset secret authorizes
// nobody.
export function hasCronSecret(request: Request) {
  const expected = process.env.CRON_SECRET ? `Bearer ${process.env.CRON_SECRET}` : "";
  const actual = request.headers.get("authorization") ?? "";
  return (
    expected !== "" &&
    Buffer.byteLength(actual) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}
