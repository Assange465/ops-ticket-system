import { z } from 'zod';

/** 接口字段在页面上的名称，填写有误时用。schemas.test.ts 会检查有没有漏掉的字段 */
export const LABELS: Record<string, string> = {
  // 工单
  sr: '厂商工单号', customerNo: '客户工单号', projectId: '项目', siteId: '机房', title: '标题', description: '故障描述', faultTypes: '故障类型', priority: '优先级', highRisk: '高危操作',
  deviceSn: '设备 SN', deviceModel: '设备型号', room: '包间', rack: '机柜', uPosition: 'U 位', faultPosition: '故障部件位置', contact: '联系人', sopUrl: 'SOP 链接', reportedAt: '报修时间',
  slaPolicyId: 'SLA 规则', slaDueAt: 'SLA 截止', slaExempt: '超时豁免', exemptReason: '豁免原因', overtimeCategory: '超时原因', overtimeReason: '超时说明', overrideReason: '仍要结单的原因',
  tamId: 'TAM', l2Id: '二线支持', resolution: '解决方案', extra: '自定义字段', reason: '原因', body: '内容', stuck: '卡单', followUpId: '跟进人', nextFollowUpAt: '下次跟进时间',
  closed: '关单', approve: '审核结果', version: '版本', ids: '工单', ticketId: '工单', action: '操作',
  // 上门
  scheduledAt: '上门时间', engineerId: '工程师', supportId: '现场支持', externalPeople: '外部人员', onsiteConfirmed: '驻场确认', workerCount: '工人数', workerConfirmed: '工人确认', workerNote: '工人备注',
  plannedMinutes: '预计工时', crew: '上门人员', userId: '人员', userIds: '人员', role: '分工', minutes: '工时', changeNote: '改约原因', visitId: '上门', at: '时间', arrivedAt: '实际到场时间', leftAt: '实际离场时间',
  result: '结果', findings: '故障情况', actionTaken: '处理过程', nextPlan: '下步计划', checklistNote: '清单没做完的原因', note: '备注',
  // 备件和返还
  parts: '备件', part: '备件', partIds: '备件', name: '名称', pn: 'PN', sn: 'SN', qty: '数量', deliverTo: '送到', rmaNo: 'RMA', isDisk: '是硬盘', status: '状态', eta: '预计到货', stockItemId: '库存', pickedBy: '取件人', pickedByExternal: '领件人姓名',
  to: '退回到', used: '是否用上', badSn: '坏件 SN', badPn: '坏件 PN', badReturn: '坏件带回', badTo: '坏件去向', handoverTo: '交给', handoverAt: '交接时间', handoverNote: '签收说明',
  vendor: '厂商', plannedOn: '计划返还日期', trackingNo: '快递单号', shippedAt: '寄出时间', signedBy: '签收人', signedAt: '签收时间', missing: '没收到的备件', itemId: '条目', category: '分类', warehouse: '仓库',
  // 用户
  username: '用户名', password: '密码', current: '当前密码', next: '新密码', roles: '角色', region: '地区', phone: '电话', active: '启用',
  // 客户、项目、机房、厂商
  slaRules: 'SLA 规则', code: '编号', endCustomerId: '最终客户', country: '国家或地区', closePlatforms: '关单平台', badPartReturn: '坏件需要归还', badDiskStays: '坏硬盘留在现场', startsOn: '开始日期', endsOn: '结束日期',
  address: '地址', onsiteConfirmRequired: '需要驻场确认', timezone: '时区', workerChannel: '工人联系渠道', workerContact: '工人联系人',
  srLabel: '工单号叫法', reviewRequired: '需要二线审核', requiredPhotos: '必传照片', requireNewSn: '检查新件 SN', requireBadSn: '检查坏件 SN', extraFields: '自定义字段', returnDay: '每月返还日',
  key: '键名', label: '显示名称', stage: '阶段', type: '类型', required: '必填', options: '选项',
  // SLA 规则和节假日
  kind: '类型', amount: '数量', cutoff: '当天截止时刻', workdays: '工作日', serviceFrom: '服务开始时间', serviceTo: '服务结束时间', lateAfter: '晚于几点按次日', stopAt: '停表时间', riskHours: '预警提前小时数', day: '日期', rows: '内容',
  // 厂商分析和关单提交
  vendorCaseNo: '厂商案例号', submittedAt: '提交时间', problem: '问题描述', canCollectLogs: '能收集日志', noLogReason: '收不了日志的原因', conclusion: '厂商的结论', nextStep: '下一步', answeredAt: '回复时间', nextProblem: '还要哪些日志', submitted: '提交',
  // 入室登记
  people: '人员', company: '公司', idNo: '证件号码', visa: '签证', copyFrom: '沿用以前的登记', plannedIn: '计划进入', plannedOut: '计划离开', confirmed: '确认', from: '开始日期',
  // 月度入室信息
  month: '月份', permitted: '授权内容', validFrom: '有效期起', validTo: '有效期止', method: '申请方法',
  // 排班
  shortName: '简称', startTime: '上班时间', endTime: '下班时间', color: '颜色', onDuty: '算作在岗班次', sortOrder: '顺序', shiftTypeId: '班次', days: '日期', overwrite: '覆盖', confirm: '确认', expected: '原来的排班', targetWeekStart: '目标周', updatedAt: '修改时间',
  // 检查清单、模板、消息、负责人
  items: '检查项', siteIds: '机房', actor: '谁来做', needPhoto: '要拍照', needResult: '要填结果', blocking: '必须做完', draft: '清单内容', itemKey: '检查项', resultText: '结果', naReason: '不适用的原因', attachmentIds: '附件',
  purpose: '用途', includeSensitive: '包含敏感内容', templateId: '模板', templateName: '模板名称', target: '发给谁', duty: '职责', channel: '沟通方式', contactValue: '群名称或联系方式', groupUrl: '群链接',
  use: '用在哪里', faultType: '故障类型', shared: '所有人都能用', text: '文字',
  // 知识库
  vendors: '厂商', models: '设备型号', summary: '摘要', url: '链接', files: '附件', symptom: '现象', cause: '原因', solution: '处理办法', level: '等级', state: '状态', sopId: 'SOP', caseId: '故障案例', sourceTicketId: '来源工单',
  // 待办、视图、通知、设置
  ownerId: '负责人', dueAt: '截止时间', done: '完成', query: '筛选条件', hidden: '隐藏的视图', sorted: '视图顺序', default: '默认视图', order: '日期顺序', upTo: '通知', overtimeCategories: '超时原因选项', mustChangePassword: '要求改密码',
  // 导入导出
  sheet: '工作表', mapping: '列对应', dateOrder: '日期顺序', format: '文件格式', update: '更新已有工单', filter: '筛选条件', mode: '导入方式', skipErrors: '跳过有误的行',
  // 接口和 AI 接入
  ticket: '工单', engineerIds: '工程师', supporterIds: '支持人员', partId: '备件', platform: '关单平台', write: '允许修改', all: '所有人的',
  // 筛选
  q: '查找内容', page: '页码', size: '每页条数', date: '日期', until: '截止日期', sla: 'SLA 状态', waitingOn: '等谁', customer: '最终客户', project: '项目', site: '机房', engineer: '工程师', tam: 'TAM', l2: '二线支持', sort: '排序', visitFrom: '上门开始日期', visitTo: '上门结束日期', visitIn: '上门日期', id: '编号',
};

/** 只是把内容包了一层，不用说出来 */
const WRAPPERS = new Set(['patch', 'policy', 'content']);

/** 把 parts.0.name 变成“备件第 1 项的名称”。不认识的字段返回 null，不把英文字段名给人看 */
export function labelOf(path: PropertyKey[], own: Record<string, string> = {}): string | null {
  let out = '';
  for (const p of path) {
    if (typeof p === 'number') out += `第 ${p + 1} 项`;
    else if (!WRAPPERS.has(String(p))) {
      const label = own[String(p)] ?? LABELS[String(p)];
      if (!label) return out || null;
      out += out ? `的${label}` : label;
    }
  }
  return out || null;
}

/** 中文和英文、数字之间空一格 */
export function withLabel(label: string | null, message: string): string {
  if (!label || message.startsWith('请')) return message;
  return /[\w)]$/.test(label) || /^\w/.test(message) ? `${label} ${message}` : `${label}${message}`;
}

const valueAt = (data: unknown, path: PropertyKey[]) => path.reduce<any>((v, k) => v?.[k as any], data);

/** 没填、没选、只有空格，按人的说法讲 */
export function messageOf(issue: z.core.$ZodIssue, data: unknown): string {
  const v = valueAt(data, issue.path);
  if (typeof v === 'string' && v && !v.trim() && issue.code === 'too_small') return '不能只填空格';
  const empty = v === undefined || v === null || v === '';
  if (empty && /Id$/.test(String(issue.path.at(-1) ?? ''))) return '没有选择';
  if (empty && issue.code === 'invalid_type' && issue.path.length) return '没有填写';
  return issue.message;
}

/** 没有单独写提示的规则，用这里的中文代替 zod 自带的英文 */
z.config({
  customError(i) {
    switch (i.code) {
      case 'invalid_type': return i.expected === 'number' || i.expected === 'int' ? '要填数字' : '格式不对';
      case 'too_small': return i.origin === 'string' ? (Number(i.minimum) <= 1 ? '不能为空' : `至少 ${i.minimum} 个字`)
        : i.origin === 'array' ? `至少要有 ${i.minimum} 项` : `不能小于 ${i.inclusive ? i.minimum : Number(i.minimum) + 1}`;
      case 'too_big': return i.origin === 'string' ? `最多 ${i.maximum} 个字` : i.origin === 'array' ? `最多 ${i.maximum} 项` : `不能大于 ${i.maximum}`;
      case 'invalid_value': return '不在可选的范围内';
      case 'unrecognized_keys': return `有不认识的字段：${i.keys?.join('、')}`;
      case 'not_multiple_of': return '要填整数';
      default: return '格式不对';
    }
  },
});
