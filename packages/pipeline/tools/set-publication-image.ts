/**
 * set-publication-image — attach a hero image to one published row (3e, Josh 2026-11-17: the first
 * production essay went out with the static placeholder, which the site does not show, and Josh asked for a
 * Higgsfield image on it). Two image sources:
 *
 * - `--path`: a file committed under apps/site/public/generated/articles/<dir>/ like the legacy columns' hero
 *   images and deployed first; the file must exist under --public-dir.
 * - `--source-url` (Josh 2026-11-19 A안: Higgsfield images generated through the Claude connector): an https URL
 *   on an `image.import.allowed_hosts` host. The tool downloads it (no redirects, at most `image.import.max_bytes`,
 *   webp/png/jpeg by magic bytes), uploads it to the project's `image.storage` bucket exactly like a served run
 *   (createSupabaseImageStore, key `<slug>/hero-<sha256:10>.<ext>`) and points the row at `/media/<key>`. The row
 *   is read before anything is uploaded, so a wrong slug leaves no orphan file.
 *
 *   node packages/pipeline/tools/set-publication-image.ts --dry-run|--apply --target staging|production
 *     --slug <slug> (--path /generated/articles/<dir>/hero.webp | --source-url https://<allowed host>/…) --alt <text>
 *     --provider <name> [--model <id>] [--prompt <text>] [--generated-at <ISO>] [--public-dir apps/site/public]
 *     [--slot hero|figure-<n>]
 *   node packages/pipeline/tools/set-publication-image.ts --list-missing --target staging|production [--limit 5]
 *
 * --slot (Josh 2026-12-08: at least three images a The Current column = the hero plus `essay.figures` inline
 * figures, new columns only): `hero` (default) writes `publications.image`; `figure-<n>` (1 ≤ n ≤ essay.figures)
 * writes slot n of `publications.body.figures` on an essay and leaves the rest of the body as it was. The site
 * places figure n before the subheading `figureAnchors` picks, so --list-missing names that section for each
 * empty slot.
 *
 * --dry-run validates the image (ImageResult schema; a --path file must exist; a --source-url is downloaded and
 * checked), reads the row and prints the before/after without uploading or writing. --apply uploads (source-url
 * only), writes `image` on the row matched by slug and reads it back. Only a row that exists is updated; nothing
 * else on it changes. --list-missing prints the newest pipeline essays (rows without a legacy_id) whose image is
 * missing or the placeholder, or (published at or after `essay.figures_since`) with an empty figure slot, with
 * the title, deck, thesis and, per empty slot, the section an image prompt needs; it writes nothing.
 *
 * Writing production is a STOP-THE-LINE approval item: `--target production` with --apply also needs
 * CC_ALLOW_PRODUCTION_PUBLISH=true and uses SUPABASE_PROD_URL / SUPABASE_PROD_SERVICE_ROLE_KEY; staging uses
 * SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (names only; values stay in the environment). Logs go to stderr; stdout
 * is the JSON result only.
 */
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { ImageResult, PublicationFigure, createLogger, figureAnchors, loadPipelineConfig } from "@cc/shared";
import type { DbPort, EssayConfig, ImageImportConfig, ImageStore, Logger, Row, StageContext } from "@cc/shared";
import { SupabaseDb } from "../src/db/supabase.ts";
import type { SupabaseLike } from "../src/ledger/supabase.ts";
import { createSupabaseImageStore, hashedImageKey } from "../src/adapters/image-store/supabase.ts";
import type { SupabaseStorageLike } from "../src/adapters/image-store/supabase.ts";
import { PRODUCTION_ALLOW_ENV, productionAllowed, supabaseEnvFor } from "../src/supabase-env.ts";

export interface ImageInput {
  path: string;
  alt: string;
  provider: string;
  model?: string;
  prompt: string;
  generatedAt: string;
}

export interface ImagePlan {
  slug: string;
  /** `hero` writes `publications.image`; `figure-<n>` writes slot n of `publications.body.figures`. */
  slot: ImageSlot;
  before: unknown;
  after: ImageResult | PublicationFigure;
  /** The row's body as read (figure slots only): the write keeps every other key. */
  body?: Record<string, unknown>;
}

/** Where an image goes on the row: the hero, or an inline figure of an essay (1-based). */
export type ImageSlot = "hero" | `figure-${number}`;

export type ImportMime = "image/webp" | "image/png" | "image/jpeg";

export interface SourceImage {
  url: string;
  bytes: Uint8Array;
  mime: ImportMime;
}

/** The variant every imported hero image is stored under; a figure is stored under its slot name (`figure-2`). */
export const HERO_VARIANT = "hero";

/** The slot for `raw` (`hero` or `figure-<n>`, 1 ≤ n ≤ `figures`); throws IMAGE_SLOT_INVALID. */
export function parseSlot(raw: string, figures: number): ImageSlot {
  if (raw === HERO_VARIANT) return HERO_VARIANT;
  const match = /^figure-([1-9][0-9]*)$/.exec(raw);
  const n = match ? Number(match[1]) : NaN;
  if (!(n >= 1 && n <= figures)) {
    throw new Error(`IMAGE_SLOT_INVALID: --slot ${raw} (hero${figures > 0 ? ` or figure-1…figure-${figures}` : "; essay.figures is 0"})`);
  }
  return `figure-${n}`;
}

/** The figure number of a slot, or null for the hero. */
export function figureNumber(slot: ImageSlot): number | null {
  return slot === HERO_VARIANT ? null : Number(slot.slice("figure-".length));
}

function bodyOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The figures stored on a body, in slot order; entries that are not figures are dropped. */
export function storedFigures(body: unknown): PublicationFigure[] {
  const raw = bodyOf(body)["figures"];
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => PublicationFigure.safeParse(entry))
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []))
    .sort((a, b) => a.slot - b.slot);
}
const ESSAY_CONTENT_TYPE = "insight_essay";
/** Newest essays scanned by --list-missing before the image filter. */
const LIST_SCAN = 50;

/**
 * The ImageResult to store; throws when the path or fields are invalid or a site-relative file is missing.
 * `publicDir` null skips the disk check: a hosted `/media/...` path is proven by its upload, not the checkout.
 */
export function buildImage(input: ImageInput, publicDir: string | null): ImageResult {
  if (input.alt.trim().length === 0) throw new Error("IMAGE_ALT_MISSING: --alt is required (the site renders it as the image's alt text)");
  const image = ImageResult.parse({
    path: input.path,
    alt: input.alt.trim(),
    provenance: { provider: input.provider, ...(input.model ? { model: input.model } : {}), prompt: input.prompt, generatedAt: input.generatedAt },
    placeholder: false,
    costUsd: 0,
  });
  if (image.path.startsWith("/")) {
    if (image.path.includes("..")) throw new Error(`IMAGE_PATH_INVALID: ${image.path}`);
    if (publicDir !== null) {
      const file = resolve(publicDir, `.${image.path}`);
      if (!existsSync(file)) throw new Error(`IMAGE_FILE_MISSING: ${image.path} is not under ${publicDir}; commit and deploy the file before pointing a row at it`);
    }
  }
  return image;
}

/** The parsed URL when it is plain https on an allowed host; throws IMAGE_SOURCE_INVALID / IMAGE_SOURCE_HOST_NOT_ALLOWED. */
export function checkSourceUrl(raw: string, allowedHosts: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("IMAGE_SOURCE_INVALID: --source-url is not a URL");
  }
  if (url.protocol !== "https:") throw new Error("IMAGE_SOURCE_INVALID: --source-url must be https");
  if (url.username || url.password || url.port) throw new Error("IMAGE_SOURCE_INVALID: --source-url must not carry credentials or a port");
  if (!allowedHosts.includes(url.hostname)) {
    throw new Error(`IMAGE_SOURCE_HOST_NOT_ALLOWED: ${url.hostname} is not in image.import.allowed_hosts (${allowedHosts.join(", ") || "none"})`);
  }
  return url;
}

/** The image type by magic bytes (the response's content-type is not trusted), or null. */
export function sniffImageMime(bytes: Uint8Array): ImportMime | null {
  const ascii = (start: number, end: number): string => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 4) === "PNG" && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return null;
}

/** Downloads at most `maxBytes` with redirects refused; throws IMAGE_SOURCE_* codes. */
export async function downloadSourceImage(
  url: URL,
  options: { fetch: typeof globalThis.fetch; maxBytes: number; timeoutMs: number },
): Promise<SourceImage> {
  let response: Response;
  try {
    response = await options.fetch(url, { redirect: "error", signal: AbortSignal.timeout(options.timeoutMs) });
  } catch (error) {
    throw new Error(`IMAGE_SOURCE_FETCH_FAILED: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new Error(`IMAGE_SOURCE_HTTP_${response.status}: ${url.hostname} answered ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    await response.body?.cancel();
    throw new Error(`IMAGE_SOURCE_TOO_LARGE: ${declared} bytes > ${options.maxBytes}`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  if (!reader) throw new Error("IMAGE_SOURCE_EMPTY: no body");
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > options.maxBytes) {
      await reader.cancel();
      throw new Error(`IMAGE_SOURCE_TOO_LARGE: more than ${options.maxBytes} bytes`);
    }
    chunks.push(value);
  }
  if (total === 0) throw new Error("IMAGE_SOURCE_EMPTY: no bytes");
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const mime = sniffImageMime(bytes);
  if (!mime) throw new Error("IMAGE_SOURCE_NOT_IMAGE: the bytes are not webp, png or jpeg");
  return { url: url.href, bytes, mime };
}

/** The `/media/<key>` path the store will return for these bytes (same hash, so dry-run and apply agree). */
export function plannedImportPath(slug: string, source: SourceImage, publicPath: string, slot: ImageSlot = HERO_VARIANT): string {
  return `${publicPath}/${hashedImageKey({ slug, variant: slot, mime: source.mime, bytes: source.bytes })}`;
}

/** Uploads the bytes through the run's image store; returns the stored path. */
export async function storeSourceImage(store: ImageStore, slug: string, source: SourceImage, logger: Logger, slot: ImageSlot = HERO_VARIANT): Promise<string> {
  // The store only reads ctx.logger; a tool has no run context.
  const ctx = { logger } as Pick<StageContext, "logger"> as StageContext;
  const stored = await store.put({ bytes: source.bytes, mime: source.mime, slug, variant: slot }, ctx);
  return stored.path;
}

/** Reads the row by slug; throws when it does not exist, or when a figure slot is asked of a row that is not an essay. */
export async function planImage(db: DbPort, slug: string, image: ImageResult, slot: ImageSlot = HERO_VARIANT): Promise<ImagePlan> {
  const rows = await db.select<Row>("publications", { slug }, { columns: ["slug", "image", "status", "content_type", "body"], limit: 1 });
  const row = rows[0];
  if (!row) throw new Error(`PUBLICATION_MISSING: no publications row with slug ${slug}`);
  const n = figureNumber(slot);
  if (n === null) return { slug, slot, before: row["image"] ?? null, after: image };
  if (row["content_type"] !== ESSAY_CONTENT_TYPE) throw new Error(`FIGURE_NOT_ESSAY: ${slug} is ${String(row["content_type"])}; inline figures are for The Current columns only`);
  const body = bodyOf(row["body"]);
  const before = storedFigures(body).find((figure) => figure.slot === n) ?? null;
  return { slug, slot, before, after: PublicationFigure.parse({ ...image, slot: n }), body };
}

/**
 * Writes the image and reads it back; returns whether the stored path matches. The hero replaces
 * `publications.image`; a figure replaces its slot in `body.figures` and keeps every other body key and figure.
 */
export async function applyImage(db: DbPort, plan: ImagePlan): Promise<{ verified: boolean; stored: unknown }> {
  const n = figureNumber(plan.slot ?? HERO_VARIANT);
  if (n === null) {
    await db.update("publications", { slug: plan.slug }, { image: plan.after });
    const rows = await db.select<Row>("publications", { slug: plan.slug }, { columns: ["image"], limit: 1 });
    const stored = rows[0]?.["image"] ?? null;
    const path = stored && typeof stored === "object" ? (stored as { path?: unknown }).path : undefined;
    return { verified: path === plan.after.path, stored };
  }
  const body = plan.body ?? {};
  const figures = [...storedFigures(body).filter((figure) => figure.slot !== n), plan.after as PublicationFigure].sort((a, b) => a.slot - b.slot);
  await db.update("publications", { slug: plan.slug }, { body: { ...body, figures } });
  const rows = await db.select<Row>("publications", { slug: plan.slug }, { columns: ["body"], limit: 1 });
  const stored = storedFigures(rows[0]?.["body"]).find((figure) => figure.slot === n) ?? null;
  return { verified: stored?.path === plan.after.path, stored };
}

/** True when the row shows no image: none, an empty path, or the placeholder (which the site never renders). */
export function needsImage(image: unknown): boolean {
  if (!image || typeof image !== "object") return true;
  const value = image as { path?: unknown; placeholder?: unknown };
  return value.placeholder === true || typeof value.path !== "string" || value.path.length === 0;
}

/** An empty figure slot and the section the reader sees above it (null = the opening, before any subheading). */
export interface MissingFigure {
  slot: ImageSlot;
  section: string | null;
}

export interface MissingImage {
  slug: string;
  /** Site path of the article. */
  url: string;
  title: string;
  deck: string;
  thesis: string;
  tags: string[];
  published_at: string;
  image: unknown;
  /** Every empty slot, hero first (`hero`, `figure-1`, …): one image each. */
  needs: ImageSlot[];
  /** The empty figure slots with their sections; empty when only the hero is missing. */
  figures: MissingFigure[];
}

/** Figure policy for --list-missing: `essay.figures` slots on columns published at or after `essay.figures_since`. */
export type FigurePolicy = Pick<EssayConfig, "figures" | "figures_since">;

const NO_FIGURES: FigurePolicy = { figures: 0 };

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The empty figure slots of one essay under `policy`, each with the section the site shows above it. */
export function missingFigures(body: unknown, publishedAt: string, policy: FigurePolicy): MissingFigure[] {
  if (policy.figures <= 0) return [];
  if (policy.figures_since && !(Date.parse(publishedAt) >= Date.parse(policy.figures_since))) return [];
  const filled = new Set(storedFigures(body).filter((figure) => !needsImage(figure)).map((figure) => figure.slot));
  const rawHeadings = bodyOf(body)["headings"];
  const headings = Array.isArray(rawHeadings) ? rawHeadings.filter((heading): heading is string => typeof heading === "string") : [];
  const anchors = figureAnchors(headings.length, policy.figures);
  const missing: MissingFigure[] = [];
  for (let n = 1; n <= policy.figures; n += 1) {
    if (filled.has(n)) continue;
    // The figure sits before heading `anchor`, at the end of the section headed by the one before it.
    const anchor = anchors?.[n - 1];
    missing.push({ slot: `figure-${n}`, section: anchor !== undefined && anchor > 0 ? (headings[anchor - 1] ?? null) : null });
  }
  return missing;
}

/**
 * Newest published pipeline essays (no legacy_id) with an empty slot, at most `limit`: no shown hero, or, under
 * `policy`, an empty figure slot.
 */
export async function listMissingImages(db: DbPort, limit: number, policy: FigurePolicy = NO_FIGURES): Promise<MissingImage[]> {
  const rows = await db.select<Row>(
    "publications",
    { content_type: ESSAY_CONTENT_TYPE, status: "published" },
    { columns: ["slug", "title", "body", "tags", "published_at", "image", "legacy_id"], limit: LIST_SCAN, orderBy: { column: "published_at", ascending: false } },
  );
  return rows
    .filter((row) => (row["legacy_id"] ?? null) === null)
    .map((row) => {
      const body = bodyOf(row["body"]);
      const figures = missingFigures(body, text(row["published_at"]), policy);
      const hero: ImageSlot[] = needsImage(row["image"]) ? [HERO_VARIANT] : [];
      const needs = [...hero, ...figures.map((figure) => figure.slot)];
      return {
        slug: text(row["slug"]),
        url: `/${text(row["slug"])}/`,
        title: text(row["title"]),
        deck: text(body["deck"]),
        thesis: text(body["thesis"]),
        tags: Array.isArray(row["tags"]) ? row["tags"].filter((tag): tag is string => typeof tag === "string") : [],
        published_at: text(row["published_at"]),
        image: row["image"] ?? null,
        needs,
        figures,
      };
    })
    .filter((row) => row.needs.length > 0)
    .slice(0, limit);
}

function isMainModule(): boolean {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? "")).href;
  } catch {
    return false;
  }
}

function fail(message: string): void {
  process.stderr.write(`set-publication-image: ${message}\n`);
  process.exitCode = 2;
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

if (isMainModule()) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "dry-run": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      "list-missing": { type: "boolean", default: false },
      limit: { type: "string", default: "5" },
      target: { type: "string" },
      slug: { type: "string" },
      path: { type: "string" },
      "source-url": { type: "string" },
      alt: { type: "string", default: "" },
      provider: { type: "string" },
      model: { type: "string" },
      prompt: { type: "string", default: "" },
      "generated-at": { type: "string" },
      "public-dir": { type: "string", default: "apps/site/public" },
      slot: { type: "string", default: HERO_VARIANT },
      config: { type: "string", default: "config/pipeline.yaml" },
    },
  });
  const target = values.target;
  const modes = [values["dry-run"], values.apply, values["list-missing"]].filter(Boolean).length;
  const limit = Number(values.limit);
  const sourceUrl = values["source-url"];
  if (modes !== 1) fail("pass exactly one of --dry-run, --apply or --list-missing");
  else if (target !== "staging" && target !== "production") fail("--target staging|production is required");
  else if (values["list-missing"] && !(Number.isInteger(limit) && limit >= 1 && limit <= 20)) fail("--limit must be an integer from 1 to 20");
  else if (!values["list-missing"] && (!values.slug || !values.provider)) fail("--slug and --provider are required");
  else if (!values["list-missing"] && Boolean(values.path) === Boolean(sourceUrl)) fail("pass exactly one of --path or --source-url");
  else if (values.apply && target === "production" && !productionAllowed(process.env)) fail(`--apply --target production also needs ${PRODUCTION_ALLOW_ENV}=true (a production write is a STOP-THE-LINE approval item)`);
  else {
    const names = supabaseEnvFor(target);
    const url = process.env[names.url];
    const key = process.env[names.key];
    if (!url || !key) fail(`${names.url} and ${names.key} are required (names only; values stay in the environment)`);
    else {
      try {
        const client = createClient(url, key);
        // Structural cast: SupabaseClient satisfies the minimal shape SupabaseDb needs.
        const db = new SupabaseDb(client as unknown as SupabaseLike);
        // The committed file, not the environment: no CC_FLAG_* override applies to essay.figures / image.storage / image.import.
        const { config } = await loadPipelineConfig(resolve(values.config), {});
        if (values["list-missing"]) {
          const missing = await listMissingImages(db, limit, config.essay);
          print({ target, mode: "list-missing", count: missing.length, missing });
        } else {
          const slug = values.slug as string;
          const slot = parseSlot(values.slot, config.essay.figures);
          const generatedAt = values["generated-at"] ?? new Date().toISOString();
          const input = { alt: values.alt, provider: values.provider as string, model: values.model, prompt: values.prompt, generatedAt };
          let image: ImageResult;
          let source: SourceImage | null = null;
          let store: ImageStore | null = null;
          if (sourceUrl) {
            const imported: ImageImportConfig = config.image.import;
            if (config.image.storage.kind !== "supabase") throw new Error("IMAGE_STORAGE_OFF: --source-url needs image.storage.kind supabase");
            source = await downloadSourceImage(checkSourceUrl(sourceUrl, imported.allowed_hosts), { fetch: globalThis.fetch, maxBytes: imported.max_bytes, timeoutMs: imported.timeout_ms });
            image = buildImage({ ...input, path: plannedImportPath(slug, source, config.image.storage.public_path, slot) }, null);
            const storage = (client as unknown as { storage: SupabaseStorageLike }).storage;
            store = createSupabaseImageStore({ storage, bucket: config.image.storage.bucket, publicPath: config.image.storage.public_path });
          } else {
            image = buildImage({ ...input, path: values.path as string }, resolve(values["public-dir"]));
          }
          const plan = await planImage(db, slug, image, slot);
          const sourceInfo = source ? { url: source.url, mime: source.mime, bytes: source.bytes.byteLength } : undefined;
          if (values["dry-run"]) {
            print({ target, mode: "dry-run", slug: plan.slug, slot: plan.slot, before: plan.before, after: plan.after, ...(sourceInfo ? { source: sourceInfo } : {}) });
          } else {
            if (source && store) {
              const logger = createLogger({ name: "set-publication-image", sink: (line) => process.stderr.write(`${line}\n`) });
              const stored = await storeSourceImage(store, slug, source, logger, slot);
              if (stored !== plan.after.path) throw new Error(`IMAGE_STORE_PATH_MISMATCH: stored ${stored}, planned ${plan.after.path}`);
            }
            const result = await applyImage(db, plan);
            print({ target, mode: "apply", slug: plan.slug, slot: plan.slot, before: plan.before, ...result, ...(sourceInfo ? { source: sourceInfo } : {}) });
            process.exitCode = result.verified ? 0 : 1;
          }
        }
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
    }
  }
}
