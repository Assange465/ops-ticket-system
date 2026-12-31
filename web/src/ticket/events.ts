// 从修改记录里挑出关键动作，写成一句话。完整内容在“修改记录”里。
import { crewNames } from '../crewData.ts';
import { fmt } from '../format.ts';

export interface Event { id: number; at: string; who: string; text: string }
interface Change { field: string; from: any; to: any }

export function eventsOf(t: any): Event[] {
  const names = crewNames(t.visits);
  for (const k of ['tam', 'l2', 'followUp']) if (t[`${k}Id`]) names.set(t[`${k}Id`], t[`${k}Name`]);
  const many = t.visits.filter((v: any) => v.status !== 'cancelled').length > 1;
  const out: Event[] = [];
  for (const h of t.history as any[]) {
    const changes = h.changes as Change[];
    const get = (key: string) => changes.find((c) => c.field.endsWith(`.${key}`) || c.field === key);
    /** 改动属于哪一项：“第 2 次上门”“备件「电源模块」”、平台名称 */
    const on = (key: string) => get(key)?.field.slice(0, -key.length - 1) ?? '';
    const note = h.note ? `：${h.note}` : '';
    const who = (id: any) => names.get(id) ?? '工程师';
    const at = get('scheduledAt')?.to;
    const visit = many && changes.map((c) => /^第 \d+ 次上门/.exec(c.field)?.[0]).find(Boolean);
    const nth = visit ? `（${visit}）` : '';
    const text = ((): string => {
      switch (h.action) {
        case '建单': return '建单';
        case '预约上门': return `派${get('engineerId') ? who(get('engineerId')!.to) + (get('同行工程师') ? `、${get('同行工程师')!.to}` : '') : '单，还没选工程师'}${at ? `，${fmt(at)} 上门` : '，没有定时间'}${nth}`;
        case '修改预约': return [
          get('engineerId') && (get('engineerId')!.to ? `改派给${who(get('engineerId')!.to)}` : '取消了工程师'), get('同行工程师') && (get('同行工程师')!.to ? `同行的工程师改为${get('同行工程师')!.to}` : '不再有同行的工程师'), get('scheduledAt') && (at ? `改约到 ${fmt(at)}` : '取消了上门时间'),
          get('onsiteConfirmed') && (get('onsiteConfirmed')!.to ? '登记驻场已确认' : '驻场需要重新确认'), get('workerConfirmed') && (get('workerConfirmed')!.to ? '登记工人已确认' : '工人需要重新确认'),
        ].filter(Boolean).join('，') + (get('scheduledAt') || get('engineerId') || get('同行工程师') ? note : '');
        case '取消上门': return `取消上门${nth}${note}`;
        case '到场': return h.note ? `补登到场，${fmt(get('arrivedAt')?.to)} 到的${note}` : `到场${nth}`;
        case '提交现场结果': return get('leftAt') ? `离场，${get('result')?.to === 'fixed' ? '已修好' : `需要再次上门${get('nextPlan') ? `：${get('nextPlan')!.to}` : ''}`}${nth}` : `补充后重新提交${nth}`;
        case '审核通过': return `审核通过${nth}${note}`;
        case '审核退回': return `审核退回${nth}${note}`;
        case '更正工时': return `更正工时${nth}${note}`;
        case '远程解决': return '登记远程解决';
        case '客户已关单': return `登记${on('status')}已关单`;
        case '撤销客户关单': return `撤销${on('status')}的关单`;
        case '登记平台已提交': return `登记已在${on('submittedAt')}提交结单信息`;
        case '确认结单': return `确认结单${note}`;
        case '重新打开': case '取消工单': case '标记卡单': case '标记转单': return `${h.action}${note}`;
        case '解除卡单': return '解除卡单';
        case '催办': return `催办${h.note ? `，${h.note}` : ''}`;
        case '申请备件': return `申请备件 ${changes.find((c) => c.field === '备件')?.to ?? ''}`.trim();
        case '处理备件': { const s = get('status'); return s && ['arrived', 'shortage', 'in_transit', 'cancelled'].includes(s.to)
          ? `${on('status')}${({ arrived: '到货', shortage: '缺料', in_transit: '在途', cancelled: '取消' } as Record<string, string>)[s.to]}${get('eta')?.to && s.to !== 'arrived' ? `，预计 ${fmt(get('eta')!.to)}` : ''}` : get('eta')?.to ? `${on('eta')}预计到货改为 ${fmt(get('eta')!.to)}` : ''; }
        case '取备件': return `取走${on('status')}`;
        case '提交厂商分析': return '提交厂商分析';
        case '登记厂商回复': return '登记厂商回复';
        default: return '';
      }
    })();
    if (text) out.push({ id: h.id, at: h.createdAt, who: h.userName ?? '系统', text });
  }
  return out;
}
