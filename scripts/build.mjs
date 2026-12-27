/** Build lib/: the host module, the browser bundle for the DSH module loader, the VAD assets it loads, and the native helper. */
import { execFile } from 'node:child_process'
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const lib = join(root, 'lib')
const { name } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const require = createRequire(import.meta.url)
const run = promisify(execFile)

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

if (process.platform === 'darwin') {
  try {
    await run('clang', ['--version'])
    const helper = join(lib, 'voice-helper')
    await run('clang', [
      '-O2', '-fobjc-arc', '-mmacosx-version-min=13.0', '-arch', 'arm64', '-arch', 'x86_64',
      join(root, 'native', 'voice-helper.m'), '-o', helper,
      '-framework', 'AppKit', '-framework', 'ApplicationServices', '-framework', 'ScreenCaptureKit',
      '-framework', 'Vision', '-framework', 'CoreImage', '-framework', 'CoreMedia', '-framework', 'CoreVideo',
      '-framework', 'Carbon',
    ])
    await run('codesign', ['--force', '--sign', '-', helper])
  } catch (error) {
    const missing = error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
    if (missing) console.log('native helper: clang not found, skipping lib/voice-helper')
    else {
      console.error('native helper: compile failed, continuing without lib/voice-helper')
      if (error && typeof error === 'object' && 'stderr' in error) console.error(String(error.stderr))
    }
  }
}
