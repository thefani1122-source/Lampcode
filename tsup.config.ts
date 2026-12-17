import { defineConfig } from "tsup";

export default defineConfig({
  // ONE entry here, and the CLI's bin is built by a SECOND tsup pass in the
  // build script. Measured 2026-12-17: listing both entries together makes
  // tsup mirror their source directories, so `dist/index.js` becomes
  // `dist/server/index.js` — and `npm start`, the Dockerfile's CMD and every
  // host's start command all name `dist/index.js`. Two passes keep both
  // outputs flat. Note also that the build script passes its entry on the
  // command line, which OVERRIDES this field; it is kept in step anyway so
  // that a bare `tsup` builds the same thing.
  entry: ["src/server/index.ts"],
  format: ["esm"],
  outDir: "dist",
  // tests/ is outside src/ and never bundled
  exclude: ["tests/**"],
});
