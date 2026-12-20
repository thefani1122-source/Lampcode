/**
 * The local driver stops only what it started — 2026-12-20.
 *
 * Found while writing the terminal's end-to-end run: the preview layer
 * restarted a dev server with `pkill -f next`, and on the local driver that
 * runs on the USER'S machine. It killed the shell that had launched the CLI,
 * because that shell's command text contained "nextjs". On a real machine the
 * same line reaches every other project's dev server, an editor's helpers,
 * anything whose command line says "next", "vite", "uvicorn" or
 * "src/server/index".
 *
 * Proved with REAL processes, because "it did not kill my other process" has
 * no witness except the other process still being alive:
 *
 *   1. a bystander that matches the pattern, started outside the driver,
 *      survives `stop()`;
 *   2. the driver's own child AND the grandchild it forked both die — a
 *      `next dev` forks workers, and stopping only bash would leave them on
 *      the port;
 *   3. `running()` does not count the bystander as ours;
 *   4. E2B still runs the exact `pkill`/`pgrep` it ran before, and the service
 *      has no inline pattern-kill left to route around the seam.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalDriver } from "../src/preview/local-driver.js";

let failures = 0;
function ok(name: string, cond: boolean, detail?: string): void {
  if (cond) console.log(`✔ ${name}`);
  else {
    failures += 1;
    console.log(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
  }
}

/** Line-by-line comment stripping (bite 27). */
function stripComments(src: string): string {
  return src
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*"));
    })
    .join("\n");
}

function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits up to `ms` for `cond`, polling. */
async function eventually(cond: () => boolean, ms = 3_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cond()) return true;
    await sleep(50);
  }
  return cond();
}

/** Every pid whose command line contains `marker`, read from `ps`. */
function pidsWithMarker(marker: string): Promise<number[]> {
  return new Promise((resolve) => {
    const ps = spawn("ps", ["-A", "-o", "pid=,args="]);
    let out = "";
    ps.stdout.on("data", (d: Buffer) => (out += d.toString()));
    ps.on("close", () => {
      resolve(
        out
          .split("\n")
          // The node process itself, never the `bash -lc` line that started it:
          // that line carries every marker in its own text, and matching it
          // let a canary that skipped the tree kill stay green (it killed
          // bash, the case saw "the worker" die, the real worker lived on).
          .filter((l) => l.includes(marker) && !l.includes("ps -A") && !/\bbash\b/.test(l))
          .map((l) => Number(l.trim().split(/\s+/)[0]))
          .filter((n) => Number.isInteger(n)),
      );
    });
  });
}

const HOLD = "setInterval(() => {}, 1000)";

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "lampcode-scope-"));
  const tag = `lcscope${process.pid}`;
  let bystander: ChildProcess | undefined;
  try {
    // Someone else's dev server: matches the pattern, never started by us.
    bystander = spawn(process.execPath, ["-e", HOLD, `next-bystander-${tag}`], { stdio: "ignore" });
    await eventually(() => alive(bystander!.pid));
    ok("the bystander is up (so its survival below means something)", alive(bystander.pid));

    const driver = createLocalDriver(dir);
    const handle = await driver.create("local:nextjs", {} as never);

    // Our dev server, as the service starts one: a background shell line
    // that itself forks a long-lived worker.
    await handle.commands.run(
      `node -e '${HOLD}' next-ours-${tag} & node -e '${HOLD}' next-worker-${tag}; wait`,
      { background: true, timeoutMs: 0 },
    );
    // Our backend, which a dev-server stop must leave alone.
    await handle.commands.run(`node -e '${HOLD}' src/server/index-${tag}`, { background: true, timeoutMs: 0 });

    const ready = await eventually(() => true, 300).then(async () => {
      for (let i = 0; i < 40; i++) {
        const [a, b, c] = await Promise.all([
          pidsWithMarker(`next-ours-${tag}`),
          pidsWithMarker(`next-worker-${tag}`),
          pidsWithMarker(`src/server/index-${tag}`),
        ]);
        if (a.length && b.length && c.length) return { ours: a, worker: b, backend: c };
        await sleep(100);
      }
      return null;
    });
    ok("our dev server, its worker and our backend are all up", ready !== null);
    if (!ready) return;

    ok("running() sees our dev server", await handle.commands.running("next"));

    await handle.commands.stop("next");

    ok("our dev server is stopped",
      await eventually(() => ready.ours.every((p) => !alive(p))), JSON.stringify(ready.ours));
    ok("and the worker it forked — the whole tree, not just bash",
      await eventually(() => ready.worker.every((p) => !alive(p))), JSON.stringify(ready.worker));
    ok("the BYSTANDER matching the same pattern is still alive",
      alive(bystander.pid), "a machine-wide pkill would have taken it");
    ok("our backend, which does not match, is still alive",
      ready.backend.every((p) => alive(p)));
    ok("running() does not count someone else's process as ours",
      (await handle.commands.running("next")) === false);

    await handle.commands.stop("not-a-match-anywhere");
    ok("a stop that matches nothing resolves and leaves our backend alone",
      ready.backend.every((p) => alive(p)));

    // A process of ours that ends by itself is not "running" afterwards.
    await handle.commands.run(`node -e 'setTimeout(() => {}, 200)' vite-short-${tag}`, { background: true, timeoutMs: 0 });
    ok("a short-lived process of ours is seen while it runs",
      await (async () => {
        for (let i = 0; i < 20; i++) {
          if (await handle.commands.running(`vite-short-${tag}`)) return true;
          await sleep(10);
        }
        return false;
      })());
    await sleep(1_000);
    ok("and not after it has exited on its own",
      (await handle.commands.running(`vite-short-${tag}`)) === false);

    // A tree still up when kill() runs — the canary that removed the tree
    // kill from kill() stayed green without this, because nothing forked was
    // left by then.
    await handle.commands.run(
      `node -e '${HOLD}' vite-late-${tag} & node -e '${HOLD}' vite-lateworker-${tag}; wait`,
      { background: true, timeoutMs: 0 },
    );
    let lateWorker: number[] = [];
    for (let i = 0; i < 40 && lateWorker.length === 0; i++) {
      lateWorker = await pidsWithMarker(`vite-lateworker-${tag}`);
      if (lateWorker.length === 0) await sleep(100);
    }
    ok("a second forked tree is up before kill()", lateWorker.length > 0);

    await handle.kill();
    ok("kill() stops what is left of ours",
      await eventually(() => ready.backend.every((p) => !alive(p))));
    ok("including a forked worker — kill() stops the whole tree",
      await eventually(() => lateWorker.every((p) => !alive(p))), JSON.stringify(lateWorker));
    ok("and still not the bystander", alive(bystander.pid));
  } finally {
    bystander?.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }

  // ── E2B keeps its command; the service has no inline pattern-kill ─────────
  {
    const driverSrc = stripComments(readFileSync("src/preview/sandbox-driver.ts", "utf8"));
    ok("E2B's stop is still a pkill inside the VM",
      driverSrc.includes("pkill -f '${pattern}' || true"));
    ok("E2B's running is still a pgrep inside the VM",
      driverSrc.includes("pgrep -f '${pattern}' && echo ALIVE || echo DEAD"));

    const localSrc = stripComments(readFileSync("src/preview/local-driver.ts", "utf8"));
    ok("the local driver never runs pkill or pgrep",
      !/\bpkill\b|\bpgrep\b|killall/.test(localSrc));

    const service = stripComments(readFileSync("src/preview/e2b-service.ts", "utf8"));
    ok("the service file is roughly whole after stripping",
      service.includes("export async function startDevServer") && service.length > 50_000);
    ok("the service runs no pkill/pgrep of its own — every stop goes through the driver",
      !/\bpkill\b|\bpgrep\b|killall/.test(service));
    const stops = (service.match(/sandbox\.commands\.stop\(/g) ?? []).length;
    ok("the dev-server and backend restarts all stop through the seam", stops >= 6, `${stops} sites`);
  }
}

main()
  .catch((err) => {
    failures += 1;
    console.log(`✘ the suite threw: ${err instanceof Error ? err.stack : String(err)}`);
  })
  .finally(() => {
    console.log(failures === 0 ? "\nAll process-scope cases passed" : `\n${failures} process-scope case(s) failed.`);
    process.exit(failures === 0 ? 0 : 1);
  });
