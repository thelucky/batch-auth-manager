import axios, { type AxiosRequestConfig } from 'axios'
import type { AccountDetailKind, QuotaResult } from './quota'

const ACCOUNTS = '/api/admin/accounts'
const PAGE_SIZE = 100
const SUCCESS = 200
const INVALID_ADMIN_KEY = 40103
const TIMEOUT_MS = 30000
const WINDOW_LABELS: Record<number, string> = { 18000: '5h', 604800: 'Weekly' }
const PROVIDERS: Record<string, string> = { openai: 'codex', xai: 'Grok' }

interface CprWindow {
  key: string
  accountWide: boolean
  labelDisplay: string
  windowSeconds: number | null
  usedPercent: number | null
  limitReached: boolean
  resetAt?: string | null
  resetAtDisplay?: string | null
}

interface CprAccount {
  id: string
  name: string
  email: string | null
  provider: string
  planType: string | null
  enabled: boolean
  capabilities: { quota: boolean; quotaRefresh: boolean; subscription: boolean; resetCredits: boolean }
  quota: {
    windows: CprWindow[]
    credits: { balance: string | null; hasCredits: boolean; unlimited: boolean } | null
    refreshedAt: string | null
  }
}

interface CprPage {
  items: CprAccount[]
  page: { page: number; totalPages: number }
}

interface CprResetCredits {
  availableCount: number
  credits: { id: string; status: string | null; expiresAt: string | null }[]
}

function parseQuota(account: CprAccount): QuotaResult {
  const { credits, windows, refreshedAt } = account.quota
  // CPR 的重置时间是服务器当地时间，沿用同一份配额快照的时区偏移。
  const offset = refreshedAt?.match(/Z$|[+-]\d{2}:\d{2}$/)?.[0] ?? ''
  const balance = credits?.balance?.trim()
  const limits = windows.map(window => {
    const label = window.accountWide && window.windowSeconds ? WINDOW_LABELS[window.windowSeconds] : null
    const percent = window.usedPercent == null
      ? (window.limitReached ? 0 : null)
      : Math.max(0, Math.min(100, 100 - window.usedPercent))
    const display = window.resetAtDisplay
    const resetTime = window.resetAt || (display && display !== '—' ? display.replace(' ', 'T') + offset : null)
    return { key: window.key, model: label || window.labelDisplay || window.key, percent, resetTime }
  })
  return {
    type: PROVIDERS[account.provider] || account.provider,
    data: {
      planType: account.planType,
      limits,
      creditBalance: balance && Number.isFinite(Number(balance)) ? Number(balance) : credits?.hasCredits === false ? 0 : null,
      unlimitedCredits: credits?.unlimited === true
    }
  }
}

export function createCprQuotaApi(baseURL: string, key: string) {
  const client = axios.create({ baseURL, timeout: TIMEOUT_MS, headers: { 'x-api-key': key } })

  async function request<T>(config: AxiosRequestConfig): Promise<T> {
    const response = await client.request<{ code: number; message: string; data: T }>({
      ...config, validateStatus: () => true
    })
    const body = response.data
    if (body?.code === INVALID_ADMIN_KEY) throw new Error('管理 API Key 无效')
    if (response.status !== SUCCESS || body?.code !== SUCCESS || body.data == null) {
      throw new Error(body?.message || `管理接口返回异常（HTTP ${response.status}），请检查服务器地址及类型`)
    }
    return body.data
  }

  async function list() {
    const accounts: CprAccount[] = []
    for (let page = 1; ; page++) {
      const data = await request<CprPage>({ url: ACCOUNTS, params: { page, pageSize: PAGE_SIZE } })
      if (!Array.isArray(data.items) || data.page?.page !== page || !Number.isInteger(data.page.totalPages)) {
        throw new Error('账号列表格式异常，请检查服务器版本')
      }
      accounts.push(...data.items)
      if (page >= data.page.totalPages) break
    }
    const files = accounts.filter(item => item.capabilities.quotaRefresh || item.capabilities.quota)
      .map(item => ({
        id: item.id,
        name: item.name || item.email || item.id,
        email: item.email || undefined,
        type: PROVIDERS[item.provider] || item.provider,
        disabled: !item.enabled,
        capabilities: item.capabilities
      }))
    return { files, total: accounts.length }
  }

  async function quota(accountId: string, refresh: boolean) {
    const { account } = await request<{ account: CprAccount }>(refresh
      ? { url: `${ACCOUNTS}/quota/refresh`, method: 'POST', data: { accountId } }
      : { url: `${ACCOUNTS}/quota`, params: { accountId } })
    if (account?.id !== accountId || !Array.isArray(account.quota?.windows)) throw new Error('账号配额返回异常')
    return { result: parseQuota(account), updatedAt: Date.parse(account.quota.refreshedAt || '') || null }
  }

  async function details(accountId: string, kind: AccountDetailKind) {
    const params = { accountId }
    if (kind === 'subscription') {
      const { subscription } = await request<{ subscription: { expiresAt: string; willRenew: boolean | null } | null }>({
        url: `${ACCOUNTS}/personal-info`, params
      })
      const activeUntil = Date.parse(subscription?.expiresAt || '')
      if (!subscription || !Number.isFinite(activeUntil)) throw new Error('未获取到订阅信息')
      return { activeUntil, willRenew: subscription.willRenew }
    }
    const data = await request<CprResetCredits>({ url: `${ACCOUNTS}/reset-credits`, params })
    if (!Array.isArray(data.credits)) throw new Error('未获取到重置明细')
    const credits = data.credits
      .filter(item => !item.status || item.status === 'available')
      .map(item => ({
        id: item.id, expiresAt: Date.parse(item.expiresAt || '') || null, noExpiry: item.expiresAt === null
      }))
      .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))
    return { availableCount: data.availableCount ?? null, credits }
  }

  return { list, quota, details }
}
