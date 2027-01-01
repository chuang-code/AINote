// Apply the saved palette before the stylesheet and page content are painted.
const themeKey = 'ainote-cloud-theme'
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)')
let themeChoice = 'system'
function applyTheme(choice) {
  themeChoice = ['light', 'dark'].includes(choice) ? choice : 'system'
  document.documentElement.dataset.theme =
    themeChoice === 'system' ? (systemTheme.matches ? 'dark' : 'light') : themeChoice
  document.querySelectorAll('[data-theme-choice]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.themeChoice === themeChoice))
  })
}
try {
  applyTheme(localStorage.getItem(themeKey))
} catch {
  applyTheme('system')
}
systemTheme.addEventListener('change', () => {
  if (themeChoice === 'system') applyTheme(themeChoice)
})
window.addEventListener('storage', (event) => {
  if (event.key === themeKey || event.key === null) applyTheme(event.newValue)
})
document.addEventListener('DOMContentLoaded', () => {
  const picker = document.querySelector('.theme-picker')
  if (picker) {
    document.querySelector('.top-actions').prepend(picker.cloneNode(true))
    applyTheme(themeChoice)
    document.querySelectorAll('[data-theme-choice]').forEach((button) => {
      button.addEventListener('click', () => {
        applyTheme(button.dataset.themeChoice)
        try {
          localStorage.setItem(themeKey, themeChoice)
        } catch {
          // Storage may be disabled. Keep the choice for this page.
        }
      })
    })
  }
  startConsole()
})

function startConsole() {
  const $ = (selector) => document.querySelector(selector)
  const $$ = (selector) => [...document.querySelectorAll(selector)]
  const state = { token: null, user: null, account: null, devices: [], view: 'overview' }
  const names = { overview: '概览', devices: '设备管理', account: '账号设置', admin: '账号管理' }

  function message(element, text, kind = 'error') {
    element.textContent = text
    element.className = kind
    element.hidden = !text
  }

  // randomUUID is unavailable over LAN HTTP. getRandomValues also works there.
  function newDeviceId() {
    return (
      'web-' +
      Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, '0')
      ).join('')
    )
  }
  function browserDeviceId() {
    const key = 'ainote-cloud-web-device-id'
    try {
      let value = localStorage.getItem(key)
      if (!value) {
        value = newDeviceId()
        localStorage.setItem(key, value)
      }
      return value
    } catch {
      return newDeviceId()
    }
  }
  const deviceId = browserDeviceId()
  const systems = {
    windows: 'Windows',
    macos: 'macOS',
    linux: 'Linux',
    android: 'Android',
    ios: 'iOS',
    web: '网页端'
  }
  const webSystem =
    navigator.userAgentData?.platform ||
    (/Android/.test(navigator.userAgent)
      ? 'Android'
      : /iPhone|iPad/.test(navigator.userAgent)
        ? 'iOS'
        : /Windows/.test(navigator.userAgent)
          ? 'Windows'
          : /Macintosh/.test(navigator.userAgent)
            ? 'macOS'
            : /Linux/.test(navigator.userAgent)
              ? 'Linux'
              : '网页端')

  async function api(path, { method = 'GET', body, token = state.token } = {}) {
    const headers = {}
    if (token) headers['X-AINote-Web'] = token
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
      credentials: 'same-origin',
      cache: 'no-store'
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) {
      if (response.status === 401 && token && token === state.token) signedOut()
      const hint = response.status === 429 ? '操作过于频繁，请稍后再试。' : result.error?.message
      throw Object.assign(new Error(hint || `请求失败（${response.status}）`), {
        status: response.status
      })
    }
    return result.data
  }

  function showView(view) {
    if (!state.token) return
    const admin = state.user?.isAdmin === true
    $('#admin-nav').hidden = !admin
    if (view === 'admin' && !admin) return
    if (view === 'account') void refresh()
    if (view === 'admin') {
      message($('#admin-result'), '')
      void loadUsers()
    }
    $('#server-summary').hidden = !admin
    if (admin && view === 'overview') void refreshSummary()
    if (view === 'devices') {
      $('#devices-scope').textContent = admin
        ? '选择账号后可将该账号的所有设备强制下线。'
        : '查看并管理登录此账号的设备会话。'
      $('#device-account').hidden = $('#revoke-all').hidden = !admin
      message($('#device-result'), '')
      void loadDevices()
    }
    $('.app-shell').hidden = false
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

  // A revoked session closes its event stream. Reconnect to distinguish revocation from a network drop.
  async function watchSession(token) {
    while (token === state.token) {
      try {
        const response = await fetch('/v1/sync/events', {
          headers: { 'X-AINote-Web': token },
          credentials: 'same-origin',
          cache: 'no-store'
        })
        if (response.status === 401) {
          if (token === state.token) signedOut()
          return
        }
        if (!response.ok) throw new Error()
        const reader = response.body.getReader()
        while (!(await reader.read()).done) {
          if (token !== state.token) return reader.cancel()
        }
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 3000))
      }
    }
  }

  // Only one half of the login credential is available to JavaScript.
  const sessionKey = 'ainote-cloud-web-session'
  function readSession() {
    try {
      return localStorage.getItem(sessionKey) || sessionStorage.getItem(sessionKey)
    } catch {
      return null
    }
  }
  function saveSession(key, remember) {
    try {
      localStorage.removeItem(sessionKey)
      sessionStorage.removeItem(sessionKey)
      const store = remember ? localStorage : sessionStorage
      store.setItem(sessionKey, key)
    } catch {
      // Restricted storage still allows using the current page.
    }
  }
  function clearSession(key) {
    try {
      for (const store of [localStorage, sessionStorage]) {
        if (store.getItem(sessionKey) === key) store.removeItem(sessionKey)
      }
    } catch {}
  }
  window.addEventListener('storage', (event) => {
    if (state.token && event.key === sessionKey && event.oldValue === state.token) signedOut(false)
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload()
  })
  function signedOut(expired = true) {
    clearSession(state.token)
    state.token = null
    $('.app-shell').hidden = true
    $('#user-dialog').close()
    $('#action-dialog').close()
    $('#password-form').reset()
    if (expired) window.history.replaceState({ expired: true }, '')
    location.reload()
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

  const accountFilter = $('#device-account')
  const revokeAll = $('#revoke-all')
  let bulkPending = false
  function accountSessions() {
    return state.devices.filter((d) => d.accountId === accountFilter.value)
  }
  accountFilter.addEventListener('change', () => {
    message($('#device-result'), '')
    renderDevices()
  })
  revokeAll.addEventListener('click', async () => {
    const id = accountFilter.value
    const sessions = accountSessions()
    if (!state.user?.isAdmin || !id || !sessions.length || bulkPending) return
    const self = id === state.user.id
    if (
      !window.confirm(
        `确定将 ${sessions[0].email} 的所有设备强制下线吗？\n将结束该账号全部 ${sessions.length} 个会话，包括搜索结果之外的设备。${self ? '当前控制台也会退出。' : '用户可重新登录。'}`
      )
    )
      return
    bulkPending = revokeAll.disabled = accountFilter.disabled = true
    message($('#device-result'), '')
    try {
      const result = await api(`/v1/admin/users/${id}/revoke-sessions`, {
        method: 'POST',
        body: { sessionIds: sessions.map((d) => d.sessionId) }
      })
      if (self) return signedOut(false)
      message(
        $('#device-result'),
        `已结束 ${sessions[0].email} 的全部 ${result.revoked} 个会话。`,
        'success'
      )
      await loadDevices()
    } catch (error) {
      if (error.status === 409) await loadDevices()
      message($('#devices-error'), error.message, 'error banner')
    } finally {
      bulkPending = accountFilter.disabled = false
      revokeAll.disabled = !accountSessions().length
    }
  })
  setInterval(() => {
    if (state.token && state.view === 'devices' && !document.hidden && !bulkPending)
      void loadDevices()
  }, 30000)
  let devicesRequest = 0
  async function loadDevices() {
    const request = ++devicesRequest
    const scope = state.user.isAdmin ? 'admin' : 'account'
    message($('#devices-error'), '')
    try {
      const { devices, accounts } = await api(`/v1/${scope}/devices`)
      if (!state.token || request !== devicesRequest) return
      if (accounts) {
        const selected = accountFilter.value
        accountFilter.replaceChildren(
          new Option('全部账号', ''),
          ...accounts.map((a) => new Option(a.email, a.id))
        )
        accountFilter.value = accounts.some((a) => a.id === selected) ? selected : ''
      }
      state.devices = devices
      renderDevices()
    } catch (error) {
      if (request === devicesRequest) message($('#devices-error'), error.message, 'error banner')
    }
  }

  function deviceSystem(device) {
    return device.system || systems[device.platform] || device.platform || '未上报'
  }

  $('#device-search').addEventListener('input', renderDevices)
  function renderDevices() {
    const list = $('#devices-list')
    list.replaceChildren()
    const query = $('#device-search').value.trim().toLowerCase()
    const scoped = accountFilter.value ? accountSessions() : state.devices
    revokeAll.disabled = bulkPending || !accountFilter.value || !scoped.length
    const devices = scoped.filter((d) =>
      [d.email, d.deviceName, d.deviceId, deviceSystem(d)].some((value) =>
        String(value || '')
          .toLowerCase()
          .includes(query)
      )
    )
    $('#devices-total').textContent = query
      ? `${devices.length} / ${scoped.length} 条`
      : `${devices.length} 个会话`
    if (!devices.length) {
      list.append(element('p', 'empty-state', query ? '没有匹配的登录设备。' : '暂无设备会话。'))
      return
    }
    for (const device of devices) {
      const row = element('div', 'device-row')
      const info = element('div', 'device-info')
      const label = device.deviceName || device.deviceId || '未命名设备'
      const name = element('div', 'device-name', label)
      if (device.isCurrentDevice) name.append(element('span', 'device-current', '当前设备'))
      name.append(
        element(
          'span',
          device.online ? 'session-status present' : 'session-status',
          device.online ? '在线' : '离线'
        )
      )
      info.append(
        name,
        element('div', 'device-meta', `所属账号 · ${device.email}`),
        element('div', 'device-meta', `系统 · ${deviceSystem(device)}`),
        element('div', 'device-meta', `客户端版本 · ${device.appVersion || '未上报'}`)
      )
      const dates = element('div', 'device-dates')
      dates.append(
        element('div', '', `登录 IP · ${device.loginIp || '旧会话未记录'}`),
        element(
          'div',
          '',
          `登录时间 · ${device.loginAt ? formatDate(device.loginAt) : '旧会话未记录'}`
        ),
        element('div', '', `最后活跃 · ${formatDate(device.lastActiveAt)}`)
      )
      const action = element(
        'button',
        'danger-button',
        device.isCurrentDevice ? '退出本设备' : '强制下线'
      )
      action.type = 'button'
      action.addEventListener('click', async () => {
        if (
          !window.confirm(
            `确定结束 ${device.email} 在“${label}”（${deviceSystem(device)}）上的登录会话吗？\n${device.isCurrentDevice ? '本页面将退出登录。' : '该设备需重新登录，其他会话不受影响。'}`
          )
        )
          return
        action.disabled = true
        try {
          const scope = state.user.isAdmin ? 'admin' : 'account'
          await api(`/v1/${scope}/sessions/${device.sessionId}/revoke`, {
            method: 'POST',
            body: {}
          })
          if (device.isCurrentDevice) signedOut(false)
          else await refresh()
        } catch (error) {
          message($('#devices-error'), error.message, 'error banner')
        } finally {
          action.disabled = false
        }
      })
      row.append(info, dates, action)
      list.append(row)
    }
  }

  const dialog = $('#user-dialog')
  let selectedUser = null
  const GB = 1024 ** 3
  const fileLimit = $('#file-limit')
  const historyLimit = $('#history-limit-input')
  function quotaValues() {
    return {
      storageQuotaBytes: Math.round(fileLimit.valueAsNumber * GB),
      historyQuotaBytes: Math.round(historyLimit.valueAsNumber * GB)
    }
  }
  function updateQuotaWarning() {
    const limits = quotaValues()
    $('#quota-warning').hidden =
      !selectedUser ||
      !(
        limits.storageQuotaBytes < selectedUser.storageUsedBytes ||
        limits.historyQuotaBytes < selectedUser.historyUsedBytes
      )
  }
  $('#quota-fields').addEventListener('input', updateQuotaWarning)
  function editUser(user, quotasOnly = false) {
    selectedUser = user
    message($('#user-error'), '')
    message($('#admin-result'), '')
    const resetting = user && !quotasOnly
    $('#user-title').textContent = quotasOnly
      ? '调整存储配额'
      : user
        ? '重置登录密码'
        : '新增普通用户'
    $('#user-email').readOnly = !!user
    $('#user-email').value = user?.email || ''
    $('#user-password-fields').hidden = $('#user-password-fields').disabled = quotasOnly
    $('#quota-fields').hidden = $('#quota-fields').disabled = !!resetting
    fileLimit.value = user ? user.storageQuotaBytes / GB : 10
    historyLimit.value = user ? user.historyQuotaBytes / GB : 10
    $('#file-used').textContent = user ? '已用 ' + formatBytes(user.storageUsedBytes) : ''
    $('#history-space-used').textContent = user ? '已用 ' + formatBytes(user.historyUsedBytes) : ''
    updateQuotaWarning()
    $('#reset-warning').hidden = !resetting
    $('#user-submit').textContent = quotasOnly ? '保存配额' : user ? '确认重置' : '创建账号'
    dialog.showModal()
    $(quotasOnly ? '#file-limit' : user ? '#user-password' : '#user-email').focus()
  }

  const actions = {
    disable: [
      '禁用',
      '所有设备将立即失去访问权限，未完成的上传会取消。已同步文件和历史版本会保留。',
      '已禁用并撤销所有会话'
    ],
    enable: ['启用', '该用户可使用原密码重新登录。此前的登录会话不会恢复。', '已启用'],
    delete: [
      '删除',
      '将永久删除该账号在本服务中的文件、历史版本和密钥信息，并退出所有设备。此操作无法在控制台撤销。设备本地副本和已有备份不受影响。',
      '已删除'
    ]
  }
  const actionDialog = $('#action-dialog')
  const confirmEmail = $('#delete-email')
  const submitAction = $('#action-submit')
  let selectedAction
  let usersRequest = 0
  function confirmAction(user, action) {
    selectedUser = user
    selectedAction = action
    const [label, warning] = actions[action]
    const deleting = action === 'delete'
    message($('#admin-result'), '')
    message($('#action-error'), '')
    $('#action-title').textContent = label + '账号'
    $('#action-email').textContent = user.email
    $('#action-warning').textContent = warning
    $('#delete-check').hidden = confirmEmail.disabled = !deleting
    confirmEmail.value = ''
    submitAction.textContent = deleting ? '永久删除' : '确认' + label
    submitAction.disabled = deleting
    submitAction.classList.toggle('destructive', deleting)
    actionDialog.showModal()
  }
  confirmEmail.addEventListener('input', () => {
    submitAction.disabled = confirmEmail.value.trim() !== selectedUser.email
  })
  $('#action-cancel').addEventListener('click', () => actionDialog.close())
  actionDialog.addEventListener('cancel', (event) => {
    if ($('#action-cancel').disabled) event.preventDefault()
  })
  $('#action-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    if (submitAction.disabled) return
    const { id, email } = selectedUser
    const action = selectedAction
    const body = action === 'delete' ? { confirmEmail: confirmEmail.value.trim() } : {}
    submitAction.disabled = $('#action-cancel').disabled = true
    confirmEmail.readOnly = true
    try {
      await api(`/v1/admin/users/${id}/${action}`, { method: 'POST', body })
      message($('#admin-result'), `${email} · ${actions[action][2]}`, 'success')
      await loadUsers()
      actionDialog.close()
    } catch (error) {
      message(
        $('#action-error'),
        error.status ? error.message : '请求异常，请刷新列表确认操作结果。'
      )
    } finally {
      submitAction.disabled = $('#action-cancel').disabled = confirmEmail.readOnly = false
    }
  })

  async function loadUsers() {
    const request = ++usersRequest
    const list = $('#users-list')
    $('#reload-users').disabled = true
    message($('#users-error'), '')
    try {
      const { users, passwordPolicy } = await api('/v1/admin/users')
      if (!state.token || request !== usersRequest) return
      list.replaceChildren()
      renderPolicy(passwordPolicy)
      $('#users-total').textContent = users.length
      for (const user of users) {
        const row = element('div', 'device-row')
        const info = element('div', 'device-info')
        const name = element('div', 'device-name', user.email)
        if (user.id === state.user.id) name.append(element('span', 'device-current', '当前账号'))
        const role = user.isAdmin ? '管理员' : '普通用户'
        info.append(
          name,
          element('div', 'device-meta', `${role} · 创建于 ${formatDate(user.createdAt)}`)
        )
        if (!user.isAdmin)
          name.append(
            element(
              'span',
              user.disabled ? 'device-current disabled' : 'device-current',
              user.disabled ? '已禁用' : '已启用'
            )
          )
        const storage = element('div', 'user-storage')
        for (const [label, used, quota] of [
          ['当前文件', user.storageUsedBytes, user.storageQuotaBytes],
          ['历史版本', user.historyUsedBytes, user.historyQuotaBytes]
        ]) {
          const line = element('div', 'storage-line')
          if (used > quota) {
            line.classList.add('over-limit')
          }
          line.append(
            element('span', '', used > quota ? label + '（超额）' : label),
            element('strong', '', `${formatBytes(used)} / ${formatBytes(quota)}`)
          )
          storage.append(line)
        }
        row.append(info, storage)
        const buttons = element('div', 'user-actions')
        const add = (text, handler, style = 'button secondary') => {
          const button = element('button', style, text)
          button.type = 'button'
          button.addEventListener('click', handler)
          buttons.append(button)
        }
        add('调整配额', () => editUser(user, true))
        if (!user.isAdmin) {
          add('重置密码', () => editUser(user))
          const toggle = user.disabled ? 'enable' : 'disable'
          add(actions[toggle][0], () => confirmAction(user, toggle))
          add('删除', () => confirmAction(user, 'delete'), 'danger-button')
        }
        row.append(buttons)
        list.append(row)
      }
    } catch (error) {
      if (request === usersRequest) message($('#users-error'), error.message)
    } finally {
      if (request === usersRequest) $('#reload-users').disabled = false
    }
  }

  $('#reload-users').addEventListener('click', loadUsers)
  $('#add-user').addEventListener('click', () => editUser(null))
  $('#user-cancel').addEventListener('click', () => dialog.close())
  dialog.addEventListener('close', () => $('#user-form').reset())
  dialog.addEventListener('cancel', (event) => {
    if ($('#user-submit').disabled) event.preventDefault()
  })
  $('#user-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const quotasOnly = $('#user-password-fields').disabled
    const body = {}
    if (!quotasOnly) {
      body.password = $('#user-password').value
      if (body.password !== $('#user-confirm').value) {
        message($('#user-error'), '两次输入的密码不一致。')
        return
      }
    }
    if (!selectedUser) body.email = $('#user-email').value.trim()
    if (!$('#quota-fields').disabled) {
      const quotas = quotaValues()
      if (!Object.values(quotas).every((n) => Number.isSafeInteger(n) && n > 0)) {
        message($('#user-error'), '配额必须大于零且小于 8388608 GB。')
        return
      }
      Object.assign(body, quotas)
    }
    const action = quotasOnly ? 'quotas' : 'reset-password'
    const path = selectedUser ? `/v1/admin/users/${selectedUser.id}/${action}` : '/v1/admin/users'
    $('#user-submit').disabled = $('#user-cancel').disabled = true
    try {
      const result = await api(path, { method: 'POST', body })
      const notice = quotasOnly
        ? '已更新存储配额'
        : result.created
          ? '已创建普通用户'
          : '已重置登录密码并撤销所有会话'
      message($('#admin-result'), `${selectedUser?.email || result.email} · ${notice}`, 'success')
      if (quotasOnly && selectedUser.id === state.user.id) await refresh()
      await loadUsers()
      dialog.close()
    } catch (error) {
      message(
        $('#user-error'),
        error.status ? error.message : '请求异常，请刷新列表并确认操作结果。'
      )
    } finally {
      $('#user-submit').disabled = $('#user-cancel').disabled = false
    }
  })

  const options = { letters: '英文字母', digits: '数字', symbols: '特殊字符' }
  function policyText(policy) {
    const required = Object.keys(options)
      .filter((key) => policy[key])
      .map((key) => options[key])
    return `${policy.minLength}–128 位${required.length ? '，需包含' + required.join('、') : ''}`
  }
  function renderPolicy(policy) {
    if (!policy) return
    const description = policyText(policy)
    $('#policy-summary').textContent = description
    $('#policy-length').value = policy.minLength
    for (const key of Object.keys(options)) $('#policy-' + key).checked = policy[key]
    $$('[data-policy-hint]').forEach(
      (el) => (el.textContent = `登录密码 ${description}，首尾不能有空格。`)
    )
    $$('[data-new-password]').forEach((el) => (el.minLength = policy.minLength))
  }
  const policyForm = $('#policy-form')
  policyForm.addEventListener('input', () => message($('#policy-result'), ''))
  policyForm.addEventListener('submit', async (event) => {
    event.preventDefault()
    const body = { minLength: $('#policy-length').valueAsNumber }
    for (const key of Object.keys(options)) body[key] = $('#policy-' + key).checked
    const button = policyForm.querySelector('button')
    button.disabled = true
    try {
      const saved = await api('/v1/admin/password-policy', { method: 'PUT', body })
      state.account.passwordPolicy = saved
      renderPolicy(saved)
      message($('#policy-result'), '策略已保存，对新设置的登录密码生效。', 'success')
    } catch (error) {
      message($('#policy-result'), error.message)
    } finally {
      button.disabled = false
    }
  })

  function renderAccount() {
    const account = state.account
    if (!account) return
    renderPolicy(account.passwordPolicy)
    $('#my-role').textContent = account.user.isAdmin ? '管理员' : '普通用户'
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
  }

  let summaryRequest = 0
  async function refreshSummary() {
    if (!state.user?.isAdmin || !state.token) return
    const request = ++summaryRequest
    message($('#summary-error'), '')
    try {
      const data = await api('/v1/admin/overview')
      if (!state.token || request !== summaryRequest) return
      const disk = data.disk
      $('#disk-data').hidden = !disk
      $('#disk-error').hidden = !!disk
      $('#disk-percent').textContent = disk?.totalBytes
        ? `已用 ${((100 * disk.usedBytes) / disk.totalBytes).toFixed(1)}%`
        : ''
      if (disk) {
        $('#disk-total').textContent = formatBytes(disk.totalBytes)
        $('#disk-used').textContent = formatBytes(disk.usedBytes)
        $('#disk-available').textContent = formatBytes(disk.availableBytes)
        $('#disk-reserved').textContent = formatBytes(disk.reservedBytes)
        setMeter('#disk-meter', disk.usedBytes, disk.totalBytes)
        setMeter('#reserved-meter', disk.reservedBytes, disk.totalBytes)
      }
      $('#all-used').textContent = formatBytes(data.totalUsedBytes)
      $('#all-files').textContent = formatBytes(data.storageUsedBytes)
      $('#all-history').textContent = formatBytes(data.historyUsedBytes)
      $('#all-users').textContent = String(data.accountCount)
      $('#user-breakdown').textContent =
        `已启用 ${data.accountCount - data.disabledCount} · 已禁用 ${data.disabledCount}`
      $('#all-devices').textContent = String(data.deviceCount)
      $('#all-sessions').textContent = `${data.sessionCount} 个有效登录会话`
      $('#summary-data').hidden = false
    } catch {
      if (!state.token || request !== summaryRequest) return
      $('#summary-data').hidden = true
      message($('#summary-error'), '服务器统计加载失败，请刷新重试。', 'error banner')
    }
  }

  async function refresh() {
    const token = state.token
    if (!state.token) return
    message($('#overview-error'), '', 'error banner')
    if (state.view === 'devices') void loadDevices()
    try {
      const account = await api('/v1/account/me')
      if (token !== state.token) return
      state.account = account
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

  const loginButton = $('#login-form button[type=submit]')
  let setup = null
  async function openConsole(key) {
    // A remembered browser must pass server-side validation before any private views appear.
    const account = await api('/v1/account/me', { token: key })
    if (!account?.user) throw new Error('登录响应异常')
    state.token = key
    state.user = account.user
    state.account = account
    $('#login-form').reset()
    renderAccount()
    void watchSession(key)
    $('#logout').hidden = false
    showView('overview')
    void checkHealth()
  }
  async function prepareLogin() {
    loginButton.disabled = true
    message($('#login-error'), '')
    try {
      const saved = readSession()
      if (saved) {
        try {
          await openConsole(saved)
          return
        } catch (error) {
          if (error.status !== 401) throw error
          clearSession(saved)
          history.replaceState({ expired: true }, '')
        }
      }
      const status = await api('/v1/auth/setup')
      if (typeof status?.required !== 'boolean') throw new Error()
      setup = status.required
      $('#login-view h1').textContent = setup ? '创建首个账号' : '登录自建云'
      $('#login-hint').textContent = setup
        ? `首个账号为管理员。邮箱用作登录名，无需验证。登录密码 ${policyText(status.passwordPolicy)}，首尾不能有空格。`
        : '使用此服务器上的账号登录控制台。'
      $('#credentials').hidden = false
      $('#login-form').noValidate = false
      $('#code-field').hidden = $('#setup-code').disabled = !status.codeRequired
      $('#setup-code').required = !!status.codeRequired
      $('#repeat-field').hidden = $('#repeat-password').disabled = !setup
      $('#password').autocomplete = setup ? 'new-password' : 'current-password'
      $('#password').minLength = setup ? status.passwordPolicy.minLength : 1
      loginButton.textContent = setup ? '创建并登录' : '登录'
      if (history.state?.expired) {
        message($('#login-error'), '登录已失效，请重新登录。')
        history.replaceState(null, '')
      }
    } catch {
      setup = null
      $('#credentials').hidden = true
      $('#login-form').noValidate = true
      $('#login-view h1').textContent = '无法连接自建云'
      $('#login-hint').textContent = '请检查服务地址和运行状态，然后重试。'
      loginButton.textContent = '重新连接'
    } finally {
      loginButton.disabled = false
    }
  }

  $('#login-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    if (setup === null) return prepareLogin()
    const email = $('#email').value.trim()
    const password = $('#password').value
    if (setup && password !== $('#repeat-password').value) {
      message($('#login-error'), '两次输入的密码不一致。')
      return
    }
    loginButton.disabled = true
    message($('#login-error'), '')
    try {
      const remember = $('#remember-login').checked
      const result = await api(setup ? '/v1/auth/setup' : '/v1/auth/login-password', {
        method: 'POST',
        token: 'login',
        body: setup
          ? {
              email,
              password,
              remember,
              deviceId,
              system: webSystem,
              code: $('#setup-code').value.trim()
            }
          : {
              email,
              password,
              remember,
              device: {
                deviceId,
                deviceName: 'Web 管理控制台',
                platform: 'web',
                system: webSystem,
                appVersion: '1.0'
              }
            }
      })
      if (!result?.webKey) throw new Error('登录响应异常')
      saveSession(result.webKey, remember)
      try {
        await openConsole(result.webKey)
      } catch (error) {
        if (error.status !== 401) throw error
        clearSession(result.webKey)
        await prepareLogin()
        message($('#login-error'), '无法保持登录，请确认浏览器允许本站使用 Cookie。')
      }
    } catch (error) {
      if (setup && error.status === 409) {
        $('#login-form').reset()
        await prepareLogin()
      }
      message(
        $('#login-error'),
        error.status ? error.message : '连接异常，请刷新页面确认账号状态。'
      )
    } finally {
      loginButton.disabled = false
    }
  })

  $('#logout').addEventListener('click', async () => {
    const token = state.token
    clearSession(token)
    state.token = null
    $('.app-shell').hidden = true
    try {
      await api('/v1/auth/logout', { method: 'POST', body: {}, token })
    } catch {
      // Always discard local credentials when offline.
    } finally {
      signedOut(false)
    }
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
      $('#password-form').reset()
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
      if (state.view === 'overview') void refreshSummary()
      void refresh()
    })
  )
  $('#login-origin').textContent = location.origin
  void prepareLogin()
}
