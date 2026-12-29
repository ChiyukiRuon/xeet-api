import { networkHost } from './network.js'

const MiB = 1024 * 1024
const types = /^image\/(?:png|jpeg|webp|gif)$/

function safeUrl(address, video) {
    if (typeof address !== 'string' || !URL.canParse(address)) return
    const url = new URL(address)
    if (url.username || url.password) return
    if (video) {
        if (url.origin !== 'https://video.twimg.com' || !/\.mp4$/i.test(url.pathname)) return
    } else {
        if (url.origin !== 'https://pbs.twimg.com' || !url.pathname.startsWith('/media/')) return
        url.searchParams.set('name', 'orig')
    }
    return url.href
}

// Match MP4s to their poster ID rather than attaching unrelated page videos.
export function nativeSources(media, html = '') {
    const videos = new Map()
    if (html && Object.values(media).some(asset => asset.role.includes('media:'))) {
        for (const match of html.replaceAll('\\/', '/').matchAll(/https:\/\/video\.twimg\.com\/(?:ext_tw_video|amplify_video|tweet_video)\/([\w-]+)(?:\/[\w./-]+)?\.mp4/g)) {
            const [, id] = match
            if (!videos.has(id)) videos.set(id, [])
            videos.get(id).push({ url: match[0], bitrate: 0 })
        }
    }
    return Object.entries(media).map(([url, asset]) => {
        const key = /\/(?:ext_tw_video|amplify_video|tweet_video)_thumb\/([\w-]+)/.exec(url)?.[1]
        return { url, role: asset.role, variants: videos.get(key) }
    })
}

export function videoCandidates(item, maxBytes) {
    const variants = item.variants ?? []
    if (!variants.length) return [item.url]
    const ranked = [...variants].sort((a, b) => b.bitrate - a.bitrate)
    const fitting = ranked.filter(v => !item.duration || v.bitrate * item.duration / 8 <= maxBytes)
    const list = fitting.length ? fitting : [ranked.at(-1)]
    return [...new Set([list[0].url, list[1]?.url, list.at(-1).url].filter(Boolean))]
}

export function collectMedia({ post, sources = [], attachments }, includeQuoted) {
    const result = []
    const seen = new Set()
    function add(item, preview) {
        if (!['image', 'video', 'gif'].includes(item.type)) return
        const variants = (item.variants ?? []).map(v => ({ ...v, url: safeUrl(v.url, true) })).filter(v => v.url)
        const url = safeUrl(item.url, item.type !== 'image') ?? variants[0]?.url
        const fallback = preview?.data
        if (!url && !fallback) return
        const key = url ?? fallback
        if (seen.has(key)) return
        seen.add(key)
        result.push({
            // Keep the source kind so clients can distinguish a poster from a standalone photo.
            type: item.type, width: item.width, height: item.height,
            quoted: !!item.quoted, url, fallback, variants, duration: item.duration
        })
    }
    if (attachments) {
        let index = 0
        for (const item of attachments) {
            if (item.quoted && !includeQuoted) continue
            add(item, item.preview ? post.media?.[index++] : undefined)
        }
    } else {
        for (const quoted of includeQuoted ? [false, true] : [false]) {
            const media = (quoted ? post.quote : post)?.media ?? []
            for (const [index, item] of media.slice(0, 20).entries()) {
                const role = (quoted ? 'quoted ' : '') + 'media:' + index
                const source = sources.find(entry => entry.role === role)
                add({ type: item.kind, width: item.width, height: item.height, quoted,
                    url: source?.url, variants: source?.variants, duration: item.duration }, item)
            }
        }
    }
    return result
}

function previewImage(data) {
    if (typeof data !== 'string') return
    const body = Buffer.from(data, 'base64')
    let mime
    if (body.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') mime = 'image/png'
    else if (body[0] === 255 && body[1] === 216) mime = 'image/jpeg'
    else if (body.toString('ascii', 8, 12) === 'WEBP') mime = 'image/webp'
    else if (body.toString('ascii', 0, 3) === 'GIF') mime = 'image/gif'
    if (mime && body.length <= 12 * MiB) return { mime, body }
}

let downloads = 0

export async function downloadMedia(item, preview, maxVideoMB, signal) {
    if ((preview && item.fallback) || !item.url) return previewImage(item.fallback)
    if (downloads >= 4) throw Object.assign(new Error('Media downloads busy'), { code: 'BUSY', status: 503 })
    downloads++
    try {
        const video = item.type !== 'image'
        const maxBytes = (video ? maxVideoMB : 12) * MiB
        const host = networkHost(signal)
        const candidates = video ? videoCandidates(item, maxBytes) : [item.url]
        for (const url of candidates) {
            if (signal.aborted) break
            try {
                const response = await host.fetch({ url, maxBytes, timeoutMs: video ? 15_000 : 10_000 })
                const mime = response.headers['content-type']?.split(';')[0]
                if (response.status === 200 && !response.truncated && response.body.length &&
                    (video ? mime === 'video/mp4' : types.test(mime))) {
                    return { mime, body: response.body }
                }
            } catch {
                // Try a lower bitrate before falling back to the embedded preview.
            }
        }
    } finally {
        downloads--
    }
    return previewImage(item.fallback)
}
