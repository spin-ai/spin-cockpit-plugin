/**
 * Build the scene bundle: a node host half (esbuild, packages external) and a
 * browser half (esbuild CJS factory for the web module loader).
 *
 * `three` is bundled into the client half on purpose: it is not in the web
 * shell's frozen module table, and this package is the only consumer. The
 * factory body stays lazy, so the renderer code runs only when the scene panel
 * is first opened.
 */

import { build } from 'esbuild'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
await mkdir(join(root, 'lib'), { recursive: true })

await build({
  entryPoints: [join(root, 'src/index.ts')],
  outfile: join(root, 'lib/index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  packages: 'external',
  sourcemap: false,
  logLevel: 'warning',
})

const client = await build({
  entryPoints: [join(root, 'src/client/index.tsx')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  // React and the host primitives come from the shell's frozen module table.
  external: [
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/dsh-client-ui-primitives',
  ],
  define: { 'process.env.NODE_ENV': '"production"' },
  sourcemap: false,
  logLevel: 'warning',
  loader: { '.png': 'dataurl' },
})

const body = client.outputFiles[0].text
const wrapped = `window.__ModuleLoader__.load({
  id: "spin-cockpit-scene",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
${body}
    return module.exports;
  }
});
`
await writeFile(join(root, 'lib/client.js'), wrapped, 'utf8')
console.log(`scene client bundle: ${(wrapped.length / 1024).toFixed(0)} KiB`)
