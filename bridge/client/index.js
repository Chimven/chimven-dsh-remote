/* global window, fetch, setInterval, clearTimeout, setTimeout, navigator */
// dsh-remote-bridge — 左侧栏面板：二维码 + 六位配对码 + 连接状态
// 纯前端，只消费注入的 slots；数据来自 Host 网关 http://127.0.0.1:37891/api/status
window.__ModuleLoader__.load({
  id: 'dsh-remote-bridge',
  factory: (require) => {
    var module = { exports: {} }
    var React = require('react')
    var h = React.createElement
    var useState = React.useState, useEffect = React.useEffect, useCallback = React.useCallback

    var PANEL_ID = 'dsh-remote-bridge-panel'
    // 端口可被宿主覆盖（window.__DSH_BRIDGE_PORT__），默认与 cordis.patch.yml 一致
    var PORT = (typeof window !== 'undefined' && window.__DSH_BRIDGE_PORT__) || 37891
    var API = 'http://127.0.0.1:' + PORT + '/api/status'

    // ---- 链环图标（内联 SVG，接收 size）----
    function LinkIcon(props) {
      var size = props && typeof props.size === 'number' ? props.size : 20
      return h('svg', {
        width: size, height: size, viewBox: '0 0 76 44', fill: 'none',
        xmlns: 'http://www.w3.org/2000/svg',
      },
        h('g', { stroke: 'currentColor', 'stroke-width': 6, 'stroke-linecap': 'round', fill: 'none' },
          h('path', { d: 'M 26 12 H 12 A 10 10 0 0 0 12 32 H 26' }),
          h('path', { d: 'M 50 32 H 64 A 10 10 0 0 0 64 12 H 50' })
        )
      )
    }

    // ---- 面板主体 ----
    function BridgePanel() {
      var st = useState(null), data = st[0], setData = st[1]
      var er = useState(''), err = er[0], setErr = er[1]
      var lr = useState(false), loading = lr[0], setLoading = lr[1]
      var cr = useState(''), copied = cr[0], setCopied = cr[1]

      var load = useCallback(function () {
        setLoading(true)
        fetch(API, { cache: 'no-store' })
          .then(function (r) { return r.json() })
          .then(function (j) {
            if (j && j.ok) { setData(j); setErr('') }
            else setErr('网关未响应，请确认 dsh 正在运行')
          })
          .catch(function () { setErr('无法连接网关 127.0.0.1:' + PORT) })
          .finally(function () { setLoading(false) })
      }, [])

      useEffect(function () {
        load()
        var t = setInterval(load, 30000) // 每 30 秒刷新，配对码会更新
        return function () { clearInterval(t) }
      }, [load])

      function copyLink() {
        if (!data || !data.link) return
        navigator.clipboard.writeText(data.link).then(function () {
          setCopied(true)
          setTimeout(function () { setCopied(false) }, 1600)
        }).catch(function () {})
      }

      var box = { padding: '20px', boxSizing: 'border-box', fontFamily: 'inherit' }
      var card = { background: 'rgba(127,127,127,.06)', border: '1px solid rgba(127,127,127,.14)', borderRadius: '14px', padding: '16px', marginBottom: '14px' }
      var codeStyle = { fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: '32px', letterSpacing: '8px', fontWeight: 600, textAlign: 'center', margin: '6px 0' }
      var btn = { width: '100%', padding: '10px', borderRadius: '10px', border: '1px solid rgba(127,127,127,.2)', background: 'rgba(127,127,127,.08)', color: 'inherit', fontSize: '13px', cursor: 'pointer' }
      var muted = { fontSize: '12px', opacity: .62, lineHeight: 1.6 }
      var dot = { display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%', marginRight: '6px', verticalAlign: 'middle' }

      return h('div', { style: box },
        h('h2', { style: { margin: '0 0 4px', fontSize: '18px', fontWeight: 600 } }, '远程连接'),
        h('p', { style: Object.assign({}, muted, { margin: '0 0 18px' }) }, '从手机浏览器端到端加密控制本机 dsh'),

        err && h('div', { style: { color: '#C4553F', fontSize: '13px', marginBottom: '14px' } }, err),

        data && h('div', null,
          // 二维码
          h('div', { style: Object.assign({}, card, { textAlign: 'center' }) },
            data.qr
              ? h('img', { src: data.qr, alt: '配对二维码', style: { width: '200px', height: '200px', borderRadius: '8px' } })
              : h('div', { style: { padding: '60px 0', fontSize: '12px', opacity: .5 } }, '二维码生成失败'),
            h('div', { style: Object.assign({}, muted, { marginTop: '10px' }) }, '手机相机扫描，打开后自动配对')
          ),

          // 六位码
          h('div', { style: card },
            h('div', { style: { fontSize: '12px', opacity: .62, marginBottom: '2px' } }, '六位配对码'),
            h('div', { style: codeStyle }, data.code || '——————'),
            h('div', { style: Object.assign({}, muted, { textAlign: 'center', marginBottom: '10px' }) }, '手机页面会自动取最新码，此码用于手动输入'),
            h('button', { style: btn, onClick: load }, loading ? '刷新中…' : '刷新配对码')
          ),

          // 状态信息
          h('div', { style: card },
            h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '10px' } }, '连接状态'),
            h('div', { style: muted },
              h('span', { style: Object.assign({}, dot, { background: data.clients > 0 ? '#3aa675' : '#9B968C' }) }),
              data.clients > 0 ? ('已连接 ' + data.clients + ' 台设备') : '等待设备连接'
            ),
            h('div', { style: Object.assign({}, muted, { marginTop: '6px' }) },
              h('span', { style: Object.assign({}, dot, { background: data.tunnelOk ? '#3aa675' : '#C4553F' }) }),
              data.tunnelOk ? '公网隧道正常' : '隧道不可用（仅本机）'
            ),
            h('div', { style: Object.assign({}, muted, { marginTop: '8px', wordBreak: 'break-all' }) }, data.publicUrl)
          ),

          // 复制链接
          h('button', { style: btn, onClick: copyLink }, copied ? '已复制链接' : '复制手机链接'),
          h('p', { style: Object.assign({}, muted, { marginTop: '12px', fontSize: '11px' }) },
            '若扫码失败，可复制链接到手机浏览器打开。需保持 dsh 与隧道守护进程运行。')
        )
      )
    }

    var name = 'dsh-remote-bridge'
    var inject = ['slots']

    function apply(ctx) {
      ctx.effect(function () {
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 50,
            label: function () { return '远程连接' },
          }, function (props) {
            return h(LinkIcon, { size: typeof props.size === 'number' ? props.size : 20 })
          })
        })
        ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: PANEL_ID }, BridgePanel)
        })
      }, 'dsh-remote-bridge: sidebar panel')
    }

    module.exports = { name: name, inject: inject, apply: apply }
    return module.exports
  },
})
