const $ = (selector) => document.querySelector(selector)
const $$ = (selector) => [...document.querySelectorAll(selector)]
const state = { token: null, user: null, account: null, devices: [], view: 'overview' }
const names = { overview: '概览', devices: '设备管理', account: '账号设置' }

function message(element, text, kind = 'error') {
  element.textContent = text
  element.className = kind
  element.hidden = !text
}

function browserDeviceId() {
  const key = 'ainote-cloud-web-device-id'
  try {
    let value = localStorage.getItem(key)
    if (!value) {
      value = `web-${crypto.randomUUID()}`
      localStorage.setItem(key, value)
    }
    return value
  } catch {
    return `web-${crypto.randomUUID()}`
  }
}
const deviceId = browserDeviceId()

async function api(path, { method = 'GET', body, token = state.token } = {}) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'omit',
    cache: 'no-store'
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) {
    if (response.status === 401 && token && token === state.token) signedOut()
    throw new Error(result.error?.message || `请求失败（${response.status}）`)
  }
  return result.data
}

function showView(view) {
  if (!state.token) {
    $('#login-view').hidden = false
    $$('.view').forEach((el) => (el.hidden = true))
    $('#breadcrumb').textContent = '登录'
    return
  }
  state.view = names[view] ? view : 'overview'
  $('#login-view').hidden = true
  $$('.view').forEach((el) => (el.hidden = el.id !== `${state.view}-view`))
  $('#breadcrumb').textContent = names[state.view]
  $$('.nav-item').forEach((el) => {
    const active = el.dataset.view === state.view
    el.classList.toggle('active', active)
    if (active) el.setAttribute('aria-current', 'page')
    else el.removeAttribute('aria-current')
  })
}

function signedOut() {
  state.token = null
  state.user = null
  state.account = null
  state.devices = []
  $('#logout').hidden = true
  $('#password-form').reset()
  message($('#password-message'), '')
  showView('overview')
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1)
  return `${(n / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`
}

function formatDate(value) {
  const date = new Date(value)
  return value && !Number.isNaN(date.valueOf()) ? date.toLocaleString('zh-CN') : '—'
}

function setMeter(selector, used, quota) {
  const percent =
    Number.isFinite(used) && quota > 0 ? Math.min(100, Math.max(0, (used / quota) * 100)) : 0
  $(selector).style.width = `${percent}%`
}

function element(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined) el.textContent = text
  return el
}

function renderDevices() {
  const list = $('#devices-list')
  list.replaceChildren()
  $('#devices-total').textContent = `${state.devices.length} 台`
  if (!state.devices.length) {
    list.append(element('p', 'empty-state', '暂无设备会话。'))
    return
  }
  for (const device of state.devices) {
    const row = element('div', 'device-row')
    const icon = element('span', 'device-icon', '▣')
    icon.setAttribute('aria-hidden', 'true')
    const info = element('div', 'device-info')
    const name = element('div', 'device-name', device.deviceName || device.deviceId || '未命名设备')
    if (device.isCurrentDevice) name.append(element('span', 'device-current', '当前设备'))
    const meta = element(
      'div',
      'device-meta',
      `${device.platform || '未知平台'} · 会话开始 ${formatDate(device.lastActiveAt)}`
    )
    info.append(name, meta)
    const action = element(
      'button',
      'danger-button',
      device.isCurrentDevice ? '退出本设备' : '移除'
    )
    action.type = 'button'
    action.addEventListener('click', async () => {
      const label = device.deviceName || device.deviceId || '此设备'
      if (
        !window.confirm(
          `确定移除“${label}”的登录会话吗？${device.isCurrentDevice ? '本页面将退出登录。' : '该设备需要重新登录。'}`
        )
      )
        return
      action.disabled = true
      try {
        await api(`/v1/account/devices/${encodeURIComponent(device.deviceId)}/revoke`, {
          method: 'POST',
          body: {}
        })
        if (device.isCurrentDevice) signedOut()
        else await refresh()
      } catch (error) {
        message($('#devices-error'), error.message, 'error banner')
      } finally {
        action.disabled = false
      }
    })
    row.append(icon, info, action)
    list.append(row)
  }
}

function renderAccount() {
  const account = state.account
  if (!account) return
  const usage = account.subscription || {}
  $$('[data-account-email]').forEach((el) => (el.textContent = account.user?.email || '—'))
  $('#storage-used').textContent = formatBytes(usage.storageUsedBytes)
  $('#storage-quota').textContent = formatBytes(usage.storageQuotaBytes)
  $('#history-used').textContent = formatBytes(usage.historyUsedBytes)
  $('#history-quota').textContent = formatBytes(usage.historyQuotaBytes)
  $('#device-count').textContent = String(account.activeDeviceCount ?? state.devices.length)
  $('#head-revision').textContent = String(usage.headRevision ?? '—')
  $('#history-limit').textContent =
    usage.historyMaxVersions == null ? '—' : `每个文件 ${usage.historyMaxVersions} 版`
  $('#account-created').textContent = formatDate(account.user?.createdAt)
  $('#server-origin').textContent = location.origin
  $('#account-origin').textContent = location.origin
  setMeter('#storage-meter', usage.storageUsedBytes, usage.storageQuotaBytes)
  setMeter('#history-meter', usage.historyUsedBytes, usage.historyQuotaBytes)
  renderDevices()
}

async function refresh() {
  if (!state.token) return
  message($('#overview-error'), '', 'error banner')
  message($('#devices-error'), '', 'error banner')
  try {
    const [account, devices] = await Promise.all([
      api('/v1/account/me'),
      api('/v1/account/devices')
    ])
    state.account = account
    state.devices = devices.devices || []
    renderAccount()
  } catch (error) {
    if (state.token) {
      message($('#overview-error'), error.message, 'error banner')
      message($('#devices-error'), error.message, 'error banner')
    }
  }
}

async function checkHealth() {
  try {
    const health = await api('/health', { token: null })
    if (!health?.ok || health.service !== 'ainote-cloud') throw new Error('Unexpected service')
    $('#service-status').textContent = '服务运行中'
    $('#status-dot').className = 'online'
    $('#service-badge-text').textContent = '服务在线'
    $('#service-badge').classList.remove('offline')
  } catch {
    $('#service-status').textContent = '服务不可用'
    $('#status-dot').className = 'offline'
    $('#service-badge-text').textContent = '服务不可用'
    $('#service-badge').classList.add('offline')
  }
}

$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const button = event.currentTarget.querySelector('button[type=submit]')
  button.disabled = true
  message($('#login-error'), '')
  try {
    const result = await api('/v1/auth/login-password', {
      method: 'POST',
      token: null,
      body: {
        email: $('#email').value.trim(),
        password: $('#password').value,
        device: { deviceId, deviceName: 'Web 管理控制台', platform: 'web', appVersion: '1.0' }
      }
    })
    $('#password').value = ''
    state.token = result.accessToken
    state.user = result.user
    $('#logout').hidden = false
    showView('overview')
    await refresh()
  } catch (error) {
    $('#password').value = ''
    message($('#login-error'), error.message || '无法连接服务，请稍后重试。')
  } finally {
    button.disabled = false
  }
})

$('#logout').addEventListener('click', async () => {
  try {
    await api('/v1/auth/logout', { method: 'POST', body: {} })
  } catch {
    // Clear local session even if the server is unreachable.
  }
  signedOut()
})

$('#password-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const current = $('#current-password').value
  const next = $('#new-password').value
  if (next !== $('#confirm-password').value) {
    message($('#password-message'), '两次输入的新密码不一致。')
    return
  }
  if (!window.confirm('修改登录密码后，其他设备的登录会话将被撤销。确定继续吗？')) return
  const button = event.currentTarget.querySelector('button[type=submit]')
  button.disabled = true
  try {
    await api('/v1/account/password', {
      method: 'PUT',
      body: { mode: 'current_password', currentPassword: current, newPassword: next }
    })
    event.currentTarget.reset()
    message($('#password-message'), '登录密码已更新，其他设备需要重新登录。', 'success')
    await refresh()
  } catch (error) {
    message($('#password-message'), error.message)
  } finally {
    button.disabled = false
  }
})

$$('[data-view]').forEach((button) =>
  button.addEventListener('click', () => showView(button.dataset.view))
)
$$('[data-refresh]').forEach((button) =>
  button.addEventListener('click', () => {
    void checkHealth()
    void refresh()
  })
)
signedOut()
void checkHealth()
