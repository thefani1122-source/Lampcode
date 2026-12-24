/**
 * view_image on the terminal — 2026-12-24.
 *
 * read_file hands the model an image's bytes as text. view_image attaches it as
 * an image, the way look_at_page attaches a screenshot. Driven on a real
 * folder: a real PNG, a JPEG, a text file named .png, a symlink pointing out of
 * the project, and a file over the limit.
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env["LLM_SUPPORTS_IMAGES"] = "true";
delete process.env["E2B_API_KEY"];

const service = await import("../src/preview/e2b-service.js");
const { setSandboxDriver } = await import("../src/preview/sandbox-driver.js");
const { createLocalDriver } = await import("../src/preview/local-driver.js");
const { viewImageHandler, sniffImageType, IMAGE_MAX_BYTES } = await import("../src/agents/tools/view-image.js");
const { LOCAL_ONLY_TOOLS } = await import("../src/agents/tools.js");
const { locallyAllowed } = await import("../src/agents/local-agent-tools.js");
const { readFileSync } = await import("node:fs");

let failures = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) console.log(`✔ ${name}`);
  else { failures += 1; console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`); }
}

// A real 1x1 PNG and the first bytes of a JPEG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

const dir = await mkdtemp(join(tmpdir(), "lampcode-img-"));
const outside = await mkdtemp(join(tmpdir(), "lampcode-img-out-"));
mkdirSync(join(dir, "docs"));
writeFileSync(join(dir, "docs", "design.png"), PNG);
writeFileSync(join(dir, "docs", "photo.png"), JPEG);
writeFileSync(join(dir, "docs", "notes.png"), "this is text, not a picture\n");
writeFileSync(join(outside, "secret.png"), PNG);
symlinkSync(join(outside, "secret.png"), join(dir, "docs", "link.png"));
writeFileSync(join(dir, "big.png"), Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES)]));

const restore = setSandboxDriver(createLocalDriver(dir));
const projectId = "view-image";
type Img = { mediaType: string; dataBase64: string; label: string };
const ctx = (): { projectId: string; pendingImages: { value: Img[] } } => ({ projectId, pendingImages: { value: [] } });
const call = async (args: Record<string, unknown>, c: unknown): Promise<string> => String(await (viewImageHandler as (a: unknown, c: unknown) => Promise<unknown>)(args, c));

try {
  const before = await call({ path: "docs/design.png" }, ctx());
  ok("with no folder attached it refuses, naming why", /there is none in this turn/.test(before), before);
  await service.attachUserWorkspace(projectId);

  const c1 = ctx();
  const r1 = await call({ path: "docs/design.png" }, c1);
  ok("a PNG in the project is attached", /^Attached docs\/design\.png \(image\/png, 0 KB\)/.test(r1), r1);
  ok("as the exact bytes on disk", c1.pendingImages.value.length === 1 && c1.pendingImages.value[0]!.dataBase64 === PNG.toString("base64"));

  const c2 = ctx();
  const r2 = await call({ path: "docs/photo.png" }, c2);
  ok("the media type is what the BYTES say, not the name", c2.pendingImages.value[0]?.mediaType === "image/jpeg", r2);

  const c3 = ctx();
  const r3 = await call({ path: "docs/notes.png" }, c3);
  ok("a text file named .png is refused and nothing is attached", /is not a PNG, JPEG, GIF or WebP image/.test(r3) && c3.pendingImages.value.length === 0, r3);

  const c4 = ctx();
  const r4 = await call({ path: "docs/link.png" }, c4);
  ok("a symlink out of the project is refused and nothing is attached", /is outside the project folder/.test(r4) && c4.pendingImages.value.length === 0, r4);

  const c5 = ctx();
  const r5 = await call({ path: `../${outside.split("/").pop()}/secret.png` }, c5);
  ok("a ../ path out of the project is refused", /is outside the project folder/.test(r5) && c5.pendingImages.value.length === 0, r5);

  const c6 = ctx();
  const r6 = await call({ path: "big.png" }, c6);
  ok("a file over the limit is refused before it is read", /an image can be at most 5 MB/.test(r6) && c6.pendingImages.value.length === 0, r6);

  ok("a missing file says so", /does not exist/.test(await call({ path: "nope.png" }, ctx())));
} finally {
  restore();
  await rm(dir, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
}

ok("GIF and WebP are recognised", sniffImageType(Buffer.from("GIF89a")) === "image/gif" &&
  sniffImageType(Buffer.from("RIFF\x00\x00\x00\x00WEBP", "latin1")) === "image/webp");
ok("view_image is a terminal tool and the local agent may use it",
  LOCAL_ONLY_TOOLS.some((t) => t.name === "view_image") && locallyAllowed("view_image"));
const disp = readFileSync("src/agents/dispatcher.ts", "utf8");
ok("the dispatcher offers it only when the model can take images",
  /\.filter\(\(d\) => d\.name !== "view_image" \|\| visionSupported\(\)\)/.test(disp));

if (failures > 0) { console.log(`\n${failures} view_image case(s) failed.`); process.exit(1); }
console.log("\nAll view_image cases passed.");
process.exit(0);
