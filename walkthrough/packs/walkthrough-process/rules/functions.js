// Cross-artifact rules for walkthrough-process v2 (flat record). Identity
// keys point into the plan tree; the demo is referenced by shotId, not
// embedded. Upstream contract (consumes order): [walkthrough-plan,
// shot-compose]. Contract: export `rules`; each check(artifact, context)
// returns RuleIssue[] ({ jsonPath, message, snapshot? }); empty array = pass.
// Rules are pure and deterministic.

function isObject(value) {
  return value !== null && typeof value === 'object'
}

function arr(value) {
  return Array.isArray(value) ? value : []
}

function issue(jsonPath, message, snapshot) {
  return snapshot === undefined ? { jsonPath, message } : { jsonPath, message, snapshot }
}

/** Deterministic deep-equality key: recursively sorted JSON string. */
function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  if (isObject(value)) {
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}'
  }
  return JSON.stringify(value)
}

/** Upstream artifact lookup by docType; missing upstream fails loud. */
function upstreamOf(context, docType) {
  const found = arr(context?.upstream).filter(u => isObject(u) && u.docType === docType)
  if (found.length === 0) {
    return { error: `缺少 docType=${docType} 的上游产物：本规则必须对着上游绿色产物校验，不允许跳过。请以 upstream 传入对应绿色产物后重试。` }
  }
  return { found }
}

/** Find the addressed process in the plan tree: returns { chapter, process, ci, pi }. */
function findInPlan(plan, courseId, chapterId, processName) {
  const chapters = arr(plan?.chapters)
  for (let ci = 0; ci < chapters.length; ci++) {
    const c = chapters[ci]
    if (c?.name !== chapterId) continue
    const processes = arr(c?.processes)
    for (let pi = 0; pi < processes.length; pi++) {
      if (processes[pi]?.name === processName) return { chapter: c, process: processes[pi], ci, pi }
    }
  }
  return null
}

export const rules = [
  {
    id: 'process/plan-ref',
    severity: 'error',
    suggestion:
      '身份键必须指进上游计划树：course 等于计划的 course.name；chapter/name 指到 chapters[].processes[] 里真实存在的流程；title 与计划的流程标题逐字一致。',
    check(artifact, context) {
      const plans = upstreamOf(context, 'walkthrough-plan')
      if (plans.error) return [issue('$.name', plans.error)]
      const name = artifact?.name
      const courseId = artifact?.course
      const chapterId = artifact?.chapter
      const issues = []
      const plan = plans.found.find(p => p?.course?.name === courseId)
      if (!plan) {
        issues.push(issue('$.course', `上游计划中没有 course.name="${courseId}" 的计划：确认 course 键与计划一致。`, courseId))
        return issues
      }
      const hit = findInPlan(plan, courseId, chapterId, name)
      if (!hit) {
        issues.push(issue('$.name', `计划树 chapters[].processes[] 中找不到章节 "${chapterId}" 下的流程 "${name}"：确认 chapter/name 两个键。`, { chapter: chapterId, name }))
        return issues
      }
      if (artifact?.title !== hit.process.title) {
        issues.push(issue('$.title', `title "${artifact?.title}" 与计划中的流程标题 "${hit.process.title}" 不一致：title 是显示缓存，必须逐字一致。`, hit.process.title))
      }
      return issues
    }
  },
  {
    id: 'process/shot-ref',
    severity: 'error',
    suggestion:
      '有界面的流程（计划 hasUi 非 false）必须带 shot 键，指向上游唯一一份 shotId 匹配的绿色 shot-compose 产物；无界面流程不得带 shot。',
    check(artifact, context) {
      const plans = upstreamOf(context, 'walkthrough-plan')
      if (plans.error) return [issue('$.shot', plans.error)]
      const shots = arr(context?.upstream).filter(u => isObject(u) && u.docType === 'shot-compose')
      const plan = plans.found.find(p => p?.course?.name === artifact?.course)
      const planProcess = plan ? findInPlan(plan, artifact?.course, artifact?.chapter, artifact?.name)?.process : null
      const hasUi = planProcess ? planProcess.hasUi !== false : true
      const issues = []
      if (!hasUi) {
        if (artifact?.shot !== undefined) {
          issues.push(issue('$.shot', `计划标记流程 "${artifact?.name}" 为无界面（hasUi:false），不得带 shot。`, artifact.shot))
        }
        return issues
      }
      if (typeof artifact?.shot !== 'string' || artifact.shot === '') {
        issues.push(issue('$.shot', `流程 "${artifact?.name}" 缺少 shot 键：填本流程演示的 shotId。`, artifact?.shot))
        return issues
      }
      const matched = shots.filter(s => s?.shotId === artifact.shot)
      if (matched.length === 0) {
        issues.push(issue('$.shot', `上游没有 shotId="${artifact.shot}" 的 shot-compose 产物：确认 shot 键与 shot 产物的 shotId 一致。`, artifact.shot))
      } else if (matched.length > 1) {
        issues.push(issue('$.shot', `上游有 ${matched.length} 份 shotId="${artifact.shot}" 的产物：shotId 必须唯一，给 shot 产物改 shotId 或修正 shot 键。`, artifact.shot))
      }
      return issues
    }
  },
  {
    id: 'process/name-identity',
    severity: 'error',
    suggestion: '顶层 name 是流程身份（doc_chain_status 按它对账）：必须是非空的下划线小写英文（与计划的命名约定一致）。',
    check(artifact, context) {
      const raw = context?.params?.namePattern
      const pattern = typeof raw === 'string' && raw !== '' ? new RegExp(raw) : /^[a-z][a-z0-9_]*$/
      const n = artifact?.name
      if (typeof n === 'string' && n !== '' && pattern.test(n)) return []
      return [issue('$.name', `顶层 name "${n}" 必须是非空且符合命名约定的流程名。`, n)]
    }
  },
  {
    id: 'process/expected-desc-min-length',
    severity: 'error',
    suggestion: '预期结果描述太短：写清走查时要核对到的可观察结果（页面状态、字段值、落库内容等），至少 8 字。',
    check(artifact) {
      const issues = []
      arr(artifact?.record?.expectedResults).forEach((r, i) => {
        if (typeof r?.description !== 'string' || r.description.length < 8) {
          issues.push(issue(`$.record.expectedResults[${i}].description`, `预期结果 ${i + 1} 描述不足 8 字。`, r?.description))
        }
        if (typeof r?.actual !== 'string' || r.actual.trim().length < 2) {
          issues.push(issue(`$.record.expectedResults[${i}].actual`, `预期结果 ${i + 1} 缺少实际结果：写走查时实际看到的内容（可引用证据）。`, r?.actual))
        }
      })
      return issues
    }
  },
  {
    id: 'process/faq-answer-detail',
    severity: 'warning',
    suggestion: 'FAQ 答案太短：把答案写成本段读者能直接照做的完整句子（含入口路径、字段名或判定标准），至少 10 字。',
    check(artifact) {
      return arr(artifact?.record?.faqs)
        .map((f, i) =>
          typeof f?.answer === 'string' && f.answer.length < 10
            ? issue(`$.record.faqs[${i}].answer`, `FAQ "${f?.question}" 的答案只有 ${f.answer.length} 字。`, f.answer)
            : null
        )
        .filter(Boolean)
    }
  },
  {
    id: 'process/placeholder-words',
    severity: 'error',
    suggestion: '走查记录里不得留占位词（待定/TBD/TODO/略/等等）：按实际走查结果填写确定内容，未覆盖的项写进 issues 或 assumptions。',
    check(artifact) {
      const words = ['待定', 'TBD', 'TODO', '略', '等等']
      const issues = []
      const scan = (label, value, path) => {
        if (typeof value === 'string' && words.some(w => value.includes(w))) {
          issues.push(issue(path, `${label} 含占位词。`, value))
        }
      }
      arr(artifact?.record?.assumptions).forEach((a, i) => scan('假设条件', a, `$.record.assumptions[${i}]`))
      arr(artifact?.record?.testData).forEach((t, i) => scan('测试数据', t, `$.record.testData[${i}]`))
      arr(artifact?.record?.expectedResults).forEach((r, i) => {
        scan('预期结果描述', r?.description, `$.record.expectedResults[${i}].description`)
        scan('实际结果', r?.actual, `$.record.expectedResults[${i}].actual`)
      })
      return issues
    }
  },
  {
    id: 'process/failed-needs-issue',
    severity: 'warning',
    suggestion: '预期结果复核为"发现问题"时应在本流程 record.issues[] 有对应记录（标题或描述能对上）：补一条 issue 说明现象与影响，或更正复核状态。',
    check(artifact) {
      const flagged = arr(artifact?.record?.expectedResults).filter(r => r?.status === '发现问题')
      if (flagged.length === 0) return []
      const issueText = stable(artifact?.record?.issues)
      return flagged
        .map(r => (issueText.includes(stable(r?.description)) ? null : issue('$.record.issues', `预期结果"${r?.description}"被标记为发现问题，但 record.issues[] 中没有对应记录。`, r?.description)))
        .filter(Boolean)
    }
  }
]
