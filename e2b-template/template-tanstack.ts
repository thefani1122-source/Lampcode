import { Template } from 'e2b'

// ── Lampcode preview sandbox — TanStack Start template ────────────────────────
// Architecture:
//   setStartCmd(start, ready) → E2B runs `npm run dev` (vinxi) when the sandbox
//                  boots, waits for the READY command to exit 0, then snapshots
//                  the running sandbox (with route compilation done). Every
//                  resume starts from that warm snapshot — no cold-compile on a
//                  user request.
//
// Previously used a RUN-step warm-cache hack (start vinxi, curl, kill).
// That caused "signal: killed" because kill/pkill matched the Docker builder
// shell process itself. Handing E2B the start and ready commands is E2B-native.
//
// The ready command is the SECOND ARGUMENT to setStartCmd, not a separate
// ready-command call chained after it — see template-nextjs.ts, which carried
// the same two type errors for the same reason: nothing imports either file and
// no tsconfig covered this directory until 2026-12-18.

const PKG_JSON = `{
  "name": "lampcode-tanstack-app",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vinxi dev --port 3000 --host 0.0.0.0",
    "build": "vinxi build",
    "start": "vinxi start"
  },
  "dependencies": {
    "@tanstack/start": "1.x",
    "@tanstack/react-router": "1.x",
    "react": "^18.3.1",
    "react-dom": "^18.3.1",
    "@supabase/supabase-js": "^2.45.0",
    "mongoose": "^8.7.0",
    "jsonwebtoken": "^9.0.2",
    "bcryptjs": "^2.4.3",
    "zod": "^3.23.8"
  },
  "devDependencies": {
    "@vitejs/plugin-react": "^4.3.4",
    "vite": "^6.1.0",
    "vinxi": "0.5.3",
    "typescript": "^5.5.4",
    "@types/react": "^18.3.5",
    "@types/react-dom": "^18.3.0",
    "@types/node": "^22.5.4",
    "@types/jsonwebtoken": "^9.0.6",
    "@types/bcryptjs": "^2.4.6"
  }
}`

// vinxi 0.5.3 = exact version that @tanstack/start-config 1.120.x ships with.
// vinxi 0.5.x requires vite ^6.1.0 — using vite 5.x caused the citty crash.
const APP_CONFIG = `import { defineConfig } from '@tanstack/start/config'
export default defineConfig({ react: {} })`

const TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2020",
    "lib": ["ES2020", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "resolveJsonModule": true,
    "isolatedModules": true
  },
  "include": ["app/**/*", "*.ts"]
}`

const ROOT_ROUTE = `import { createRootRoute, Outlet } from '@tanstack/react-router'
import '../globals.css'
export const Route = createRootRoute({
  component: () => <Outlet />,
})`

const INDEX_ROUTE = `import { createFileRoute } from '@tanstack/react-router'
export const Route = createFileRoute('/')({
  component: () => (
    <main style={{ padding: 24, fontFamily: 'system-ui' }}>Loading…</main>
  ),
})`

const CLIENT_TSX = `import { StartClient } from '@tanstack/start'
import { createRouter } from './router'
import { hydrateRoot } from 'react-dom/client'
hydrateRoot(document, <StartClient router={createRouter()} />)`

const ROUTER_TSX = `import { createRouter as createTanStackRouter } from '@tanstack/react-router'
import { routeTree } from './routeTree.gen'
export function createRouter() {
  return createTanStackRouter({ routeTree })
}`

const GLOBALS_CSS = `* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, sans-serif; }`

const writeFile = (path: string, body: string): string => {
  const b64 = Buffer.from(body, 'utf8').toString('base64')
  return `RUN mkdir -p "$(dirname ${path})" && echo '${b64}' | base64 -d > ${path}`
}

const dockerfile = [
  'FROM node:20-slim',
  'RUN apt-get update && apt-get install -y git curl ca-certificates && rm -rf /var/lib/apt/lists/*',
  'WORKDIR /home/user/app',
  writeFile('/home/user/app/package.json', PKG_JSON),
  writeFile('/home/user/app/app.config.ts', APP_CONFIG),
  writeFile('/home/user/app/tsconfig.json', TSCONFIG),
  writeFile('/home/user/app/app/routes/__root.tsx', ROOT_ROUTE),
  writeFile('/home/user/app/app/routes/index.tsx', INDEX_ROUTE),
  writeFile('/home/user/app/app/client.tsx', CLIENT_TSX),
  writeFile('/home/user/app/app/router.tsx', ROUTER_TSX),
  writeFile('/home/user/app/app/globals.css', GLOBALS_CSS),
  'RUN npm install',
  // NO warm-cache step — setStartCmd/setReadyCmd handles it natively.
].join('\n')

export const template = Template()
  .fromDockerfile(dockerfile)
  // First argument: what E2B runs when the sandbox starts. Foreground process
  // — no & or PID tricks. Second argument: what E2B polls until it exits 0,
  // after which it snapshots the running sandbox. The curl hits / which
  // triggers vinxi route compilation before that snapshot is taken.
  .setStartCmd(
    'npm run dev',
    'until curl -sf http://localhost:3000/ > /dev/null; do sleep 1; done',
  )
