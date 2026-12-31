import { api, ApiError } from './api.ts';

/** 按系统工单号或 SR 找一张工单，要完全对得上 */
export async function findTicket(no: string): Promise<number> {
  const hit = (await api('GET', `/tickets?q=${encodeURIComponent(no)}`)).rows.filter((t: any) => t.number.toLowerCase() === no.toLowerCase() || t.sr?.toLowerCase() === no.toLowerCase());
  if (hit.length !== 1) throw new ApiError(400, 'ticket', hit.length ? '有几张工单都对得上，请填系统里的工单号' : '没有找到这张工单，请核对单号');
  return hit[0].id;
}
