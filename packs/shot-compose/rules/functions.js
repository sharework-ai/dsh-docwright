// Cross-field and geometry rules for shot-compose v5 (interactive). Structure
// facts: steps -> shots -> regions (normalized rects) plus a static layout
// (big/small) in page-absolute inches. Red boxes, numbered circles and zoom
// framings are derived from regions by the renderers; these rules guard
// structure, caps, and geometry only.
// Contract: export `rules`; each check(artifact, context) returns RuleIssue[]
// ({ jsonPath, message, snapshot? }); empty array = pass. Rules are pure and
// deterministic; issue severity is the rule-level declared severity.

const EPS = 1e-6
const PX_PER_INCH = 96

function isObject(value) {
  return value !== null && typeof value === 'object'
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function arr(value) {
  return Array.isArray(value) ? value : []
}

function say(artifact, zh, en) {
  return isObject(artifact) && artifact.language === 'en-US' ? en : zh
}

function inside(outer, inner) {
  return (
    inner.x >= outer.x - EPS &&
    inner.y >= outer.y - EPS &&
    inner.x + inner.w <= outer.x + outer.w + EPS &&
    inner.y + inner.h <= outer.y + outer.h + EPS
  )
}

function rectsIntersect(a, b) {
  return (
    a.x + a.w > b.x + EPS &&
    b.x + b.w > a.x + EPS &&
    a.y + a.h > b.y + EPS &&
    b.y + b.h > a.y + EPS
  )
}

function canvasOf(artifact) {
  const c = isObject(artifact) && isObject(artifact.canvas) ? artifact.canvas : {}
  return { x: num(c.x) || 0, y: num(c.y) || 0, w: num(c.w) || 0, h: num(c.h) || 0 }
}

function fmt(n) {
  return String(Math.round(n * 1000) / 1000)
}

/** Shot lookup: file -> { shot, step, stepIndex }. */
function shotIndex(artifact) {
  const map = new Map()
  arr(artifact?.steps).forEach((step, si) => {
    arr(step?.shots).forEach((shot, i) => {
      if (typeof shot?.file === 'string') map.set(shot.file, { shot, step, si, i })
    })
  })
  return map
}

/** Region rect as [l, t, r, b]; null when malformed. */
function regionRect(region) {
  const rect = region?.rect
  if (!Array.isArray(rect) || rect.length !== 4 || rect.some((v) => !num(v))) return null
  return rect
}

/** Region rect in shot-local native pixels. */
function regionRectPx(region, W, H) {
  const rect = regionRect(region)
  if (!rect) return null
  return { x: rect[0] * W, y: rect[1] * H, w: (rect[2] - rect[0]) * W, h: (rect[3] - rect[1]) * H }
}

/** Layout placement of a shot, or null when not laid out. */
function layoutOf(artifact) {
  const l = isObject(artifact) && isObject(artifact.layout) ? artifact.layout : {}
  const big = isObject(l.big) ? l.big : null
  const small = isObject(l.small) ? l.small : null
  return { big, small }
}

function placementRect(p) {
  return { x: num(p?.x) || 0, y: num(p?.y) || 0, w: num(p?.w) || 0, h: num(p?.h) || 0 }
}

/** Shot-local px -> page inches via a layout placement. */
function toInches(px, p) {
  return px * (num(p?.scale) || 0) / PX_PER_INCH
}

const MOTION_KEYS = [
  ['transitionMs', 100, 3000], ['fadeInMs', 100, 3000], ['fadeOutMs', 100, 3000],
  ['boxMoveMs', 100, 3000], ['imageMoveMs', 100, 3000], ['imageZoomMs', 100, 3000],
  ['zoomHoldMs', 500, 10000], ['minShotMs', 1000, 15000], ['boxGapMs', 0, 5000], ['captionMinMs', 500, 10000]
]

/** Regions that a consumer counts for a scope: static = static/both, motion = motion/both. */
function regionsForScope(shot, scope) {
  return arr(shot?.regions).filter((r) => {
    const s = r?.scope ?? 'both'
    return scope === 'static' ? s === 'static' || s === 'both' : s === 'motion' || s === 'both'
  })
}

export const rules = [
  {
    id: 'shot/count-limit',
    severity: 'error',
    suggestion:
      '按 maxSteps 生效参数精简步骤：把准备动作并入相关步骤的描述，只保留读者必须执行的操作步骤。',
    check(artifact, context) {
      const maxSteps = num(context?.params?.maxSteps) || 5
      const steps = arr(artifact?.steps)
      if (steps.length <= maxSteps) return []
      return [
        {
          jsonPath: '$.steps',
          message: say(
            artifact,
            `操作步骤数为 ${steps.length}，超过上限 ${maxSteps}。`,
            `Step count ${steps.length} exceeds the limit ${maxSteps}.`
          ),
          snapshot: { count: steps.length, maxSteps }
        }
      ]
    }
  },
  {
    id: 'shot/index-contiguous',
    severity: 'error',
    suggestion: '让 steps[].index 从 1 开始连续编号，与数组位置一致；步骤条与编号圆的顺序都来自它。',
    check(artifact) {
      const issues = []
      arr(artifact?.steps).forEach((step, i) => {
        const idx = num(step?.index)
        if (idx !== i + 1) {
          issues.push({
            jsonPath: `$.steps[${i}].index`,
            message: say(
              artifact,
              `步骤序号应为 ${i + 1}（从 1 连续编号），实际为 ${idx}。`,
              `Step index must be ${i + 1} (1-based contiguous), got ${idx}.`
            )
          })
        }
      })
      return issues
    }
  },
  {
    id: 'shot/canvas-echo',
    severity: 'error',
    suggestion:
      '把文档 canvas 四个字段改成生效参数 canvasX/canvasY/canvasW/canvasH 的值：画布以调用方指定为准，排版坐标全部以页面绝对英寸表示。',
    check(artifact, context) {
      const p = context?.params || {}
      const expected = { x: num(p.canvasX), y: num(p.canvasY), w: num(p.canvasW), h: num(p.canvasH) }
      if (expected.x === null || expected.y === null || expected.w === null || expected.h === null) return []
      const canvas = canvasOf(artifact)
      const drift = ['x', 'y', 'w', 'h'].filter((k) => Math.abs(canvas[k] - expected[k]) > 0.005)
      if (drift.length === 0) return []
      return [
        {
          jsonPath: '$.canvas',
          message: say(
            artifact,
            `画布与生效参数不一致：${drift.map((k) => `${k}=${fmt(canvas[k])}（应为 ${fmt(expected[k])}）`).join('、')}。`,
            `Canvas differs from effective params: ${drift.map((k) => `${k}=${fmt(canvas[k])} (expected ${fmt(expected[k])})`).join(', ')}.`
          ),
          snapshot: { canvas, expected }
        }
      ]
    }
  },
  {
    id: 'shot/file-kebab',
    severity: 'error',
    suggestion: '截图文件名必须是 - 连接的小写英文单词加图片扩展名（如 login-page.png、reset-dialog.png），望文生义。',
    check(artifact) {
      const re = /^[a-z0-9]+(-[a-z0-9]+)*\.(png|jpg|jpeg)$/
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        arr(step?.shots).forEach((shot, i) => {
          if (typeof shot?.file === 'string' && !re.test(shot.file)) {
            issues.push({
              jsonPath: `$.steps[${si}].shots[${i}].file`,
              message: say(
                artifact,
                `截图文件名 ${shot.file} 不符合 - 连接小写英文加图片扩展名的约定。`,
                `Screenshot file name ${shot.file} must be kebab-case with an image extension.`
              )
            })
          }
        })
      })
      return issues
    }
  },
  {
    id: 'shot/region-id-unique',
    severity: 'error',
    suggestion: '区域 id 全文唯一：给重复的区域换一个未占用的 id（如 ticket-row、submit-btn 按语义命名）。',
    check(artifact) {
      const seen = new Map()
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        arr(step?.shots).forEach((shot, i) => {
          arr(shot?.regions).forEach((region, j) => {
            const id = region?.id
            if (typeof id !== 'string' || id === '') return
            const first = seen.get(id)
            if (first) {
              issues.push({
                jsonPath: `$.steps[${si}].shots[${i}].regions[${j}].id`,
                message: say(
                  artifact,
                  `区域 id=${id} 与 ${first} 重复：id 必须全文唯一。`,
                  `Region id=${id} duplicates ${first}: ids must be unique.`
                )
              })
            } else {
              seen.set(id, `$.steps[${si}].shots[${i}].regions[${j}].id`)
            }
          })
        })
      })
      return issues
    }
  },
  {
    id: 'shot/region-label-length',
    severity: 'error',
    suggestion: '每个区域都要有 label（1 到 16 字的短名）：出现在编号圆悬浮提示、字段列表里（如“提交按钮”“主题输入框”），是独立短名，不是 desc 的截断。',
    check(artifact) {
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        arr(step?.shots).forEach((shot, i) => {
          arr(shot?.regions).forEach((region, j) => {
            const label = region?.label
            const ok = typeof label === 'string' && label.trim().length >= 1 && label.length <= 16
            if (!ok) {
              issues.push({
                jsonPath: `$.steps[${si}].shots[${i}].regions[${j}].label`,
                message: say(
                  artifact,
                  `区域 ${region?.id ?? j + 1} 的 label 缺失或超过 16 字：写一个独立的短名。`,
                  `Region ${region?.id ?? j + 1} needs a label of 1-16 characters.`
                )
              })
            }
          })
        })
      })
      return issues
    }
  },
  {
    id: 'shot/region-desc-min-length',
    severity: 'error',
    suggestion: '每个区域都要有 desc（至少 8 字）：写清这个区域是什么、操作者要注意什么；desc 用作动效字幕和播放器字段说明。',
    check(artifact) {
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        arr(step?.shots).forEach((shot, i) => {
          arr(shot?.regions).forEach((region, j) => {
            const d = region?.desc
            if (typeof d !== 'string' || d.trim().length < 8) {
              issues.push({
                jsonPath: `$.steps[${si}].shots[${i}].regions[${j}].desc`,
                message: say(
                  artifact,
                  `区域 ${region?.id ?? j + 1} 的 desc 缺少或不足 8 字：写清这个区域是什么。`,
                  `Region ${region?.id ?? j + 1} needs a desc of at least 8 characters.`
                )
              })
            }
          })
        })
      })
      return issues
    }
  },
  {
    id: 'shot/region-rect-bounds',
    severity: 'error',
    suggestion: '区域 rect 必须是 [left, top, right, bottom] 四个 0 到 1 的归一化比例，且 left<right、top<bottom；换算方法：像素值除以截图 nativeW/nativeH。',
    check(artifact) {
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        arr(step?.shots).forEach((shot, i) => {
          const W = num(shot?.nativeW)
          const H = num(shot?.nativeH)
          arr(shot?.regions).forEach((region, j) => {
            const rect = regionRect(region)
            const path = `$.steps[${si}].shots[${i}].regions[${j}].rect`
            if (!rect) {
              issues.push({
                jsonPath: path,
                message: say(artifact, 'rect 必须是 [left, top, right, bottom] 四个数字。', 'rect must be four numbers [left, top, right, bottom].')
              })
              return
            }
            const bad = rect.some((v) => v < -EPS || v > 1 + EPS)
            if (bad || rect[0] >= rect[2] - EPS || rect[1] >= rect[3] - EPS) {
              issues.push({
                jsonPath: path,
                message: say(
                  artifact,
                  `区域 ${region?.id} 的 rect=${JSON.stringify(rect)} 越界或左右/上下颠倒：四个值都在 0 到 1 之间且 left<right、top<bottom。`,
                  `Region ${region?.id} rect ${JSON.stringify(rect)} out of bounds or inverted.`
                ),
                snapshot: { rect }
              })
            }
            if (W !== null && H !== null) {
              const px = regionRectPx(region, W, H)
              if (px && !inside({ x: 0, y: 0, w: W, h: H }, px)) {
                issues.push({
                  jsonPath: path,
                  message: say(
                    artifact,
                    `区域 ${region?.id} 换算成像素后越出截图 ${shot?.file}（${W}×${H}）。`,
                    `Region ${region?.id} exceeds shot ${shot?.file} bounds.`
                  )
                })
              }
            }
          })
        })
      })
      return issues
    }
  },
  {
    id: 'shot/region-rect-min-size',
    severity: 'warning',
    suggestion: '区域太小（换算后不足 24 像素见方）：放宽到能盖住目标控件及其周边一圈，太小的框在缩略图里看不清。',
    check(artifact) {
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        arr(step?.shots).forEach((shot, i) => {
          const W = num(shot?.nativeW)
          const H = num(shot?.nativeH)
          if (W === null || H === null) return
          arr(shot?.regions).forEach((region, j) => {
            const px = regionRectPx(region, W, H)
            if (px && (px.w < 24 - EPS || px.h < 24 - EPS)) {
              issues.push({
                jsonPath: `$.steps[${si}].shots[${i}].regions[${j}].rect`,
                message: say(
                  artifact,
                  `区域 ${region?.id} 只有 ${fmt(px.w)}×${fmt(px.h)} 像素，小于 24 像素见方：放宽 rect 盖住控件及周边。`,
                  `Region ${region?.id} is smaller than 24px.`
                ),
                snapshot: { w: px.w, h: px.h }
              })
            }
          })
        })
      })
      return issues
    }
  },
  {
    id: 'shot/region-margin',
    severity: 'error',
    suggestion: 'margin 是可选的红框外扩比例（水平按截图宽、垂直按截图高，四边各向外扩该比例）；必须是非负数字，且外扩后的框不能越出截图——rect 贴边时先内收 rect 或调小 margin。',
    check(artifact) {
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        arr(step?.shots).forEach((shot, i) => {
          const W = num(shot?.nativeW)
          const H = num(shot?.nativeH)
          arr(shot?.regions).forEach((region, j) => {
            const margin = region?.margin
            if (margin === undefined) return
            const path = `$.steps[${si}].shots[${i}].regions[${j}].margin`
            const m = num(margin)
            if (m === null || m < 0) {
              issues.push({
                jsonPath: path,
                message: say(artifact, `区域 ${region?.id} 的 margin 必须是非负数字（归一化比例），不写则为 0。`, `Region ${region?.id} margin must be a non-negative number (normalized fraction); omit for 0.`),
                snapshot: { margin }
              })
              return
            }
            const rect = regionRect(region)
            if (!rect || W === null || H === null) return
            const grown = { x: (rect[0] - m) * W, y: (rect[1] - m) * H, w: (rect[2] - rect[0] + 2 * m) * W, h: (rect[3] - rect[1] + 2 * m) * H }
            if (!inside({ x: 0, y: 0, w: W, h: H }, grown)) {
              issues.push({
                jsonPath: path,
                message: say(
                  artifact,
                  `区域 ${region?.id} 的 margin=${m} 外扩后越出截图 ${shot?.file}（${W}×${H}）：调小 margin 或内收 rect。`,
                  `Region ${region?.id} margin=${m} pushes the box outside shot ${shot?.file}.`
                ),
                snapshot: { margin: m }
              })
            }
          })
        })
      })
      return issues
    }
  },
  {
    id: 'shot/region-camera-contains',
    severity: 'error',
    suggestion: 'camera（放大取景框，归一化矩形）必须完整包住该区域的 rect 且不越出图片：没写 camera 就删掉，交给渲染端默认取景。',
    check(artifact) {
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        arr(step?.shots).forEach((shot, i) => {
          arr(shot?.regions).forEach((region, j) => {
            const cam = region?.camera
            const path = `$.steps[${si}].shots[${i}].regions[${j}].camera`
            if (cam === undefined) return
            const rect = regionRect(region)
            const camRect = Array.isArray(cam) && cam.length === 4 && cam.every((v) => num(v)) ? cam : null
            if (!rect || !camRect) {
              issues.push({ jsonPath: path, message: say(artifact, 'camera 必须是 [left, top, right, bottom] 四个数字。', 'camera must be four numbers.') })
              return
            }
            const bad = camRect.some((v) => v < -EPS || v > 1 + EPS)
            if (bad || camRect[0] > rect[0] + EPS || camRect[1] > rect[1] + EPS || camRect[2] < rect[2] - EPS || camRect[3] < rect[3] - EPS || camRect[0] >= camRect[2] || camRect[1] >= camRect[3]) {
              issues.push({
                jsonPath: path,
                message: say(
                  artifact,
                  `区域 ${region?.id} 的 camera=${JSON.stringify(camRect)} 必须完整包住 rect=${JSON.stringify(rect)} 且四个值都在 0 到 1 之间。`,
                  `Region ${region?.id} camera must contain its rect.`
                ),
                snapshot: { camera: camRect, rect }
              })
            }
          })
        })
      })
      return issues
    }
  },
  {
    id: 'shot/region-count',
    severity: 'error',
    suggestion:
      '区域超上限：动效/播放器每张截图不超过生效参数 maxRegionsMotionPerShot，静态排版（scope=static/both）不超过 maxRegionsStaticPerShot——按四类遴选标准（用户与上下文提示、影响业务逻辑、关键输入、重要交互控件）优先保留最重要的，其余并进步骤描述。',
    check(artifact, context) {
      const maxStatic = num(context?.params?.maxRegionsStaticPerShot)
      const maxMotion = num(context?.params?.maxRegionsMotionPerShot)
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        arr(step?.shots).forEach((shot, i) => {
          const motionCount = regionsForScope(shot, 'motion').length
          const staticCount = regionsForScope(shot, 'static').length
          if (maxMotion !== null && motionCount > maxMotion) {
            issues.push({
              jsonPath: `$.steps[${si}].shots[${i}].regions`,
              message: say(
                artifact,
                `截图 ${shot?.file} 动效/播放器区域 ${motionCount} 个，超过上限 ${maxMotion}。`,
                `Shot ${shot?.file} has ${motionCount} motion regions over the limit ${maxMotion}.`
              ),
              snapshot: { motionCount, maxMotion }
            })
          }
          if (maxStatic !== null && staticCount > maxStatic) {
            issues.push({
              jsonPath: `$.steps[${si}].shots[${i}].regions`,
              message: say(
                artifact,
                `截图 ${shot?.file} 静态区域 ${staticCount} 个，超过上限 ${maxStatic}。`,
                `Shot ${shot?.file} has ${staticCount} static regions over the limit ${maxStatic}.`
              ),
              snapshot: { staticCount, maxStatic }
            })
          }
        })
      })
      return issues
    }
  },
  {
    id: 'shot/regions-required',
    severity: 'error',
    suggestion: '全文没有任何区域标注：至少给一张截图标注一个关键区域（框住主要操作控件，写清 label 与 desc），否则读者无法把步骤和截图对上。',
    check(artifact) {
      const total = arr(artifact?.steps).reduce(
        (n, step) => n + arr(step?.shots).reduce((m, shot) => m + arr(shot?.regions).length, 0),
        0
      )
      if (total > 0) return []
      return [
        {
          jsonPath: '$.steps',
          message: say(
            artifact,
            '全文没有任何区域标注：操作演示至少要有一个区域指向界面要点。',
            'No regions at all: the demo needs at least one key region.'
          ),
          snapshot: { total }
        }
      ]
    }
  },
  {
    id: 'shot/pin-bounds',
    severity: 'error',
    suggestion: 'pin 覆盖值必须是 [x, y] 两个 0 到 1 的归一化坐标，或 false（不编号）：坐标是数字圆的圆心，必须落在截图内。',
    check(artifact) {
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        arr(step?.shots).forEach((shot, i) => {
          const W = num(shot?.nativeW)
          const H = num(shot?.nativeH)
          arr(shot?.regions).forEach((region, j) => {
            const pin = region?.pin
            if (pin === undefined || pin === false) return
            const path = `$.steps[${si}].shots[${i}].regions[${j}].pin`
            if (!Array.isArray(pin) || pin.length !== 2 || pin.some((v) => !num(v) || v < -EPS || v > 1 + EPS)) {
              issues.push({
                jsonPath: path,
                message: say(artifact, `区域 ${region?.id} 的 pin 必须是 [x, y] 两个 0 到 1 的数字，或 false。`, `Region ${region?.id} pin must be [x, y] in 0..1 or false.`)
              })
              return
            }
            if (W !== null && H !== null) {
              const px = { x: pin[0] * W, y: pin[1] * H }
              if (!inside({ x: 0, y: 0, w: W, h: H }, { x: px.x - EPS, y: px.y - EPS, w: 2 * EPS, h: 2 * EPS }) && (px.x < 0 || px.x > W || px.y < 0 || px.y > H)) {
                issues.push({
                  jsonPath: path,
                  message: say(artifact, `区域 ${region?.id} 的 pin 换算后 (${fmt(px.x)}, ${fmt(px.y)}) 越出截图 ${shot?.file}。`, `Region ${region?.id} pin exceeds shot bounds.`)
                })
              }
            }
          })
        })
      })
      return issues
    }
  },
  {
    id: 'shot/motion-speed-range',
    severity: 'error',
    suggestion: '步骤 motion 覆盖值必须是 100 到 3000 之间的整数毫秒：删掉越界的覆盖字段，用 pack 级默认值。',
    check(artifact) {
      const issues = []
      arr(artifact?.steps).forEach((step, si) => {
        const m = step?.motion
        if (!isObject(m)) return
        if (m.captions !== undefined && typeof m.captions !== 'boolean') {
          issues.push({
            jsonPath: `$.steps[${si}].motion.captions`,
            message: say(
              artifact,
              'motion.captions 必须是布尔值（true 显示字幕条 / false 隐藏）。',
              'motion.captions must be a boolean.'
            )
          })
        }
        MOTION_KEYS.forEach(([key, lo, hi]) => {
          const v = m[key]
          if (v === undefined) return
          if (!Number.isInteger(v) || v < lo || v > hi) {
            issues.push({
              jsonPath: `$.steps[${si}].motion.${key}`,
              message: say(
                artifact,
                `motion.${key}=${JSON.stringify(v)} 越界：必须是 ${lo} 到 ${hi} 之间的整数毫秒。`,
                `motion.${key}=${JSON.stringify(v)} out of range: integer ${lo}-${hi} ms.`
              )
            })
          }
        })
      })
      return issues
    }
  },
  {
    id: 'shot/layout-required',
    severity: 'error',
    suggestion: '静态排版必须有 layout.big 且指向 steps[].shots[] 里真实存在的截图文件；layout.small 可省略，出现时同样必须指向真实截图。',
    check(artifact) {
      const known = shotIndex(artifact)
      const layout = layoutOf(artifact)
      const issues = []
      if (!layout.big) {
        issues.push({
          jsonPath: '$.layout',
          message: say(artifact, '静态排版缺少 layout.big：必须挑一张主截图落位。', 'layout.big is required.')
        })
      } else if (!known.has(layout.big.shot)) {
        issues.push({
          jsonPath: '$.layout.big.shot',
          message: say(
            artifact,
            `layout.big.shot=${layout.big.shot} 不在 steps[].shots[] 里。`,
            `layout.big.shot=${layout.big.shot} matches no shot.`
          )
        })
      }
      if (layout.small && !known.has(layout.small.shot)) {
        issues.push({
          jsonPath: '$.layout.small.shot',
          message: say(
            artifact,
            `layout.small.shot=${layout.small.shot} 不在 steps[].shots[] 里。`,
            `layout.small.shot=${layout.small.shot} matches no shot.`
          )
        })
      }
      return issues
    }
  },
  {
    id: 'shot/geom-layout-in-canvas',
    severity: 'error',
    suggestion: '把 layout.big/small 的落位（x/y/w/h，页面绝对英寸）移回画布内，与画布边缘留 0.05 英寸以上余量。',
    check(artifact) {
      const canvas = canvasOf(artifact)
      const layout = layoutOf(artifact)
      const issues = []
      ;[
        ['$.layout.big', layout.big],
        ['$.layout.small', layout.small]
      ].forEach(([path, p]) => {
        if (!p) return
        const rect = placementRect(p)
        if (rect.w === 0 && rect.h === 0) return
        if (!inside(canvas, rect)) {
          issues.push({
            jsonPath: path,
            message: say(
              artifact,
              `${p === layout.big ? '大屏' : '小屏'}排版 (${fmt(rect.x)},${fmt(rect.y)}) ${fmt(rect.w)}×${fmt(rect.h)} 越出画布 (${fmt(canvas.x)},${fmt(canvas.y)}) ${fmt(canvas.w)}×${fmt(canvas.h)}。`,
              `Layout placement exceeds the canvas.`
            ),
            snapshot: { rect, canvas }
          })
        }
      })
      return issues
    }
  },
  {
    id: 'shot/geom-small-overlay-safe',
    severity: 'error',
    suggestion:
      '缩小或挪动 layout.small（调小 scale、移到角落），使其在画布上的矩形不遮挡大屏截图的任何区域标注；仍放不下就取消小屏。',
    check(artifact) {
      const layout = layoutOf(artifact)
      if (!layout.big || !layout.small) return []
      const bigPl = layout.big
      const smallRect = placementRect(layout.small)
      const known = shotIndex(artifact)
      const bigShot = known.get(bigPl.shot)?.shot
      if (!bigShot) return []
      const issues = []
      const toPage = (pxRect) => ({
        x: (num(bigPl.x) || 0) + toInches(pxRect.x, bigPl),
        y: (num(bigPl.y) || 0) + toInches(pxRect.y, bigPl),
        w: toInches(pxRect.w, bigPl),
        h: toInches(pxRect.h, bigPl)
      })
      regionsForScope(bigShot, 'static')
        .map((r) => regionRectPx(r, num(bigShot.nativeW) || 1, num(bigShot.nativeH) || 1))
        .filter(Boolean)
        .map(toPage)
        .forEach((b, i) => {
          if (rectsIntersect(smallRect, b)) {
            issues.push({
              jsonPath: '$.layout.small',
              message: say(
                artifact,
                `小屏图遮住了大屏第 ${i + 1} 个区域：挪动或缩小小屏。`,
                `The small image covers big region ${i + 1}.`
              ),
              snapshot: { smallRect, box: b }
            })
          }
        })
      return issues
    }
  }
]
