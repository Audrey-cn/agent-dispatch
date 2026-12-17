import { CircleCheck as Positive, ExternalLink, Zap } from 'lucide-react';
import { Prompt } from '../Workspace';
import type { SearchModalState } from './shared';

export function SearchReportModal({
  zh,
  searchModal,
  onClose,
  testingSearch,
  handleTestSearch,
}: {
  zh: boolean;
  searchModal: SearchModalState;
  onClose: () => void;
  testingSearch: boolean;
  handleTestSearch: () => Promise<void>;
}) {
  return (
    <Prompt title={zh ? '搜索测试结果' : 'Search test results'} close={onClose}>
      <div className="cap-search-report">
          {searchModal.error || !searchModal.result?.ok ? (
            <div className="drift-alert" style={{ fontSize: 12.5 }}>
              <strong>{zh ? '测试未通过：' : 'Test failed: '}</strong>
              <span>{searchModal.error || searchModal.result?.fallbackNotes.join('; ') || (zh ? '未返回有效结果，请检查网络和所选搜索服务。' : 'No results returned.')}</span>
            </div>
          ) : (() => {
            const res = searchModal.result!;
            return (
              <>
                <div className="cap-report-summary">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ color: 'var(--ok)', fontSize: 13 }}>
                      <Positive size={15} aria-hidden="true"/> {zh ? `连通通过 · 命中 ${res.results.length} 条实时结果` : `Connected · ${res.results.length} live results`}
                    </strong>
                  </div>
                  <div className="muted tabular-nums" style={{ fontSize: 11.5, marginTop: 6 }}>
                    {zh ? `当前引擎：${res.provider} · 耗时 ${res.elapsedMs}ms · 查询词「${res.query}」` : `Engine: ${res.provider} · ${res.elapsedMs}ms`}
                  </div>
                </div>

                <div style={{ display: 'grid', alignContent: 'start', gap: 8, minHeight: 140, maxHeight: 'min(300px, 42vh)', overflowY: 'auto' }}>
                  {res.results.slice(0, 5).map((item, idx) => (
                    <div key={idx} className="cap-result-item">
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <strong style={{ fontSize: 12 }}>[{idx + 1}] {item.title}</strong>
                        <a href={item.url} target="_blank" rel="noreferrer" className="ext-pill" style={{ flex: 'none' }}>
                          <span>{zh ? '打开' : 'Open'}</span>
                          <ExternalLink size={10} />
                        </a>
                      </div>
                      <div className="muted" style={{ fontSize: 11, marginTop: 2, wordBreak: 'break-all' }}>{item.url}</div>
                      {item.snippet && <div style={{ fontSize: 11.5, marginTop: 4, lineHeight: 1.5, opacity: 0.9 }}>{item.snippet}</div>}
                    </div>
                  ))}
                </div>
              </>
            );
          })()}
      </div>
      <div className="cap-report-actions">
          <button type="button" className="secondary-button" disabled={testingSearch} onClick={() => void handleTestSearch()}>
            <Zap size={13} />
            <span>{zh ? '再测一次' : 'Re-test'}</span>
          </button>
          <button type="button" className="primary-button" onClick={onClose}>
            {zh ? '完成' : 'Done'}
          </button>
      </div>
    </Prompt>
  );
}
