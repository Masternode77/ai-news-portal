import type { APIRoute } from "astro";
import { siteIndexable } from "../lib/repo.ts";
import { robotsTxt } from "../lib/feeds.ts";
import { verificationRobotsLines } from "../lib/site-verification.ts";

export const GET: APIRoute = () =>
  new Response(robotsTxt(siteIndexable(), verificationRobotsLines()), { headers: { "content-type": "text/plain; charset=utf-8" } });
