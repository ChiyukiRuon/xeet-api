import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { test } from 'node:test'

test('self-hosted API and Playground', { timeout: 30_000 }, async t => {
    const child = spawn(process.execPath, ['src/server.js'], {
        env: { ...process.env, PORT: '0', HOST: '127.0.0.1', API_KEY: 'fixture' },
        stdio: ['ignore', 'pipe', 'inherit']
    })
    t.after(() => child.kill())
    const lines = createInterface({ input: child.stdout })
    const [line] = await Promise.race([
        once(lines, 'line'),
        once(child, 'exit').then(([code]) => { throw new Error('Server exited: ' + code) })
    ])
    const origin = 'http://127.0.0.1:' + line.match(/port (\d+)/)[1]
    const body = { post: { text: '你好，世界 👋' }, options: { width: 390, theme: 'dark', dpr: 2 } }
    function post(path, input = body, token = 'fixture') {
        return fetch(origin + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify(input)
        })
    }
    assert.match(await (await fetch(origin)).text(), /id="grid"/)
    assert.equal((await (await fetch(origin + '/healthz')).json()).data.ready, true)
    const rendered = await post('/api/v1/render')
    const json = await rendered.json()
    assert.equal(json.requestId, rendered.headers.get('x-request-id'))
    assert.equal(json.ok, true)
    assert.equal(json.error, null)
    assert.equal(json.data.image.mimeType, 'image/png')
    const png = Buffer.from(json.data.image.base64, 'base64')
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.equal(png.readUInt32BE(16), 780)
    const raw = await post('/api/v1/render?format=png')
    assert.equal(raw.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await raw.arrayBuffer()), png)
    assert.deepEqual((await (await post('/api/v1/render?format=json')).json()).data, json.data)
    const report = await (await post('/api/v1/explain')).json()
    assert.equal(report.data.text.visible, body.post.text)
    const playground = await (await post('/_playground/resolve', { input: 'offline text' })).json()
    assert.equal(playground.post.text, 'offline text')
    for (const [path, input, token, status, code] of [
        ['/api/v1/render?format=png', {}, 'fixture', 400, 'INVALID_INPUT'],
        ['/api/v1/render?format=png', { ...body, url: 'https://x.com/jack/status/20' }, 'fixture', 400, 'INVALID_INPUT'],
        ['/api/v1/render?format=gif', body, 'fixture', 400, 'INVALID_FORMAT'],
        ['/api/v1/render?format=png', body, 'incorrect', 401, 'UNAUTHORIZED'],
        ['/api/v1/render', { post: { text: 'x'.repeat(2 ** 21) } }, 'fixture', 413, 'BODY_TOO_LARGE']
    ]) {
        const response = await post(path, input, token)
        assert.equal(response.status, status)
        const failure = await response.json()
        assert.equal(failure.ok, false)
        assert.equal(failure.data, null)
        assert.equal(failure.error.code, code)
        assert.equal(failure.requestId, response.headers.get('x-request-id'))
    }
})
