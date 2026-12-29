import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { parentPort } from 'node:worker_threads'
import { loadXeet } from '@xeet/core/node'
import { whatwgHost } from '@xeet/core/resolve'
import ipaddr from 'ipaddr.js'
import { Agent, ProxyAgent, fetch } from 'undici'
import { resolvePost } from './resolve-post.js'

const xeet = await loadXeet()
const useFxTwitter = process.env.XEET_FXTWITTER === 'true'
const xProxy = process.env.XEET_X_PROXY ? new ProxyAgent(process.env.XEET_X_PROXY) : null
const xHosts = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'publish.x.com', 'api.fxtwitter.com', 't.co', 'pbs.twimg.com', 'video.twimg.com', 'abs.twimg.com'])
function publicAddress(address) {
    if (ipaddr.process(address).range() !== 'unicast') throw new Error('Only public addresses are allowed')
}

async function addresses(hostname, options = {}) {
    const records = await lookup(hostname, { ...options, all: true })
    for (const record of records) publicAddress(record.address)
    return records
}

// Check the actual socket lookup as well as the resolver's preflight lookup.
const dispatcher = new Agent({ connect: {
    lookup(host, options, callback) {
        addresses(host, options).then(records => {
            if (options.all) callback(null, records)
            else callback(null, records[0].address, records[0].family)
        }).catch(callback)
    }
} })

function networkHost(signal) {
    return whatwgHost({
        // With a proxy, DNS for the fixed X hosts is performed at the proxy.
        // All other hosts still use the guarded direct socket lookup.
        lookup: xProxy ? undefined : async name => (await addresses(name)).map(record => record.address),
        fetch(url, init) {
            const target = new URL(url)
            const hostname = target.hostname.replace(/^\[|\]$/g, '')
            if (target.protocol !== 'https:' || target.port || target.username || target.password) {
                throw new Error('Only public HTTPS URLs on port 443 are allowed')
            }
            if (isIP(hostname)) publicAddress(hostname)
            const route = xProxy && xHosts.has(hostname) ? xProxy : dispatcher
            return fetch(target, { ...init, dispatcher: route, signal: AbortSignal.any([signal, init.signal]) })
        }
    })
}

async function run({ operation, body }) {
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
        const { post, cacheMs } = body.post ? { post: body.post } : await resolvePost(xeet, body.url, settings, host, useFxTwitter)
        const result = operation === 'explain' ? xeet.explain(post, options) : xeet.renderPng(post, options)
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
