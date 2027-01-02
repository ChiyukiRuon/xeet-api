import { readFileSync } from 'node:fs'
import sharp from 'sharp'

const logo = readFileSync(new URL('./deepseek.svg', import.meta.url))

// Xeet exposes line counts but no glyph coordinates. Compare two equal-width
// runs to locate the reserved space even after wrapping, scaling or RTL text.
function logoBox(blank, marked) {
    const { width, height, rgba } = blank
    if (marked.width !== width || marked.height !== height) return
    let left = width, right = -1, top = height, bottom = -1
    for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i] === marked.rgba[i]) continue
        const x = (i / 4) % width
        const y = Math.floor(i / 4 / width)
        left = Math.min(left, x)
        right = Math.max(right, x)
        top = Math.min(top, y)
        bottom = y
    }
    const w = right - left + 1
    const h = bottom - top + 1
    // Five full-width glyphs must fit on one line. Otherwise keep the text.
    if (h <= 0 || w < 4.8 * h || w > 6.5 * h) return
    return { left, center: (top + bottom + 1) / 2, width: w }
}

export async function renderDeepSeek(xeet, post, options, offset) {
    const before = post.text.slice(0, offset)
    const after = post.text.slice(offset + 'DeepSeek'.length)
    const render = glyph => xeet.renderRgba({ ...post, text: before + glyph.repeat(5) + after }, options)
    const blank = render('\u3000')
    // Limit the extra raster memory for very long posts and high DPRs.
    if (blank.rgba.byteLength > 32 * 1024 * 1024) return
    const box = logoBox(blank, render('田'))
    if (!box) return
    const { data, info } = await sharp(logo, { density: 288 }).resize(box.width).png().toBuffer({ resolveWithObject: true })
    const top = Math.round(box.center - info.height / 2)
    const raw = { width: blank.width, height: blank.height, channels: 4 }
    return sharp(blank.rgba, { raw }).composite([{ input: data, left: box.left, top }]).png().toBuffer()
}
