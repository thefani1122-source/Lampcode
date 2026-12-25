/**
 * What `POST /api/build/fast` runs once its session row exists.
 *
 * On the web that is `runFastBuild`, the app generator. In the desktop
 * window's engine (`src/cli/serve.ts`) the route is the SAME route — the
 * window runs the web product's UI against it — but a turn works in the
 * person's own folder, so the engine installs `runLocalAgent` here, as the
 * terminal's `--driver local` does. Nothing is installed on the server.
 */
export type RouteTurnRunner = (
  sessionId: string,
  projectId: string,
  prompt: string,
  userId: string,
) => Promise<void>;

let installed: RouteTurnRunner | null = null;

export function setRouteTurnRunner(runner: RouteTurnRunner | null): () => void {
  const previous = installed;
  installed = runner;
  return () => {
    installed = previous;
  };
}

/** The installed runner, or null for the web's own `runFastBuild`. */
export function routeTurnRunner(): RouteTurnRunner | null {
  return installed;
}
