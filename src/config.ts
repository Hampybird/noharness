import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { ProviderError } from "./ir.js"

export interface ModelDef {
  id: string
  display_name: string
  context_window: number
}

export interface ProviderDef {
  protocol: "anthropic" | "openai"
  base_url: string
  api_key_env?: string
  api_key?: string
  models: ModelDef[]
}

export interface Config {
  /** 界面语言（2026-12-22 /lang）：缺省 zh（作者主场）；展示文案 zh/en 并列 */
  ui_language?: "zh" | "en"

  providers: Record<string, ProviderDef>
  default_model: string
  default_shell?: "git-bash" | "bash" | "powershell" | "cmd" | null
  complexity_signal_chars?: number
  thresholds?: { warn?: number; auto?: number; hard?: number }
  /** 单次输出预算（基线 64000），主 Agent 与子 Agent 等同视之 */
  max_output_tokens?: number
  /** 并发槽位：一切工作中的 Agent 无论由谁 spawn 占一槽，主 Agent 是调度者不占 */
  max_concurrent_agents?: number
  theme?: string
}

export interface ResolvedModel {
  providerName: string
  modelDef: ModelDef
  apiKey: string
  def: ProviderDef
}

export function configPath(): string {
  return join(homedir(), ".noharness", "config.json")
}

// 首跑模板：与 install.sh / install.ps1 写出的 config 模板保持一致（anthropic 示例，按需改为其他 provider）
const TEMPLATE = {
  providers: {
    anthropic: {
      protocol: "anthropic",
      base_url: "https://api.anthropic.com",
      api_key_env: "NOH_ANTHROPIC_KEY",
      models: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5", context_window: 200000 }],
    },
  },
  default_model: "anthropic/claude-sonnet-4-5",
  default_shell: null,
} as const

// 凭证纪律：key 只走 env 或本地 config 文件，绝不进上下文、日志、history.jsonl
export function loadConfig(): Config {
  const path = configPath()
  if (!existsSync(path)) {
    mkdirSync(join(homedir(), ".noharness"), { recursive: true })
    writeFileSync(path, JSON.stringify(TEMPLATE, null, 2) + "\n", "utf-8")
    throw new ProviderError(
      `已生成配置模板 ${path}\n请填入 provider 信息，并设置对应的 API key 环境变量后重新启动。\n凭证纪律：key 只存环境变量或本地 config，绝不进上下文与日志。`,
    )
  }
  const cfg = JSON.parse(readFileSync(path, "utf-8")) as Config
  if (!cfg.providers || Object.keys(cfg.providers).length === 0) {
    throw new ProviderError(`config.json 未定义任何 provider`)
  }
  if (!cfg.default_model) {
    throw new ProviderError(`config.json 未设置 default_model（形态 "provider/model_id"）`)
  }
  return cfg
}

export function resolveModel(cfg: Config, ref: string): ResolvedModel {
  // provider 段之后全部视为模型段（slice 容纳重复前缀的 ref，如 "openai/openai/gpt-4o" 不崩）
  const slash = ref.indexOf("/")
  const providerName = slash >= 0 ? ref.slice(0, slash) : ""
  const rest = slash >= 0 ? ref.slice(slash + 1) : ""
  if (!providerName || !rest) {
    throw new ProviderError(`default_model 形态应为 "provider/model_id"，当前: "${ref}"`)
  }
  const def = cfg.providers[providerName]
  if (!def) throw new ProviderError(`未知 provider: "${providerName}"（default_model=${ref}）`)
  const apiKey = def.api_key ?? (def.api_key_env ? process.env[def.api_key_env] : undefined)
  if (!apiKey) {
    throw new ProviderError(`provider "${providerName}" 缺少 API key（env ${def.api_key_env ?? "?"} 未设置且无 api_key 字段）`)
  }
  // models 数组是可选的元数据登记表（display_name/context_window），不是准入白名单——
  // default_model 引用的模型直接可用，未登记时按保守 context_window 估算。
  // 登记条目 id 允许纯模型 id 或 "provider/model" 完整形态，两者都认；实际请求永远用纯模型 id。
  const models = def.models ?? []
  const registered = models.find((m) => m.id === rest) ?? models.find((m) => m.id === ref)
  if (!registered) {
    console.error(`[note] ${ref} 未在 models 数组登记，context_window 按 128000 估算；登记后 token 计量更准。`)
  }
  const pureId = (id: string): string => (id.includes("/") ? (id.split("/").pop() as string) : id)
  const modelDef = {
    id: registered ? pureId(registered.id) : pureId(rest),
    display_name: registered?.display_name ?? rest,
    context_window: registered?.context_window ?? 128000,
  }
  return { providerName, modelDef, apiKey, def }
}

export function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "")
}
