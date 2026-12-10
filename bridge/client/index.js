/* global window, fetch, setInterval, clearTimeout, setTimeout, navigator */
// dsh-remote-bridge — 左侧栏面板：二维码 + 电脑地址 + 局域网地址 + 状态信息 + 公网连接开关
// 纯前端，只消费注入的 slots；数据来自 Host 网关 http://127.0.0.1:37891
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
    var BASE = 'http://127.0.0.1:' + PORT
    var API = BASE + '/api/status'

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

    // ---- 模块级状态缓存 ----
    // 面板切换会被卸载/重挂载，状态放组件里会回到 null（显示"未连接"闪烁）。
    // 放到模块级：数据常驻 + 后台常驻轮询，切回来立即显示最新状态。
    var cache = { data: null, tunnel: null, dataAt: 0, tunnelAt: 0 }
    var listeners = []          // 挂载中的面板实例
    var pollTimer = null
    var POLL_MS = 15000

    function emit() {
      for (var i = 0; i < listeners.length; i++) listeners[i]()
    }
    function fetchStatus() {
      return fetch(API, { cache: 'no-store' })
        .then(function (r) { return r.json() })
        .then(function (j) {
          if (j && j.ok) { cache.data = j; cache.dataAt = Date.now(); emit() }
        })
        .catch(function () { /* 网关暂时不可用，保留上次数据 */ })
    }
    function fetchTunnel() {
      return fetch(BASE + '/api/tunnel/status', { cache: 'no-store' })
        .then(function (r) { return r.json() })
        .then(function (j) {
          if (j && j.ok) { cache.tunnel = j; cache.tunnelAt = Date.now(); emit() }
        })
        .catch(function () { /* 保留上次状态 */ })
    }
    function refreshAll() { return Promise.all([fetchStatus(), fetchTunnel()]) }
    function ensurePolling() {
      if (!pollTimer) pollTimer = setInterval(refreshAll, POLL_MS)
    }
    // 有人挂载时启动轮询；切回来立即刷新，不等下一个 15s 周期
    function acquire() {
      ensurePolling()
      refreshAll()
    }
    function release() {
      // 延迟释放：面板切换间隙不立刻停，避免反复启停
      setTimeout(function () {
        if (!listeners.length && pollTimer) { clearInterval(pollTimer); pollTimer = null }
      }, 5000)
    }

    // ---- 面板主体 ----
    function BridgePanel() {
      var er = useState(''), err = er[0], setErr = er[1]
      var lr = useState(false), loading = lr[0], setLoading = lr[1]
      var cr = useState(''), copied = cr[0], setCopied = cr[1]
      var ca = useState(''), copiedAddr = ca[0], setCopiedAddr = ca[1]
      var cl = useState(''), copiedLan = cl[0], setCopiedLan = cl[1]
      var tg = useState(false), tunnelBusy = tg[0], setTunnelBusy = tg[1]
      var tf = useState(''), tunnelMsg = tf[0], setTunnelMsg = tf[1]
      // 强制刷新钩子：模块缓存更新时触发本实例重渲染（用递增计数保证 state 变化）
      var fr = useState(0), force = fr[1]
      var bump = function () { force(function (n) { return n + 1 }) }
      // 数据直接读模块缓存——重渲染时自动拿到最新值，切面板不闪烁
      var data = cache.data
      var tunnel = cache.tunnel

      var loadTunnel = useCallback(function () { return fetchTunnel() }, [])
      var load = useCallback(function () {
        setLoading(true)
        return fetchStatus().finally(function () { setLoading(false) })
      }, [])

      useEffect(function () {
        listeners.push(bump)
        acquire()               // 挂载即启动/复用常驻轮询（首次会自动拉一次）
        return function () {
          var i = listeners.indexOf(bump)
          if (i >= 0) listeners.splice(i, 1)
          release()
        }
      }, [])

      function copyLink() {
        if (!data || !data.link) return
        navigator.clipboard.writeText(data.link).then(function () {
          setCopied(true)
          setTimeout(function () { setCopied(false) }, 1600)
        }).catch(function () {})
      }

      function copyAddress() {
        if (!data || !data.publicUrl) return
        navigator.clipboard.writeText(data.publicUrl).then(function () {
          setCopiedAddr(true)
          setTimeout(function () { setCopiedAddr(false) }, 1600)
        }).catch(function () {})
      }

      function copyLan() {
        if (!data || !data.lan || !data.lan.urls.length) return
        navigator.clipboard.writeText(data.lan.urls[0]).then(function () {
          setCopiedLan(true)
          setTimeout(function () { setCopiedLan(false) }, 1600)
        }).catch(function () {})
      }

      function toggleTunnel() {
        if (tunnelBusy) return
        var action = (tunnel && tunnel.enabled) ? 'stop' : 'start'
        setTunnelBusy(true)
        setTunnelMsg(action === 'start' ? '正在开启公网连接…' : '正在关闭…')
        fetch(BASE + '/api/tunnel/' + action, { method: 'POST' })
          .then(function (r) { return r.json() })
          .then(function (j) {
            if (j && j.ok) {
              // 更新模块缓存（不是组件本地 state），所有面板实例同步
              cache.tunnel = j.enabled !== undefined ? j : Object.assign({}, cache.tunnel || {}, { enabled: action === 'start' })
              cache.tunnelAt = Date.now()
              emit()
              load()  // 刷新二维码/链接（地址可能变了）
              setTunnelMsg(action === 'start'
                ? (j.enabled ? '公网连接已开启' : ('公网连接开启失败：' + (j.note || '请检查网络后重试')))
                : '公网连接已关闭')
            } else {
              setTunnelMsg('操作失败：' + ((j && j.error) || '未知错误'))
            }
          })
          .catch(function () { setTunnelMsg('请求失败，请确认 dsh 正在运行') })
          .finally(function () {
            setTunnelBusy(false)
            setTimeout(loadTunnel, 1500) // 隧道地址解析是异步的，稍后再拉一次状态
          })
      }

      // 面板整体不可选中：像原生 App，拖动/点击不会误选中文字
      // 用视口上限 + overflowY:auto，内容多时能上下滚动
      var box = {
        padding: '20px', boxSizing: 'border-box', fontFamily: 'inherit',
        userSelect: 'none', WebkitUserSelect: 'none', msUserSelect: 'none',
        // 不设 height:100%（父容器可能是 flex，会冲突）；用视口上限保证超高可滚
        maxHeight: 'calc(100vh - 96px)', overflowY: 'auto', overflowX: 'hidden',
        overscrollBehavior: 'contain',
      }
      var card = { background: 'rgba(127,127,127,.06)', border: '1px solid rgba(127,127,127,.14)', borderRadius: '14px', padding: '16px', marginBottom: '14px' }
      var addressStyle = { fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: '15px', fontWeight: 600, textAlign: 'center', margin: '6px 0', wordBreak: 'break-all', lineHeight: 1.5 }
      var selectable = { userSelect: 'text', WebkitUserSelect: 'text' }
      var btn = { width: '100%', padding: '10px', borderRadius: '10px', border: '1px solid rgba(127,127,127,.2)', background: 'rgba(127,127,127,.08)', color: 'inherit', fontSize: '13px', cursor: 'pointer' }
      var muted = { fontSize: '12px', opacity: .62, lineHeight: 1.6 }
      // 红黄绿状态灯：加亮配色 + 光晕，一眼可辨
      var C_RED = '#E5484D', C_YELLOW = '#F5A524', C_GREEN = '#2FA36B', C_GRAY = '#8B8680'
      function lamp(color) {
        return {
          display: 'inline-block', width: '10px', height: '10px', borderRadius: '50%',
          marginRight: '8px', verticalAlign: 'middle', background: color,
          boxShadow: '0 0 0 3px ' + color + '26, 0 0 8px ' + color + '80',
        }
      }
      var tunnelBtn = {
        width: '100%', padding: '11px', borderRadius: '10px', fontSize: '13px', fontWeight: 600, cursor: tunnelBusy ? 'wait' : 'pointer',
        border: '1px solid ' + ((tunnel && tunnel.enabled) ? 'rgba(58,166,117,.4)' : 'rgba(127,127,127,.25)'),
        background: (tunnel && tunnel.enabled) ? 'rgba(58,166,117,.12)' : 'rgba(127,127,127,.08)',
        color: (tunnel && tunnel.enabled) ? '#3aa675' : 'inherit',
        opacity: tunnelBusy ? .6 : 1,
      }

      var tunnelOn = !!(tunnel && tunnel.enabled)
      var tunnelHealthy = tunnelOn && tunnel.reachable
      var tunnelUnknown = !tunnel   // 缓存还没数据：显示"读取中"，不误导为"已关闭"

      return h('div', { style: box },
        h('h2', { style: { margin: '0 0 4px', fontSize: '18px', fontWeight: 600 } }, '远程连接'),
        h('p', { style: Object.assign({}, muted, { margin: '0 0 18px' }) }, '从手机浏览器端到端加密控制本机 dsh'),

        err && h('div', { style: { color: '#C4553F', fontSize: '13px', marginBottom: '14px' } }, err),

        // ---- 公网连接（外出兜底通路；同 WiFi / P2P 不走这里）----
        h('div', { style: card },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px' } },
            h('div', { style: { fontSize: '13px', fontWeight: 600 } }, '公网连接'),
            h('span', { style: { fontSize: '11px', opacity: .7 } },
              tunnelBusy ? '处理中…' : (tunnelUnknown ? '读取中…' : (tunnelOn ? '已开启' : '已关闭'))
            )
          ),
          h('div', { style: Object.assign({}, muted, { marginBottom: '10px' }) },
            h('span', { style: lamp(tunnelUnknown ? C_GRAY : (tunnelHealthy ? C_GREEN : (tunnelOn ? C_YELLOW : C_RED))) }),
            tunnelUnknown ? '正在读取状态…'
              : (tunnelHealthy ? '外出可连' : (tunnelOn ? '开启中或暂时不可达' : '已关闭（外出时连不上）'))
          ),
          h('button', { style: tunnelBtn, onClick: toggleTunnel, disabled: tunnelBusy || tunnelUnknown },
            tunnelBusy ? '请稍候…' : (tunnelUnknown ? '读取状态中…' : (tunnelOn ? '关闭公网连接' : '开启公网连接'))
          ),
          tunnelMsg && h('div', { style: { marginTop: '8px', fontSize: '11px', lineHeight: 1.5, color: (tunnelOn ? '#3aa675' : '#C4553F'), opacity: .9 } }, tunnelMsg),
          tunnelOn && tunnel.publicUrl && h('div', { style: Object.assign({}, muted, selectable, { marginTop: '8px', wordBreak: 'break-all', fontSize: '11px' }) }, tunnel.publicUrl),
          h('div', { style: Object.assign({}, muted, { marginTop: '8px', fontSize: '11px' }) },
            '手机在外面时用这条通道；同一 WiFi 会走局域网直连，网络支持时优先走 P2P 直连，都不经过这里。'
          )
        ),

        data && h('div', null,
          // 二维码
          h('div', { style: Object.assign({}, card, { textAlign: 'center' }) },
            data.qr
              ? h('img', { src: data.qr, alt: '配对二维码', style: { width: '200px', height: '200px', borderRadius: '8px' } })
              : h('div', { style: { padding: '60px 0', fontSize: '12px', opacity: .5 } }, '二维码生成失败'),
            h('div', { style: Object.assign({}, muted, { marginTop: '10px' }) }, '手机相机扫描，打开后自动配对')
          ),

          // 电脑地址（配对主入口）
          h('div', { style: card },
            h('div', { style: { fontSize: '12px', opacity: .62, marginBottom: '8px' } }, '电脑地址'),
            h('div', { style: Object.assign({}, addressStyle, selectable) }, data.publicUrl || '未获取'),
            h('div', { style: Object.assign({}, muted, { marginBottom: '10px', fontSize: '11px' }) },
              '手机页面填入此地址即可连接，配对信息会自动获取。'
            ),
            h('button', { style: btn, onClick: copyAddress }, copiedAddr ? '已复制地址' : '复制电脑地址')
          ),

          // 局域网直连（同 WiFi 下绕过公网隧道限速）
          data.lan && data.lan.urls.length && h('div', { style: card },
            h('div', { style: { fontSize: '12px', opacity: .62, marginBottom: '8px' } }, '局域网直连 · 更快'),
            h('div', { style: Object.assign({}, addressStyle, selectable) }, data.lan.urls[0]),
            h('div', { style: Object.assign({}, muted, { marginBottom: '10px', fontSize: '11px', lineHeight: 1.6 }) },
              '同一 WiFi 下手机扫码会自动走此地址，无需公网连接。首次使用需在手机浏览器信任本设备的 HTTPS 证书。'
            ),
            h('button', { style: btn, onClick: copyLan }, copiedLan ? '已复制' : '复制局域网地址'),
            data.lan.urls.length > 1 && h('div', { style: Object.assign({}, muted, { marginTop: '8px', fontSize: '10px', opacity: .7 }) },
              '其他网卡: ' + data.lan.urls.slice(1).join('  ')
            )
          ),

          // 状态信息
          h('div', { style: card },
            h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '10px' } }, '连接状态'),
            h('div', { style: muted },
              h('span', { style: lamp(data.clients > 0 ? C_GREEN : (tunnelHealthy ? C_YELLOW : C_RED)) }),
              data.clients > 0 ? ('已连接 ' + data.clients + ' 台设备')
                : (tunnelHealthy ? '等待设备连接' : '等待连接（局域网/P2P 不受隧道影响）')
            )
          ),

          // 复制链接
          h('button', { style: btn, onClick: copyLink }, copied ? '已复制链接' : '复制手机链接'),
          h('p', { style: Object.assign({}, muted, { marginTop: '12px', fontSize: '11px' }) },
            '若扫码失败，可复制链接到手机浏览器打开。需要保持 dsh 运行。')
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
