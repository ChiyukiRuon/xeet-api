import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const revision = '095ba15047fe5111bd93c64a726c027eb9794960'
const bundle = '0f4aecad2e6c084a'
const source = resolve('.upstream')
const wasm = `public/wasm/${bundle}`
function git(...args) {
    return execFileSync('git', ['-c', `safe.directory=${source.replaceAll('\\', '/')}`, '-C', source, ...args], { encoding: 'utf8' }).trim()
}

if (!existsSync(source)) {
    await mkdir(source)
    git('init')
    git('fetch', '--depth=1', 'https://github.com/rauchg/xeet.git', revision)
    git('checkout', '--detach', 'FETCH_HEAD')
}
if (git('rev-parse', 'HEAD') !== revision) throw new Error('Unexpected Playground source revision')
await mkdir(wasm, { recursive: true })
for (const file of ['xeet_wasm.js', 'xeet_wasm_bg.wasm']) {
    const cached = `scripts/wasm/${bundle}/${file}`
    if (existsSync(cached)) {
        await cp(cached, `${wasm}/${file}`)
        continue
    }
    execFileSync('curl', ['--fail', '--location', '--retry', '3', '--output', `${wasm}/${file}`, `https://xeet-rs.vercel.app/wasm/${bundle}/${file}`], { stdio: 'inherit' })
}
await cp('node_modules/@xeet/core/wasm/fonts', `${wasm}/fonts`, { recursive: true })
const hash = createHash('sha256')
for (const name of ['xeet_wasm.js', 'xeet_wasm_bg.wasm', ...(await readdir(`${wasm}/fonts`)).sort().map(name => `fonts/${name}`)]) {
    hash.update(await readFile(`${wasm}/${name}`))
}
if (!hash.digest('hex').startsWith(bundle)) throw new Error('Playground WASM/font bundle checksum mismatch')
await cp(`${source}/app/_assets`, 'public/assets', { recursive: true })
await cp(`${source}/app/globals.css`, 'public/style.css')
await cp(`${source}/LICENSE`, 'public/LICENSE')
await cp(`${source}/app/_lib`, 'public/app/_lib', {
    recursive: true,
    filter: path => !path.endsWith('playground-resolve-server.js')
})
const urls = {}
for (const folder of ['avatars', 'cards']) {
    for (const file of await readdir(`public/assets/${folder}`)) {
        urls[`./${folder}/${file}`] = `/assets/${folder}/${file}`
    }
}
await writeFile('public/app/_lib/asset-urls.js', `export const ASSET_URL_MAP = ${JSON.stringify(urls)}`)
await mkdir('public/packages/xeet/src', { recursive: true })
await cp(`${source}/packages/xeet/src/fonts.js`, 'public/packages/xeet/src/fonts.js')
await mkdir('public/app/_generated', { recursive: true })
await writeFile('public/app/_generated/wasm-manifest.js', `export const WASM_DIR = '/wasm/${bundle}'\nexport const WASM_BYTES = ${(await stat(`${wasm}/xeet_wasm_bg.wasm`)).size}\n`)
const { MAIN_HTML } = await import(pathToFileURL(`${source}/app/_lib/main-markup.js`))
const fonts = ['Sans', 'Serif', 'Mono'].map(face => `@font-face{font-family:Geist${face};src:url('/assets/fonts/Geist${face}.woff2')} `).join('')
await writeFile('public/index.html', `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>xeet</title><link rel="stylesheet" href="/style.css"><style>${fonts}:root{--font-sans:GeistSans;--font-serif:GeistSerif;--font-mono:GeistMono}</style><main>${MAIN_HTML}</main><script type="module">import { bootPlayground } from '/app/_lib/boot-playground.js'; bootPlayground()</script></html>`)
