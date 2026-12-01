// Cross-field rules for walkthrough-plan v2 (pure tree). Structure facts:
// course + chapters[] each nesting processes[] (the fan-out source via the
// chapters.processes path). Naming convention: underscore English ids without
// hyphens (param namePattern); process names unique across the whole plan.
// Contract: export `rules`; each check(artifact, context) returns RuleIssue[]
// ({ jsonPath, message, snapshot? }); empty array = pass. Rules are pure and
// deterministic.

function isObject(value) {
  return value !== null && typeof value === 'object'
}

function arr(value) {
  return Array.isArray(value) ? value : []
}

function issue(jsonPath, message, snapshot) {
  return snapshot === undefined ? { jsonPath, message } : { jsonPath, message, snapshot }
}

/** Flattened (chapter, process) pairs in plan order. */
function walkProcesses(artifact) {
  const out = []
  arr(artifact?.chapters).forEach((c, ci) => {
    arr(c?.processes).forEach((p, pi) => out.push({ chapter: c, process: p, ci, pi }))
  })
  return out
}

const NAME_HINT = '名称用带下划线的小写英文，字母开头，不带连字符，例如 create_ticket。'

export const rules = [
  {
    id: 'plan/name-pattern',
    severity: 'error',
    suggestion: '按命名约定重命名：' + NAME_HINT + '（rule plan/name-pattern 可用 namePattern 参数调整，设为空字符串关闭）。',
    check(artifact, context) {
      const raw = context?.params?.namePattern
      const pattern = typeof raw === 'string' && raw !== '' ? new RegExp(raw) : null
      if (!pattern) return []
      const issues = []
      arr(artifact?.chapters).forEach((c, i) => {
        if (typeof c?.name === 'string' && !pattern.test(c.name)) {
          issues.push(issue(`$.chapters[${i}].name`, `章节名 "${c.name}" 不符合命名约定。` + NAME_HINT, c.name))
        }
        arr(c?.processes).forEach((p, pi) => {
          if (typeof p?.name === 'string' && !pattern.test(p.name)) {
            issues.push(issue(`$.chapters[${i}].processes[${pi}].name`, `流程名 "${p.name}" 不符合命名约定。` + NAME_HINT, p.name))
          }
        })
      })
      return issues
    }
  },
  {
    id: 'plan/name-unique',
    severity: 'error',
    suggestion: '章节名与流程名各自全文唯一（流程名是扇出寻址与产物命名的锚）：重名流程合并为一个，或按业务段落拆分后各自命名；重名章节同理。',
    check(artifact) {
      const issues = []
      const chapterCounts = new Map()
      arr(artifact?.chapters).forEach((c, i) => {
        if (typeof c?.name === 'string') chapterCounts.set(c.name, (chapterCounts.get(c.name) || 0) + 1)
      })
      arr(artifact?.chapters).forEach((c, i) => {
        if (typeof c?.name === 'string' && chapterCounts.get(c.name) > 1) {
          issues.push(issue(`$.chapters[${i}].name`, `章节名 "${c.name}" 出现 ${chapterCounts.get(c.name)} 次，必须唯一。`, c.name))
        }
      })
      const counts = new Map()
      walkProcesses(artifact).forEach(({ process: p }) => {
        if (typeof p?.name === 'string') counts.set(p.name, (counts.get(p.name) || 0) + 1)
      })
      walkProcesses(artifact).forEach(({ chapter, process: p, ci, pi }) => {
        if (typeof p?.name === 'string' && counts.get(p.name) > 1) {
          issues.push(issue(`$.chapters[${ci}].processes[${pi}].name`, `流程名 "${p.name}" 出现 ${counts.get(p.name)} 次，必须唯一。`, p.name))
        }
      })
      return issues
    }
  },
  {
    id: 'plan/link-target-valid',
    severity: 'error',
    suggestion: 'overview 外链的 targetProcess 必须指向本章节 processes[] 里已有的流程名：改 targetProcess，或补充该流程。',
    check(artifact) {
      const issues = []
      arr(artifact?.chapters).forEach((c, ci) => {
        const names = new Set(arr(c?.processes).map(p => p?.name))
        arr(c?.overview?.links).forEach((l, li) => {
          if (typeof l?.targetProcess === 'string' && !names.has(l.targetProcess)) {
            issues.push(issue(`$.chapters[${ci}].overview.links[${li}].targetProcess`, `章节 "${c?.name}" 的外链组件 "${l?.component}" 指向的流程 "${l.targetProcess}" 在本章 processes[] 中不存在。`, l.targetProcess))
          }
        })
      })
      return issues
    }
  },
  {
    id: 'plan/hasui-valid',
    severity: 'error',
    suggestion: 'hasUi 必须是布尔值（缺省视为 true）：无系统界面的流程（电话侧 IVR 按键、实物核对）标 false，其走查记录不带 shot。',
    check(artifact) {
      const issues = []
      walkProcesses(artifact).forEach(({ process: p, ci, pi }) => {
        if (p?.hasUi !== undefined && typeof p.hasUi !== 'boolean') {
          issues.push(issue(`$.chapters[${ci}].processes[${pi}].hasUi`, `流程 "${p?.name}" 的 hasUi 必须是布尔值。`, p.hasUi))
        }
        if (p?.hasUi === false && (typeof p?.operationDescription !== 'string' || p.operationDescription.trim().length < 10)) {
          issues.push(issue(`$.chapters[${ci}].processes[${pi}].operationDescription`, `无界面流程 "${p?.name}" 仍需要 operationDescription（文字走查的操作说明，至少 10 字）。`, p.operationDescription))
        }
      })
      return issues
    }
  }
]
