// 批2：小说多音姓氏实体边界。数据与 polyphones.v1.txt 的称谓整词一一对应。
// 严格禁止裸字匹配；只在称谓、姓X 或已登记全名边界触发。
export const NAME_SURNAME_PHONES: Readonly<Record<string, string>> = Object.freeze({
  '盖': 'ge3',
  '朴': 'piao2',
  '繁': 'po2',
  '洗': 'xian3',
  '任': 'ren2',
  '华': 'hua4',
  '纪': 'ji3',
  '宁': 'ning4',
  '曾': 'zeng1',
})

export const NAME_ENTITY_TITLES: readonly string[] = Object.freeze([
  '先生', '女士', '老师', '教授', '医生', '大夫', '经理', '局长', '处长',
  '队长', '师傅', '同志', '氏', '老',
])

// 洗保持最保守：不做「洗老/洗小」或「洗X」泛化。
export const CONSERVATIVE_SURNAMES: readonly string[] = Object.freeze(['洗'])
export const CONSERVATIVE_TITLES: readonly string[] = Object.freeze([
  '先生', '女士', '老师', '氏',
])

// 「X老」后接这些字时是固定复合词，不是称谓。
export const BLOCKED_AFTER_LAO: readonly string[] = Object.freeze([
  '化', '旧', '练', '实', '年', '婆', '公', '妈',
])

export function nameEntityTitlesFor(surname: string): readonly string[] {
  return CONSERVATIVE_SURNAMES.includes(surname) ? CONSERVATIVE_TITLES : NAME_ENTITY_TITLES
}

export function isBlockedNameEntityTail(title: string, next: string): boolean {
  return title === '老' && BLOCKED_AFTER_LAO.includes(next)
}

export const NAME_ENTITY_WORDS: readonly string[] = Object.freeze(
  Object.entries(NAME_SURNAME_PHONES)
    .flatMap(([surname]) => [
      ...nameEntityTitlesFor(surname).map((title) => surname + title),
      `姓${surname}`,
    ])
    .sort((a, b) =>
      Array.from(b).length - Array.from(a).length || a.localeCompare(b, 'zh')),
)
