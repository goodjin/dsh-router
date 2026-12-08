/**
 * 角色标签页（左列表 + 右侧**分块独立编辑**）。
 *
 * 左侧：角色列表（名称 + 职责预览）+「新建角色」入口；新建即在列表里出现一条
 * 未保存草稿项并在右侧打开空编辑器。右侧三块各自独立：
 *   1. 角色名称　2. 职责说明　3. 候选模型
 * 三块**默认只读**（不渲染任何可编辑控件）；每块点自己的「编辑」才出现该块的输入与
 * 行级控件，编辑态里只有该块自己的「保存」「取消」。**页面上没有任何统一保存按钮**，
 * 「添加模型」清单面板里也没有「确定」。
 *
 * 分块保存的请求体（POST /roles 的形状）：
 *   - 名称块保存：id（已有角色）+ name（新名）+ 当前说明文字，**不带 models**（服务端保留既有候选）。
 *   - 说明块保存：id（已有角色）+ name（当前名）+ 新说明，**不带 models**（服务端保留既有候选）。
 *   - 候选块保存：id（已有角色）+ name（当前名）+ 当前说明 + models（该块编辑后的完整候选列表）。
 * 角色按**稳定 ID** 定位（文件名 = ID）：改名只改文件内容、文件路径不动，不会多出角色。
 * 省略 models 时服务端保留文件里既有的候选围栏；名称块/说明块保存绝不能发空候选数组。
 *
 * **候选「添加」即时提交、只提交新增（添加即保存）**：「添加所选」按清单顺序取勾选项，跳过
 * **已持久化基线**里已有的 provider+model（trim 比较），payload = 基线 + 本次新增，**不含**
 * 当前暂存的删除/排序/行编辑（它们仍是草稿，走候选块的「保存」「取消」），随后立即经
 * POST /roles 持久化。成功即完成：基线更新为「基线+新增」，草稿保留暂存意图并追加新增行
 * （暂存改动相对新基线仍成立）；面板保持展开支持连续添加，面板内给「已添加并保存 N 个」
 * 成功反馈。失败则回滚本次追加（草稿恢复添加前）、保留勾选供重试，错误在块底显示；请求
 * 在途按钮禁用防重复提交。已持久化基线里的模型（即使被暂存删除）在清单中标「已加入」且
 * 不可再勾选。新建未落库角色无从按 ID 持久化，先在名称块保存拿到 ID 才能添加（按钮禁用）。
 *
 * **保存互斥与会话绑定**：名称保存、说明保存、候选块保存、候选添加四者经共享在途锁互斥——
 * 任一在途（「保存中…」）期间，其余三个保存连同切换角色（含 Router/新建）都被禁用且函数
 * 守卫直接返回（双保险），后落盘的请求不会带着过期的名/说明快照把盘上已保存的值写回旧值；
 * 候选添加在途期间还锁定候选块取消与行删除/排序/行编辑（其草稿即请求快照）。添加请求发起
 * 时记下「角色 ID + 会话代次」，回调醒来后核对，不一致即整包弃置，绝不把旧角色的基线/草稿
 * 写进新角色。只读操作（进入编辑、收起面板、错误重试）不动快照，保持可用。
 *
 * 「取消」丢弃该块未保存的改动、恢复该块只读显示值，不动其它块、不发请求。
 * 候选块的「保存」「取消」仍只服务删除/排序/行编辑这类暂存改动；已即时保存的添加不受「取消」影响。
 * 未保存提示按块给（块内「未保存」），没有全局提示。
 * 与模型共享同一 RoleStore；任一块保存成功后照旧刷新角色列表。
 */

import { useEffect, useRef, useSyncExternalStore, useState, type CSSProperties, type ReactNode } from 'react'

import type { CollaborationState, CollaborationStore } from './collaboration-store.ts'
import type { RoleModelCandidate } from '../collaboration/types.ts'

const LAYOUT_STYLE: CSSProperties = {
  display: 'flex',
  gap: 16,
  alignItems: 'flex-start',
  marginTop: 12,
}

const LIST_STYLE: CSSProperties = {
  width: 240,
  flexShrink: 0,
  border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
  borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-2, #fff)',
  padding: 6,
  maxHeight: 520,
  overflow: 'auto',
}

const ITEM_STYLE: CSSProperties = {
  display: 'block',
  width: '100%',
  textAlign: 'start',
  padding: '7px 9px',
  marginBottom: 4,
  borderRadius: 6,
  border: '1px solid transparent',
  background: 'transparent',
  color: 'var(--dsh-alias-label-primary, inherit)',
  cursor: 'pointer',
  fontSize: 12,
  lineHeight: 1.4,
}

const ITEM_SELECTED_STYLE: CSSProperties = {
  ...ITEM_STYLE,
  border: '1px solid var(--dsh-alias-accent-primary, #3b6ef6)',
  background: 'color-mix(in srgb, var(--dsh-alias-accent-primary, #3b6ef6) 6%, transparent)',
}

const NEW_BUTTON_STYLE: CSSProperties = {
  ...ITEM_STYLE,
  color: 'var(--dsh-alias-accent-primary, #3b6ef6)',
}

const EDITOR_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  border: '1px solid var(--dsh-alias-border-l2, #e4e7ec)',
  borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-2, #fff)',
  padding: 12,
  fontSize: 13,
}

const INPUT_STYLE: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '5px 8px',
  borderRadius: 6,
  border: '1px solid var(--dsh-alias-border-l2, #d0d4dd)',
  background: 'var(--dsw-alias-bg-l1, #fff)',
  color: 'var(--dsh-alias-label-primary, inherit)',
  fontSize: 12,
}

const TEXTAREA_STYLE: CSSProperties = {
  ...INPUT_STYLE,
  minHeight: 240,
  resize: 'vertical',
  fontFamily: 'inherit',
  whiteSpace: 'pre-wrap',
}

/** 每一块（名称 / 说明 / 候选）自己的盒子：同一套视觉语言（边框 / 圆角 / 内边距）。 */
const BLOCK_STYLE: CSSProperties = {
  marginBottom: 12,
  padding: 10,
  borderRadius: 6,
  border: '1px solid var(--dsh-alias-border-l2, #d0d4dd)',
  background: 'var(--dsw-alias-bg-l1, #fff)',
}

/** 候选模型区：与名称块、说明块同一套视觉语言，自己是一个独立的盒子。 */
const MODELS_BOX_STYLE: CSSProperties = {
  ...BLOCK_STYLE,
  marginBottom: 0,
}

const BLOCK_HEAD_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  marginBottom: 8,
  fontSize: 12,
  fontWeight: 500,
}

/** 只读展示值：像输入框但不可编辑（浅底 + 无焦点态）。 */
const READONLY_TEXT_STYLE: CSSProperties = {
  padding: '5px 8px',
  borderRadius: 6,
  border: '1px solid var(--dsh-alias-border-l2, #e4e7ec)',
  background: 'var(--dsw-alias-bg-l2, #f7f9fb)',
  color: 'var(--dsh-alias-label-primary, inherit)',
  fontSize: 12,
  lineHeight: 1.5,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
}

const HINT_STYLE: CSSProperties = {
  marginTop: 6,
  fontSize: 11,
  color: '#6b7078',
}

const ROW_STYLE: CSSProperties = {
  display: 'flex',
  gap: 6,
  alignItems: 'center',
  marginBottom: 6,
}

const SMALL_BUTTON_STYLE: CSSProperties = {
  padding: '3px 8px',
  borderRadius: 6,
  border: '1px solid var(--dsh-alias-border-l2, #d8dbe0)',
  background: 'var(--dsw-alias-bg-layer-2, #fff)',
  color: 'var(--dsh-alias-label-primary, inherit)',
  cursor: 'pointer',
  fontSize: 12,
}

const BUTTON_STYLE: CSSProperties = {
  padding: '4px 14px',
  borderRadius: 6,
  border: '1px solid var(--dsh-alias-border-l2, #d8dbe0)',
  background: 'var(--dsw-alias-bg-layer-2, #fff)',
  color: 'var(--dsh-alias-label-primary, inherit)',
  cursor: 'pointer',
  fontSize: 12,
}

/** 块内「保存」：描边 + 主色文字，与其它小按钮区分。 */
const PRIMARY_BUTTON_STYLE: CSSProperties = {
  ...BUTTON_STYLE,
  border: '1px solid var(--dsh-alias-accent-primary, #3b6ef6)',
  color: 'var(--dsh-alias-accent-primary, #3b6ef6)',
  fontWeight: 500,
}

const DIRTY_STYLE: CSSProperties = {
  fontSize: 12,
  color: '#e08a1e',
}

/** 添加成功的面板内反馈：小字绿色，与「未保存」的橙色警示区分。 */
const SAVED_NOTICE_STYLE: CSSProperties = {
  marginTop: 6,
  fontSize: 12,
  color: '#1a7f37',
}

const ERROR_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '6px 8px',
  borderRadius: 6,
  border: '1px solid var(--dsh-alias-state-error-primary, #d93025)',
  background: 'color-mix(in srgb, var(--dsh-alias-state-error-primary, #d93025) 8%, transparent)',
  color: 'var(--dsh-alias-state-error-primary, #d93025)',
  fontSize: 12,
}

/** 清单面板：嵌在候选模型盒子里，用更浅的底色与边框区分层级。 */
const CATALOG_STYLE: CSSProperties = {
  marginTop: 8,
  padding: 8,
  border: '1px solid var(--dsh-alias-border-l2, #e4e7ec)',
  borderRadius: 6,
  background: 'var(--dsw-alias-bg-l2, #f7f9fb)',
}

const CATALOG_RESULTS_STYLE: CSSProperties = {
  marginTop: 6,
  maxHeight: 220,
  overflow: 'auto',
  border: '1px solid var(--dsh-alias-border-l2, #e4e7ec)',
  borderRadius: 6,
}

const CATALOG_OPTION_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 7,
  padding: '6px 8px',
  borderBottom: '1px solid var(--dsh-alias-border-l2, #e4e7ec)',
  cursor: 'pointer',
  overflowWrap: 'anywhere',
}

const CATALOG_STATUS_STYLE: CSSProperties = {
  marginTop: 6,
  padding: '6px 8px',
  color: '#6b7078',
  fontSize: 12,
}

const NEW_SELECTION = '__new__'
const ROUTER_SELECTION = '__router__'

interface CatalogOption {
  key: string
  providerId: string
  providerName: string
  modelId: string
  modelName: string
}

function modelKey(provider: string, model: string): string {
  return JSON.stringify([provider, model])
}

function collectCatalogOptions(catalog: CollaborationState['modelCatalog']): CatalogOption[] {
  const seen = new Set<string>()
  const options: CatalogOption[] = []
  for (const provider of catalog.providers) {
    for (const model of provider.models) {
      const key = modelKey(provider.id, model.id)
      if (seen.has(key)) continue
      seen.add(key)
      options.push({
        key,
        providerId: provider.id,
        providerName: provider.name,
        modelId: model.id,
        modelName: model.name,
      })
    }
  }
  return options
}

/** trim 后拼接的候选键（与派发序列去重同一口径）。 */
function candidateKey(provider: string, model: string): string {
  return `${provider.trim()}\0${model.trim()}`
}

/** 搜索口径：关键字同时匹配 provider/model 的名称与 ID，多词 AND。 */
function matchesCatalogQuery(option: CatalogOption, terms: string[]): boolean {
  if (terms.length === 0) return true
  const fields = [option.providerId, option.providerName, option.modelId, option.modelName].map((field) => field.toLowerCase())
  return terms.every((term) => fields.some((field) => field.includes(term)))
}

interface CatalogGroup {
  providerId: string
  providerName: string
  /** 该提供方自己宣告的模型总数（不随搜索变化）。 */
  total: number
  options: CatalogOption[]
}

/** 按提供方分组并过滤：组顺序 = 清单顺序，组内只列该提供方自己宣告的模型。 */
function collectCatalogGroups(catalog: CollaborationState['modelCatalog'], query: string): CatalogGroup[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const groups: CatalogGroup[] = []
  const seen = new Set<string>()
  for (const provider of catalog.providers) {
    const options: CatalogOption[] = []
    for (const model of provider.models) {
      const key = modelKey(provider.id, model.id)
      if (seen.has(key)) continue
      seen.add(key)
      const option: CatalogOption = {
        key,
        providerId: provider.id,
        providerName: provider.name,
        modelId: model.id,
        modelName: model.name,
      }
      if (matchesCatalogQuery(option, terms)) options.push(option)
    }
    if (options.length > 0) groups.push({ providerId: provider.id, providerName: provider.name, total: provider.models.length, options })
  }
  return groups
}

/** 候选行文本态名称：清单里有就显示名称（ID），查不到只显示 ID，空行显示（未填写）。 */
function resolveModelLabel(candidate: RoleModelCandidate, catalog: CollaborationState['modelCatalog']): ReactNode {
  const providerId = candidate.provider.trim()
  const modelId = candidate.model.trim()
  if (providerId === '' && modelId === '') {
    return <span style={{ color: '#6b7078' }}>（未填写）</span>
  }
  const provider = catalog.providers.find((entry) => entry.id === providerId)
  const model = provider?.models.find((entry) => entry.id === modelId)
  if (provider !== undefined && model !== undefined) {
    return (
      <>
        <span style={{ fontWeight: 500 }}>{provider.name}</span>
        <span style={{ color: '#6b7078' }}>（{provider.id}）</span>
        <span> / </span>
        <span style={{ fontWeight: 500 }}>{model.name}</span>
        <span style={{ color: '#6b7078' }}>（{model.id}）</span>
      </>
    )
  }
  return (
    <>
      <span>{providerId}</span>
      <span> / </span>
      <span>{modelId}</span>
    </>
  )
}

function copyCandidates(rows: readonly RoleModelCandidate[]): RoleModelCandidate[] {
  return rows.map((candidate) => ({ provider: candidate.provider, model: candidate.model }))
}

/** 两份候选列表是否逐项相同（顺序也算）。 */
function sameCandidates(left: readonly RoleModelCandidate[], right: readonly RoleModelCandidate[]): boolean {
  if (left.length !== right.length) return false
  return left.every((candidate, index) => {
    const other = right[index]
    return other !== undefined && other.provider === candidate.provider && other.model === candidate.model
  })
}

/** 角色标签页：左列表右编辑，三块各自只读/编辑/保存。 */
export function RolesTab(props: { store: CollaborationStore }): ReactNode {
  const state = useSyncExternalStore(props.store.subscribe, props.store.get)
  // 默认收起编辑器：进入页面/切到本标签时不选中任何角色，右侧只显示引导占位。
  // selected 是**角色 ID**（新建草稿用 NEW_SELECTION）：改名后 ID 不变，编辑不孤儿化。
  const [selected, setSelected] = useState<string | undefined>(undefined)
  // 已保存角色的 ID（新建草稿还没有 ID；名称块首次保存后由服务端派生）。
  const [baseId, setBaseId] = useState<string | undefined>(undefined)
  // 三块各自的「已保存值」：只读显示与脏判定的基准。
  const [baseName, setBaseName] = useState('')
  const [baseDesc, setBaseDesc] = useState('')
  const [baseModels, setBaseModels] = useState<RoleModelCandidate[]>([])
  // 三块各自的编辑缓冲：只在该块处于编辑态时有效。
  const [nameDraft, setNameDraft] = useState('')
  const [descDraft, setDescDraft] = useState('')
  const [modelsDraft, setModelsDraft] = useState<RoleModelCandidate[]>([])
  // 每块独立进入/退出编辑态。
  const [editName, setEditName] = useState(false)
  const [editDesc, setEditDesc] = useState(false)
  const [editModels, setEditModels] = useState(false)
  const [catalogQuery, setCatalogQuery] = useState('')
  const [catalogSelection, setCatalogSelection] = useState<Set<string>>(() => new Set())
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [editingIndex, setEditingIndex] = useState<number | undefined>(undefined)
  // 共享的「任一块保存在途」锁：名称保存/说明保存/候选块保存/候选添加四者互斥——防止后落盘
  // 的请求带着过期名/说明快照把盘上已保存的值写回旧值。modelsAdding 是「添加在途」的派生值。
  const [roleSaving, setRoleSaving] = useState<false | 'name' | 'desc' | 'models' | 'add'>(false)
  const modelsAdding = roleSaving === 'add'
  // 添加成功的面板内反馈；关面板/取消/换角色/重进编辑/下次添加前清掉。
  const [modelsSavedNotice, setModelsSavedNotice] = useState<string | null>(null)
  // Router 手册（固定名文件）：单独一块编辑，不走 RoleStore。
  const [promptDraft, setPromptDraft] = useState('')
  const [editPrompt, setEditPrompt] = useState(false)
  // 添加请求的会话绑定（ref，回调醒来后读「当前值」而非发起时的闭包快照）：换角色即递增
  // 代次；在途回调核对「角色 ID + 代次」不一致就整包弃置结果，防止旧角色的基线/草稿写进新角色。
  const addBindingRef = useRef<{ roleId: string | undefined; epoch: number }>({ roleId: undefined, epoch: 0 })

  useEffect(() => {
    void props.store.refreshModelCatalog()
  }, [props.store])

  // 坏角色文件清单（GET /role-problems）：进角色页拉一次，顶部告警。
  useEffect(() => {
    void props.store.refreshRoleProblems()
  }, [props.store])

  useEffect(() => {
    if (selected !== ROUTER_SELECTION) return
    void props.store.refreshRouterPrompt()
  }, [selected, props.store])

  useEffect(() => {
    if (selected !== ROUTER_SELECTION || editPrompt) return
    setPromptDraft(state.routerPrompt)
  }, [selected, editPrompt, state.routerPrompt])

  /** 选中角色（按 ID）或新建草稿：三块都回到只读，缓冲对齐到已保存值。 */
  const select = (roleId: string | undefined, isDraft = false): void => {
    // 任一保存在途不得切换角色：回调绑定的会话现场（基线/草稿/勾选）不能被换走（UI 禁用 + 守卫双保险）。
    if (roleSaving) return
    addBindingRef.current = { roleId, epoch: addBindingRef.current.epoch + 1 }
    setSelected(roleId)
    setCatalogQuery('')
    setCatalogSelection(new Set())
    setCatalogOpen(false)
    setEditingIndex(undefined)
    setEditName(false)
    setEditDesc(false)
    setEditModels(false)
    setEditPrompt(false)
    setModelsSavedNotice(null)
    if (roleId === ROUTER_SELECTION) {
      setBaseId(undefined)
      setBaseName('')
      setBaseDesc('')
      setBaseModels([])
      setNameDraft('')
      setDescDraft('')
      setModelsDraft([])
      setPromptDraft(props.store.get().routerPrompt)
      return
    }
    if (roleId === undefined || isDraft) {
      setBaseId(undefined)
      setBaseName('')
      setBaseDesc('')
      setBaseModels([])
      setNameDraft('')
      setDescDraft('')
      setModelsDraft([])
      return
    }
    // 读 store 当前值而非渲染快照：保存成功后的回调里快照还是旧列表。
    const role = props.store.get().templates.find((t) => t.id === roleId)
    const nextId = role?.id ?? roleId
    const nextName = role?.name ?? ''
    const nextDesc = role?.description ?? ''
    const nextModels = copyCandidates(role?.models ?? [])
    setBaseId(nextId)
    setBaseName(nextName)
    setBaseDesc(nextDesc)
    setBaseModels(nextModels)
    setNameDraft(nextName)
    setDescDraft(nextDesc)
    setModelsDraft(nextModels)
  }

  const patchModel = (index: number, patch: Partial<RoleModelCandidate>): void => {
    if (modelsAdding) return
    setModelsDraft((rows) => rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)))
  }

  const moveModel = (index: number, delta: number): void => {
    if (modelsAdding) return
    const target = index + delta
    setModelsDraft((rows) => {
      if (target < 0 || target >= rows.length) return rows
      const next = rows.slice()
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item!)
      return next
    })
    setEditingIndex((current) => {
      if (current === undefined) return current
      if (current === index) return target
      if (current === target) return index
      return current
    })
  }

  const deleteModel = (index: number): void => {
    if (modelsAdding) return
    setModelsDraft((rows) => rows.filter((_, rowIndex) => rowIndex !== index))
    setEditingIndex((current) => {
      if (current === undefined) return current
      if (current === index) return undefined
      if (current > index) return current - 1
      return current
    })
  }

  const toggleEdit = (index: number): void => {
    if (modelsAdding) return
    setEditingIndex((current) => (current === index ? undefined : index))
  }

  const isNew = selected === NEW_SELECTION
  const isRouter = selected === ROUTER_SELECTION
  const catalogOptions = collectCatalogOptions(state.modelCatalog)
  const catalogGroups = collectCatalogGroups(state.modelCatalog, catalogQuery)
  const totalFiltered = catalogGroups.reduce((sum, group) => sum + group.options.length, 0)
  // 「已加入」= 在持久化基线或当前草稿里：被暂存删除的模型仍在角色上，同样不可再添加。
  const addedKeys = new Set(
    [...modelsDraft, ...baseModels].map((candidate) => candidateKey(candidate.provider, candidate.model)),
  )
  const rolesError = state.rolesError
  /** 角色列表读取失败时不让保存：避免把加载失败当成空候选写回去。 */
  const canSave = rolesError === null
  /** 角色还没落库（新建草稿）时，说明块与候选块无从保存（服务端按 ID 更新）。 */
  const hasSavedName = baseId !== undefined

  const nameDirty = nameDraft.trim() !== baseName
  const descDirty = descDraft !== baseDesc
  const modelsDirty = !sameCandidates(modelsDraft, baseModels)

  /** 收起清单面板并清空搜索词与勾选（两种收起方式共用同一行为）。 */
  const closeCatalog = (): void => {
    setCatalogOpen(false)
    setCatalogQuery('')
    setCatalogSelection(new Set())
    setModelsSavedNotice(null)
  }

  const toggleCatalog = (): void => {
    if (catalogOpen) closeCatalog()
    else setCatalogOpen(true)
  }

  /**
   * 「添加所选」即时提交（添加即保存，**只提交新增**）：按清单顺序（组顺序 + 组内顺序）取
   * 勾选项，跳过已持久化基线里已有的 provider+model（trim 比较）；payload = 基线 + 本次新增，
   * **不含**当前暂存的删除/排序/行编辑——它们仍是草稿，由候选块的「保存」「取消」处置。
   * 随后立即调用角色更新接口持久化。成功：基线 = 基线 + 新增；草稿保留暂存意图、追加新增行
   * （乐观显示即如此，无需再动）；面板内给成功反馈、清空勾选与搜索（面板保持展开，支持连续
   * 添加）。失败：草稿回滚到本次添加前、勾选保留供重试，错误由块底 saveError 显示。
   */
  const addSelected = async (): Promise<void> => {
    // 四类保存互斥：名称/说明/候选块保存任一在途（含本添加在途）都不得再发请求（UI 禁用 + 守卫双保险）。
    if (roleSaving || !canSave || !hasSavedName || baseId === undefined) return
    const ordered = catalogOptions.filter((option) => catalogSelection.has(option.key))
    const toAdd = ordered.filter(
      (option) => !baseModels.some((candidate) => candidate.provider.trim() === option.providerId.trim() && candidate.model.trim() === option.modelId.trim()),
    )
    if (toAdd.length === 0) {
      setCatalogSelection(new Set())
      setCatalogQuery('')
      return
    }
    const additions = toAdd.map((option) => ({ provider: option.providerId, model: option.modelId }))
    const previousDraft = modelsDraft
    // payload 与新基线同源：持久化基线 + 本次新增，暂存改动不进请求。
    const persistedTarget = [...baseModels, ...additions]
    // 请求绑定发起时的会话：角色 ID + 会话代次；回调核对用（ref 读当前值，不吃闭包快照）。
    const requestEpoch = addBindingRef.current.epoch
    const requestRoleId = baseId
    setModelsSavedNotice(null)
    setModelsDraft([...modelsDraft, ...additions])
    setRoleSaving('add')
    const ok = await props.store.saveRole({ id: baseId, name: baseName, description: baseDesc, models: copyCandidates(persistedTarget) })
    setRoleSaving(false)
    // 回调目标核对：会话代次或角色 ID 变了（换角色/换草稿），本次结果整包弃置——
    // 不更新基线/草稿/勾选/反馈，更不能把旧角色的候选写进新角色。
    if (addBindingRef.current.epoch !== requestEpoch || addBindingRef.current.roleId !== requestRoleId) return
    if (!ok) {
      // 失败回滚：草稿恢复到本次添加前，勾选保留供重试；错误信息由 store.saveError 显示。
      setModelsDraft(previousDraft)
      return
    }
    // 成功：基线推进到「基线 + 本次新增」；草稿已含新增行且保留暂存意图，不动。
    setBaseModels(copyCandidates(persistedTarget))
    setModelsSavedNotice(`已添加并保存 ${toAdd.length} 个候选模型`)
    // 添加后清空勾选与搜索词，但**面板保持展开**：用户点「收起」才收。
    setCatalogSelection(new Set())
    setCatalogQuery('')
  }

  /** 进入某块的编辑态：缓冲从已保存值开始。 */
  const startNameEdit = (): void => {
    setNameDraft(baseName)
    setEditName(true)
  }
  const startDescEdit = (): void => {
    setDescDraft(baseDesc)
    setEditDesc(true)
  }
  const startModelsEdit = (): void => {
    if (modelsAdding) return
    setModelsDraft(copyCandidates(baseModels))
    setEditingIndex(undefined)
    setModelsSavedNotice(null)
    setEditModels(true)
  }

  /** 「取消」：丢弃该块未保存的改动、恢复只读显示值；不动其它块、不发请求。 */
  const cancelName = (): void => {
    setNameDraft(baseName)
    setEditName(false)
  }
  const cancelDesc = (): void => {
    setDescDraft(baseDesc)
    setEditDesc(false)
  }
  const cancelModels = (): void => {
    if (modelsAdding) return
    setModelsDraft(copyCandidates(baseModels))
    setEditingIndex(undefined)
    setCatalogOpen(false)
    setCatalogSelection(new Set())
    setCatalogQuery('')
    setModelsSavedNotice(null)
    setEditModels(false)
  }

  /** 名称块保存：带 id（已有角色）+ 新名 + 当前说明，**不带 models**（服务端保留既有候选）。 */
  const saveName = async (): Promise<void> => {
    if (roleSaving || !canSave) return
    const nextName = nameDraft.trim()
    if (nextName === '') return
    setRoleSaving('name')
    const ok = await props.store.saveRole({
      ...(baseId !== undefined ? { id: baseId } : {}),
      name: nextName,
      description: baseDesc,
    })
    setRoleSaving(false)
    if (!ok) return
    // 保存后按服务端落库结果同步已保存值（名称唯一，按名回查得到那个角色）。
    const role = props.store.get().templates.find((t) => t.name === nextName)
    setSelected(role?.id ?? baseId)
    setBaseId(role?.id ?? baseId)
    setBaseName(role?.name ?? nextName)
    setNameDraft(role?.name ?? nextName)
    if (role !== undefined) {
      setBaseDesc(role.description)
      setBaseModels(copyCandidates(role.models ?? []))
    }
    setEditName(false)
  }

  /** 说明块保存：带 id + 当前名 + 新说明，**不带 models**（服务端保留既有候选）。 */
  const saveDesc = async (): Promise<void> => {
    if (roleSaving || !canSave || !hasSavedName || baseId === undefined) return
    setRoleSaving('desc')
    const ok = await props.store.saveRole({ id: baseId, name: baseName, description: descDraft })
    setRoleSaving(false)
    if (!ok) return
    setBaseDesc(descDraft)
    setEditDesc(false)
  }

  /** 候选块保存：带 id + 当前名 + 当前说明 + 该块编辑后的完整候选列表（暂存的删除/排序在此落盘）。 */
  const saveModels = async (): Promise<void> => {
    // 四类保存互斥：任一保存在途都不得再发第二个请求，两个 POST 乱序会互相覆盖（UI 禁用 + 守卫双保险）。
    if (roleSaving || !canSave || !hasSavedName || baseId === undefined) return
    const models = copyCandidates(modelsDraft)
    setRoleSaving('models')
    const ok = await props.store.saveRole({ id: baseId, name: baseName, description: baseDesc, models })
    setRoleSaving(false)
    if (!ok) return
    setBaseModels(models)
    setEditingIndex(undefined)
    setEditModels(false)
  }

  /** Router 手册保存：写固定名文件，不走 RoleStore。 */
  const savePrompt = async (): Promise<void> => {
    if (state.routerPromptError !== null) return
    const ok = await props.store.saveRouterPrompt(promptDraft)
    if (!ok) return
    setPromptDraft(promptDraft)
    setEditPrompt(false)
  }

  const cancelPrompt = (): void => {
    setPromptDraft(state.routerPrompt)
    setEditPrompt(false)
    props.store.clearSaveRouterPromptError()
  }

  const rows = editModels ? modelsDraft : baseModels

  return (
    <div data-router-collab-roles-tab style={LAYOUT_STYLE}>
      {state.roleProblems.length > 0 ? (
        <div data-router-collab-role-problems style={{ ...ERROR_STYLE, width: '100%' }}>
          <span style={{ flex: 1 }}>
            {state.roleProblems.length} 个角色文件损坏，已跳过（其余角色照常可用）：
            {state.roleProblems.map((p) => `${p.file}（${p.code}）`).join('、')}
          </span>
          <button type="button" data-router-collab-role-problems-retry style={BUTTON_STYLE} onClick={() => { void props.store.refreshRoleProblems() }}>
            重新检查
          </button>
        </div>
      ) : null}
      <aside data-router-collab-role-list style={LIST_STYLE}>
        <button
          type="button"
          data-router-collab-role-item="Router"
          data-router-collab-role-id={ROUTER_SELECTION}
          style={isRouter ? ITEM_SELECTED_STYLE : ITEM_STYLE}
          disabled={roleSaving !== false}
          onClick={() => { select(ROUTER_SELECTION) }}
        >
          <span style={{ display: 'block', fontWeight: 500 }}>Router</span>
          <span style={{ display: 'block', color: '#6b7078', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Router 手册 · 可编辑
          </span>
        </button>
        {state.templates.map((role) => (
          <button
            key={role.id}
            type="button"
            data-router-collab-role-item={role.name}
            data-router-collab-role-id={role.id}
            style={role.id === selected ? ITEM_SELECTED_STYLE : ITEM_STYLE}
            disabled={roleSaving !== false}
            onClick={() => { select(role.id) }}
          >
            <span style={{ display: 'block', fontWeight: 500 }}>{role.name}</span>
            {role.description !== '' ? (
              <span style={{ display: 'block', color: '#6b7078', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {role.description.slice(0, 40)}
              </span>
            ) : null}
          </button>
        ))}
        {isNew ? (
          <div data-router-collab-role-item="__draft__" style={{ ...ITEM_SELECTED_STYLE, cursor: 'default' }}>
            <span style={{ display: 'block', fontWeight: 500 }}>{nameDraft.trim() === '' ? '新角色（未保存）' : `${nameDraft.trim()}（未保存）`}</span>
          </div>
        ) : null}
        <button type="button" data-router-collab-role-new style={NEW_BUTTON_STYLE} disabled={roleSaving !== false} onClick={() => { select(NEW_SELECTION, true) }}>
          ＋ 新建角色
        </button>
      </aside>
      <section data-router-collab-role-editor style={EDITOR_STYLE}>
        {selected === undefined ? (
          <div style={{ fontSize: 12, color: '#6b7078' }}>在左侧选择一个角色查看，或新建角色。</div>
        ) : isRouter ? (
          <div data-router-collab-router-prompt-block style={BLOCK_STYLE}>
            <div style={BLOCK_HEAD_STYLE}>
              <span style={{ flex: 1 }}>Router 手册（固定名文件，可直接编辑）</span>
              {editPrompt ? (
                <>
                  {promptDraft !== state.routerPrompt ? <span data-router-collab-router-prompt-dirty style={DIRTY_STYLE}>未保存</span> : null}
                  <button
                    type="button"
                    data-router-collab-router-prompt-save
                    style={PRIMARY_BUTTON_STYLE}
                    disabled={state.routerPromptError !== null || promptDraft.trim() === ''}
                    onClick={() => { void savePrompt() }}
                  >
                    保存
                  </button>
                  <button type="button" data-router-collab-router-prompt-cancel style={BUTTON_STYLE} onClick={cancelPrompt}>
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  data-router-collab-router-prompt-edit
                  style={SMALL_BUTTON_STYLE}
                  onClick={() => { setPromptDraft(state.routerPrompt); setEditPrompt(true); props.store.clearSaveRouterPromptError() }}
                >
                  编辑
                </button>
              )}
            </div>
            {editPrompt ? (
              <textarea
                data-router-collab-router-prompt
                style={TEXTAREA_STYLE}
                value={promptDraft}
                onChange={(event) => { setPromptDraft(event.target.value) }}
              />
            ) : (
              <div data-router-collab-router-prompt-text style={READONLY_TEXT_STYLE}>
                {state.routerPrompt === '' ? '（未加载）' : state.routerPrompt}
              </div>
            )}
            <div style={HINT_STYLE}>保存写回固定名文件，下一轮组装即生效。</div>
            {state.routerPromptError !== null ? (
              <div data-router-collab-router-prompt-error style={{ ...ERROR_STYLE, marginTop: 10 }} role="alert">
                <span style={{ flex: 1 }}>{state.routerPromptError}</span>
                <button type="button" data-router-collab-router-prompt-retry style={BUTTON_STYLE} onClick={() => { void props.store.refreshRouterPrompt() }}>
                  重试
                </button>
              </div>
            ) : null}
            {state.saveRouterPromptError !== null ? (
              <div data-router-collab-router-prompt-save-error style={{ ...ERROR_STYLE, marginTop: 10 }} role="alert">
                {state.saveRouterPromptError}
              </div>
            ) : null}
          </div>
        ) : (
          <>
            {/* ---- 名称块 ---- */}
            <div data-router-collab-role-name-block style={BLOCK_STYLE}>
              <div style={BLOCK_HEAD_STYLE}>
                <span style={{ flex: 1 }}>角色名称</span>
                {editName ? (
                  <>
                    {nameDirty ? <span data-router-collab-role-name-dirty style={DIRTY_STYLE}>未保存</span> : null}
                    <button
                      type="button"
                      data-router-collab-role-name-save
                      style={PRIMARY_BUTTON_STYLE}
                      disabled={roleSaving !== false || !canSave || nameDraft.trim() === ''}
                      onClick={() => { void saveName() }}
                    >
                      保存
                    </button>
                    <button type="button" data-router-collab-role-name-cancel style={BUTTON_STYLE} onClick={cancelName}>
                      取消
                    </button>
                  </>
                ) : (
                  <button type="button" data-router-collab-role-name-edit style={SMALL_BUTTON_STYLE} onClick={startNameEdit}>
                    编辑
                  </button>
                )}
              </div>
              {editName ? (
                <input
                  data-router-collab-role-name
                  style={INPUT_STYLE}
                  placeholder="角色名称（必填；同名保存即更新）"
                  value={nameDraft}
                  onChange={(event) => { setNameDraft(event.target.value) }}
                />
              ) : (
                <div data-router-collab-role-name-text style={READONLY_TEXT_STYLE}>
                  {baseName === '' ? '（未命名，点「编辑」起名）' : baseName}
                </div>
              )}
              <div style={HINT_STYLE}>
                {baseId === undefined
                  ? '（新角色）先在名称块保存名字，才能保存说明与候选。'
                  : `角色名：${baseName}（文件 ${baseId}.md，可直接手工编辑）`}
              </div>
            </div>

            {/* ---- 职责说明块 ---- */}
            <div data-router-collab-role-desc-block style={BLOCK_STYLE}>
              <div style={BLOCK_HEAD_STYLE}>
                <span style={{ flex: 1 }}>职责说明（派发时注入子会话初始指令）</span>
                {editDesc ? (
                  <>
                    {descDirty ? <span data-router-collab-role-desc-dirty style={DIRTY_STYLE}>未保存</span> : null}
                    <button
                      type="button"
                      data-router-collab-role-desc-save
                      style={PRIMARY_BUTTON_STYLE}
                      disabled={roleSaving !== false || !canSave || !hasSavedName}
                      onClick={() => { void saveDesc() }}
                    >
                      保存
                    </button>
                    <button type="button" data-router-collab-role-desc-cancel style={BUTTON_STYLE} onClick={cancelDesc}>
                      取消
                    </button>
                  </>
                ) : (
                  <button type="button" data-router-collab-role-desc-edit style={SMALL_BUTTON_STYLE} onClick={startDescEdit}>
                    编辑
                  </button>
                )}
              </div>
              {editDesc ? (
                <textarea
                  data-router-collab-role-desc
                  style={TEXTAREA_STYLE}
                  placeholder="职责说明：做什么、报告给谁、边界是什么。支持多行，可直接手工编辑同名 md 文件。"
                  value={descDraft}
                  onChange={(event) => { setDescDraft(event.target.value) }}
                />
              ) : (
                <div data-router-collab-role-desc-text style={READONLY_TEXT_STYLE}>
                  {baseDesc === '' ? '（未填写）' : baseDesc}
                </div>
              )}
            </div>

            {/* ---- 候选模型块 ---- */}
            <div data-router-collab-role-models style={MODELS_BOX_STYLE}>
              <div style={BLOCK_HEAD_STYLE}>
                <span style={{ flex: 1 }}>候选模型</span>
                {editModels ? (
                  <>
                    {modelsDirty ? <span data-router-collab-role-models-dirty style={DIRTY_STYLE}>未保存</span> : null}
                    <button
                      type="button"
                      data-router-collab-role-models-save
                      style={PRIMARY_BUTTON_STYLE}
                      disabled={roleSaving !== false || !canSave || !hasSavedName}
                      onClick={() => { void saveModels() }}
                    >
                      保存
                    </button>
                    <button type="button" data-router-collab-role-models-cancel style={BUTTON_STYLE} disabled={modelsAdding} onClick={cancelModels}>
                      取消
                    </button>
                  </>
                ) : (
                  <button type="button" data-router-collab-role-models-edit style={SMALL_BUTTON_STYLE} onClick={startModelsEdit}>
                    编辑
                  </button>
                )}
              </div>
              {rows.length === 0 ? (
                <div style={{ fontSize: 12, color: '#6b7078' }}>（未配置候选模型）</div>
              ) : (
                rows.map((candidate, index) => {
                  const isEditing = editModels && editingIndex === index
                  return (
                    <div key={index} data-router-collab-model-row style={ROW_STYLE}>
                      {isEditing ? (
                        <>
                          <input
                            data-router-collab-model-provider
                            style={{ ...INPUT_STYLE, flex: 1, minWidth: 0 }}
                            placeholder="provider"
                            aria-label={`候选 ${index + 1} provider`}
                            value={candidate.provider}
                            onChange={(event) => { patchModel(index, { provider: event.target.value }) }}
                          />
                          <input
                            data-router-collab-model-model
                            style={{ ...INPUT_STYLE, flex: 1, minWidth: 0 }}
                            placeholder="model"
                            aria-label={`候选 ${index + 1} model`}
                            value={candidate.model}
                            onChange={(event) => { patchModel(index, { model: event.target.value }) }}
                          />
                        </>
                      ) : (
                        <span data-router-collab-model-text style={{ flex: 1, minWidth: 0, fontSize: 12, overflowWrap: 'anywhere' }}>
                          {resolveModelLabel(candidate, state.modelCatalog)}
                        </span>
                      )}
                      {editModels ? (
                        <span style={{ display: 'inline-flex', gap: 4, flexShrink: 0 }}>
                          <button type="button" data-router-collab-model-up style={SMALL_BUTTON_STYLE} disabled={modelsAdding || index === 0} onClick={() => { moveModel(index, -1) }}>上移</button>
                          <button type="button" data-router-collab-model-down style={SMALL_BUTTON_STYLE} disabled={modelsAdding || index === rows.length - 1} onClick={() => { moveModel(index, 1) }}>下移</button>
                          <button type="button" data-router-collab-model-delete style={SMALL_BUTTON_STYLE} disabled={modelsAdding} onClick={() => { deleteModel(index) }}>删除</button>
                          <button type="button" data-router-collab-model-edit style={SMALL_BUTTON_STYLE} disabled={modelsAdding} onClick={() => { toggleEdit(index) }}>
                            {isEditing ? '收起' : '编辑'}
                          </button>
                        </span>
                      ) : null}
                    </div>
                  )
                })
              )}
              {editModels ? (
                <>
                  <div style={ROW_STYLE}>
                    <button
                      type="button"
                      data-router-collab-catalog-open
                      style={SMALL_BUTTON_STYLE}
                      onClick={toggleCatalog}
                    >
                      添加模型
                    </button>
                  </div>
                  {catalogOpen ? (
                    <div data-router-collab-catalog-panel style={CATALOG_STYLE}>
                      <div style={{ fontSize: 12, marginBottom: 6 }}>从清单添加（搜索 provider / model 的名称或 ID）</div>
                      <input
                        data-router-collab-catalog-query
                        style={INPUT_STYLE}
                        placeholder="搜索 provider / model"
                        aria-label="搜索清单"
                        value={catalogQuery}
                        onChange={(event) => { setCatalogQuery(event.target.value) }}
                      />
                      {state.modelCatalog.unavailable ? (
                        <div data-router-collab-catalog-status role="status" style={CATALOG_STATUS_STYLE}>清单不可用</div>
                      ) : catalogOptions.length === 0 ? (
                        <div data-router-collab-catalog-status role="status" style={CATALOG_STATUS_STYLE}>清单为空</div>
                      ) : totalFiltered === 0 ? (
                        <div data-router-collab-catalog-status role="status" style={CATALOG_STATUS_STYLE}>无匹配</div>
                      ) : (
                        <div data-router-collab-catalog-results style={CATALOG_RESULTS_STYLE}>
                          {catalogGroups.map((group) => (
                            <div key={group.providerId} data-router-collab-catalog-group data-router-collab-catalog-provider={group.providerId}>
                              <div style={{ padding: '6px 8px', fontWeight: 500, fontSize: 12, background: 'var(--dsw-alias-bg-l2, #f5f7fa)', borderBottom: '1px solid var(--dsh-alias-border-l2, #e4e7ec)' }}>
                                {group.providerName}
                                <span style={{ color: '#6b7078', fontWeight: 400 }}>（{group.providerId}）</span>
                                <span style={{ color: '#6b7078', fontWeight: 400 }}> · {group.total} 个模型</span>
                                {group.options.length < group.total ? (
                                  <span style={{ color: '#6b7078', fontWeight: 400 }}> · {group.options.length} 个匹配</span>
                                ) : null}
                              </div>
                              {group.options.map((option) => {
                                const isAdded = addedKeys.has(candidateKey(option.providerId, option.modelId))
                                return (
                                  <label
                                    key={option.key}
                                    data-router-collab-catalog-option
                                    data-router-collab-catalog-model={option.modelId}
                                    style={{ ...CATALOG_OPTION_STYLE, cursor: isAdded ? 'default' : 'pointer' }}
                                  >
                                    <input
                                      type="checkbox"
                                      data-router-collab-catalog-checkbox
                                      checked={catalogSelection.has(option.key)}
                                      disabled={isAdded}
                                      onChange={() => {
                                        setCatalogSelection((prev) => {
                                          const next = new Set(prev)
                                          if (next.has(option.key)) next.delete(option.key)
                                          else next.add(option.key)
                                          return next
                                        })
                                      }}
                                    />
                                    <span style={{ fontSize: 12 }}>
                                      <span style={{ fontWeight: 500 }}>{option.modelName}</span>
                                      <span style={{ color: '#6b7078' }}>（{option.modelId}）</span>
                                    </span>
                                    {isAdded ? (
                                      <span data-router-collab-catalog-added style={{ marginLeft: 'auto', fontSize: 12, color: '#6b7078' }}>已加入</span>
                                    ) : null}
                                  </label>
                                )
                              })}
                            </div>
                          ))}
                        </div>
                      )}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginTop: 6 }}>
                        <button
                          type="button"
                          data-router-collab-catalog-add
                          style={SMALL_BUTTON_STYLE}
                          disabled={roleSaving !== false || catalogSelection.size === 0 || !canSave || !hasSavedName}
                          onClick={() => { void addSelected() }}
                        >
                          {modelsAdding ? '保存中…' : `添加所选（${catalogSelection.size}）`}
                        </button>
                        <button
                          type="button"
                          data-router-collab-catalog-clear
                          style={SMALL_BUTTON_STYLE}
                          disabled={catalogSelection.size === 0}
                          onClick={() => { setCatalogSelection(new Set()) }}
                        >
                          清空选择
                        </button>
                        <button
                          type="button"
                          data-router-collab-catalog-close
                          style={SMALL_BUTTON_STYLE}
                          onClick={closeCatalog}
                        >
                          收起
                        </button>
                      </div>
                      {modelsSavedNotice !== null ? (
                        <div data-router-collab-catalog-saved role="status" style={SAVED_NOTICE_STYLE}>{modelsSavedNotice}</div>
                      ) : null}
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
            {state.rolesError !== null ? (
              <div data-router-collab-roles-error style={{ ...ERROR_STYLE, marginTop: 10 }} role="alert">
                <span style={{ flex: 1 }}>{state.rolesError}</span>
                <button type="button" data-router-collab-roles-retry style={BUTTON_STYLE} onClick={() => { void props.store.refreshRoles() }}>
                  重试
                </button>
              </div>
            ) : null}
            {state.saveError !== null ? (
              <div data-router-collab-role-error style={{ ...ERROR_STYLE, marginTop: 10 }} role="alert">
                {state.saveError}
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  )
}
