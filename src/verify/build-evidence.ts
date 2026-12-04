/**
 * The picture that goes with the claims.
 *
 * A CTO reviewing this product asked for "evidence-based completion reports
 * with screenshots, test results and execution logs". The checks card now
 * carries the results; this carries the picture. It is the smallest piece of
 * the three and the one a person believes first.
 *
 * Two things it must not do, and both are easy to do by accident:
 *
 *  1. Show a screenshot from an EARLIER build. A project already stores its
 *     last preview image in a column, and reading that column here would be
 *     the obvious implementation and a lie: on a build whose own capture
 *     failed, the user would be shown the previous build's app as evidence for
 *     this one. So this takes the result of THIS build's capture or nothing,
 *     and `readyWithin` returns null rather than substituting anything.
 *  2. Claim more than a picture can. A screenshot shows what the home page
 *     looked like. It does not show that a button works, that data saved, or
 *     that any other page exists. The caption says so, every time, because a
 *     picture next to a list of ticks is read as proof of the ticks.
 *
 * The capture itself is the one the project thumbnail already took. No second
 * screenshot is paid for; it is taken once, after the last repair that can
 * change the code, and used for both.
 */

export type ScreenshotViewport = "desktop" | "mobile";

/** The pixel size each viewport is captured at, matching e2b-service. */
export const VIEWPORT_SIZE: Record<ScreenshotViewport, { width: number; height: number }> = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
};

export interface ScreenshotEvidence {
  /**
   * A signed, time-limited URL an `<img>` can load on its own.
   *
   * It has to be a signed storage URL rather than a route on this API: the
   * frontend authenticates with a Bearer token in a header, and a browser does
   * not send headers for an image request. The consequence is that this link
   * expires, so whatever renders it has to survive the image failing to load.
   */
  url: string;
  viewport: ScreenshotViewport;
  width: number;
  height: number;
  /** When the shot was taken, so a stale receipt can say how old it is. */
  capturedAtMs: number;
  expiresInSeconds: number;
}

export interface BuildEvidence {
  screenshot?: ScreenshotEvidence;
}

/**
 * How long the link lives. Long enough to reopen a receipt later the same day,
 * short enough that a link which leaks into a log stops working. Anyone
 * holding it can see the picture, so this is not set to weeks.
 */
export const EVIDENCE_URL_TTL_SECONDS = 24 * 60 * 60;

/**
 * How long the card will wait for the capture.
 *
 * The capture is fired earlier in the build and is normally finished by the
 * time the card is built. This is the bound for when it is not: a receipt with
 * no picture is a small loss, and a build that hangs waiting for one is not.
 */
export const EVIDENCE_WAIT_MS = 5_000;

/**
 * Resolve a pending capture, or give up.
 *
 * Returns null on a timeout, a rejection, or nothing to wait for. Null means
 * "no screenshot", which is a state the receipt renders by omitting the
 * picture — never by reaching for another one.
 */
export async function readyWithin<T>(
  pending: Promise<T | null | undefined> | undefined,
  ms: number,
): Promise<T | null> {
  if (pending === undefined) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      pending,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
    return value ?? null;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Build the payload from a signed url and the viewport it was taken at. */
export function screenshotEvidence(
  url: string,
  viewport: ScreenshotViewport,
  capturedAtMs: number,
): ScreenshotEvidence {
  const { width, height } = VIEWPORT_SIZE[viewport];
  return {
    url,
    viewport,
    width,
    height,
    capturedAtMs,
    expiresInSeconds: EVIDENCE_URL_TTL_SECONDS,
  };
}

/**
 * What the picture is, and what it is not.
 *
 * The second sentence is the point of this function. Without it a screenshot
 * sitting above a column of ticks reads as proof of the ticks, which is the
 * exact over-claim the rest of this card was built to stop.
 */
export function screenshotCaption(evidence: ScreenshotEvidence): string {
  const { width, height } = evidence;
  const where = evidence.viewport === "mobile" ? "on a phone-sized screen" : "on a desktop screen";
  return (
    `The home page ${where} (${width}x${height}), as it looked when this build finished. ` +
    `It shows how the page looked — not that anything on it works, and not that the other pages exist.`
  );
}
