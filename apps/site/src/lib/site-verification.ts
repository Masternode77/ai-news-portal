// Search-engine ownership proofs (Josh 2026-12-10). Each value is public by design: the engine
// reads it back from the page head or from robots.txt, so it lives here, not in an environment
// variable. Empty means "not registered"; nothing is rendered for an empty or malformed value.
// Only indexable (production) deployments render them — see Base.astro and robots.txt.ts.

export interface SiteVerification {
  /** Google Search Console, URL-prefix property https://www.computecurrent.com/ — HTML tag `content` value. */
  google: string;
  /** Naver Search Advisor — HTML tag `content` value. */
  naver: string;
  /** Daum Webmaster Tool — the robots.txt line exactly as issued (`#DaumWebMasterTool:…`). */
  daum: string;
}

export const SITE_VERIFICATION: SiteVerification = {
  google: "",
  naver: "",
  daum: "",
};

const META_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
const DAUM_LINE = /^#DaumWebMasterTool:[!-~]+$/;

export interface VerificationMeta {
  name: string;
  content: string;
}

/** `<meta>` tags for the page head, in a fixed order; empty or malformed tokens are left out. */
export function verificationMeta(v: SiteVerification = SITE_VERIFICATION): VerificationMeta[] {
  const out: VerificationMeta[] = [];
  if (META_TOKEN.test(v.google)) out.push({ name: "google-site-verification", content: v.google });
  if (META_TOKEN.test(v.naver)) out.push({ name: "naver-site-verification", content: v.naver });
  return out;
}

/** Extra robots.txt lines (the Daum PIN comment), or none. */
export function verificationRobotsLines(v: SiteVerification = SITE_VERIFICATION): string[] {
  return DAUM_LINE.test(v.daum) ? [v.daum] : [];
}

/** Values that are set but would be dropped — a typo the test suite reports before it ships. */
export function invalidVerificationFields(v: SiteVerification = SITE_VERIFICATION): (keyof SiteVerification)[] {
  const bad: (keyof SiteVerification)[] = [];
  if (v.google && !META_TOKEN.test(v.google)) bad.push("google");
  if (v.naver && !META_TOKEN.test(v.naver)) bad.push("naver");
  if (v.daum && !DAUM_LINE.test(v.daum)) bad.push("daum");
  return bad;
}
