// Cross-artifact rules for walkthrough-doc v2 (self-contained tree).
// Upstream contract (consumes order): [walkthrough-plan, walkthrough-process,
// shot-compose]. doc/matches-merge rebuilds the expected tree from the
// upstreams — plan narrative, walk results, embedded demos — skipping the
// excluded names, then compares field by field; the first mismatch is
// reported with its location. Contract: export `rules`; each
// check(artifact, context) returns RuleIssue[] ({ jsonPath, message,
// snapshot? }); empty array = pass. Rules are pure and deterministic.

function isObject(value) {
  return value !== null && typeof value === 'object'
}

function arr(value) {
  return Array.isArray(value) ? value : []
}

function issue(jsonPath, message, snapshot) {
  return snapshot === undefined ? { jsonPath, message } : { jsonPath, message, snapshot }
}

/** First difference between two values, as a jsonPath; null when equal. */
function firstDiff(a, b, path) {
  if (a === b) return null
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path} (length ${a.length} vs ${b.length})`
    for (let i = 0; i < a.length; i++) {
      const d = firstDiff(a[i], b[i], `${path}[${i}]`)
      if (d) return d
    }
    return null
  }
  if (isObject(a) && isObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    for (const k of keys) {
      const d = firstDiff(a[k], b[k], `${path}.${k}`)
      if (d) return d
    }
    return null
  }
  return path
}

function upstreamOf(context, docType) {
  const found = arr(context?.upstream).filter(u => isObject(u) && u.docType === docType)
  if (found.length === 0) {
    return { error: `缺少 docType=${docType} 的上游产物：本规则必须对着上游绿色产物校验，不允许跳过。请以 upstream 传入对应绿色产物后重试。` }
  }
  return { found }
}

/** Fields copied from a plan chapter into the document chapter. */
const CHAPTER_FIELDS = ['name', 'title', 'description', 'hintTitle', 'hint', 'remark', 'mapSub', 'transition', 'reason', 'overview']
/** Fields copied from a plan process into the document process. */
const PROCESS_FIELDS = ['name', 'title', 'description', 'hintTitle', 'hint', 'operationDescription', 'hasUi', 'roles']
/** Fields copied from a walk record into the document process. */
const RECORD_FIELDS = ['expectedResults', 'issues', 'faqs', 'assumptions', 'testData', 'remark']

function pick(obj, fields) {
  const out = {}
  fields.forEach((f) => {
    if (obj?.[f] !== undefined) out[f] = obj[f]
  })
  return out
}

export const rules = [
  {
    id: 'doc/matches-merge',
    severity: 'error',
    suggestion:
      '文档树必须等于「计划 + 走查记录 + shot」按章节与流程顺序拼出来的期望树（跳过 excluded 点名的流程）：按报出的位置核对并修正该字段。',
    check(artifact, context) {
      const plans = upstreamOf(context, 'walkthrough-plan')
      if (plans.error) return [issue('$.course', plans.error)]
      const plan = plans.found[0]
      const records = arr(context?.upstream).filter(u => isObject(u) && u.docType === 'walkthrough-process')
      const shots = arr(context?.upstream).filter(u => isObject(u) && u.docType === 'shot-compose')
      const excluded = new Set(arr(artifact?.excluded).map(e => e?.name))

      const issues = []
      // course / overview / prepare are verbatim plan copies.
      ;[
        ['$.course', plan?.course, artifact?.course],
        ...(plan?.overview !== undefined ? [['$.overview', plan.overview, artifact?.overview]] : []),
        ...(plan?.prepare !== undefined ? [['$.prepare', plan.prepare, artifact?.prepare]] : [])
      ].forEach(([path, expected, actual]) => {
        const d = firstDiff(expected, actual, path)
        if (d) issues.push(issue(path, `与计划不一致，第一处差异在 ${d}。`, undefined))
      })

      // chapters: plan order; processes = walked records merged onto the plan
      // process, demos embedded from the matched shot (skipping excluded).
      const expectedChapters = []
      const walkedNames = new Set(records.map(r => r?.name))
      arr(plan?.chapters).forEach((pc) => {
        const chapter = pick(pc, CHAPTER_FIELDS)
        chapter.processes = []
        arr(pc?.processes).forEach((pp) => {
          if (excluded.has(pp?.name)) return
          const record = records.find(r => r?.name === pp?.name && r?.chapter === pc?.name)
          if (!record) return
          const proc = { ...pick(pp, PROCESS_FIELDS), ...pick(record?.record, RECORD_FIELDS) }
          if (pp?.hasUi !== false) {
            const shot = shots.find(s => s?.shotId === record?.shot)
            if (shot) proc.demo = shot
          }
          chapter.processes.push(proc)
        })
        expectedChapters.push(chapter)
      })
      const d = firstDiff(expectedChapters, artifact?.chapters, '$.chapters')
      if (d) issues.push(issue('$.chapters', `文档树与「计划 + 走查记录 + shot」拼装的期望树不一致，第一处差异在 ${d}。`, undefined))
      return issues
    }
  },
  {
    id: 'doc/demo-unique',
    severity: 'error',
    suggestion:
      '每个流程的演示必须来自它自己的 SHOT 产物：多个走查记录引用同一个 shotId，说明走查记录阶段共用了一份演示而不是逐流程实走录制。回到 walkthrough-process，为每个流程单独录制并产出各自的 shot-compose 演示，再重新汇编文档。',
    check(artifact, context) {
      const records = arr(context?.upstream).filter(u => isObject(u) && u.docType === 'walkthrough-process')
      const byShot = new Map()
      records.forEach((r) => {
        const shot = r?.shot
        if (shot === undefined || shot === null || shot === '') return
        if (!byShot.has(shot)) byShot.set(shot, [])
        byShot.get(shot).push(r?.name)
      })
      const issues = []
      for (const [shot, names] of byShot) {
        if (names.length > 1) {
          issues.push(issue(
            '$.chapters',
            `多个流程（${names.join('、')}）的走查记录引用了同一个 shot=${JSON.stringify(shot)}：每个流程的演示必须是它自己的 shot-compose 产物，共用一份演示会让文档里每个操作演示都长一样。`,
            { shot, processes: names }
          ))
        }
      }
      return issues
    }
  },
  {
    id: 'doc/excluded-not-in-tree',
    severity: 'error',
    suggestion: 'excluded 点名的流程不得同时出现在文档树里：从 chapters[].processes[] 删除它，或把它从 excluded 移除（发布它）。',
    check(artifact) {
      const excluded = new Set(arr(artifact?.excluded).map(e => e?.name))
      const issues = []
      arr(artifact?.chapters).forEach((c, ci) => {
        arr(c?.processes).forEach((p, pi) => {
          if (excluded.has(p?.name)) {
            issues.push(issue(`$.chapters[${ci}].processes[${pi}].name`, `流程 "${p?.name}" 在 excluded 里（不发布）却又出现在文档树里：二选一。`, p?.name))
          }
        })
      })
      return issues
    }
  },
  {
    id: 'doc/coverage-complete',
    severity: 'warning',
    suggestion:
      '计划里有流程既没有走查记录也没有出现在 excluded：先用 walkthrough-process 补齐绿色走查记录，或在 excluded 里写明不纳入的原因。',
    check(artifact, context) {
      const plans = upstreamOf(context, 'walkthrough-plan')
      if (plans.error) return [issue('$.chapters', plans.error)]
      const plan = plans.found[0]
      const records = new Set(arr(context?.upstream).filter(u => isObject(u) && u.docType === 'walkthrough-process').map(r => r?.name))
      const inTree = new Set()
      arr(artifact?.chapters).forEach((c) => arr(c?.processes).forEach((p) => inTree.add(p?.name)))
      const excluded = new Set(arr(artifact?.excluded).map(e => e?.name))
      const missing = []
      arr(plan?.chapters).forEach((c) =>
        arr(c?.processes).forEach((p) => {
          if (typeof p?.name === 'string' && !records.has(p.name) && !excluded.has(p.name) && !inTree.has(p.name)) missing.push(p.name)
        })
      )
      if (missing.length === 0) return []
      return [
        issue('$.excluded', `计划中的流程尚未走查也未说明排除原因：${missing.join('、')}。`, missing.join(','))
      ]
    }
  }
]
