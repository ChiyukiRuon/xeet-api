import { Worker } from 'node:worker_threads'

export async function createPool(count) {
    const idle = []
    const queue = []
    function dispatch() {
        while (idle.length && queue.length) {
            const worker = idle.pop()
            const { job, resolve, reject } = queue.shift()
            worker.once('message', ({ result, error }) => {
                if (error) reject(Object.assign(new Error(error.message), error))
                else resolve(result)
                idle.push(worker)
                dispatch()
            })
            worker.postMessage(job)
        }
    }
    await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./worker.js', import.meta.url))
        worker.once('error', reject)
        worker.once('message', () => {
            worker.removeListener('error', reject)
            // A fatal worker failure restarts the service under Compose.
            worker.on('error', error => { throw error })
            idle.push(worker)
            resolve()
        })
    })))
    return job => new Promise((resolve, reject) => {
        if (queue.length >= 8) throw Object.assign(new Error('Render queue is full'), { status: 503, code: 'BUSY' })
        queue.push({ job, resolve, reject })
        dispatch()
    })
}
