import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicationRow } from "@cc/shared";
import type { PublicationRow as Row } from "@cc/shared";
import {
  byline,
  clip,
  contentLang,
  displayDate,
  displayImage,
  essayFigures,
  excerpt,
  figurePlacement,
  homeSections,
  isSubheading,
  isEssay,
  primaryCategory,
  relatedRows,
  sectionHeading,
  termBlurb,
  textLang,
} from "../src/lib/view.ts";
import { findTerm } from "../src/lib/taxonomy.ts";

let n = 0;
const row = (over: Partial<Row>): Row =>
  PublicationRow.parse({
    id: "7d7f0d6e-3e7e-4a39-9a2e-1b2c3d4e5f60",
    draft_id: null,
    slug: `news/brief${String(n++).padStart(6, "0")}`,
    content_type: "news_brief",
    title: "전력 계통 브리프",
    body: { summary_ko: "요약 문장입니다." },
    image: null,
    sources: [],
    published_at: "2026-10-30T00:00:00+00:00",
    updated_at: "2026-10-30T01:00:00+00:00",
    publisher: "pipeline",
    status: "published",
    legacy_id: null,
    noindex: false,
    tags: ["power", "grid"],
    category: null,
    region: null,
    ...over,
  });

const image = (placeholder: boolean) => ({
  path: placeholder ? "/images/placeholder-brief.svg" : "/generated/articles/x/hero.webp",
  alt: placeholder ? "Compute Current placeholder artwork" : "Substation at dusk",
  provenance: { provider: placeholder ? "placeholder" : "legacy", model: "static", prompt: "", generatedAt: "2026-10-30T00:00:00+00:00" },
  placeholder,
  costUsd: 0,
});

test("language follows the text: Hangul is Korean, everything else English", () => {
  assert.equal(contentLang(row({})), "ko");
  assert.equal(contentLang(row({ title: "Cooling Capacity Should Set the Envelope" })), "en");
  assert.equal(textLang("RFS 일정"), "ko");
  assert.equal(textLang("RFS schedule"), "en");
  // 2026-11-08: a restored English brief quoting its Korean source name showed the "요약" kicker.
  assert.equal(textLang("LS Electric chairman Koo Ja-kyun gave the keynote address on next-generation power grids at the CIRED workshop in Seoul, as reported by 디일렉."), "en", "one Korean word in an English paragraph");
  assert.equal(textLang("Samsung SDS가 경북 구미에서 AI 데이터센터 건설에 착수했다고 Data Center Dynamics가 보도했다."), "ko", "a Korean paragraph with Latin names");
  assert.equal(contentLang(row({ title: "Apple, 메모리 가격 급등에 제조 비용 몇 달 새 $33 billion 증가" })), "ko", "a mixed Korean title");
});

test("a placeholder is never shown as artwork", () => {
  assert.equal(displayImage(row({ image: image(true) })), null);
  assert.equal(displayImage(row({ image: null })), null);
  assert.deepEqual(displayImage(row({ image: image(false) })), { path: "/generated/articles/x/hero.webp", alt: "Substation at dusk" });
});

test("primary category follows taxonomy order and never guesses", () => {
  assert.equal(primaryCategory(row({ tags: ["grid", "cooling"] }))?.slug, "power-grid");
  assert.equal(primaryCategory(row({ tags: [], category: "Cooling" }))?.slug, "cooling");
  assert.equal(primaryCategory(row({ tags: ["saemangeum"], title: "제목" })), null);
});

test("excerpt prefers the deck, then summaries, and clips on a word boundary", () => {
  assert.equal(excerpt(row({ body: { deck: "Deck line.", summary_ko: "요약" } })), "Deck line.");
  assert.equal(excerpt(row({ body: { summary_ko: "첫 문단.\n\n둘째 문단." } })), "첫 문단.");
  assert.equal(excerpt(row({ body: { summary: "First paragraph.\n\nSecond paragraph." } })), "First paragraph.", "the English brief key (ADR-009)");
  assert.equal(excerpt(row({ body: {} })), "");
  assert.equal(clip("alpha beta gamma delta", 15), "alpha beta…");
  assert.equal(clip("short", 12), "short");
});

test("dates are absolute and in KST", () => {
  assert.equal(displayDate("2026-10-31T23:45:00Z"), "Nov 1, 2026", "23:45Z is the next morning in Seoul");
  assert.equal(displayDate("2026-09-16T18:47:02.256Z", "long"), "September 17, 2026");
  assert.equal(displayDate("not-a-date"), "not-a-date");
});

test("bylines: columns and essays are Josh, briefs are the desk with a source count", () => {
  assert.equal(byline(row({ slug: "column/a-2026-10-01" })).name, "Josh Jiwoon Inn");
  assert.equal(byline(row({ content_type: "insight_essay" })).href, "/author/josh-inn/");
  const source = { url: "https://example.com/a", name: "Example", published_at: null };
  assert.equal(byline(row({ sources: [source, source] })).role, "AI-assisted brief · 2 sources");
  assert.equal(byline(row({ sources: [source] })).role, "AI-assisted brief · 1 source");
});

test("section headings follow the section language", () => {
  assert.equal(sectionHeading("why_it_matters_ko", "왜 중요한가", "ko"), "왜 중요한가");
  assert.equal(sectionHeading("why_it_matters", "왜 중요한가", "en"), "Why it matters");
  assert.equal(sectionHeading("summary", "Summary", "en"), "Summary");
  assert.equal(sectionHeading("counterpoint", null, "en"), "Counterpoint");
  assert.equal(sectionHeading("unknown", null, "en"), null);
});

test("home sections never show a row twice and lead with the newest essay", () => {
  const rows = [
    row({ slug: "news/b1" }),
    row({ slug: "column/c1-2026-10-11" }),
    row({ slug: "news/b2" }),
    row({ slug: "column/c2-2026-10-06" }),
    row({ slug: "news/a1", content_type: "legacy_analysis", title: "Analysis" }),
    row({ slug: "column/c3-2026-10-04" }),
  ];
  const home = homeSections(rows);
  assert.equal(home.hero?.slug, "column/c1-2026-10-11");
  assert.deepEqual(
    home.briefs.map((r) => r.slug),
    ["news/b1", "news/b2"],
  );
  assert.deepEqual(
    home.recentColumns.map((r) => r.slug),
    ["column/c2-2026-10-06", "column/c3-2026-10-04"],
  );
  assert.deepEqual(home.columnCards, []);
  assert.deepEqual(
    home.more.map((r) => r.slug),
    ["news/a1"],
  );
  const all = [home.hero, ...home.briefs, ...home.recentColumns, ...home.columnCards, ...home.more].map((r) => r?.slug);
  assert.equal(new Set(all).size, all.length);
  assert.equal(homeSections([row({ slug: "news/only" })]).hero, null, "no essay: no hero");
  assert.ok(isEssay(row({ content_type: "insight_essay" })));
});

test("related rows share the category, exclude the article, and fall back to essays", () => {
  const current = row({ slug: "news/cur", tags: ["grid"] });
  const rows = [current, row({ slug: "news/p1", tags: ["power"] }), row({ slug: "news/c1", tags: ["cooling"] }), row({ slug: "column/e1-2026-10-01", tags: [] })];
  assert.deepEqual(
    relatedRows(rows, current).map((r) => r.slug),
    ["news/p1", "column/e1-2026-10-01"],
  );
});

test("term blurbs exist for every category and fall back by kind", () => {
  assert.match(termBlurb(findTerm("category", "power-grid")!), /Interconnection/);
  assert.equal(termBlurb(findTerm("region", "korea")!), "Publications on AI infrastructure in Korea.");
  assert.equal(termBlurb(findTerm("company", "nvidia")!), "Publications that mention NVIDIA.");
});

test("short unpunctuated lines inside long-form bodies read as subheadings", () => {
  assert.ok(isSubheading("ERCOT exposes the timing risk", "Next paragraph."));
  assert.ok(isSubheading("Bottom Line", "The decision turns on timing."));
  assert.ok(!isSubheading("The decision turns on timing.", "x"), "a sentence");
  assert.ok(!isSubheading("Last line", undefined), "nothing follows");
  assert.ok(!isSubheading("한전은 보강이 끝나기 전까지 접속을 받기 어렵다고 설명했다", "x"), "Korean sentence ending");
  assert.ok(!isSubheading("x".repeat(95), "x"), "too long");
});

// --- The Current inline figures (Josh 2026-12-08: hero + 2 figures a column) ---------------------------------
const fig = (slot: number, over: Record<string, unknown> = {}) => ({
  path: `/media/column/x/figure-${slot}-0123456789.webp`, alt: ` Figure ${slot} `, slot, placeholder: false, costUsd: 0,
  provenance: { provider: "higgsfield", model: "gpt_image_2_6", prompt: "p", generatedAt: "2026-12-09T00:00:00.000Z" }, ...over,
});

test("essayFigures: valid, shown figures in slot order; placeholders, empty paths and junk dropped", () => {
  const body = { article_body: "x", figures: [fig(2), fig(1), fig(3, { placeholder: true }), { path: "/media/y.webp", slot: 4 }, "junk", fig(4, { path: " " })] };
  assert.deepEqual(essayFigures({ body }), [
    { path: "/media/column/x/figure-1-0123456789.webp", alt: "Figure 1", slot: 1 },
    { path: "/media/column/x/figure-2-0123456789.webp", alt: "Figure 2", slot: 2 },
  ]);
  assert.deepEqual(essayFigures({ body: { article_body: "x" } }), []);
  assert.deepEqual(essayFigures({ body: { figures: "nope" } }), []);
});

test("figurePlacement: 5 subheadings, 2 figures → before the 2nd and 4th; a missing slot keeps the other's place", () => {
  const paragraphs = ["Intro.", "First heading", "Text one.", "Second heading", "Text two.", "Third heading", "Text three.", "Fourth heading", "Text four.", "Fifth heading", "Text five."];
  const figures = [{ path: "/a", alt: "a", slot: 1 }, { path: "/b", alt: "b", slot: 2 }];
  const placed = figurePlacement(paragraphs, figures);
  assert.deepEqual([...placed.entries()].map(([index, list]) => [paragraphs[index], list.map((f) => f.slot)]), [["Second heading", [1]], ["Fourth heading", [2]]]);
  const onlySecond = figurePlacement(paragraphs, [figures[1]!]);
  assert.deepEqual([...onlySecond.keys()].map((index) => paragraphs[index]), ["Fourth heading"], "slot 2 stays before the 4th heading while slot 1 is empty");
});

test("figurePlacement: the body's headings win over the shape heuristic; with too few subheadings figures spread by paragraph", () => {
  const paragraphs = ["Intro.", "Is the queue the real constraint?", "Text one.", "Grid terms now set the schedule", "Text two.", "What would change the reading", "Text three."];
  const figures = [{ path: "/a", alt: "a", slot: 1 }, { path: "/b", alt: "b", slot: 2 }];
  const headings = ["Is the queue the real constraint?", "Grid terms now set the schedule", "What would change the reading"];
  const byHeadings = figurePlacement(paragraphs, figures, headings);
  assert.deepEqual([...byHeadings.keys()].map((index) => paragraphs[index]), ["Is the queue the real constraint?", "Grid terms now set the schedule"], "a heading ending in ? is still a heading when the body lists it");
  const flat = ["One.", "Two.", "Three.", "Four.", "Five.", "Six."];
  assert.deepEqual([...figurePlacement(flat, figures).keys()], [2, 4], "no subheadings: thirds of the text");
  assert.equal(figurePlacement([], figures).size, 0);
  assert.equal(figurePlacement(flat, []).size, 0);
});
