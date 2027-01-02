import { useApi } from '../../api.ts';
import { fmt } from '../../format.ts';
import { Empty, Loading } from '../../ui.tsx';

export function BatchesTab() {
  const { data, error, refetch } = useApi('/import/batches');
  if (!data) return <Loading error={error} retry={refetch} />;
  const rows: any[] = data.rows ?? [];

  return (
    <section className="panel stack">
      <header>
        <h2>最近导入记录（最多 20 条）</h2>
      </header>
      {!rows.length ? (
        <Empty>还没有导入记录。</Empty>
      ) : (
        <div className="table-box">
          <table className="cards">
            <thead>
              <tr>
                <th>时间</th>
                <th>文件名</th>
                <th>操作人</th>
                <th>模式</th>
                <th>新建</th>
                <th>更新</th>
                <th>未变</th>
                <th>已改跳过</th>
                <th>跳过</th>
                <th>失败</th>
                <th>校验码</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((b) => (
                <tr key={b.id}>
                  <td className="num">{fmt(b.createdAt)}</td>
                  <td data-l="文件名">{b.filename}</td>
                  <td data-l="操作人">{b.userName ?? '系统'}</td>
                  <td data-l="模式">{b.updateMode ? '并行更新' : '仅新建'}</td>
                  <td data-l="新建" className="num">{b.createdCount}</td>
                  <td data-l="更新" className="num">{b.updatedCount}</td>
                  <td data-l="未变" className="num">{b.unchangedCount}</td>
                  <td data-l="已改跳过" className="num">{b.modifiedCount}</td>
                  <td data-l="跳过" className="num">{b.skippedCount}</td>
                  <td data-l="失败" className="num">{b.failedCount}</td>
                  <td data-l="校验码" className="mono">{String(b.fileSha256).slice(0, 10)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
