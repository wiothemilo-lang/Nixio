// One persistent compute worker; a broken worker settles every caller before being replaced.
export function createImageWorkerClient({ createWorker = () => new Worker(new URL("./image-worker.js", import.meta.url), { type: "module" }) } = {}) {
  let worker = null
  let sequence = 0
  const pending = new Map()
  function close() {
    worker?.terminate()
    worker = null
    for (const finish of [...pending.values()]) finish(null)
  }
  function run(operation, options, bytes, timeoutMs = 45000) {
    return new Promise((resolve) => {
      let id
      let timer
      const finish = (value) => {
        clearTimeout(timer)
        pending.delete(id)
        resolve(value)
      }
      try {
        if (!worker) {
          worker = createWorker()
          const active = worker
          worker.addEventListener("message", ({ data }) => { if (worker === active) pending.get(data?.id)?.(data) })
          const fail = () => { if (worker === active) close() }
          worker.addEventListener("error", fail)
          worker.addEventListener("messageerror", fail)
        }
        id = ++sequence
        pending.set(id, finish)
        timer = setTimeout(close, timeoutMs)
        // Keep the caller's source intact for fallback, history, or an abandoned request.
        const copy = new Uint8Array(bytes)
        worker.postMessage({ id, operation, options, width: options.width, height: options.height, rgba: copy.buffer }, [copy.buffer])
      } catch {
        close()
        finish(null)
      }
    })
  }
  return { run, close }
}
const client = createImageWorkerClient()
export const runImageWorker = (...args) => typeof Worker === "undefined" ? Promise.resolve(null) : client.run(...args)
