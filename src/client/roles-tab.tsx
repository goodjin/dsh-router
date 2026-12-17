/**
 * 角色标签页（左列表 + 右侧**分块独立编辑**）。
 *
 * 左侧：角色列表（名称 + 职责预览）+「新建角色」入口；新建即在列表里出现一条
 * 未保存草稿项并在右侧打开空编辑器。右侧两块各自独立：
 *   1. 角色名称　2. 职责说明
 * 两块**默认只读**（不渲染任何可编辑控件）；每块点自己的「编辑」才出现该块的输入，
 * 编辑态里只有该块自己的「保存」「取消」。**页面上没有任何统一保存按钮**。
 * （候选模型块已退役：派发按「能力级别」选模型，角色不再带候选。）
 *
 * 分块保存的请求体（POST /roles 的形状）：
 *   - 名称块保存：id（已有角色）+ name（新名）+ 当前说明文字。
 *   - 说明块保存：id（已有角色）+ name（当前名）+ 新说明。
 * 角色按**稳定 ID** 定位（文件名 = ID）：改名只改文件内容、文件路径不动，不会多出角色。
 *
 * **保存互斥**：名称保存与说明保存经共享在途锁互斥——任一在途（「保存中…」）期间，
 * 另一个保存连同切换角色（含 Router/新建）都被禁用且函数守卫直接返回（双保险），
 * 后落盘的请求不会带着过期的名/说明快照把盘上已保存的值写回旧值。
 *
 * 「取消」丢弃该块未保存的改动、恢复该块只读显示值，不动其它块、不发请求。
 * 未保存提示按块给（块内「未保存」），没有全局提示。
 * 与模型共享同一 RoleStore；任一块保存成功后照旧刷新角色列表。
 */

import { useEffect, useSyncExternalStore, useState, type CSSProperties, type ReactNode } from 'react'

import type { CollaborationState, CollaborationStore } from './collaboration-store.ts'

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
  border: '1px solid var(--dsw-alias-border-l2, #e4e7ec)',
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

/** 每一块（名称 / 说明）自己的盒子：同一套视觉语言（边框 / 圆角 / 内边距）。 */
const BLOCK_STYLE: CSSProperties = {
  marginBottom: 12,
  padding: 10,
  borderRadius: 6,
  border: '1px solid var(--dsh-alias-border-l2, #d0d4dd)',
  background: 'var(--dsw-alias-bg-l1, #fff)',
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

const NEW_SELECTION = '__new__'
const ROUTER_SELECTION = '__router__'

/** 角色标签页：左列表右编辑，两块各自只读/编辑/保存。 */
export function RolesTab(props: { store: CollaborationStore }): ReactNode {
  const state = useSyncExternalStoreSafe(props.store)
  // 默认收起编辑器：进入页面/切到本标签时不选中任何角色，右侧只显示引导占位。
  // selected 是**角色 ID**（新建草稿用 NEW_SELECTION）：改名后 ID 不变，编辑不孤儿化。
  const [selected, setSelected] = useState<string | undefined>(undefined)
  // 已保存角色的 ID（新建草稿还没有 ID；名称块首次保存后由服务端派生）。
  const [baseId, setBaseId] = useState<string | undefined>(undefined)
  // 两块各自的「已保存值」：只读显示与脏判定的基准。
  const [baseName, setBaseName] = useState('')
  const [baseDesc, setBaseDesc] = useState('')
  // 两块各自的编辑缓冲：只在该块处于编辑态时有效。
  const [nameDraft, setNameDraft] = useState('')
  const [descDraft, setDescDraft] = useState('')
  // 每块独立进入/退出编辑态。
  const [editName, setEditName] = useState(false)
  const [editDesc, setEditDesc] = useState(false)
  // 共享的「任一块保存在途」锁：名称保存/说明保存互斥——防止后落盘的请求带着
  // 过期名/说明快照把盘上已保存的值写回旧值。
  const [roleSaving, setRoleSaving] = useState<false | 'name' | 'desc'>(false)
  // Router 手册（固定名文件）：单独一块编辑，不走 RoleStore。
  const [promptDraft, setPromptDraft] = useState('')
  const [editPrompt, setEditPrompt] = useState(false)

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

  /** 选中角色（按 ID）或新建草稿：两块都回到只读，缓冲对齐到已保存值。 */
  const select = (roleId: string | undefined, isDraft = false): void => {
    // 任一保存在途不得切换角色：回调绑定的会话现场（基线/草稿）不能被换走（UI 禁用 + 守卫双保险）。
    if (roleSaving) return
    setSelected(roleId)
    setEditName(false)
    setEditDesc(false)
    setEditPrompt(false)
    if (roleId === ROUTER_SELECTION) {
      setBaseId(undefined)
      setBaseName('')
      setBaseDesc('')
      setNameDraft('')
      setDescDraft('')
      setPromptDraft(props.store.get().routerPrompt)
      return
    }
    if (roleId === undefined || isDraft) {
      setBaseId(undefined)
      setBaseName('')
      setBaseDesc('')
      setNameDraft('')
      setDescDraft('')
      return
    }
    // 读 store 当前值而非渲染快照：保存成功后的回调里快照还是旧列表。
    const role = props.store.get().templates.find((t) => t.id === roleId)
    const nextId = role?.id ?? roleId
    const nextName = role?.name ?? ''
    const nextDesc = role?.description ?? ''
    setBaseId(nextId)
    setBaseName(nextName)
    setBaseDesc(nextDesc)
    setNameDraft(nextName)
    setDescDraft(nextDesc)
  }

  const isNew = selected === NEW_SELECTION
  const isRouter = selected === ROUTER_SELECTION
  const rolesError = state.rolesError
  /** 角色列表读取失败时不让保存：避免把加载失败当成空内容写回去。 */
  const canSave = rolesError === null
  /** 角色还没落库（新建草稿）时，说明块无从保存（服务端按 ID 更新）。 */
  const hasSavedName = baseId !== undefined

  const nameDirty = nameDraft.trim() !== baseName
  const descDirty = descDraft !== baseDesc

  /** 进入某块的编辑态：缓冲从已保存值开始。 */
  const startNameEdit = (): void => {
    setNameDraft(baseName)
    setEditName(true)
  }
  const startDescEdit = (): void => {
    setDescDraft(baseDesc)
    setEditDesc(true)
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

  /** 名称块保存：带 id（已有角色）+ 新名 + 当前说明。 */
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
    if (role !== undefined) setBaseDesc(role.description)
    setEditName(false)
  }

  /** 说明块保存：带 id + 当前名 + 新说明。 */
  const saveDesc = async (): Promise<void> => {
    if (roleSaving || !canSave || !hasSavedName || baseId === undefined) return
    setRoleSaving('desc')
    const ok = await props.store.saveRole({ id: baseId, name: baseName, description: descDraft })
    setRoleSaving(false)
    if (!ok) return
    setBaseDesc(descDraft)
    setEditDesc(false)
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
                  ? '（新角色）先在名称块保存名字，才能保存说明。'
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

function useSyncExternalStoreSafe(store: CollaborationStore): CollaborationState {
  return useSyncExternalStore(store.subscribe, store.get)
}
