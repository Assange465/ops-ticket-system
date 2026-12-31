/** 一件要做的事，和接口返回的一样 */
export interface Item {
  key: string; kind: string; text: string; visitId: number | null; partId: number | null; closures?: { id: number; platform: string; submit: boolean }[];
  unowned: boolean; mine: boolean; who: string | null; can: boolean;
}
