import { useMemo, useState, type FormEvent } from 'react';
import type { DeskApp } from './desk-types';
import { Icon, Surface } from './blue-ui';
import { AtelierSelect } from './AtelierSelect';
import {
  PROMPT_CATEGORIES,
  extractTemplateVariables,
  listAllPromptTemplates,
  loadCustomPromptTemplates,
  renderPromptTemplate,
  saveCustomPromptTemplates,
  type PromptTemplate,
} from './prompt-templates';

function defaultContextValues(app: DeskApp): Record<string, string> {
  const s = app.session;
  const w = app.workspace;
  const h = app.harnesses.find((item) => item.id === s?.harnessId);
  return {
    workspace: w?.name ?? '当前项目',
    branch: s?.worktreeBranch ?? w?.gitBranch ?? 'main',
    engine: h?.displayName ?? s?.harnessId ?? '',
    session: s?.title ?? '',
  };
}

export function PromptLibrary({
  app,
  mode = 'page',
  onInsert,
}: {
  app: DeskApp;
  mode?: 'page' | 'picker';
  onInsert?: (rendered: string, templateTitle: string) => void;
}) {
  const [templates, setTemplates] = useState<PromptTemplate[]>(() => listAllPromptTemplates());
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<'all' | PromptTemplate['category']>('all');
  const [selected, setSelected] = useState<PromptTemplate | null>(null);
  const [varValues, setVarValues] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<'new' | PromptTemplate | null>(null);
  const [formTitle, setFormTitle] = useState('');
  const [formCategory, setFormCategory] = useState<PromptTemplate['category']>('custom');
  const [formDesc, setFormDesc] = useState('');
  const [formBody, setFormBody] = useState('');

  const ctxDefaults = useMemo(() => defaultContextValues(app), [app]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return templates.filter((item) => {
      if (category !== 'all' && item.category !== category) return false;
      if (!q) return true;
      return [item.title, item.description, item.body].join(' ').toLowerCase().includes(q);
    });
  }, [templates, query, category]);

  const openUse = (tpl: PromptTemplate) => {
    const vars = extractTemplateVariables(tpl.body);
    if (vars.length === 0) {
      deliverText(tpl.body, tpl.title);
      return;
    }
    const prefill: Record<string, string> = {};
    for (const key of vars) {
      prefill[key] = ctxDefaults[key] ?? '';
    }
    setVarValues(prefill);
    setSelected(tpl);
  };

  const deliverText = (rendered: string, title: string) => {
    if (onInsert) {
      onInsert(rendered, title);
      setSelected(null);
      return;
    }
    if (app.session && app.session.status !== 'archived' && app.session.importMode !== 'mirror') {
      app.appendDraft(rendered);
      app.notify(`已将模板「${title}」带入当前会话草稿`, 'ok');
      app.openSession(app.session.id);
    } else {
      void navigator.clipboard?.writeText(rendered).then(
        () => app.notify(`已复制模板「${title}」到剪贴板`, 'ok'),
        () => app.notify('当前没有可写入的活动会话草稿', 'error'),
      );
    }
    setSelected(null);
  };

  const startNew = () => {
    setFormTitle('');
    setFormCategory('custom');
    setFormDesc('');
    setFormBody('');
    setEditing('new');
    setSelected(null);
  };

  const startEdit = (tpl: PromptTemplate) => {
    setFormTitle(tpl.title);
    setFormCategory(tpl.category);
    setFormDesc(tpl.description);
    setFormBody(tpl.body);
    setEditing(tpl);
    setSelected(null);
  };

  const saveForm = (e: FormEvent) => {
    e.preventDefault();
    const title = formTitle.trim();
    const body = formBody.trim();
    if (!title || !body) return;
    const custom = loadCustomPromptTemplates();
    const now = Date.now();
    let nextCustom: PromptTemplate[];
    if (editing && editing !== 'new' && !editing.builtin) {
      nextCustom = custom.map((item) =>
        item.id === editing.id
          ? { ...item, title, category: formCategory, description: formDesc.trim() || '自定义工作流模板', body, updatedAt: now }
          : item,
      );
    } else {
      const created: PromptTemplate = {
        id: 'tpl-' + crypto.randomUUID().slice(0, 8),
        title,
        category: formCategory,
        description: formDesc.trim() || '自定义工作流模板',
        body,
        updatedAt: now,
      };
      nextCustom = [created, ...custom];
    }
    if (saveCustomPromptTemplates(nextCustom)) {
      setTemplates(listAllPromptTemplates());
      setEditing(null);
      app.notify(`已保存模板「${title}」`, 'ok');
    } else {
      app.notify('无法保存模板到本地存储', 'error');
    }
  };

  const removeTemplate = async (tpl: PromptTemplate) => {
    if (tpl.builtin) return;
    if (!(await app.confirm('删除提示词模板', `确定删除自定义模板「${tpl.title}」？`))) return;
    const custom = loadCustomPromptTemplates().filter((item) => item.id !== tpl.id);
    if (saveCustomPromptTemplates(custom)) {
      setTemplates(listAllPromptTemplates());
      if (selected?.id === tpl.id) setSelected(null);
      app.notify('已删除模板', 'ok');
    }
  };

  const exportTemplates = () => {
    const custom = loadCustomPromptTemplates();
    const blob = new Blob([JSON.stringify(custom, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `harnessmate-prompt-templates-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    app.notify(`已导出 ${custom.length} 条自定义模板`, 'ok');
  };

  const categoryLabel = (c: PromptTemplate['category']) =>
    PROMPT_CATEGORIES.find(([k]) => k === c)?.[1] ?? c;

  const activeVars = selected ? extractTemplateVariables(selected.body) : [];
  const renderedPreview = selected ? renderPromptTemplate(selected.body, varValues) : '';

  return (
    <div className="stack" style={{ gap: 14 }}>
      <div className="filters" style={{ gap: 8 }}>
        <label className="search" style={{ maxWidth: 320 }}>
          <Icon name="search" size={14} />
          <input
            type="search"
            aria-label="搜索提示词模板"
            placeholder="按标题、说明或正文搜索模板…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div className="engine-filter-bar" role="group" aria-label="按分类筛选模板" style={{ marginBottom: 0 }}>
          <button type="button" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>
            全部 {templates.length}
          </button>
          {PROMPT_CATEGORIES.map(([key, label]) => (
            <button key={key} type="button" aria-pressed={category === key} onClick={() => setCategory(key)}>
              {label}
            </button>
          ))}
        </div>
        {mode === 'page' && (
          <div className="flex" style={{ gap: 6, marginLeft: 'auto' }}>
            <button type="button" className="btn primary" onClick={startNew}>
              <Icon name="plus" size={13} />
              新建模板
            </button>
            <button type="button" className="btn subtle" onClick={exportTemplates}>
              <Icon name="download" size={13} />
              导出自定义
            </button>
          </div>
        )}
      </div>

      {editing && (
        <Surface title={editing === 'new' ? '新建自定义模板' : `编辑模板：${editing.title}`}>
          <form className="detail-form" onSubmit={saveForm}>
            <div className="flex" style={{ gap: 10, flexWrap: 'wrap' }}>
              <label className="field" style={{ flex: '2 1 220px' }}>
                模板名称
                <input
                  required
                  maxLength={80}
                  placeholder="例如：API 接口兼容性检查"
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                />
              </label>
              <label className="field" style={{ flex: '1 1 140px' }}>
                分类
                <AtelierSelect
                  value={formCategory}
                  onChange={(e) => setFormCategory(e.target.value as PromptTemplate['category'])}
                >
                  {PROMPT_CATEGORIES.map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </AtelierSelect>
              </label>
            </div>
            <label className="field">
              一句话说明
              <input
                maxLength={160}
                placeholder="简要说明适用场景"
                value={formDesc}
                onChange={(e) => setFormDesc(e.target.value)}
              />
            </label>
            <label className="field">
              模板正文（支持 {'{{workspace}}'}、{'{{branch}}'}、{'{{target}}'} 等动态变量）
              <textarea
                required
                rows={5}
                maxLength={8000}
                placeholder="输入提示词正文，可用 {{变量名}} 标记待填字段…"
                value={formBody}
                onChange={(e) => setFormBody(e.target.value)}
              />
            </label>
            <div className="flex" style={{ gap: 8 }}>
              <button type="submit" className="btn primary" disabled={!formTitle.trim() || !formBody.trim()}>
                保存模板
              </button>
              <button type="button" className="btn subtle" onClick={() => setEditing(null)}>
                取消
              </button>
            </div>
          </form>
        </Surface>
      )}

      {selected && (
        <Surface title={`填充变量 · ${selected.title}`}>
          <div className="stack" style={{ gap: 10 }}>
            <div className="flex" style={{ gap: 10, flexWrap: 'wrap' }}>
              {activeVars.map((v) => (
                <label key={v} className="field" style={{ flex: '1 1 200px' }}>
                  <span>{`{{${v}}}`}</span>
                  <input
                    value={varValues[v] ?? ''}
                    placeholder={`填写 ${v}`}
                    onChange={(e) => setVarValues((prev) => ({ ...prev, [v]: e.target.value }))}
                  />
                </label>
              ))}
            </div>
            <pre className="preview-code" aria-label="渲染后的提示词预览">
              {renderedPreview}
            </pre>
            <div className="flex" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn primary"
                onClick={() => deliverText(renderedPreview, selected.title)}
              >
                <Icon name="send" size={13} />
                {onInsert ? '带入当前输入框' : app.session ? '带入当前会话草稿' : '复制到剪贴板'}
              </button>
              <button type="button" className="btn subtle" onClick={() => setSelected(null)}>
                返回模板列表
              </button>
            </div>
          </div>
        </Surface>
      )}

      <div className="tile-grid" style={mode === 'picker' ? { gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' } : undefined}>
        {filtered.length > 0 ? (
          filtered.map((tpl) => {
            const vars = extractTemplateVariables(tpl.body);
            return (
              <article key={tpl.id} className="panel-card" style={{ display: 'flex', flexDirection: 'column', gap: 8, margin: 0 }}>
                <div className="cardtop" style={{ marginBottom: 0 }}>
                  <h3 style={{ fontSize: 13.5 }}>{tpl.title}</h3>
                  <span className="badge">{categoryLabel(tpl.category)}</span>
                </div>
                <p className="meta" style={{ lineHeight: 1.5, flex: 1 }}>
                  {tpl.description}
                </p>
                {vars.length > 0 && (
                  <div className="flex" style={{ gap: 4, flexWrap: 'wrap' }}>
                    {vars.map((v) => (
                      <code key={v} style={{ fontSize: 11, padding: '1px 5px', borderRadius: 4, background: 'var(--soft)' }}>
                        {`{{${v}}}`}
                      </code>
                    ))}
                  </div>
                )}
                <div className="flex" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                  <button type="button" className="btn primary" onClick={() => openUse(tpl)}>
                    {vars.length > 0 ? '填参使用' : '直接带入'}
                  </button>
                  {mode === 'page' && !tpl.builtin && (
                    <>
                      <button type="button" className="btn subtle" onClick={() => startEdit(tpl)}>
                        编辑
                      </button>
                      <button type="button" className="btn subtle" onClick={() => void removeTemplate(tpl)}>
                        删除
                      </button>
                    </>
                  )}
                  {mode === 'page' && tpl.builtin && (
                    <button
                      type="button"
                      className="btn subtle"
                      onClick={() => {
                        setFormTitle(`${tpl.title}（副本）`);
                        setFormCategory(tpl.category);
                        setFormDesc(tpl.description);
                        setFormBody(tpl.body);
                        setEditing('new');
                      }}
                    >
                      复制改写
                    </button>
                  )}
                </div>
              </article>
            );
          })
        ) : (
          <div className="empty" style={{ gridColumn: '1 / -1' }}>
            <h3>没有匹配的提示词模板</h3>
            <p>尝试更换关键词、切换分类，或点击「新建模板」创建专属工作流。</p>
          </div>
        )}
      </div>
    </div>
  );
}
