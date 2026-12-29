import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { whatwgHost } from '@xeet/core/resolve'
import ipaddr from 'ipaddr.js'
import { Agent, ProxyAgent, fetch } from 'undici'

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

export function networkHost(signal) {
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
