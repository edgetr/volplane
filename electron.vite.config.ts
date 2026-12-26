import { readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// A release build embeds the production Google Desktop client from a JSON file outside Git.
// See src/main/auth/google-client.ts.
const release = process.env.VOLPLANE_RELEASE === '1'
function googleClient() {
  const file = process.env.VOLPLANE_GOOGLE_CLIENT
  if (!file) {
    if (release)
      throw new Error('VOLPLANE_RELEASE=1 needs VOLPLANE_GOOGLE_CLIENT: the Desktop client JSON path.')
    return null
  }
  const path = resolve(file),
    inside = relative(process.cwd(), path)
  if (!inside.startsWith('..') && !isAbsolute(inside))
    throw new Error('VOLPLANE_GOOGLE_CLIENT must point outside the repository.')
  const { client_id, client_secret } = JSON.parse(readFileSync(path, 'utf8')).installed ?? {}
  if (
    typeof client_id !== 'string' ||
    !/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(client_id) ||
    typeof client_secret !== 'string' ||
    !client_secret
  )
    throw new Error('VOLPLANE_GOOGLE_CLIENT is not a Google Desktop OAuth client JSON.')
  return { client_id, client_secret }
}

// Windows updates verify against Volplane's update key (src/main/update-signature.ts). A local test
// build may embed another public key; a release always has the production one.
const updateKey = process.env.VOLPLANE_UPDATE_PUBLIC_KEY?.trim() || null
if (updateKey && release) throw new Error('A release build uses the production update key.')
if (updateKey && !/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/.test(updateKey))
  throw new Error('VOLPLANE_UPDATE_PUBLIC_KEY must be an Ed25519 public key (SPKI DER, base64).')

export default defineConfig({
  main: {
    build: { externalizeDeps: true },
    define: {
      __VOLPLANE_RELEASE__: JSON.stringify(release),
      __VOLPLANE_GOOGLE_CLIENT__: JSON.stringify(googleClient()),
      __VOLPLANE_UPDATE_KEY__: JSON.stringify(updateKey),
      __VOLPLANE_TOKEN_RANKS__: JSON.stringify('./o200k_base.js')
    },
    plugins: [
      {
        name: 'token-ranks',
        // Read at the first token count (src/main/ai/budget.ts), never at startup.
        generateBundle() {
          const source = readFileSync(resolve('node_modules/gpt-tokenizer/cjs/bpeRanks/o200k_base.js'))
          this.emitFile({ type: 'asset', fileName: 'o200k_base.js', source })
        }
      }
    ]
  },
  // Bundle Zod into the sandboxed preload; sandbox require only supports Electron built-ins.
  preload: { build: { externalizeDeps: false } },
  renderer: {
    // Minified: the window parses less code at startup. The inbox, list and reader load first;
    // the composer, Settings, Ask AI, schedules, AI markdown and the welcome are their own chunks.
    // The probe window's page (src/main/probe.ts) is a second entry, sharing the reader's own code.
    build: {
      minify: true,
      sourcemap: process.env.VOLPLANE_SOURCEMAP === '1',
      rollupOptions: { input: { index: resolve('src/renderer/index.html'), probe: resolve('src/renderer/probe.html') } }
    },
    plugins: [
      {
        name: 'pdf-assets',
        // PDF.js reads only bundled decoding data. No CDN or document-provided URL is used. The
        // preview opens documents with useWasm: false (the page's CSP has no wasm-unsafe-eval) and
        // never runs PDF scripts, so it reads the JavaScript decoders in wasm/ and none of the
        // WebAssembly modules or the scripting engine (quickjs-eval).
        generateBundle() {
          for (const folder of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
            const directory = resolve('node_modules/pdfjs-dist', folder)
            for (const file of readdirSync(directory)) {
              if (folder === 'wasm' && /\.wasm$|^quickjs-eval|^LICENSE_(PDFJS_)?QCMS$/.test(file)) continue
              this.emitFile({ type: 'asset', fileName: `pdfjs/${folder}/${file}`, source: readFileSync(resolve(directory, file)) })
            }
          }
        },
        configureServer(server) {
          server.middlewares.use('/pdfjs/', (request, response, next) => {
            const match = /^\/(cmaps|standard_fonts|wasm|iccs)\/([a-zA-Z0-9_.-]+)$/.exec(request.url?.split('?')[0] ?? '')
            if (!match) return next()
            try {
              const bytes = readFileSync(resolve('node_modules/pdfjs-dist', match[1]!, match[2]!))
              response.setHeader('Content-Type', match[2]!.endsWith('.js') ? 'text/javascript' : 'application/octet-stream')
              response.end(bytes)
            } catch { next() }
          })
        }
      },
      react(),
      tailwindcss(),
      {
        name: 'development-csp',
        apply: 'serve',
        // Dev uses the main-process CSP header for Vite's refresh preamble; packaged HTML keeps its strict meta CSP.
        transformIndexHtml: (html) =>
          html.replace(/<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/, '')
      }
    ]
  }
})
