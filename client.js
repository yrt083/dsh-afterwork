// DSH evaluates client bundles as classic scripts, including during hot updates.
window.__ModuleLoader__.load({
  id: 'dsh-afterwork',
  factory() {
    function apply(ctx) {
      ctx.effect(() => {
        const owner = { disposed: false, teardown: null }
        window.__dshAfterworkClient = owner
        let script
        let retryTimer
        let attempts = 0

        function load() {
          if (window.__dshAfterworkClient !== owner) return
          attempts++
          script = document.createElement('script')
          script.__dshAfterworkOwner = owner
          script.src = '/api/dsh-afterwork/ui.js'
          script.onload = () => script.remove()
          script.onerror = () => {
            script.remove()
            // The host may still be replacing its HTTP routes.
            if (!owner.disposed && attempts < 6) {
              retryTimer = window.setTimeout(load, 250 * 2 ** (attempts - 1))
            }
          }
          document.head.appendChild(script)
        }

        load()
        return () => {
          owner.disposed = true
          window.clearTimeout(retryTimer)
          script.remove()
          owner.teardown?.()
          if (window.__dshAfterworkClient === owner) delete window.__dshAfterworkClient
        }
      })
    }

    return { name: 'dsh-afterwork', apply }
  },
})
