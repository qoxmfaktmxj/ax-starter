import { z } from "zod";

const page = z.coerce.number().int().positive().max(100000);

export function receiptPage(request: Request) {
  return page.parse(new URL(request.url).searchParams.get("page") ?? 1);
}
