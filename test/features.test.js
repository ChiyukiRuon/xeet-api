import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import sharp from 'sharp'
import { collectMedia, nativeSources, videoCandidates } from '../src/media.js'
import { applyTranslation, translationPlan } from '../src/translation.js'

test('language detection and placeholder preservation', () => {
    assert.equal(translationPlan('中文推文 ☕', 'zh', {}).skip, true)
    assert.equal(translationPlan('https://example.com @someone', null, {}).skip, true)
    const post = { text: 'こんにちは @you #hello 🌟' }
    const plan = translationPlan(post.text, null, {})
    assert.equal(plan.source, 'ja')
    assert.equal(applyTranslation(post, plan, '你好'), undefined)
    const output = applyTranslation(post, plan, '你好 ⟦1⟧ ⟦2⟧ ⟦3⟧')
    assert.equal(output.post.text, post.text + '\n\n翻译自日语\n你好 @you #hello 🌟')
})

test('model credits preserve legacy labels, original text and translation-only mode', () => {
    const post = { text: 'DeepSeek こんにちは' }
    const plan = translationPlan(post.text, 'ja', {})
    const result = applyTranslation(post, plan, '你好', 'vendor/DeepSeek-V3.2')
    assert.equal(result.post.text, post.text + '\n\n由 DeepSeek 翻译自日语\n你好')
    assert.equal(result.logoOffset, result.post.text.lastIndexOf('DeepSeek'))
    assert.equal(result.text, '你好')
    assert.equal(applyTranslation(post, plan, '你好', 'bad\nname').post.text, post.text + '\n\n翻译自日语\n你好')
    const only = { ...plan, mode: 'translated' }
    assert.equal(applyTranslation(post, only, '你好').post.text, '你好')
    assert.equal(applyTranslation(post, only, '你好', 'gpt-4.1-mini').post.text, '由 gpt-4.1-mini 翻译自日语\n你好')
    const unknown = { ...only, source: null, target: 'en' }
    assert.equal(applyTranslation(post, unknown, 'Hello', 'model').post.text, '由 model 翻译为英语\nHello')
})

test('keep attachment order, reject foreign URLs and exclude quoted media by default', () => {
    const info = { post: {}, attachments: [
        { type: 'image', url: 'https://pbs.twimg.com/media/a.png?name=small' },
        { type: 'image', url: 'https://pbs.twimg.com@example.org/media/a.png' },
        { type: 'video', url: 'https://video.twimg.com/ext_tw_video/1/a.mp4' },
        { type: 'gif', url: 'https://video.twimg.com/tweet_video/b.mp4', quoted: true }
    ] }
    const media = collectMedia(info, false)
    assert.deepEqual(media.map(item => item.type), ['image', 'video'])
    assert.equal(media[0].url, 'https://pbs.twimg.com/media/a.png?name=orig')
    assert.equal(collectMedia(info, true).length, 3)
})

test('API and AstrBot translation, authenticated media and failure fallback', { timeout: 30000 }, async t => {
    let calls = 0
    let captured
    const llm = createServer(async (req, res) => {
        calls++
        let raw = ''
        for await (const chunk of req) raw += chunk
        captured = { ...JSON.parse(raw), url: req.url, auth: req.headers.authorization }
        if (captured.messages[1].content === 'fail') {
            res.writeHead(503)
            return res.end()
        }
        const model = captured.messages[1].content.startsWith('Hello') ? 'deepseek-chat' : undefined
        res.end(JSON.stringify({ model, choices: [{ message: { content: '你好 ⟦1⟧' } }] }))
    })
    llm.listen(0, '127.0.0.1')
    await once(llm, 'listening')
    t.after(() => llm.close())
    const server = spawn(process.execPath, ['src/server.js'], {
        env: { ...process.env, API_KEY: 'test', PORT: '0', HOST: '127.0.0.1',
            TRANSLATION_BASE_URL: 'http://127.0.0.1:' + llm.address().port + '/v1',
            TRANSLATION_API_KEY: 'fixture', TRANSLATION_MODEL: 'local-test', TRANSLATION_TARGET: 'zh-CN' },
        stdio: ['ignore', 'pipe', 'inherit']
    })
    t.after(() => server.kill())
    const lines = createInterface({ input: server.stdout })
    const [line] = await once(lines, 'line')
    const origin = 'http://127.0.0.1:' + line.match(/port (\d+)/)[1]
    const headers = { Authorization: 'Bearer test', 'Content-Type': 'application/json' }
    async function call(body, mode = 'render') {
        const response = await fetch(origin + '/api/v1/' + mode, { method: 'POST', headers, body: JSON.stringify(body) })
        const json = await response.json()
        assert.equal(response.status, 200, JSON.stringify(json.error))
        return json.data
    }
    const sample = await call({ post: { text: 'photo' }, options: { dpr: 1, width: 200 } })
    const post = { text: 'Hello @you', media: [{ kind: 'image', width: 200, height: 80, data: sample.image.base64 }] }
    const translation = { enabled: true }
    const report = await call({ post, translation }, 'explain')
    assert.match(report.text.visible, /Hello @you\n\n由 DeepSeek 翻译为.+\n你好 @you/)
    assert.equal(report.attachment.shown, 'media')
    assert.equal(captured.url, '/v1/chat/completions')
    assert.equal(captured.auth, 'Bearer fixture')
    assert.equal(captured.messages[1].content, 'Hello ⟦1⟧')
    const translated = await call({ post, translation, includeMedia: true })
    assert.equal(translated.translation.status, 'translated')
    assert.equal(translated.translation.model, 'deepseek-chat')
    assert.equal(translated.translation.text, '你好 @you')
    const pixels = await sharp(Buffer.from(translated.image.base64, 'base64')).removeAlpha().raw().toBuffer()
    assert.ok(pixels.includes(Buffer.from([0x4d, 0x6b, 0xfe])), 'expected the blue SVG wordmark')
    const plain = await call({ post: { ...post, text: report.text.visible }, options: { expanded: true } })
    assert.notEqual(plain.image.base64, translated.image.base64)
    assert.equal(calls, 1)
    const result = await call({ post, translation: { enabled: true, provider: 'astrbot' }, includeMedia: true })
    assert.equal(result.translation.input, 'Hello ⟦1⟧')
    const edited = await call({ renderToken: result.renderToken, translation: { text: '你好 ⟦1⟧', model: 'deepseek-chat' } })
    assert.equal(edited.translation.model, 'deepseek-chat')
    assert.equal(edited.image.base64, translated.image.base64)
    assert.notEqual(result.image.base64, edited.image.base64)
    const mediaUrl = origin + edited.media[0].url
    assert.equal((await fetch(mediaUrl)).status, 401)
    const photo = await fetch(mediaUrl, { headers })
    assert.equal(photo.headers.get('content-type'), 'image/png')
    assert.equal(Buffer.from(await photo.arrayBuffer()).toString('base64'), sample.image.base64)
    const zh = await call({ post: { text: '你好' }, translation })
    assert.equal(zh.translation.status, 'skipped')
    assert.equal(calls, 1)
    const fallback = await call({ post: { text: 'fail' }, translation }, 'explain')
    assert.equal(fallback.translation.status, 'unavailable')
    assert.equal(fallback.translation.model, undefined)
    assert.equal(fallback.text.visible, 'fail')
    const configured = await call({ post: { text: 'こんにちは @you' }, translation }, 'explain')
    assert.equal(configured.translation.model, 'local-test')
    assert.match(configured.text.visible, /由 local-test 翻译自日语/)

    const options = { width: 140, dpr: 1, expanded: true }
    const narrow = await call({ post: { text: 'こんにちは' }, options,
        translation: { enabled: true, provider: 'astrbot', mode: 'translated' } })
    const redraw = { renderToken: narrow.renderToken, translation: { text: '你好', model: 'deepseek-chat' } }
    const narrowText = await call({ post: { text: '由 DeepSeek 翻译自日语\n你好' }, options })
    assert.equal((await call(redraw)).image.base64, narrowText.image.base64)
    const legacy = await call({ renderToken: narrow.renderToken, translation: { text: '你好' } }, 'explain')
    assert.equal(legacy.text.visible, '你好')
    assert.equal(legacy.translation.model, undefined)
})

test('poster-only videos and GIFs remain distinguishable from photos', () => {
    const post = { media: [
        { kind: 'video', data: 'video poster' },
        { kind: 'gif', data: 'gif poster' },
        { kind: 'image', data: 'photo' }
    ] }
    const media = collectMedia({ post }, false)
    assert.deepEqual(media.map(item => item.type), ['video', 'gif', 'image'])
    assert.equal(media[0].fallback, 'video poster')
    assert.equal(post.media[0].data, 'video poster')
})

test('pick a playable size and match native X MP4s to their posters', () => {
    const item = { duration: 87, variants: [
        { bitrate: 25_128_000, url: '4k' }, { bitrate: 2_176_000, url: '720p' },
        { bitrate: 832_000, url: '360p' }, { bitrate: 256_000, url: '270p' }
    ] }
    assert.deepEqual(videoCandidates(item, 50 * 1024 * 1024), ['720p', '360p', '270p'])
    assert.deepEqual(videoCandidates(item, 1024 * 1024), ['270p'])
    const url = 'https://video.twimg.com/amplify_video/123/vid/720x480/foo.mp4'
    const sources = nativeSources({ 'https://pbs.twimg.com/amplify_video_thumb/123/img/abc.jpg': { role: 'media:0' } },
        url + ' https://video.twimg.com/amplify_video/999/vid/other.mp4')
    const [media] = collectMedia({ post: { media: [{ kind: 'video' }] }, sources }, false)
    assert.equal(media.url, url)
    assert.equal(media.type, 'video')
})
