import { parseFragment } from 'parse5'

const statusUrl = /^https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/(?:\w+|i\/web)\/status\/(\d{1,20})\/?(?:[?#]\S*)?$/i

async function fetchResource(host, resource, request, timeouts) {
    for (const [index, timeoutMs] of timeouts.entries()) {
        const started = Date.now()
        try {
            const response = await host.fetch({ ...request, timeoutMs })
            if (response.status < 500 && response.status !== 408) return response
            throw Object.assign(new Error('Upstream unavailable'), { status: response.status })
        } catch (error) {
            console.warn(JSON.stringify({
                resource, attempt: index + 1, durationMs: Date.now() - started,
                reason: error.status ?? error.cause?.code ?? error.name
            }))
            if (index === timeouts.length - 1) throw error
        }
    }
}

async function readJson(host, url, resource) {
    const response = await fetchResource(host, resource, {
        url, headers: { accept: 'application/json', 'user-agent': 'xeet-api/0.1.0 (post preview)' },
        maxBytes: 256 * 1024
    }, resource === 'fxtwitter' ? [8000, 4000] : [4000])
    if (response.status !== 200 || response.truncated) {
        console.warn(JSON.stringify({ resource, status: response.status, truncated: response.truncated }))
    }
    if (response.status === 404 || response.status === 403) return null
    if (response.status !== 200 || response.truncated) throw new Error('Unavailable post data')
    return JSON.parse(new TextDecoder().decode(response.body))
}

async function image(host, address, avatar = false) {
    if (!URL.canParse(address)) return
    const url = new URL(address)
    if (url.origin !== 'https://pbs.twimg.com' || url.username || url.password) return
    const resource = avatar ? 'avatar' : 'media'
    for (const size of avatar ? ['avatar'] : ['medium', 'small']) {
        if (!avatar) url.searchParams.set('name', size)
        try {
            const response = await fetchResource(host, resource, {
                url: url.href, maxBytes: avatar ? 512 * 1024 : 3 * 1024 * 1024
            }, [size === 'medium' ? 5000 : 3000])
            if (response.status === 200 && !response.truncated && response.body.length &&
                /^image\/(?:jpeg|png|webp)\b/i.test(response.headers['content-type'])) {
                return Buffer.from(response.body).toString('base64')
            }
            console.warn(JSON.stringify({ resource, size, status: response.status, truncated: response.truncated }))
            if (response.status === 429) return
        } catch {
            // fetchResource logged the failure. Try the smaller photo before giving up.
        }
    }
}

function attachment(item) {
    const type = item.type === 'photo' ? 'image' : item.type
    const variants = (item.variants ?? []).filter(v => v.content_type === 'video/mp4')
        .map(v => ({ url: v.url, bitrate: v.bitrate }))
    return { type, url: item.url, width: item.width, height: item.height, variants, duration: item.duration }
}

async function fromFxTwitter(host, id, media) {
    const data = await readJson(host, 'https://api.fxtwitter.com/status/' + id, 'fxtwitter')
    const tweet = data?.tweet
    if (tweet?.id !== id || typeof tweet.text !== 'string' || !tweet.author?.screen_name) return
    const author = { name: tweet.author.name, handle: tweet.author.screen_name }
    const post = { text: tweet.text, author, now: new Date().toISOString() }
    if (tweet.author.verification?.verified) author.verified = 'blue'
    if (Number.isSafeInteger(tweet.created_timestamp)) {
        post.createdAt = new Date(tweet.created_timestamp * 1000).toISOString()
    }
    const items = (tweet.media?.all ?? []).slice(0, 20).filter(item =>
        ['photo', 'video', 'gif'].includes(item.type) &&
        Number.isInteger(item.width) && item.width > 0 && Number.isInteger(item.height) && item.height > 0
    )
    if (!post.text.trim() && !items.length) return
    if (items.length) {
        post.media = items.map(({ type, width, height }) => ({
            kind: type === 'photo' ? 'image' : type, width, height
        }))
    }
    const attachments = items.map(attachment)
    if (media) {
        const [avatar, ...images] = await Promise.all([
            image(host, tweet.author.avatar_url, true),
            ...items.slice(0, 4).map(item => image(host, item.type === 'photo' ? item.url : item.thumbnail_url))
        ])
        if (avatar) author.avatar = avatar
        if (items.length) {
            post.media = post.media.filter((item, index) => {
                item.data = images[index]
                attachments[index].preview = !!item.data
                return !!item.data
            })
            if (!post.media.length) return
        }
    }
    for (const item of (tweet.quote?.media?.all ?? []).slice(0, 4)) {
        if (['photo', 'video', 'gif'].includes(item.type)) attachments.push({ ...attachment(item), quoted: true })
    }
    return { post, attachments, language: tweet.lang }
}

function paragraphText(node) {
    if (node.nodeName === '#text') return node.value
    if (node.tagName === 'br') return '\n'
    if (node.tagName === 'a') {
        const href = node.attrs.find(attr => attr.name === 'href')?.value
        if (href?.startsWith('https://t.co/')) return href
    }
    if (!['p', 'a', 'span'].includes(node.tagName)) return ''
    return node.childNodes.map(paragraphText).join('')
}

async function fromOEmbed(host, id) {
    const params = new URLSearchParams({
        url: 'https://x.com/i/status/' + id, omit_script: 'true', hide_thread: 'true', dnt: 'true'
    })
    const data = await readJson(host, 'https://publish.x.com/oembed?' + params, 'oembed')
    if (!data) return
    const handle = /^https:\/\/(?:x|twitter)\.com\/(\w+)\/?$/.exec(data.author_url)?.[1]
    if (!handle || statusUrl.exec(data.url)?.[1] !== id) throw new Error('Unexpected oEmbed post')
    const quote = parseFragment(data.html).childNodes.find(node => node.tagName === 'blockquote')
    const paragraph = quote?.childNodes.find(node => node.tagName === 'p')
    const text = paragraph && paragraphText(paragraph).trim()
    if (!text) throw new Error('Missing oEmbed text')
    return { text, author: { name: data.author_name, handle } }
}

export async function resolvePost(xeet, input, settings, host, useFxTwitter) {
    try {
        return await xeet.resolve(input, settings, host)
    } catch (error) {
        const id = statusUrl.exec(input.trim())?.[1]
        if (error.code !== 'not_found' || error.status !== 404 || !id) throw error

        let resolved
        if (useFxTwitter) {
            try {
                resolved = await fromFxTwitter(host, id, settings.media)
            } catch (failure) {
                console.warn(JSON.stringify({ resource: 'fxtwitter', reason: failure.name }))
            }
            if (!resolved) console.warn(JSON.stringify({ fallback: 'oembed', reason: 'no_usable_post' }))
        }
        let post = resolved?.post
        const provider = post ? 'FxTwitter' : 'X oEmbed'
        // Never let a transient text-only fallback mask a recovered image provider.
        const cacheMs = useFxTwitter && !post ? 0 : undefined
        if (!post) {
            try {
                post = await fromOEmbed(host, id)
            } catch {
                throw Object.assign(new Error('Could not read X post data'), { status: 502, code: 'resolve_failed' })
            }
        }
        if (!post) throw error
        return {
            ...resolved, post, cacheMs, links: {}, media: {}, warnings: ['Resolved via ' + provider],
            source: { id, url: 'https://x.com/i/status/' + id, appVersion: null, pinned: false }
        }
    }
}
