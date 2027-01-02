import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname } from 'node:path'
import { createPool } from './pool.js'
import { getMedia, preview } from './preview.js'

const workers = Number(process.env.XEET_WORKERS ?? 1)
if (!Number.isInteger(workers) || workers < 1 || workers > 8) throw new Error('XEET_WORKERS must be 1..8')
const digest = value => createHash('sha256').update(value).digest()
if (!process.env.API_KEY?.trim()) throw new Error('API_KEY is required')
const credential = digest(`Bearer ${process.env.API_KEY}`)
const files = new Set((await readdir('public', { recursive: true })).map(name => name.replaceAll('\\', '/')))
if (!files.has('index.html')) throw new Error('Run npm run build first')
const perform = await createPool(workers)
const cache = new Map()
let cachedBytes = 0
const mediaTypes = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
    '.wasm': 'application/wasm', '.json': 'application/json', '.woff2': 'font/woff2',
    '.png': 'image/png', '.jpg': 'image/jpeg'
}
function fail(status, code, message) {
    throw Object.assign(new Error(message), { status, code })
}
function object(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}
async function readBody(req, limit) {
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use Content-Type: application/json')
    }
    let length = 0
    const chunks = []
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length
        if (length > limit) {
            req.resume()
            fail(413, 'BODY_TOO_LARGE', 'Request body exceeds the size limit')
        }
        chunks.push(chunk)
    }
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString()) }
    catch { fail(400, 'INVALID_JSON', 'Malformed JSON') }
    if (!object(body)) fail(400, 'INVALID_INPUT', 'Expected a JSON object')
    return body
}
function validate(body) {
    if (('post' in body) === ('url' in body)) fail(400, 'INVALID_INPUT', 'Supply exactly one of post or url')
    if ('post' in body && (!object(body.post) || typeof body.post.text !== 'string')) {
        fail(400, 'INVALID_INPUT', 'post.text must be a string')
    }
    if ('url' in body) {
        if (typeof body.url !== 'string' || !/^https:\/\/(?:www\.)?(?:x|twitter)\.com\/(?:[\w]+|i\/web)\/status\/\d+\/?(?:[?#][^\s]*)?$/i.test(body.url)) {
            fail(400, 'INVALID_INPUT', 'Expected an HTTPS X status URL')
        }
        const url = new URL(body.url)
        body.url = 'https://x.com' + url.pathname.replace(/^\/i\/web\//, '/i/').replace(/\/$/, '')
    }
    if ('options' in body && !object(body.options)) fail(400, 'INVALID_INPUT', 'options must be an object')
}

async function execute(operation, body, logoOffset) {
    const key = digest(JSON.stringify([operation, body, logoOffset])).toString('hex')
    const hit = cache.get(key)
    if (hit && hit.expires > Date.now()) return hit.result
    const { result, cacheMs = 60_000 } = await perform({ operation, body, logoOffset })
    if (!cacheMs) return result
    const bytes = result instanceof Uint8Array ? result.byteLength : Buffer.byteLength(JSON.stringify(result))
    if (bytes <= 4 * 1024 * 1024) {
        if (cache.has(key)) cachedBytes -= cache.get(key).bytes
        cache.delete(key)
        cache.set(key, { result, bytes, expires: Date.now() + cacheMs })
        cachedBytes += bytes
        while (cache.size > 64 || cachedBytes > 16 * 1024 * 1024) {
            const [oldKey, entry] = cache.entries().next().value
            cachedBytes -= entry.bytes
            cache.delete(oldKey)
        }
    }
    return result
}

let windowStart = 0
let playgroundCalls = 0
const server = createServer(async (req, res) => {
    const requestId = randomUUID()
    res.setHeader('X-Request-Id', requestId)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    function json(status, data, error = null, raw = false) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(raw ? data : { ok: !error, data, error, requestId }))
    }
    try {
        const { pathname, searchParams } = new URL(req.url, 'http://localhost')
        const name = pathname === '/' ? 'index.html' : pathname.slice(1)
        if ((req.method === 'GET' || req.method === 'HEAD') && files.has(name) && (extname(name) || name === 'LICENSE')) {
            res.setHeader('Content-Type', mediaTypes[extname(name)] ?? 'application/octet-stream')
            if (req.method === 'HEAD') return res.end()
            const file = createReadStream('public/' + name)
            file.on('error', () => res.destroy())
            res.on('close', () => file.destroy())
            return file.pipe(res)
        }
        if (pathname === '/healthz' && req.method === 'GET') return json(200, { ready: true })
        const media = /^\/api\/v1\/media\/([a-f0-9-]{36})\/(\d{1,2})$/.exec(pathname)
        if (media) {
            if (req.method !== 'GET') fail(405, 'METHOD_NOT_ALLOWED', 'Use GET')
            if (!timingSafeEqual(credential, digest(req.headers.authorization ?? ''))) fail(401, 'UNAUTHORIZED', 'Invalid API key')
            const controller = new AbortController()
            res.once('close', () => controller.abort())
            const file = await getMedia(media[1], Number(media[2]), searchParams, controller.signal)
            res.writeHead(200, { 'Content-Type': file.mime, 'Content-Length': file.body.length, 'Cache-Control': 'private, no-store' })
            return res.end(file.body)
        }
        const playground = ['/_playground/resolve', '/_playground/resolve-links'].includes(pathname)
        if (!playground && !['/api/v1/render', '/api/v1/explain'].includes(pathname)) fail(404, 'NOT_FOUND', 'Unknown endpoint')
        if (req.method !== 'POST') {
            res.setHeader('Allow', 'POST')
            fail(405, 'METHOD_NOT_ALLOWED', 'Use POST')
        }
        const operation = pathname.split('/').pop()
        if (playground) {
            if (Date.now() - windowStart >= 60_000) {
                windowStart = Date.now()
                playgroundCalls = 0
            }
            if (++playgroundCalls > 30) fail(429, 'RATE_LIMITED', 'Playground request limit reached')
            const body = await readBody(req, 256 * 1024)
            if (operation === 'resolve' && (typeof body.input !== 'string' || !body.input.trim())) fail(400, 'INVALID_INPUT', 'input is required')
            if (operation === 'resolve-links' && (!Array.isArray(body.urls) || body.urls.length > 4 || body.urls.some(url => typeof url !== 'string'))) fail(400, 'INVALID_INPUT', 'Expected up to four URLs')
            return json(200, await execute(operation, body), null, true)
        }
        if (!timingSafeEqual(credential, digest(req.headers.authorization ?? ''))) fail(401, 'UNAUTHORIZED', 'Invalid API key')
        const format = searchParams.get('format') ?? 'json'
        if (searchParams.getAll('format').length > 1 || !['json', 'png'].includes(format) || (operation === 'explain' && format !== 'json')) {
            fail(400, 'INVALID_FORMAT', 'Unsupported response format')
        }
        const body = await readBody(req, 2 * 1024 * 1024)
        if (body.renderToken !== undefined) {
            if (!object(body) || typeof body.renderToken !== 'string' || !body.renderToken || 'post' in body || 'url' in body) {
                fail(400, 'INVALID_INPUT', 'Supply a render token alone with the translation')
            }
        } else validate(body)
        const extended = body.translation !== undefined || body.includeMedia !== undefined || body.renderToken !== undefined
        const { result, extra } = extended
            ? await preview(operation, body, execute)
            : { result: await execute(operation, body), extra: {} }
        if (operation === 'explain') return json(200, { ...result, ...extra })
        const png = Buffer.from(result.buffer, result.byteOffset, result.byteLength)
        if (format === 'png') {
            res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
            return res.end(png)
        }
        return json(200, { image: { mimeType: 'image/png', base64: png.toString('base64') }, ...extra })
    } catch (error) {
        const status = error.status ?? 500
        const code = error.code ?? 'INTERNAL_ERROR'
        console.error(JSON.stringify({ requestId, status, code }))
        json(status, null, { code, message: status === 500 ? 'Internal server error' : error.message })
    }
})
server.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? '127.0.0.1', () => {
    console.log(`xeet ready on port ${server.address().port}`)
})
