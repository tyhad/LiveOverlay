import {
  normalizeScene,
  type AnimatableProperties,
  type AnimationConfig,
  type AnimationStep,
  type ElementStyle,
  type MarqueeConfig,
  type SceneData,
  type SceneElement,
  type ScrollConfig,
  type StateBinding,
  type StateTarget,
  type TextBinding,
  type TransitionProperty,
  type TransitionStep,
} from './scene-store'

export const SUPPORTED_ANIM_PROPERTIES = [
  'x',
  'y',
  'opacity',
  'scale',
  'rotation',
  'rotationX',
  'rotationY',
  'perspective',
] as const

const SUPPORTED_ANIM_PROP_SET = new Set<string>(SUPPORTED_ANIM_PROPERTIES)

export interface AddElementInput {
  id?: string
  type: 'text' | 'shape' | 'badge' | 'image'
  name?: string
  x?: number
  y?: number
  width?: number
  height?: number
  rotation?: number
  rotationX?: number
  rotationY?: number
  perspective?: number
  opacity?: number
  scale?: number
  zIndex?: number
  hidden?: boolean
  locked?: boolean
  src?: string
  objectFit?: 'contain' | 'cover' | 'fill' | 'none' | 'scale-down'
  parentId?: string | null
  text?: string
  style?: Partial<ElementStyle>
  animation?: AnimationConfig
  textBinding?: TextBinding
  stateBinding?: StateBinding
  stateTargets?: Record<string, StateTarget>
  stateOrder?: string[]
  marquee?: MarqueeConfig
  scroll?: ScrollConfig
}

export interface ElementPatch {
  id: string
  name?: string
  x?: number
  y?: number
  width?: number
  height?: number
  rotation?: number | null
  rotationX?: number | null
  rotationY?: number | null
  perspective?: number | null
  opacity?: number | null
  scale?: number | null
  zIndex?: number | null
  hidden?: boolean | null
  locked?: boolean | null
  src?: string | null
  objectFit?: 'contain' | 'cover' | 'fill' | 'none' | 'scale-down' | null
  parentId?: string | null
  text?: string | null
  style?: Record<string, unknown> | null
  marquee?: Record<string, unknown> | null
  scroll?: Record<string, unknown> | null
}

export interface AlignElementsInput {
  elementIds: string[]
  align?: 'left' | 'center-h' | 'right' | 'top' | 'center-v' | 'bottom'
  relativeTo?: 'canvas' | 'parent' | 'selection'
  distribute?: 'horizontal' | 'vertical'
  gap?: number
  ignoreLock?: boolean
}

function fail(message: string, status = 400): never {
  throw { status, message }
}

function numOr(val: unknown, fallback: number): number {
  const n = Number(val)
  return Number.isFinite(n) ? n : fallback
}

function cloneScene(scene: SceneData): SceneData {
  return structuredClone(scene)
}

function renumberZIndex(elements: SceneElement[]): void {
  const ordered = [...elements].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0))
  ordered.forEach((el, idx) => {
    el.zIndex = idx + 1
  })
}

function deepMergeWithNullDelete<T extends Record<string, any>>(target: T, patch: Record<string, unknown>): T {
  const result: Record<string, any> = { ...target }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (value === null) {
      delete result[key]
      continue
    }
    if (
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof result[key] === 'object' &&
      result[key] !== null &&
      !Array.isArray(result[key])
    ) {
      result[key] = deepMergeWithNullDelete(result[key], value as Record<string, unknown>)
    } else {
      result[key] = structuredClone(value)
    }
  }
  return result as T
}

export function validateParentAssignment(
  elements: SceneElement[],
  elementId: string,
  parentId: string | null | undefined,
): void {
  if (!parentId) return
  if (parentId === elementId) {
    fail(`Element "${elementId}" cannot be its own parent.`)
  }
  const parent = elements.find((el) => el.id === parentId)
  if (!parent) {
    fail(`Parent element "${parentId}" does not exist in scene.`)
  }
  if (parent.parentId) {
    fail(`Parent element "${parentId}" is already a child of "${parent.parentId}". LiveOverlay supports 1-level nesting only.`)
  }
  const hasChildren = elements.some((el) => el.id !== elementId && el.parentId === elementId)
  if (hasChildren) {
    fail(`Element "${elementId}" already has child elements and cannot become a child itself (1-level nesting limit).`)
  }
}

export function inspectScene(scene: SceneData) {
  const ordered = [...(scene.elements || [])].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0))
  return {
    id: scene.id,
    name: scene.name,
    canvas: {
      width: Number(scene.canvas?.width) || 1920,
      height: Number(scene.canvas?.height) || 1080,
      backgroundColor: scene.canvas?.backgroundColor || 'transparent',
    },
    elementCount: ordered.length,
    elements: ordered.map((el) => {
      const style = el.style || {}
      const rawText = typeof style.text === 'string' ? style.text : undefined
      const textPreview = rawText !== undefined
        ? (rawText.length > 80 ? `${rawText.slice(0, 77)}...` : rawText)
        : undefined
      const tb = el.textBinding
      const sb = el.stateBinding
      return {
        id: el.id,
        type: el.type,
        name: el.name,
        x: el.x,
        y: el.y,
        width: el.width,
        height: el.height,
        zIndex: el.zIndex ?? 1,
        parentId: el.parentId || null,
        hidden: Boolean(el.hidden),
        locked: Boolean(el.locked),
        rotation: el.rotation ?? 0,
        rotationX: el.rotationX ?? 0,
        rotationY: el.rotationY ?? 0,
        opacity: el.opacity ?? 1,
        scale: el.scale ?? 1,
        ...(el.src ? { src: el.src, objectFit: el.objectFit || 'contain' } : {}),
        ...(textPreview !== undefined ? { textPreview } : {}),
        styleSummary: {
          ...(style.fontFamily ? { fontFamily: style.fontFamily } : {}),
          ...(style.fontSize !== undefined ? { fontSize: style.fontSize } : {}),
          ...(style.fontWeight ? { fontWeight: style.fontWeight } : {}),
          ...(style.color ? { color: style.color } : {}),
          ...(style.backgroundColor ? { backgroundColor: style.backgroundColor } : {}),
          ...(style.gradient?.enabled ? { gradientEnabled: true } : {}),
          ...(style.borderRadius ? { borderRadius: style.borderRadius } : {}),
          ...(style.borderWidth ? { borderWidth: style.borderWidth, borderColor: style.borderColor } : {}),
        },
        bindings: {
          textBinding: tb?.enabled ? tb : null,
          stateBinding: sb?.enabled ? sb : null,
          stateNames: Object.keys(el.stateTargets || {}),
        },
        animation: {
          enterSteps: Array.isArray(el.animation?.enter?.sequence) ? el.animation!.enter.sequence.length : 0,
          enterLoop: Boolean(el.animation?.enter?.loop),
          transitionSteps: Array.isArray(el.animation?.transition?.sequence) ? el.animation!.transition.sequence.length : 0,
        },
        marquee: Boolean(el.marquee?.enabled),
        scroll: Boolean(el.scroll?.enabled),
      }
    }),
  }
}

function defaultElementForType(input: AddElementInput, id: string, nextZ: number): SceneElement {
  const type = input.type
  if (type === 'text') {
    return {
      id,
      type: 'text',
      name: input.name || 'Heading Text',
      x: numOr(input.x, 100),
      y: numOr(input.y, 100),
      width: Math.max(1, numOr(input.width, 400)),
      height: Math.max(1, numOr(input.height, 60)),
      rotation: numOr(input.rotation, 0),
      opacity: numOr(input.opacity, 1),
      scale: numOr(input.scale, 1),
      zIndex: input.zIndex !== undefined ? numOr(input.zIndex, nextZ) : nextZ,
      hidden: Boolean(input.hidden),
      locked: Boolean(input.locked),
      style: {
        text: input.text ?? input.style?.text ?? 'STREAM HEADLINE',
        fontFamily: 'Manrope, sans-serif',
        fontSize: 32,
        fontWeight: '700',
        color: '#ffffff',
        backgroundColor: 'transparent',
        textAlign: 'left',
        verticalAlign: 'center',
        padding: 0,
        borderRadius: 0,
        borderWidth: 0,
      },
    }
  }
  if (type === 'shape') {
    return {
      id,
      type: 'shape',
      name: input.name || 'Studio Shape',
      x: numOr(input.x, 120),
      y: numOr(input.y, 120),
      width: Math.max(1, numOr(input.width, 420)),
      height: Math.max(1, numOr(input.height, 140)),
      rotation: numOr(input.rotation, 0),
      opacity: numOr(input.opacity, 1),
      scale: numOr(input.scale, 1),
      zIndex: input.zIndex !== undefined ? numOr(input.zIndex, nextZ) : nextZ,
      hidden: Boolean(input.hidden),
      locked: Boolean(input.locked),
      style: {
        backgroundColor: '#1e2124',
        borderRadius: 16,
        borderWidth: 1,
        borderStyle: 'solid',
        borderColor: '#334155',
      },
    }
  }
  if (type === 'badge') {
    return {
      id,
      type: 'badge',
      name: input.name || 'Status Badge',
      x: numOr(input.x, 100),
      y: numOr(input.y, 100),
      width: Math.max(1, numOr(input.width, 220)),
      height: Math.max(1, numOr(input.height, 48)),
      rotation: numOr(input.rotation, 0),
      opacity: numOr(input.opacity, 1),
      scale: numOr(input.scale, 1),
      zIndex: input.zIndex !== undefined ? numOr(input.zIndex, nextZ) : nextZ,
      hidden: Boolean(input.hidden),
      locked: Boolean(input.locked),
      style: {
        text: input.text ?? input.style?.text ?? 'LIVE',
        fontFamily: 'Manrope, sans-serif',
        fontSize: 18,
        fontWeight: '800',
        color: '#ffffff',
        backgroundColor: '#e10600',
        textAlign: 'center',
        verticalAlign: 'center',
        padding: 12,
        borderRadius: 999,
        borderWidth: 0,
      },
    }
  }
  if (type === 'image') {
    return {
      id,
      type: 'image',
      name: input.name || 'Image Asset',
      x: numOr(input.x, 180),
      y: numOr(input.y, 180),
      width: Math.max(1, numOr(input.width, 360)),
      height: Math.max(1, numOr(input.height, 240)),
      rotation: numOr(input.rotation, 0),
      opacity: numOr(input.opacity, 1),
      scale: numOr(input.scale, 1),
      zIndex: input.zIndex !== undefined ? numOr(input.zIndex, nextZ) : nextZ,
      hidden: Boolean(input.hidden),
      locked: Boolean(input.locked),
      src: input.src || '',
      objectFit: input.objectFit || 'contain',
      style: {
        backgroundColor: 'transparent',
        borderRadius: 0,
        borderWidth: 0,
      },
    }
  }
  fail(`Unsupported element type "${String(type)}". Expected "text", "shape", "badge", or "image".`)
}

export function addElement(scene: SceneData, input: AddElementInput): { scene: SceneData; element: SceneElement } {
  const next = cloneScene(scene)
  const prefixMap: Record<AddElementInput['type'], string> = {
    text: 'txt',
    shape: 'shp',
    badge: 'bdg',
    image: 'img',
  }
  const prefix = prefixMap[input.type] || 'el'
  const id = input.id?.trim() || `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  if (next.elements.some((el) => el.id === id)) {
    fail(`Element ID "${id}" already exists in scene "${scene.id}".`, 409)
  }

  validateParentAssignment(next.elements, id, input.parentId)

  const maxZ = next.elements.reduce((acc, el) => Math.max(acc, el.zIndex || 0), 0)
  const el = defaultElementForType(input, id, maxZ + 1)
  if (input.rotationX !== undefined) el.rotationX = numOr(input.rotationX, 0)
  if (input.rotationY !== undefined) el.rotationY = numOr(input.rotationY, 0)
  if (input.perspective !== undefined) el.perspective = numOr(input.perspective, 1000)
  if (input.parentId) el.parentId = input.parentId
  if (input.style && typeof input.style === 'object') {
    el.style = deepMergeWithNullDelete(el.style as Record<string, any>, input.style as Record<string, unknown>)
    if (input.text !== undefined) el.style.text = input.text
  }
  if (input.animation) el.animation = structuredClone(input.animation)
  if (input.textBinding) el.textBinding = structuredClone(input.textBinding)
  if (input.stateBinding) el.stateBinding = structuredClone(input.stateBinding)
  if (input.stateTargets) el.stateTargets = structuredClone(input.stateTargets)
  if (input.stateOrder) el.stateOrder = [...input.stateOrder]
  if (input.marquee) el.marquee = structuredClone(input.marquee)
  if (input.scroll) el.scroll = structuredClone(input.scroll)

  next.elements.push(el)
  const normalized = normalizeScene(next)
  const created = normalized.elements.find((item) => item.id === id)!
  return { scene: normalized, element: created }
}

export function patchElements(
  scene: SceneData,
  patches: ElementPatch[],
  options: { preserveVisualPositionOnReparent?: boolean } = {},
): { scene: SceneData; updated: SceneElement[] } {
  if (!Array.isArray(patches) || patches.length === 0) {
    fail('At least one element patch is required.')
  }
  const next = cloneScene(scene)
  const preserveVisual = options.preserveVisualPositionOnReparent !== false
  const touchedIds: string[] = []

  for (const patch of patches) {
    if (!patch || typeof patch.id !== 'string' || !patch.id.trim()) {
      fail('Each patch must include a non-empty element "id".')
    }
    const el = next.elements.find((item) => item.id === patch.id)
    if (!el) {
      fail(`Element "${patch.id}" not found in scene "${scene.id}".`, 404)
    }

    if (patch.parentId !== undefined) {
      const nextParentId = patch.parentId ? String(patch.parentId).trim() : null
      validateParentAssignment(next.elements, el.id, nextParentId)
      const oldParent = el.parentId ? next.elements.find((item) => item.id === el.parentId) : null
      const newParent = nextParentId ? next.elements.find((item) => item.id === nextParentId) : null
      if (preserveVisual && patch.x === undefined && patch.y === undefined && (el.parentId || null) !== nextParentId) {
        if (oldParent) {
          el.x += oldParent.x
          el.y += oldParent.y
        }
        if (newParent) {
          el.x -= newParent.x
          el.y -= newParent.y
        }
      }
      if (nextParentId) el.parentId = nextParentId
      else delete el.parentId
    }

    if (patch.name !== undefined) el.name = String(patch.name)
    if (patch.x !== undefined) el.x = numOr(patch.x, el.x)
    if (patch.y !== undefined) el.y = numOr(patch.y, el.y)
    if (patch.width !== undefined) el.width = Math.max(1, numOr(patch.width, el.width))
    if (patch.height !== undefined) el.height = Math.max(1, numOr(patch.height, el.height))

    const optionalNumFields = ['rotation', 'rotationX', 'rotationY', 'perspective', 'opacity', 'scale', 'zIndex'] as const
    for (const key of optionalNumFields) {
      if (patch[key] === undefined) continue
      if (patch[key] === null) delete (el as any)[key]
      else (el as any)[key] = numOr(patch[key], (el as any)[key] ?? 0)
    }

    if (patch.hidden !== undefined) {
      if (patch.hidden === null) delete el.hidden
      else el.hidden = Boolean(patch.hidden)
    }
    if (patch.locked !== undefined) {
      if (patch.locked === null) delete el.locked
      else el.locked = Boolean(patch.locked)
    }
    if (patch.src !== undefined) {
      if (patch.src === null) delete el.src
      else el.src = String(patch.src)
    }
    if (patch.objectFit !== undefined) {
      if (patch.objectFit === null) delete el.objectFit
      else el.objectFit = patch.objectFit
    }

    if (patch.style !== undefined) {
      if (patch.style === null) {
        el.style = {}
      } else {
        el.style = deepMergeWithNullDelete((el.style || {}) as Record<string, any>, patch.style)
      }
    }
    if (patch.text !== undefined) {
      el.style = el.style || {}
      if (patch.text === null) delete el.style.text
      else el.style.text = String(patch.text)
    }

    if (patch.marquee !== undefined) {
      if (patch.marquee === null) delete el.marquee
      else el.marquee = deepMergeWithNullDelete((el.marquee || {}) as Record<string, any>, patch.marquee)
    }
    if (patch.scroll !== undefined) {
      if (patch.scroll === null) delete el.scroll
      else el.scroll = deepMergeWithNullDelete((el.scroll || {}) as Record<string, any>, patch.scroll)
    }

    touchedIds.push(el.id)
  }

  const normalized = normalizeScene(next)
  const updated = touchedIds
    .map((id) => normalized.elements.find((item) => item.id === id))
    .filter((item): item is SceneElement => Boolean(item))
  return { scene: normalized, updated }
}

export function alignElements(
  scene: SceneData,
  input: AlignElementsInput,
): { scene: SceneData; updated: SceneElement[] } {
  if (!Array.isArray(input.elementIds) || input.elementIds.length === 0) {
    fail('At least one elementId is required.')
  }
  if (!input.align && !input.distribute) {
    fail('Provide "align" and/or "distribute".')
  }

  const next = cloneScene(scene)
  const byId = new Map(next.elements.map((el) => [el.id, el]))
  const targets: SceneElement[] = []
  for (const id of input.elementIds) {
    const el = byId.get(id)
    if (!el) fail(`Element "${id}" not found in scene "${scene.id}".`, 404)
    if (el.locked && !input.ignoreLock) {
      fail(`Element "${id}" is locked. Pass ignoreLock: true to move locked layers.`)
    }
    targets.push(el)
  }

  const uniqueParents = new Set(targets.map((el) => el.parentId || null))
  const sharedParentId = uniqueParents.size === 1 ? [...uniqueParents][0] : null
  const mode = input.relativeTo || (sharedParentId ? 'parent' : 'canvas')

  const canvasW = Number(next.canvas?.width) || 1920
  const canvasH = Number(next.canvas?.height) || 1080

  let refLeft = 0
  let refTop = 0
  let refWidth = canvasW
  let refHeight = canvasH

  if (mode === 'selection') {
    const minX = Math.min(...targets.map((el) => el.x))
    const minY = Math.min(...targets.map((el) => el.y))
    const maxX = Math.max(...targets.map((el) => el.x + el.width))
    const maxY = Math.max(...targets.map((el) => el.y + el.height))
    refLeft = minX
    refTop = minY
    refWidth = maxX - minX
    refHeight = maxY - minY
  }

  if (input.align) {
    for (const el of targets) {
      let boxLeft = refLeft
      let boxTop = refTop
      let boxW = refWidth
      let boxH = refHeight
      if (mode === 'parent' && el.parentId) {
        const parent = byId.get(el.parentId)
        if (parent) {
          boxLeft = 0
          boxTop = 0
          boxW = parent.width
          boxH = parent.height
        }
      } else if (mode === 'canvas' && el.parentId) {
        const parent = byId.get(el.parentId)
        if (parent) {
          boxLeft = -parent.x
          boxTop = -parent.y
          boxW = canvasW
          boxH = canvasH
        }
      }

      if (input.align === 'left') el.x = Math.round(boxLeft)
      else if (input.align === 'center-h') el.x = Math.round(boxLeft + (boxW - el.width) / 2)
      else if (input.align === 'right') el.x = Math.round(boxLeft + boxW - el.width)
      else if (input.align === 'top') el.y = Math.round(boxTop)
      else if (input.align === 'center-v') el.y = Math.round(boxTop + (boxH - el.height) / 2)
      else if (input.align === 'bottom') el.y = Math.round(boxTop + boxH - el.height)
    }
  }

  if (input.distribute) {
    const hasGap = input.gap !== undefined && Number.isFinite(Number(input.gap))
    if (input.distribute === 'horizontal') {
      const sorted = [...targets].sort((a, b) => a.x - b.x)
      if (hasGap) {
        const gap = Number(input.gap)
        let cursor = sorted[0]!.x
        for (const el of sorted) {
          el.x = Math.round(cursor)
          cursor += el.width + gap
        }
      } else if (sorted.length >= 3) {
        const first = sorted[0]!
        const last = sorted[sorted.length - 1]!
        const totalSpan = (last.x + last.width) - first.x
        const totalElW = sorted.reduce((acc, el) => acc + el.width, 0)
        const spacing = (totalSpan - totalElW) / (sorted.length - 1)
        let cursor = first.x + first.width + spacing
        for (let i = 1; i < sorted.length - 1; i++) {
          sorted[i]!.x = Math.round(cursor)
          cursor += sorted[i]!.width + spacing
        }
      }
    } else if (input.distribute === 'vertical') {
      const sorted = [...targets].sort((a, b) => a.y - b.y)
      if (hasGap) {
        const gap = Number(input.gap)
        let cursor = sorted[0]!.y
        for (const el of sorted) {
          el.y = Math.round(cursor)
          cursor += el.height + gap
        }
      } else if (sorted.length >= 3) {
        const first = sorted[0]!
        const last = sorted[sorted.length - 1]!
        const totalSpan = (last.y + last.height) - first.y
        const totalElH = sorted.reduce((acc, el) => acc + el.height, 0)
        const spacing = (totalSpan - totalElH) / (sorted.length - 1)
        let cursor = first.y + first.height + spacing
        for (let i = 1; i < sorted.length - 1; i++) {
          sorted[i]!.y = Math.round(cursor)
          cursor += sorted[i]!.height + spacing
        }
      }
    }
  }

  const normalized = normalizeScene(next)
  const idSet = new Set(input.elementIds)
  return {
    scene: normalized,
    updated: normalized.elements.filter((el) => idSet.has(el.id)),
  }
}

export function reorderElement(
  scene: SceneData,
  elementId: string,
  action: 'front' | 'back' | 'forward' | 'backward' | 'set',
  zIndex?: number,
): SceneData {
  const next = cloneScene(scene)
  const ordered = [...next.elements].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0))
  const idx = ordered.findIndex((el) => el.id === elementId)
  if (idx < 0) fail(`Element "${elementId}" not found in scene "${scene.id}".`, 404)

  if (action === 'front') {
    const [el] = ordered.splice(idx, 1)
    ordered.push(el!)
  } else if (action === 'back') {
    const [el] = ordered.splice(idx, 1)
    ordered.unshift(el!)
  } else if (action === 'forward') {
    if (idx < ordered.length - 1) {
      ;[ordered[idx], ordered[idx + 1]] = [ordered[idx + 1]!, ordered[idx]!]
    }
  } else if (action === 'backward') {
    if (idx > 0) {
      ;[ordered[idx], ordered[idx - 1]] = [ordered[idx - 1]!, ordered[idx]!]
    }
  } else if (action === 'set') {
    const targetPos = Math.max(0, Math.min(ordered.length - 1, Math.round(numOr(zIndex, idx + 1)) - 1))
    const [el] = ordered.splice(idx, 1)
    ordered.splice(targetPos, 0, el!)
  } else {
    fail(`Unknown reorder action "${String(action)}".`)
  }

  ordered.forEach((el, i) => {
    el.zIndex = i + 1
  })
  next.elements = ordered
  return normalizeScene(next)
}

export function duplicateElements(
  scene: SceneData,
  elementIds: string[],
  offsetX = 30,
  offsetY = 30,
): { scene: SceneData; created: SceneElement[] } {
  if (!Array.isArray(elementIds) || elementIds.length === 0) {
    fail('At least one elementId is required.')
  }
  const next = cloneScene(scene)
  const createdIds: string[] = []
  const stamp = Date.now().toString(36)
  let maxZ = next.elements.reduce((acc, el) => Math.max(acc, el.zIndex || 0), 0)

  elementIds.forEach((id, idx) => {
    const source = next.elements.find((el) => el.id === id)
    if (!source) fail(`Element "${id}" not found in scene "${scene.id}".`, 404)
    const cloned = structuredClone(source)
    cloned.id = `${source.id}_copy_${stamp}_${idx}`
    cloned.name = `${source.name || source.id} Copy`
    cloned.x = Math.round(cloned.x + offsetX)
    cloned.y = Math.round(cloned.y + offsetY)
    cloned.zIndex = ++maxZ
    next.elements.push(cloned)
    createdIds.push(cloned.id)
  })

  const normalized = normalizeScene(next)
  const created = createdIds
    .map((id) => normalized.elements.find((el) => el.id === id))
    .filter((el): el is SceneElement => Boolean(el))
  return { scene: normalized, created }
}

export function deleteElements(
  scene: SceneData,
  elementIds: string[],
  force = false,
): { scene: SceneData; deletedIds: string[] } {
  if (!Array.isArray(elementIds) || elementIds.length === 0) {
    fail('At least one elementId is required.')
  }
  const next = cloneScene(scene)
  const byId = new Map(next.elements.map((el) => [el.id, el]))
  const toDelete = new Set<string>()

  for (const id of elementIds) {
    const el = byId.get(id)
    if (!el) fail(`Element "${id}" not found in scene "${scene.id}".`, 404)
    if (el.locked && !force) {
      fail(`Element "${id}" is locked. Pass force: true to delete locked layers.`)
    }
    toDelete.add(id)
  }

  // Convert orphaned children back to canvas-absolute coordinates so they don't jump.
  for (const el of next.elements) {
    if (el.parentId && toDelete.has(el.parentId) && !toDelete.has(el.id)) {
      const deletedParent = byId.get(el.parentId)
      if (deletedParent) {
        el.x += deletedParent.x
        el.y += deletedParent.y
      }
      delete el.parentId
    }
  }

  next.elements = next.elements.filter((el) => !toDelete.has(el.id))
  renumberZIndex(next.elements)
  return { scene: normalizeScene(next), deletedIds: [...toDelete] }
}

export function setElementBinding(
  scene: SceneData,
  elementId: string,
  input: {
    textBinding?: TextBinding | null
    stateBinding?: StateBinding | null
    stateTargets?: Record<string, StateTarget> | null
    stateOrder?: string[] | null
  },
): { scene: SceneData; element: SceneElement } {
  const next = cloneScene(scene)
  const el = next.elements.find((item) => item.id === elementId)
  if (!el) fail(`Element "${elementId}" not found in scene "${scene.id}".`, 404)

  if (input.textBinding !== undefined) {
    if (input.textBinding === null) delete el.textBinding
    else el.textBinding = structuredClone(input.textBinding)
  }
  if (input.stateBinding !== undefined) {
    if (input.stateBinding === null) delete el.stateBinding
    else el.stateBinding = structuredClone(input.stateBinding)
  }
  if (input.stateTargets !== undefined) {
    if (input.stateTargets === null) delete el.stateTargets
    else el.stateTargets = structuredClone(input.stateTargets)
  }
  if (input.stateOrder !== undefined) {
    if (input.stateOrder === null) delete el.stateOrder
    else el.stateOrder = [...input.stateOrder]
  }

  const normalized = normalizeScene(next)
  const updated = normalized.elements.find((item) => item.id === elementId)!
  return { scene: normalized, element: updated }
}

function validateEnterSequence(raw: unknown): AnimationStep[] {
  if (!Array.isArray(raw)) fail('enter.sequence must be an array.')
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object') fail(`enter.sequence[${idx}] must be an object.`)
    const step = item as Record<string, unknown>
    const type = step.type
    if (type !== 'to' && type !== 'from' && type !== 'delay') {
      fail(`enter.sequence[${idx}].type must be "to", "from", or "delay".`)
    }
    const duration = Number(step.duration)
    if (!Number.isFinite(duration) || duration < 0) {
      fail(`enter.sequence[${idx}].duration must be a non-negative number.`)
    }
    if (type === 'delay') {
      return { id: typeof step.id === 'string' && step.id ? step.id : `delay${idx}`, type: 'delay', duration }
    }
    const propsInput = step.properties && typeof step.properties === 'object' ? (step.properties as Record<string, unknown>) : {}
    const properties: AnimatableProperties = {}
    for (const [k, v] of Object.entries(propsInput)) {
      if (!SUPPORTED_ANIM_PROP_SET.has(k)) {
        fail(`Unsupported animation property "${k}" in enter.sequence[${idx}]. Supported: ${SUPPORTED_ANIM_PROPERTIES.join(', ')}.`)
      }
      const n = Number(v)
      if (!Number.isFinite(n)) fail(`Property "${k}" in enter.sequence[${idx}] must be a finite number.`)
      ;(properties as any)[k] = n
    }
    const out: AnimationStep = {
      id: typeof step.id === 'string' && step.id ? step.id : `q${idx}`,
      type,
      properties,
      duration,
      ease: typeof step.ease === 'string' && step.ease ? step.ease : 'power2.out',
    }
    if (step.repeat !== undefined) {
      const r = Number(step.repeat)
      if (Number.isFinite(r)) out.repeat = r
    }
    if (step.yoyo !== undefined) out.yoyo = Boolean(step.yoyo)
    return out
  })
}

function validateTransitionSequence(raw: unknown): TransitionStep[] {
  if (!Array.isArray(raw)) fail('transition.sequence must be an array.')
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object') fail(`transition.sequence[${idx}] must be an object.`)
    const step = item as Record<string, unknown>
    const type = step.type
    if (type !== 'to' && type !== 'delay') {
      fail(`transition.sequence[${idx}].type must be "to" or "delay".`)
    }
    const duration = Number(step.duration)
    if (!Number.isFinite(duration) || duration < 0) {
      fail(`transition.sequence[${idx}].duration must be a non-negative number.`)
    }
    if (type === 'delay') {
      return { id: typeof step.id === 'string' && step.id ? step.id : `tdelay${idx}`, type: 'delay', duration }
    }
    const rawProps = Array.isArray(step.properties) ? step.properties : [...SUPPORTED_ANIM_PROPERTIES]
    const properties: TransitionProperty[] = []
    for (const key of rawProps) {
      if (typeof key !== 'string' || !SUPPORTED_ANIM_PROP_SET.has(key)) {
        fail(`Unsupported transition property "${String(key)}" in transition.sequence[${idx}].`)
      }
      properties.push(key as TransitionProperty)
    }
    if (properties.length === 0) {
      fail(`transition.sequence[${idx}].properties must contain at least one property.`)
    }
    return {
      id: typeof step.id === 'string' && step.id ? step.id : `t${idx}`,
      type: 'to',
      properties,
      duration,
      ease: typeof step.ease === 'string' && step.ease ? step.ease : 'power2.out',
    }
  })
}

export function setElementAnimation(
  scene: SceneData,
  elementId: string,
  input: {
    enter?: { loop?: boolean; sequence: AnimationStep[] } | null
    transition?: { sequence: TransitionStep[] } | null
  },
): { scene: SceneData; element: SceneElement } {
  const next = cloneScene(scene)
  const el = next.elements.find((item) => item.id === elementId)
  if (!el) fail(`Element "${elementId}" not found in scene "${scene.id}".`, 404)

  const current: AnimationConfig = {
    enter: {
      loop: Boolean(el.animation?.enter?.loop),
      sequence: Array.isArray(el.animation?.enter?.sequence) ? structuredClone(el.animation!.enter.sequence) : [],
    },
    transition: {
      sequence: Array.isArray(el.animation?.transition?.sequence) ? structuredClone(el.animation!.transition.sequence) : [],
    },
  }

  if (input.enter !== undefined) {
    if (input.enter === null) {
      current.enter = { loop: false, sequence: [] }
    } else {
      current.enter = {
        loop: Boolean(input.enter.loop),
        sequence: validateEnterSequence(input.enter.sequence),
      }
    }
  }

  if (input.transition !== undefined) {
    if (input.transition === null) {
      current.transition = { sequence: [] }
    } else {
      current.transition = {
        sequence: validateTransitionSequence(input.transition.sequence),
      }
    }
  }

  el.animation = current
  const normalized = normalizeScene(next)
  const updated = normalized.elements.find((item) => item.id === elementId)!
  return { scene: normalized, element: updated }
}
