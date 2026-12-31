/**
 * 伙伴聊天接收链路的短期本机诊断入口（纯逻辑，不依赖 React Native）。
 *
 * 只记录：焦点变化、控制器重建原因、轻查发现/失败、等待或退避原因、下载入库与界面更新时刻。
 * 不记录正文、密钥与完整路径；304 空查、轮询节拍与等待中的保存都不写，避免刷屏。
 */

export type ChatFastDiagnosticSink = (event: string, detail?: Record<string, unknown>) => void

let sink: ChatFastDiagnosticSink | undefined

export function setMobileChatFastDiagnosticSink(next?: ChatFastDiagnosticSink): void {
  sink = next
}

export function recordChatFastDiagnostic(event: string, detail?: Record<string, unknown>): void {
  if (!sink) return
  try {
    sink(event, detail)
  } catch {
    // 诊断只用于观察，写不进去不能影响同步与界面。
  }
}
