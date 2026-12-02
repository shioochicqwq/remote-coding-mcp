import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const webDir = path.join(root, 'web')
const outDir = path.join(root, 'dist', 'web')
const assetsDir = path.join(outDir, 'assets')
const tscEntry = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc')

if (!fs.existsSync(tscEntry)) {
  throw new Error(`TypeScript compiler not found at ${tscEntry}`)
}

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(assetsDir, { recursive: true })

execFileSync(process.execPath, [tscEntry, '-p', path.join(root, 'tsconfig.web.json')], {
  cwd: root,
  stdio: 'inherit',
})

fs.copyFileSync(path.join(webDir, 'index.html'), path.join(outDir, 'index.html'))
fs.copyFileSync(path.join(webDir, 'styles.css'), path.join(outDir, 'styles.css'))

for (const required of ['index.html', 'styles.css', path.join('assets', 'app.js')]) {
  const full = path.join(outDir, required)
  if (!fs.existsSync(full)) {
    throw new Error(`Expected built frontend asset missing: ${full}`)
  }
}
