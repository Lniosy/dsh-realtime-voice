/** Build lib/: the host module, the browser bundle for the DSH module loader, and the VAD assets it loads. */
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const lib = join(root, 'lib')
const { name } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const require = createRequire(import.meta.url)

await rm(lib, { recursive: true, force: true })
await mkdir(join(lib, 'assets'), { recursive: true })

await build({
  absWorkingDir: root, entryPoints: { index: 'src/index.ts', ui: 'src/desktop/ui.ts' }, outdir: 'lib', bundle: true, format: 'esm', platform: 'node',
  target: 'node22', packages: 'external', charset: 'utf8',
})

await build({
  absWorkingDir: root, entryPoints: ['src/client/client.tsx'], outfile: 'lib/client.js', bundle: true, format: 'cjs', platform: 'browser',
  target: 'es2022', jsx: 'automatic', charset: 'utf8', minifySyntax: true, minifyWhitespace: true, legalComments: 'none',
  // Provided by the DSH page; everything else is private to this bundle.
  external: ['react', 'react/jsx-runtime'],
  // vad-web imports both entries; only the WebAssembly one is used.
  alias: { 'onnxruntime-web': 'onnxruntime-web/wasm', 'onnxruntime-web/wasm': 'onnxruntime-web/wasm' },
  define: { 'process.env.NODE_ENV': '"production"' },
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(name)},factory:(require)=>{var module={exports:{}};var exports=module.exports;` },
  footer: { js: 'return module.exports;}});' },
})

const vad = dirname(require.resolve('@ricky0123/vad-web'))
const ort = dirname(require.resolve('onnxruntime-web/wasm'))
for (const [from, file] of [[vad, 'silero_vad_v5.onnx'], [vad, 'vad.worklet.bundle.min.js'],
  [ort, 'ort-wasm-simd-threaded.mjs'], [ort, 'ort-wasm-simd-threaded.wasm']]) {
  await copyFile(join(from, file), join(lib, 'assets', file))
}
