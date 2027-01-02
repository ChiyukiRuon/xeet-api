import { parentPort } from 'node:worker_threads'
import { loadXeet } from '@xeet/core/node'
import { resolvePost } from './resolve-post.js'
import { nativeSources } from './media.js'
import { networkHost } from './network.js'

const xeet = await loadXeet()
const useFxTwitter = process.env.XEET_FXTWITTER === 'true'

async function run({ operation, body, logoOffset }) {
    const signal = AbortSignal.timeout(useFxTwitter ? 32_000 : 20_000)
    const host = networkHost(signal)
    const options = body.options ?? {}
    const { width, dpr, surface } = options
    const settings = { media: true, width, dpr, surface }
    try {
        if (operation === 'resolve-links') {
            const links = {}
            for (const url of body.urls) links[url] = await xeet.resolveLinks(url, { media: body.media !== false }, host)
            return { result: { links } }
        }
        if (operation === 'resolve') {
            const { post, links, source, warnings, cacheMs } = await resolvePost(xeet, body.input, {
                media: body.media !== false, width: body.width, dpr: body.dpr
            }, host, useFxTwitter)
            return { result: { post, links, source, warnings, kind: source?.id ? 'url' : 'text' }, cacheMs }
        }
        if (operation === 'prepare') {
            const { post, media, source, attachments, language, cacheMs } = await resolvePost(xeet, body.url, settings, host, useFxTwitter)
            const sources = nativeSources(media ?? {}, source?.pageHtml)
            return { result: { post, sources, attachments, language }, cacheMs }
        }
        const { post, cacheMs } = body.post ? { post: body.post } : await resolvePost(xeet, body.url, settings, host, useFxTwitter)
        if (operation === 'explain') return { result: xeet.explain(post, options), cacheMs }
        let result
        if (logoOffset !== undefined) {
            try {
                const { renderDeepSeek } = await import('./deepseek.js')
                result = await renderDeepSeek(xeet, post, options, logoOffset)
            } catch {
                // A logo failure should never discard a valid translation.
            }
        }
        result ??= xeet.renderPng(post, options)
        return { result, cacheMs }
    } finally {
        if (signal.aborted) throw Object.assign(new Error('Upstream request timed out'), { status: 504, code: 'UPSTREAM_TIMEOUT' })
    }
}

parentPort.on('message', async job => {
    try {
        const result = await run(job)
        parentPort.postMessage({ result })
    } catch (error) {
        parentPort.postMessage({ error: {
            status: error.status ?? 500,
            code: error.code ?? 'INTERNAL_ERROR',
            message: error.message
        } })
    }
})
parentPort.postMessage({ ready: true })
