import createClient from "openapi-fetch";
import type { paths } from "./schema";

export const platformApi = createClient<paths>({ cache: "no-store" });
