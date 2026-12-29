import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadXeet } from '@xeet/core/node'
import { whatwgHost } from '@xeet/core/resolve'
import { resolvePost } from '../src/resolve-post.js'

const xeet = await loadXeet()
const id = '2136681851159007636'
const url = 'https://x.com/example/status/' + id
const missing = Object.assign(new Error('No payload'), { status: 404, code: 'not_found' })
const unavailable = { resolve: async () => { throw missing } }
const tweet = {
    id, text: 'Hello', author: { screen_name: 'example', name: 'Example', avatar_url: 'https://pbs.twimg.com/profile_images/a.jpg' },
    created_timestamp: 1798259625, media: { all: [
        { type: 'photo', width: 1080, height: 721, url: 'https://pbs.twimg.com/media/image.jpg?name=orig' }
    ] }
}
const embed = {
    url, author_name: 'Example', author_url: 'https://x.com/example',
    html: '<blockquote><p>你好 &amp; hello<br>🌏 <a href="https://t.co/link">pic.twitter.com/link</a></p> &mdash; author</blockquote>'
}

test('an empty X page falls back to FxTwitter and renders the photo', async () => {
    const calls = []
    const png = xeet.renderPng({ text: 'test' }, { width: 200, dpr: 1 })
    const host = whatwgHost({ fetch: async (address, init) => {
        calls.push(address)
        assert.equal(init.redirect, 'manual')
        if (address === url) return new Response('<html><title>X</title></html>', { headers: { 'content-type': 'text/html' } })
        if (address === 'https://api.fxtwitter.com/status/' + id) return Response.json({ tweet })
        return new Response(png, { headers: { 'content-type': 'image/png' } })
    } })
    const { post, source } = await resolvePost(xeet, url, { media: true }, host, true)
    assert.equal(source.id, id)
    assert.equal(post.text, tweet.text)
    assert.equal(post.author.handle, 'example')
    assert.equal(post.author.avatar, Buffer.from(png).toString('base64'))
    assert.equal(post.media[0].data, post.author.avatar)
    assert.equal(xeet.explain(post).attachment.shown, 'media')
    assert.equal(Buffer.from(xeet.renderPng(post)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.deepEqual(calls, [url, 'https://api.fxtwitter.com/status/' + id, tweet.author.avatar_url, 'https://pbs.twimg.com/media/image.jpg?name=medium'])
})

test('oEmbed alone uses only the status ID and decodes the paragraph', async () => {
    const calls = []
    const host = whatwgHost({ fetch: async address => {
        calls.push(new URL(address))
        return Response.json(embed)
    } })
    const result = await resolvePost(unavailable, 'https://twitter.com/i/web/status/' + id + '?s=123', {}, host, false)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].origin, 'https://publish.x.com')
    assert.equal(calls[0].searchParams.get('url'), 'https://x.com/i/status/' + id)
    assert.equal(result.post.text, '你好 & hello\n🌏 https://t.co/link')
    assert.equal(result.post.author.handle, 'example')
})

test('unavailable, mismatched or unsafe media results fall back to oEmbed', async () => {
    for (const fx of [
        () => new Response(null, { status: 404 }),
        () => Response.json({ tweet: { ...tweet, id: '20' } }),
        () => Response.json({ tweet: { ...tweet, author: { screen_name: 'bad' }, media: { all: [
            { ...tweet.media.all[0], url: 'https://pbs.twimg.com@example.com/image.jpg' }
        ] } } })
    ]) {
        const calls = []
        const host = whatwgHost({ fetch: async address => {
            const domain = new URL(address).hostname
            calls.push(domain)
            return domain === 'api.fxtwitter.com' ? fx() : Response.json(embed)
        } })
        const result = await resolvePost(unavailable, url, { media: true }, host, true)
        assert.equal(result.post.author.handle, 'example')
        assert.equal(result.cacheMs, 0)
        assert.deepEqual(calls, ['api.fxtwitter.com', 'publish.x.com'])
    }
})

test('media disabled skips all asset downloads', async () => {
    const calls = []
    const host = whatwgHost({ fetch: async address => {
        calls.push(address)
        return Response.json({ tweet })
    } })
    const { post } = await resolvePost(unavailable, url, { media: false }, host, true)
    assert.deepEqual(calls, ['https://api.fxtwitter.com/status/' + id])
    assert.equal(post.media[0].data, undefined)
})

test('successful results, unrelated errors and non-status text never use fallbacks', async () => {
    const host = { fetch: () => assert.fail('unexpected fetch') }
    const success = { post: { text: 'original' } }
    assert.equal(await resolvePost({ resolve: async () => success }, url, {}, host, true), success)
    await assert.rejects(resolvePost(unavailable, 'plain text', {}, host, true), missing)
    const failure = Object.assign(new Error('invalid'), { code: 'invalid', status: 400 })
    await assert.rejects(resolvePost({ resolve: async () => { throw failure } }, url, {}, host, true), failure)
})

test('preserve genuine 404s and report malformed or unavailable embeds as upstream failures', async () => {
    const resolve = response => resolvePost(unavailable, url, {}, whatwgHost({ fetch: async () => response }), false)
    await assert.rejects(resolve(new Response(null, { status: 404 })), missing)
    await assert.rejects(resolve(Response.json({ ...embed, url: 'https://x.com/jack/status/20' })), { status: 502 })
    await assert.rejects(resolve(new Response(null, { status: 503 })), { status: 502 })
})

test('retry transient metadata failures and fetch a smaller photo when the first download fails', async () => {
    const timeouts = []
    const sizes = []
    const png = xeet.renderPng({ text: 'fixture' })
    const host = { async fetch(request) {
        const address = new URL(request.url)
        if (address.hostname === 'api.fxtwitter.com') {
            timeouts.push(request.timeoutMs)
            if (timeouts.length === 1) throw new DOMException('timed out', 'TimeoutError')
            return { status: 200, body: Buffer.from(JSON.stringify({ tweet })) }
        }
        if (address.pathname.startsWith('/media/')) {
            sizes.push(address.searchParams.get('name'))
            if (sizes.length === 1) return { status: 503 }
        }
        return { status: 200, headers: { 'content-type': 'image/png' }, body: png }
    } }
    const result = await resolvePost(unavailable, url, { media: true }, host, true)
    assert.deepEqual(timeouts, [8000, 4000])
    assert.deepEqual(sizes, ['medium', 'small'])
    assert.equal(result.post.media[0].data, Buffer.from(png).toString('base64'))
    assert.notEqual(result.cacheMs, 0)
})

test('two temporary failures still allow uncached text, without retrying rate limits', async () => {
    for (const status of [503, 429]) {
        let attempts = 0
        const host = whatwgHost({ fetch: async address => {
            if (new URL(address).hostname === 'publish.x.com') return Response.json(embed)
            attempts++
            return new Response(null, { status })
        } })
        const result = await resolvePost(unavailable, url, { media: true }, host, true)
        assert.equal(attempts, status === 503 ? 2 : 1)
        assert.equal(result.cacheMs, 0)
        assert.equal(result.post.author.handle, 'example')
    }
})
