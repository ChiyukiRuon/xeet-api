import { randomUUID } from 'node:crypto'
import { applyTranslation, translate, translationPlan } from './translation.js'
import { collectMedia, downloadMedia } from './media.js'

const records = new Map()
let bytes = 0

function drop(id) {
    bytes -= records.get(id).size
    records.delete(id)
}

function save(record) {
    const size = Buffer.byteLength(JSON.stringify(record))
    if (size > 64 * 1024 * 1024) return
    while (records.size >= 100 || bytes + size > 64 * 1024 * 1024) drop(records.keys().next().value)
    const id = randomUUID()
    records.set(id, { ...record, size })
    bytes += size
    setTimeout(() => {
        if (records.has(id)) drop(id)
    }, 180_000).unref()
    return id
}

function invalid(message) {
    throw Object.assign(new Error(message), { code: 'INVALID_INPUT', status: 400 })
}

export async function getMedia(id, index, query, signal) {
    const item = records.get(id)?.items[index]
    if (!item) throw Object.assign(new Error('Media expired or missing'), { status: 404, code: 'MEDIA_NOT_FOUND' })
    const limit = Number(query.get('maxVideoMB') ?? 50)
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) invalid('Expected maxVideoMB between 1 and 50')
    const file = await downloadMedia(item, query.get('quality') === 'preview', limit, signal)
    if (!file) throw Object.assign(new Error('Media unavailable'), { status: 502, code: 'MEDIA_UNAVAILABLE' })
    return file
}

export async function preview(operation, body, execute) {
    const config = body.translation ?? {}
    if (!config || typeof config !== 'object' || Array.isArray(config)) invalid('Expected translation settings')
    if (config.mode !== undefined && !['bilingual', 'translated'].includes(config.mode)) invalid('Invalid translation mode')
    if (config.provider !== undefined && !['api', 'astrbot'].includes(config.provider)) invalid('Invalid translation provider')
    if (config.target !== undefined && typeof config.target !== 'string') invalid('Invalid translation target')
    for (const flag of [config.enabled, config.skipSameLanguage, body.includeMedia, body.includeQuotedMedia]) {
        if (flag !== undefined && typeof flag !== 'boolean') invalid('Expected boolean option')
    }

    const saved = body.renderToken ? records.get(body.renderToken) : null
    if (body.renderToken && !saved?.plan) invalid('Missing or expired render token')
    if (saved && (typeof config.text !== 'string' || config.text.length > 24000)) invalid('Expected translated text')
    const options = saved?.options ?? body.options ?? {}
    const resolved = saved ?? (body.post ? { post: body.post } : await execute('prepare', { url: body.url, options }))
    const { post } = resolved
    const items = saved?.items ?? (body.includeMedia ? collectMedia(resolved, body.includeQuotedMedia) : [])
    let plan = saved?.plan
    if (!saved && config.enabled) plan = translationPlan(post.text, resolved.language, config)
    const pending = plan && !plan.skip && !saved && config.provider === 'astrbot'
    const token = body.renderToken ?? (pending || items.length ? save({ post, options, items, plan: pending ? plan : null }) : null)
    const extra = {}
    if (body.includeMedia || saved) {
        extra.media = token ? items.map(({ type, width, height, quoted }, index) => ({
            type, width, height, quoted, url: '/api/v1/media/' + token + '/' + index
        })) : []
    }
    let translated
    if (plan) {
        const info = { source: plan.source, target: plan.target, status: 'skipped' }
        if (pending && token) {
            info.status = 'pending'
            info.input = plan.input
            extra.renderToken = token
        } else if (!plan.skip && !pending) {
            try {
                const output = saved ? config : await translate(plan)
                translated = applyTranslation(post, plan, output?.text, output?.model)
                info.status = translated ? 'translated' : output?.text === plan.input ? 'skipped' : 'unavailable'
            } catch {
                info.status = 'unavailable'
            }
        }
        extra.translation = info
    }
    if (translated) {
        try {
            const result = await execute(operation, {
                post: translated.post, options: { ...options, expanded: true }
            }, translated.logoOffset)
            extra.translation.text = translated.text
            if (translated.model) extra.translation.model = translated.model
            return { result, extra }
        } catch (error) {
            if (error.code === 'BUSY') throw error
            extra.translation.status = 'unavailable'
        }
    }
    return { result: await execute(operation, { post, options }), extra }
}
