import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 场景级报告器。
 *
 * 约定：
 * - 每条记录、每步都立刻落盘（results.json + timeline.txt），中途崩溃也不丢证据；
 * - 状态只有四种：PASS / FAIL / BLOCKED（前置条件不满足，依赖链停止）/ SKIP（未执行）；
 * - BLOCKED 与 FAIL 分开：前置条件没满足不算产品缺陷。
 */
export const STATUS = {
  PASS: 'PASS',
  FAIL: 'FAIL',
  BLOCKED: 'BLOCKED',
  SKIP: 'SKIP'
}

export class Reporter {
  constructor({ runId, reportsDir, prefix = '', build = null, scenes = [] }) {
    this.runId = runId
    this.reportsDir = reportsDir
    this.prefix = prefix
    this.build = build
    this.plannedScenes = scenes
    this.scene = null
    this.results = []
    this.timeline = []
    this.currentStep = null
    this.startedAt = Date.now()
    this.flush()
  }

  /** 切换到某个场景：场景内的记录会单独落到 results-<scene>.json。 */
  setScene(scene) {
    this.scene = scene
    this.step(`场景开始：${scene}`)
    this.flush()
  }

  /** 记录一步操作（带耗时与说明），立刻落盘。 */
  step(detail, meta = null) {
    const entry = {
      at: new Date().toISOString(),
      scene: this.scene,
      step: this.currentStep,
      detail,
      meta
    }
    this.timeline.push(entry)
    const line = `[${entry.at}]${entry.scene ? `#${entry.scene}` : ''}${entry.step ? `/${entry.step}` : ''} ${detail}`
    console.log(line)
    this.flush()
    return entry
  }

  /** 标记当前正在进行的步骤名（用于耗时统计）。 */
  begin(stepName) {
    this.currentStep = stepName
    this.stepStart = Date.now()
    return stepName
  }

  /** 结束当前步骤，记录耗时。 */
  end(detail = null) {
    const durationMs = this.stepStart ? Date.now() - this.stepStart : 0
    this.stepStart = null
    this.step(detail ?? `步骤完成（${durationMs} ms）`, { durationMs })
    return durationMs
  }

  /** 记一条断言结果。 */
  record({ id, expected, actual, status = STATUS.PASS, evidence = null, durationMs = null }) {
    const entry = {
      scene: this.scene,
      id,
      expected,
      actual,
      status,
      evidence,
      durationMs,
      at: new Date().toISOString()
    }
    this.results.push(entry)
    console.log(`[${status}] ${entry.scene ?? '-'}｜${id}｜预期：${expected}｜实际：${actual}`)
    this.flush()
    return entry
  }

  pass(id, expected, actual, evidence = null) {
    return this.record({ id, expected, actual, status: STATUS.PASS, evidence })
  }

  fail(id, expected, actual, evidence = null) {
    return this.record({ id, expected, actual, status: STATUS.FAIL, evidence })
  }

  /** 前置条件不满足：依赖它的链路停止，但不计入产品缺陷。 */
  blocked(id, expected, reason, evidence = null) {
    return this.record({ id, expected, actual: reason, status: STATUS.BLOCKED, evidence })
  }

  skip(id, reason) {
    return this.record({ id, expected: '执行本用例', actual: reason, status: STATUS.SKIP })
  }

  /** 断言式记录：条件为真记 PASS，否则记 FAIL。 */
  assert(id, expected, condition, actual, evidence = null) {
    return condition
      ? this.pass(id, expected, actual, evidence)
      : this.fail(id, expected, actual, evidence)
  }

  flush() {
    const payload = {
      runId: this.runId,
      prefix: this.prefix,
      build: this.build,
      at: new Date().toISOString(),
      durationMs: Date.now() - this.startedAt,
      plannedScenes: this.plannedScenes,
      scenes: [...new Set(this.results.map((r) => r.scene).filter(Boolean))],
      results: this.results
    }
    writeFileSync(join(this.reportsDir, 'results.json'), JSON.stringify(payload, null, 2), 'utf8')
    writeFileSync(
      join(this.reportsDir, 'timeline.txt'),
      this.timeline
        .map((t) => `[${t.at}]${t.scene ? `#${t.scene}` : ''}${t.step ? `/${t.step}` : ''} ${t.detail}`)
        .join('\n'),
      'utf8'
    )
    if (this.scene) {
      writeFileSync(
        join(this.reportsDir, `results-${this.scene}.json`),
        JSON.stringify(
          {
            scene: this.scene,
            at: payload.at,
            results: this.results.filter((r) => r.scene === this.scene)
          },
          null,
          2
        ),
        'utf8'
      )
    }
  }

  /** 汇总：PASS / FAIL / BLOCKED / SKIP。 */
  summary() {
    const count = (status) => this.results.filter((r) => r.status === status).length
    return {
      total: this.results.length,
      pass: count(STATUS.PASS),
      fail: count(STATUS.FAIL),
      blocked: count(STATUS.BLOCKED),
      skip: count(STATUS.SKIP)
    }
  }
}
