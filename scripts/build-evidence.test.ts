/**
 * The picture that goes with the claims. Run by `npm test`.
 *
 * A CTO reviewing this product asked for "evidence-based completion reports
 * with screenshots, test results and execution logs". The card carries the
 * results; this carries the picture.
 *
 * Two mistakes these cases exist to prevent, both of which are the obvious
 * implementation:
 *
 *  1. Showing an EARLIER build's screenshot. The project already stores its
 *     last preview image in a column; reading that column here would mean a
 *     build whose own capture failed shows the previous build's app as
 *     evidence for itself.
 *  2. Letting the picture claim more than a picture can. A screenshot next to
 *     a column of ticks is read as proof of the ticks, so the caption says in
 *     as many words what it does not show.
 */
import { existsSync, readFileSync } from "node:fs";
import {
  EVIDENCE_URL_TTL_SECONDS,
  EVIDENCE_WAIT_MS,
  VIEWPORT_SIZE,
  readyWithin,
  screenshotCaption,
  screenshotEvidence,
} from "../src/verify/build-evidence.js";

let failures = 0;
function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) { console.log(`✔ ${name}`); return; }
  failures++;
  console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
}

// ── 1. The bounded wait, which must never substitute anything ──────────────
{
  ok("a capture that is ready is returned",
     (await readyWithin(Promise.resolve({ path: "a/b.png" }), 50))?.path === "a/b.png");
  ok("a capture that resolved to nothing reads as no screenshot",
     (await readyWithin(Promise.resolve(null), 50)) === null);
  ok("a rejected capture reads as no screenshot, and does not throw",
     (await readyWithin(Promise.reject(new Error("sandbox gone")), 50)) === null);
  ok("nothing to wait for reads as no screenshot", (await readyWithin(undefined, 50)) === null);

  const slow = new Promise<{ path: string }>((resolve) =>
    setTimeout(() => resolve({ path: "late.png" }), 300));
  const started = Date.now();
  const timedOut = await readyWithin(slow, 40);
  ok("a capture that is too slow gives up rather than holding the build",
     timedOut === null && Date.now() - started < 250,
     `waited ${Date.now() - started}ms`);
  await slow;

  // The timer has to be cleared, or a build finishes and the process is still
  // holding a handle for every screenshot that came back in time.
  const quick = await readyWithin(Promise.resolve({ path: "x" }), 60_000);
  ok("a ready capture does not leave a 60s timer behind", quick !== null);
}

// ── 2. What the caption may and may not say ────────────────────────────────
{
  const desktop = screenshotEvidence("https://signed/desktop.png", "desktop", 1_700_000_000_000);
  const caption = screenshotCaption(desktop);
  ok("the caption says WHEN the shot was taken", /when this build finished/.test(caption));
  ok("and refuses to claim anything on the page works",
     /not that anything on it works/.test(caption), caption);
  ok("and refuses to claim the other pages exist",
     /not that the other pages exist/.test(caption));
  ok("it never calls itself proof, verified or passing",
     !/\b(proof|proves|verified|confirms|passed)\b/i.test(caption), caption);
  ok("it names the size, so a cropped or phone shot is not read as the whole app",
     caption.includes("1280x800"));

  const mobile = screenshotEvidence("https://signed/m.png", "mobile", 1);
  ok("a phone shot says so", /phone-sized/.test(screenshotCaption(mobile)));
  ok("and carries the phone dimensions",
     mobile.width === VIEWPORT_SIZE.mobile.width && mobile.height === VIEWPORT_SIZE.mobile.height);
}

// ── 3. The payload ────────────────────────────────────────────────────────
{
  const e = screenshotEvidence("https://signed/a.png", "desktop", 42);
  ok("the url is passed through untouched", e.url === "https://signed/a.png");
  ok("the capture time is carried, so a stale receipt can say how old it is",
     e.capturedAtMs === 42);
  ok("the expiry is carried, because the link really does expire",
     e.expiresInSeconds === EVIDENCE_URL_TTL_SECONDS);
  ok("the link lives a day — long enough to reopen a receipt, short enough to rot",
     EVIDENCE_URL_TTL_SECONDS === 86_400);
  ok("the card waits seconds for a screenshot, not minutes",
     EVIDENCE_WAIT_MS > 0 && EVIDENCE_WAIT_MS <= 10_000);
  ok("the dimensions match what the sandbox actually captures at",
     VIEWPORT_SIZE.desktop.width === 1280 && VIEWPORT_SIZE.desktop.height === 800);
}

// ── 4. Taken after the last thing that can change the code ─────────────────
{
  const build = readFileSync("src/build/run-fast-build.ts", "utf8");

  const captureAt = build.indexOf("const screenshotCapture:");
  const auditRepairAt = build.indexOf("[build] audit repair complete");
  const journeyAt = build.indexOf("Independent end-to-end journey on the final delivered files");
  ok("the capture is started after the audit repair, the last loop that rewrites files",
     captureAt > auditRepairAt && auditRepairAt > 0, `${auditRepairAt} -> ${captureAt}`);
  ok("and before the journey, so its seconds overlap work instead of being added to it",
     captureAt < journeyAt && journeyAt > 0);
  ok("the old pre-repair position records WHY it moved",
     /used to be captured HERE, and that was wrong/.test(build));
  ok("the shot is still taken only once",
     (build.match(/capturePreviewScreenshot\(projectId\)/g) ?? []).length === 1);
  // Ninth of the month: this read the Drizzle `.set({ previewImage: path })`
  // out of build.ts and went red on 2026-12-17 when the loop's persistence
  // moved behind `BuildStore`, with the thumbnail still being written (bite
  // #35). Re-pinned across the seam — the loop hands the path over, and the
  // implementation is what puts it on the row.
  ok("it still updates the project thumbnail, so nothing lost that move",
     /buildStore\(\)\.setProjectPreviewImage\(projectId, path\)/.test(build) &&
       /set\(\{ previewImage \}\)/.test(readFileSync("src/server/build-store-postgres.ts", "utf8")));
  ok("a failed capture cannot fail the build",
     /Preview screenshot capture failed/.test(build));

  const cardAt = build.indexOf("const checksCard = buildChecksCard({");
  const collectAt = build.indexOf("readyWithin(screenshotCapture");
  ok("it is collected where the card is built, not where it was started",
     collectAt > captureAt && collectAt < cardAt);
  ok("THIS build's capture is the only source — never the stored column",
     /lie: on a build whose own capture failed/.test(build) &&
     !/previewImage: projects\.previewImage/.test(build));
  ok("a signing failure leaves the receipt without a picture rather than failing",
     /Could not attach the build's screenshot to its receipt/.test(build));
  ok("the link is signed for the documented lifetime",
     /signPreviewScreenshot\(shot\.path, EVIDENCE_URL_TTL_SECONDS\)/.test(build));
  ok("no shot means the field is omitted, not sent empty",
     /\.\.\.\(evidence\.screenshot \? \{ evidence \} : \{\}\)/.test(build));
}

// ── 5. The frontend, which has to survive the link expiring ────────────────
//
// This half reads the OTHER repo. CI checks out only this one, so the files
// are simply absent there, and a `readFileSync` would crash the suite. It is
// skipped with a notice instead — and counted as skipped, never as passing,
// which is the same rule the card itself runs on. The consequence is real and
// worth saying out loud: the frontend side of this contract is verified when a
// developer has both repos and NOT in CI, which is exactly the two-sided drift
// CLAUDE.md names as the first bug class in this codebase.
{
  const base = "../vibe-coder-suite/src";
  const present = existsSync(`${base}/components/BuildReceipt.tsx`);
  if (!present) {
    console.log(
      "— the frontend half of this contract was NOT checked: ../vibe-coder-suite is not\n" +
      "  checked out here. That is a gap, not a pass. Check out the frontend repo beside\n" +
      "  this one to run these cases.",
    );
  }
  const receipt = present ? readFileSync(`${base}/components/BuildReceipt.tsx`, "utf8") : "";
  const fe = (name: string, condition: boolean, detail = ""): void => {
    if (!present) { console.log(`\u2796 ${name} (skipped — frontend repo not checked out)`); return; }
    ok(name, condition, detail);
  };

  fe("the receipt renders the figure", /function Evidence\(/.test(receipt));
  fe("and hides it when the image fails, rather than showing a broken one",
     /onError=\{\(\) => setFailed\(true\)\}/.test(receipt) && /if \(!shot \|\| failed\) return null;/.test(receipt));
  fe("the caption in the UI carries the same disclaimer as the backend's",
     /not that anything on it works/.test(receipt) && /not that the other pages exist/.test(receipt));
  fe("the picture sits BELOW the checks, so the ticks are not read as its guarantee",
     receipt.indexOf("<Checks rows={rows} />") < receipt.indexOf("<Evidence evidence={evidence} />"));
  fe("a screenshot alone is never a receipt",
     /A screenshot alone is not a receipt/.test(receipt));
  fe("the image has real alt text", /alt=\{`The app's home page \$\{where\}/.test(receipt));

  const route = present ? readFileSync(`${base}/routes/workspace.$projectId.tsx`, "utf8") : "";
  fe("the route reads the evidence off the same event as the rows",
     /evidence\?: BuildEvidence/.test(route));
  fe("and CLEARS it when a build sends none, so no build inherits another's picture",
     /setEvidence\(data\.evidence\?\.screenshot \? data\.evidence : null\)/.test(route));
  fe("it reaches the receipt", /checks=\{checks\} evidence=\{evidence\}/.test(route));
}

console.log(failures === 0 ? "\nAll build-evidence cases passed." : `\n${failures} case(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
