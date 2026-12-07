/**
 * Paid or branded posts (Josh 2026-12-07). Trade media mix sponsored articles into their news feeds (DCNN serves
 * them under `/sponsored/`); the live RSS adapter skips such an entry at ingest with the reason `sponsored`, so it
 * takes no item slot, no pool place and never reaches scoring. The lists are `ingest.sponsored` in
 * `config/pipeline.yaml`; any one signal is enough.
 */
import type { SponsoredRule } from "@cc/shared";

/** Lower case, `-`, `_` and whitespace runs read as one space: `Branded-Content` = `branded content`. */
function key(value: string): string {
  return value.toLowerCase().replace(/[-_\s]+/g, " ").trim();
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * What marks the entry as sponsored (`path:<segment>`, `slug:<prefix>`, `category:<label>` or `title:<prefix>`), or
 * null. Path segments and categories match whole values, so `/sponsorship-news/` or a category "Sponsorships" do
 * not; a slug prefix needs a following word (`partner-content-a-story`, not `partner-contentious`).
 */
export function sponsoredMarker(url: URL, categories: readonly string[], title: string, rule: SponsoredRule): string | null {
  if (rule.path_segments.length > 0 || rule.slug_prefixes.length > 0) {
    const segments = new Set(rule.path_segments.map(key));
    const prefixes = rule.slug_prefixes.map((prefix) => ({ prefix, head: `${key(prefix)} ` }));
    for (const segment of url.pathname.split("/")) {
      if (!segment) continue;
      const value = key(decodeSegment(segment));
      if (segments.has(value)) return `path:${segment}`;
      const slug = prefixes.find((p) => value.startsWith(p.head));
      if (slug) return `slug:${slug.prefix}`;
    }
  }
  if (rule.categories.length > 0) {
    const labels = new Set(rule.categories.map(key));
    for (const category of categories) if (labels.has(key(category))) return `category:${category}`;
  }
  const head = title.trimStart().toLowerCase();
  for (const prefix of rule.title_prefixes) if (head.startsWith(prefix.toLowerCase())) return `title:${prefix}`;
  return null;
}
