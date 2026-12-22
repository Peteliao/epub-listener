import { OutputFormat, pinyin, segment } from 'pinyin-pro'
import { addDiagnostics, diagnoseSentence, type BookDiagnostics } from './bookDiagnostics'
import { BOOK_CONTEXT_POLYPHONES } from './contextPolyphones'
import { normalizeOverlayText } from './pinyinTones'
import type { ApprovedOverridesData } from './approvedOverrides.v1'
import trainedNeutralsRaw from './trainedNeutrals.v1.txt?raw'

// Bump when the rules change so cached per-book overlays are regenerated.
export const BOOK_LEXICON_VERSION = 9
export const MAX_BOOK_OVERLAY_ENTRIES = 2000

const HAN = /\p{Script=Han}/u
const PINYIN_OPTIONS = {
  toneType: 'num',
  v: true,
  toneSandhi: { yi: true, bu: true, thirdTone: false },
} as const
const MAX_WORD_LENGTH = 6
const MAX_SENTENCE_LENGTH = 400
const SANDHI_EXEMPT = new Set(['一', '不'])

/**
 * Neutral phones the Baker acoustic model can actually pronounce. Merely being
 * present in tokens.txt (or in an obscure single-character lexicon line) is not
 * enough: untrained neutral tokens produce garbled or silent syllables. Keep in
 * sync with the same list in scripts/lib/reading.mjs.
 */
export const TRAINED_NEUTRAL_PHONES: ReadonlySet<string> = new Set(
  trainedNeutralsRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#')),
)
// Single-character stems that only occur before particle 地.
const DE_SINGLE_CHAR_STEMS = new Set([
  '猛', '啪', '忽', '倏', '霍', '蓦', '突', '怎', '恁',
])
// Context-dependent characters: shared with the worker via contextPolyphones.ts.
// Ranking still uses dynamic isPolyphonic() below so low-frequency proper nouns
// are never missed just because a char is absent from a fixed list.
const HIGH_RISK_POLYPHONES = new Set(Array.from(
  '薄差露应藏解仇干倒和间弹都参量蒙卷色吐与转宁单区看塞度鲜当传分血哄曲挑剥',
))

// A modest surname/place heuristic: enough to protect rare but inevitable
// name/plate readings at the 2000-entry cap without importing a full gazetteer.
const COMMON_SURNAMES = new Set(Array.from(
  '赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯管卢莫经房裘干解应宗丁宣邓郁单杭洪包诸左石崔吉龚程邢裴陆荣翁荀惠甄曲家封储靳段富巫乌焦巴牧山谷车侯全班仰秋仲伊宫宁仇栾甘厉戎祖武符刘景詹束龙叶幸司韶黎蓟薄印宿白怀蒲鄂索咸赖卓蔺屠蒙池乔阴胥能苍双闻莘党翟谭贡劳姬申扶堵冉宰郦雍桑桂濮牛寿通边扈燕冀浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终居衡步都耿满弘匡国文寇广东欧沃利蔚越隆师巩聂晁勾融冷辛简饶曾沙养鞠丰巢关相查红游权盖益桓公',
))
const NAME_TITLE_SUFFIXES = [
  '先生', '女士', '老师', '教授', '医生', '大夫', '经理', '局长', '处长',
  '队长', '师傅', '同志', '氏', '老',
]
const PLACE_SUFFIXES = new Set(Array.from('市县镇村省州府区乡路街巷山河江海湖岛国关城门朝代'))
const ADVERBIAL_DE_QUOTA_RATIO = 0.3
// 4-char stems starting with these read as fixed adverbial frames.
const DE_PATTERN_STARTS = new Set(['一', '不', '无', '有', '大', '小', '自'])
// After these characters 地 is far more likely to start a noun than to be a particle.
const DE_NON_PARTICLE_FOLLOWERS = new Set(Array.from('面之的'))
/**
 * Reduplicated VERBS (看看/耕耕/试试/想想) end a verb phrase and are followed by
 * an OBJECT, so the 地 after them is a noun: 他耕耕地里的庄稼 = gēng gēng dì lǐ,
 * not "gēng gēng de". Reduplicated adjectives (慢慢/高高/巴巴) are the pattern
 * the adverbial rule exists for. Without this guard the generator wrote
 * `耕耕地 geng1 geng1 de` / `看看地 kan4 kan4 de` into the per-book overlay —
 * the same 地→de misreading the listener reported for 地盘.
 */
const DE_VERB_REDUPLICATION = new Set(
  Array.from('看走想试说问听玩做吃喝拿坐站睡等找买卖洗算数耕摸瞧瞅盯望笑叫跳跑飞爬打拉推抬背扛挖种植读写字画唱念'),
)
// Curated multi-character stems that are safe (and productive) before 地.
const DE_COMMON_STEMS = new Set([
  // 2-char adverbs and adjectives.
  '剧烈', '拼命', '小心', '平静', '详细', '耐心', '本能', '艰难', '吃力', '认真',
  '突兀', '缓慢', '清脆', '痛苦', '呆滞', '局促', '迟钝', '狰狞', '默契', '整齐',
  '无力', '残破', '笨拙', '坚定', '犹豫', '兴奋', '疲惫', '温柔', '愤怒', '惊讶',
  '疑惑', '尴尬', '无奈', '轻松', '沉重', '迅速', '果断', '从容', '熟练', '仔细',
  '马虎', '随意', '刻意', '故意', '连忙', '赶忙', '立即', '马上', '立刻', '徐徐',
  '冉冉', '翩翩', '风霜',
  // 3-char adjectives.
  '奇迹般', '孤零零', '硬邦邦', '颤巍巍', '扑簌簌', '慢吞吞', '湿漉漉', '黑压压',
  '亮晶晶', '绿油油', '红彤彤', '白茫茫', '金灿灿', '沉甸甸', '轻飘飘', '热腾腾',
  '冷冰冰', '急匆匆', '懒洋洋', '气冲冲', '兴冲冲', '笑眯眯', '醉醺醺', '毛茸茸',
  '雾蒙蒙', '水汪汪', '光秃秃', '脏兮兮', '香喷喷',
  // 4-char idioms.
  '小心翼翼', '生机勃勃', '气喘吁吁', '严丝合缝', '不厌其烦', '无精打采',
  '声嘶力竭', '紧锣密鼓', '欢天喜地', '乱七八糟', '不知所措', '毫不犹豫',
  '情不自禁', '不由自主', '专心致志', '聚精会神', '全神贯注', '漫不经心',
  '若无其事', '若有所思', '意味深长', '语重心长', '兴高采烈', '心平气和',
  '目不转睛', '屏息凝神', '蹑手蹑脚', '慢条斯理', '有条不紊', '从容不迫',
  '镇定自若', '手忙脚乱', '惊慌失措', '狼狈不堪', '筋疲力尽', '精疲力竭',
  '汗流浃背', '泪流满面', '热泪盈眶', '咬牙切齿', '勃然大怒', '暴跳如雷',
  '心满意足', '如释重负', '恍然大悟', '茅塞顿开', '目瞪口呆', '面面相觑',
  '异口同声', '不约而同', '煞有介事', '旁若无人', '目中无人', '自得其乐',
  '悠然自得', '怡然自得', '心安理得', '理直气壮', '义正词严', '苦口婆心',
  '循循善诱', '孜孜不倦', '锲而不舍', '持之以恒', '坚持不懈', '全心全意',
  '竭尽全力', '不遗余力', '费尽心机', '绞尽脑汁', '冥思苦想', '左思右想',
  '胡思乱想', '异想天开', '想入非非', '心不在焉', '三心二意', '一心一意',
  '半信半疑', '深信不疑', '毫无疑问', '不可否认', '不言而喻', '显而易见',
  '理所当然', '顺理成章', '水到渠成', '瓜熟蒂落', '一气呵成', '一鼓作气',
  '一蹴而就', '一劳永逸', '一举两得', '一箭双雕', '一石二鸟', '事半功倍',
  '事倍功半', '适得其反', '弄巧成拙', '画蛇添足', '多此一举', '锦上添花',
  '雪中送炭', '雨后春笋', '层出不穷', '络绎不绝', '川流不息', '人山人海',
  '门庭若市', '车水马龙', '鸦雀无声', '万籁俱寂', '寂静无声', '悄无声息',
  '轻手轻脚', '大步流星', '健步如飞', '风驰电掣', '电光石火', '瞬息万变',
  '变化多端', '五花八门', '各式各样', '各种各样', '形形色色', '林林总总',
])

export interface Phone {
  base: string
  tone: number | null
}

interface PinyinItem {
  origin: string
  pinyin: string
  isZh: boolean
}

interface Token {
  word: string
  start: number
  end: number
}

interface Candidate {
  word: string
  reading: string
  count: number
  /** Ranking metadata: a low-frequency but inevitable polyphone name beats a repeated plain pair. */
  polyphonic: boolean
  changedBases: number
  changedTones: number
  properNoun: boolean
  adverbialDe: boolean
}

export interface BookLexiconInput {
  /** Plain text per chapter, in reading order. */
  chunks: string[]
  lexiconText: string
  tokensText: string
  curatedOverlay: string
  /** Build-time compiled, hand-verified readings; undefined keeps the old strict behaviour. */
  approvedOverrides?: ApprovedOverridesData
  maxEntries?: number
}

export interface BookLexiconStats {
  chars: number
  sentences: number
  oov: number
  entries: number
  discarded: number
  truncated: number
  /** Sample of words dropped by the 2000-entry cap (first 20), for audits. */
  truncatedWords?: string[]
  /** Dropped candidates by ranking tier. */
  truncatedByCategory?: Record<string, number>
  /** F4: read-only pronunciation-checkup counters (no reading decisions changed). */
  diagnostics?: BookDiagnostics
}

export interface BookLexiconResult {
  overlay: string
  entries: Candidate[]
  stats: BookLexiconStats
}

export interface BookLexiconRequest {
  type: 'generate'
  jobId: number
  chunks: string[]
  cacheName: string
  lexiconUrl: string
  tokensUrl: string
  curatedOverlay: string
  approvedOverrides?: ApprovedOverridesData
}

export interface BookLexiconDone {
  type: 'done'
  jobId: number
  overlay: string
  entries: number
  stats: BookLexiconStats
}

export interface BookLexiconFailure {
  type: 'error'
  jobId: number
  message: string
}

export type BookLexiconResponse = BookLexiconDone | BookLexiconFailure

function splitPhone(phone: string): Phone {
  const lower = String(phone).toLowerCase().replace(/ü/g, 'v')
  const match = /^([a-z]+)([0-5])?$/.exec(lower)
  if (!match) return { base: lower, tone: null }
  const tone = match[2] === undefined ? null : Number(match[2])
  return { base: match[1], tone: tone === 0 || tone === 5 ? null : tone }
}

function phonesOf(reading: string): Phone[] {
  // '"' is a silent word-final boundary in the curated overlay, not a phone.
  return reading
    .split(/\s+/)
    .filter((phone) => phone && phone !== '"')
    .map(splitPhone)
}

function phoneText(phone: Phone): string {
  return phone.tone === null ? phone.base : `${phone.base}${phone.tone}`
}

function pinyinReading(text: string): Phone[] {
  return pinyin(text, { ...PINYIN_OPTIONS, type: 'array' }).map((item) =>
    splitPhone(String(item)),
  )
}

function isHanWord(word: string): boolean {
  const chars = Array.from(word)
  return chars.length >= 2 && chars.every((char) => HAN.test(char))
}

function parseLexicon(text: string): Map<string, string> {
  const entries = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const [word, ...phones] = trimmed.split(/\s+/)
    // Matcha stores its space-format lexicon with map assignment, so a later
    // duplicate replaces an earlier one (sherpa-onnx v2.0.0). The generator
    // must mirror that or it will skip words the runtime still reads wrong.
    entries.set(word, phones.join(' '))
  }
  return entries
}

function parseTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const token = line.trim().split(/\s+/)[0]
    if (token) tokens.add(token)
  }
  return tokens
}

function parseOverlay(source: string): Map<string, string> {
  const entries = new Map<string, string>()
  for (const line of normalizeOverlayText(source).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const [word, ...phones] = trimmed.split(/\s+/)
    if (!word || phones.length === 0 || entries.has(word)) continue
    entries.set(word, phones.join(' '))
  }
  return entries
}

/**
 * Characters whose reading in the curated overlay deviates from the lexicon's
 * single-character default, mapped to the bases the curated table pins.
 *
 * 2026-11-11 ninth round: the old Set blocked EVERY changed reading for these
 * characters, so an OOV word such as 荒坡地 could never be generated and its 地
 * fell back to the single-character de. But the curated table does pin a
 * reading: 地点/地盘/抢地盘 all say di4. The correct rule is "an auto-generated
 * entry may change a reserved character only to a base the curated table
 * already pins". 便 stays pian2 (pinyin-pro's bian4 is rejected), 会 stays
 * kuai4, 地 becomes di4, and adverbial 地 stays de via collectAdverbialDe().
 */
function deriveReservedChars(
  curated: Map<string, string>,
  lexicon: Map<string, string>,
): Map<string, Set<string>> {
  const reserved = new Map<string, Set<string>>()
  const prefer = (char: string, base: string): void => {
    let bases = reserved.get(char)
    if (!bases) {
      bases = new Set<string>()
      reserved.set(char, bases)
    }
    bases.add(base)
  }
  for (const [word, reading] of curated) {
    const chars = Array.from(word)
    const phones = phonesOf(reading)
    if (phones.length !== chars.length) continue
    for (let index = 0; index < chars.length; index += 1) {
      const char = chars[index]
      if (SANDHI_EXEMPT.has(char)) continue
      const single = lexicon.get(char)
      if (!single) continue
      const base = phonesOf(single)[0]
      if (!base) continue
      const current = phones[index]
      if (current.base !== base.base) {
        prefer(char, current.base)
        continue
      }
      if (current.tone === base.tone) continue
      if (current.tone === null || base.tone === null) continue
      const next = phones[index + 1]
      if (current.tone === 2 && base.tone === 3 && next?.tone === 3) continue
      prefer(char, current.base)
    }
  }
  return reserved
}

function splitSentences(text: string): string[] {
  return text
    .replace(/\r/g, '')
    .replace(/\u00a0/g, ' ')
    .split(/(?<=[。！？!?；;…\n])/u)
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .flatMap((sentence) => chunkSentence(sentence, MAX_SENTENCE_LENGTH))
}

function chunkSentence(sentence: string, max: number): string[] {
  const chars = Array.from(sentence)
  if (chars.length <= max) return [sentence]
  const chunks: string[] = []
  for (let index = 0; index < chars.length; index += max) {
    chunks.push(chars.slice(index, index + max).join(''))
  }
  return chunks
}

function tokenize(
  sentence: string,
  lexicon: Map<string, string>,
  maxLength: number,
): Token[] {
  const chars = Array.from(sentence)
  const tokens: Token[] = []
  let index = 0
  while (index < chars.length) {
    const char = chars[index]
    if (HAN.test(char)) {
      let matched = ''
      const limit = Math.min(maxLength, chars.length - index)
      for (let length = limit; length >= 1; length -= 1) {
        const candidate = chars.slice(index, index + length).join('')
        if (lexicon.has(candidate)) {
          matched = candidate
          break
        }
      }
      if (matched) {
        const length = Array.from(matched).length
        tokens.push({ word: matched, start: index, end: index + length })
        index += length
      } else {
        tokens.push({ word: char, start: index, end: index + 1 })
        index += 1
      }
      continue
    }
    tokens.push({ word: char, start: index, end: index + 1 })
    index += 1
  }
  return tokens
}

function applySandhi(phones: Phone[]): Phone[] {
  const result = phones.map((phone) => ({ ...phone }))
  for (let index = 0; index < result.length - 1; index += 1) {
    if (result[index].tone === 3 && result[index + 1].tone === 3) {
      result[index].tone = 2
    }
  }
  return result
}

function normalizeSandhiExempt(phones: Phone[]): Phone[] {
  const result = phones.map((phone) => ({ ...phone }))
  for (let index = 0; index < result.length; index += 1) {
    const phone = result[index]
    if (phone.tone !== null) continue
    if (phone.base !== 'yi' && phone.base !== 'bu') continue
    const next = result[index + 1]
    phone.tone = next?.tone === 4 ? 2 : 4
  }
  return result
}

function repeatedPositionPairs(stem: string): Array<[number, number]> {
  const chars = Array.from(stem)
  const pairs: Array<[number, number]> = []
  const add = (left: number, right: number) => {
    if (!pairs.some(([a, b]) => a === left && b === right)) {
      pairs.push([left, right])
    }
  }
  if (chars.length === 2 && chars[0] === chars[1]) {
    add(0, 1)
  } else if (chars.length === 3 && chars[1] === chars[2]) {
    add(1, 2)
  } else if (chars.length === 4) {
    if (chars[0] === chars[1] && chars[2] === chars[3]) {
      add(0, 1)
      add(2, 3)
    }
    if (chars[0] === chars[2] && chars[1] === chars[3]) {
      add(0, 2)
      add(1, 3)
    }
    if (chars[0] === chars[2]) add(0, 2)
    if (chars[2] === chars[3]) add(2, 3)
  }
  return pairs
}

function isAdverbialDeStem(stem: string): boolean {
  const chars = Array.from(stem)
  switch (chars.length) {
    case 1:
      return DE_SINGLE_CHAR_STEMS.has(stem)
    case 2:
      if (chars[0] === chars[1]) return !DE_VERB_REDUPLICATION.has(chars[0])
      return DE_COMMON_STEMS.has(stem)
    case 3:
      return (
        DE_COMMON_STEMS.has(stem) ||
        (chars[0] === '一' && chars[1] === chars[2])
      )
    case 4: {
      const [a, b, c, d] = chars
      if (a === b && c === d) return true
      if (a === c && b === d) return true
      if (a === c && b === '里') return true
      if (a === c && DE_PATTERN_STARTS.has(a)) return true
      if (a === '东' && c === '西') return true
      if (a === '七' && c === '八') return true
      if (a === '千' && c === '万') return true
      return DE_COMMON_STEMS.has(stem)
    }
    default:
      return false
  }
}

function isAdverbialDeContext(chars: string[], deIndex: number): boolean {
  const next = chars[deIndex + 1]
  if (!next) return true
  if (!HAN.test(next)) return true
  return !DE_NON_PARTICLE_FOLLOWERS.has(next)
}

function readingsKey(phones: Phone[]): string {
  return phones.map(phoneText).join(' ')
}

/**
 * Whether a context/standalone divergence is explicitly registered as a
 * hand-verified reading. Only the positions that actually differ are checked,
 * and the CONTEXT base must be one the curated table or an approved listening
 * rule has pinned for that character. Tone-only differences stay rejected so
 * the sandhi rules keep full control. Rejected words are never admitted.
 *
 * Admission only lets the candidate reach the existing guard pipeline
 * (reserved bases, isPolyphonic, trained neutrals, tokens.txt, sandhi); it
 * never writes an overlay row by itself.
 */
export function isApprovedDivergence(
  word: string,
  context: Phone[],
  standalone: Phone[],
  overrides: ApprovedOverridesData | undefined,
): boolean {
  if (!overrides || overrides.rejectedWords.includes(word)) return false
  const chars = Array.from(word)
  let sawChange = false
  for (let index = 0; index < chars.length; index += 1) {
    const current = context[index]
    const isolated = standalone[index]
    if (!current || !isolated) return false
    if (current.base === isolated.base) {
      // Tone-only differences belong to the sandhi rules, not this whitelist.
      if (current.tone !== isolated.tone) return false
      continue
    }
    const allowed = overrides.charBases[chars[index]]
    if (!allowed || !allowed.includes(current.base)) return false
    sawChange = true
  }
  return sawChange
}

export function generateBookLexicon(input: BookLexiconInput): BookLexiconResult {
  const maxEntries = input.maxEntries ?? MAX_BOOK_OVERLAY_ENTRIES
  const lexicon = parseLexicon(input.lexiconText)
  const tokens = parseTokens(input.tokensText)
  const curated = parseOverlay(input.curatedOverlay)
  const effective = new Map(lexicon)
  for (const [word, reading] of curated) effective.set(word, reading)
  const reserved = deriveReservedChars(curated, lexicon)
  const neutrals = TRAINED_NEUTRAL_PHONES
  const approved = input.approvedOverrides

  let maxLexiconLength = 1
  for (const word of effective.keys()) {
    const length = Array.from(word).length
    if (length > maxLexiconLength) maxLexiconLength = length
  }

  const candidates = new Map<string, Candidate>()
  const discarded = new Set<string>()
  const discardedReadings = new Set<string>()
  const standaloneCache = new Map<string, Phone[]>()
  const polyphonicCache = new Map<string, boolean>()
  const sandhiPairs = new Map<string, Set<string>>()
  const sandhiCounts = new Map<string, number>()
  const coveredSandhiPairs = new Set<string>()
  const stats: BookLexiconStats = {
    chars: 0,
    sentences: 0,
    oov: 0,
    entries: 0,
    discarded: 0,
    truncated: 0,
    truncatedWords: [],
    truncatedByCategory: {},
    // F4: computed in the same single pass, no extra synthesis.
    diagnostics: { rareHan: 0, nativeFallback: 0, standaloneDe: 0, weakNeutral: 0, polyphoneConflicts: 0 },
  }

  function isPolyphonic(char: string): boolean {
    const cached = polyphonicCache.get(char)
    if (cached !== undefined) return cached
    const readings = new Set(
      pinyin(char, { ...PINYIN_OPTIONS, type: 'array', multiple: true }).map(
        (item) => phoneText(splitPhone(String(item))),
      ),
    )
    const result = readings.size > 1
    polyphonicCache.set(char, result)
    return result
  }

  // The old fixed 20-char set missed 薄/差/露/应/藏/解/仇 …; ranking now uses
  // pinyin-pro's multiple readings, with the curated set as a fast fallback.
  function isCandidatePolyphonic(word: string): boolean {
    return Array.from(word).some((char) =>
      HIGH_RISK_POLYPHONES.has(char) || BOOK_CONTEXT_POLYPHONES.has(char) || isPolyphonic(char))
  }

  function isProperNounCandidate(word: string, chars: string[], start: number): boolean {
    const body = Array.from(word)
    const end = start + body.length
    if (body.length < 2 || body.length > 4) return false
    if (COMMON_SURNAMES.has(body[0]!)) return true
    if (chars[start - 1] === '姓') return true
    if (NAME_TITLE_SUFFIXES.some((title) =>
      chars.slice(end, end + title.length).join('') === title)) return true
    if (PLACE_SUFFIXES.has(chars[end] ?? '')) return true
    return false
  }

  function standaloneReading(word: string): Phone[] {
    const cached = standaloneCache.get(word)
    if (cached) return cached
    const readings = pinyinReading(word)
    standaloneCache.set(word, readings)
    return readings
  }

  function adverbialStemReading(stem: string): Phone[] {
    const known = effective.get(stem)
    if (known) {
      const phones = phonesOf(known)
      if (phones.length === Array.from(stem).length) return phones
    }
    return normalizeSandhiExempt(pinyinReading(stem))
  }

  function collectAdverbialDe(chars: string[]): void {
    if (!chars.includes('地')) return
    for (let deIndex = 1; deIndex < chars.length; deIndex += 1) {
      if (chars[deIndex] !== '地') continue
      if (!isAdverbialDeContext(chars, deIndex)) continue
      for (let length = 4; length >= 1; length -= 1) {
        const start = deIndex - length
        if (start < 0) continue
        const stemChars = chars.slice(start, deIndex)
        if (!stemChars.every((char) => HAN.test(char))) continue
        const stem = stemChars.join('')
        const word = `${stem}地`
        if (effective.has(word)) break
        if (!isAdverbialDeStem(stem)) continue
        const phones = adverbialStemReading(stem)
        if (phones.length !== length) break

        let consistent = true
        for (const [left, right] of repeatedPositionPairs(stem)) {
          if (
            phones[left].base !== phones[right].base ||
            phones[left].tone !== phones[right].tone
          ) {
            consistent = false
            break
          }
        }
        if (!consistent) break

        const output = applySandhi([...phones, { base: 'de', tone: null }])
        let valid = true
        for (const phone of output) {
          if (!tokens.has(phoneText(phone))) {
            valid = false
            break
          }
          if (phone.tone === null && !neutrals.has(phone.base)) {
            valid = false
            break
          }
        }
        if (!valid) break

        const reading = readingsKey(output)
        const existing = candidates.get(word)
        if (existing) {
          existing.count += 1
          // The OOV pass may have created this row first; the 地 rule still
          // owns it, so mark it for the adverbialDe quota.
          existing.adverbialDe = true
        } else {
          candidates.set(word, {
            word, reading, count: 1,
            polyphonic: isCandidatePolyphonic(word),
            changedBases: 0, changedTones: 0,
            properNoun: false, adverbialDe: true,
          })
        }
        break
      }
    }
  }

  function reject(word: string): void {
    if (!discarded.has(word)) {
      discarded.add(word)
      stats.discarded += 1
    }
  }

  for (const chunk of input.chunks) {
    if (!chunk) continue
    stats.chars += Array.from(chunk).length
    for (const sentence of splitSentences(chunk)) {
      stats.sentences += 1
      const chars = Array.from(sentence)
      let words: string[]
      try {
        words = segment(sentence, {
          ...PINYIN_OPTIONS,
          format: OutputFormat.ZhSegment,
        })
      } catch {
        continue
      }
      if (words.join('') !== sentence) continue

      collectAdverbialDe(chars)

      const knownWord: boolean[] = new Array(chars.length).fill(false)
      for (const token of tokenize(sentence, effective, maxLexiconLength)) {
        if (Array.from(token.word).length < 2) continue
        for (let index = token.start; index < token.end; index += 1) {
          knownWord[index] = true
        }
      }

      // F4: read-only checkup in the same pass — never affects the overlay.
      if (stats.diagnostics) {
        addDiagnostics(stats.diagnostics, diagnoseSentence(sentence, effective, knownWord))
      }

      let hasSandhiPair = false
      for (let index = 0; index < chars.length - 1; index += 1) {
        if (!SANDHI_EXEMPT.has(chars[index]) || !HAN.test(chars[index + 1])) continue
        const word = `${chars[index]}${chars[index + 1]}`
        if (effective.has(word)) continue
        hasSandhiPair = true
        let readings = sandhiPairs.get(word)
        if (!readings) {
          readings = new Set<string>()
          sandhiPairs.set(word, readings)
        }
        if (knownWord[index] || knownWord[index + 1]) {
          coveredSandhiPairs.add(word)
          readings.clear()
          candidates.delete(word)
        }
      }

      const oovSegments: Array<{ word: string; start: number }> = []
      let offset = 0
      for (const word of words) {
        const start = offset
        const length = Array.from(word).length
        offset += length
        if (length < 2 || length > MAX_WORD_LENGTH) continue
        if (!isHanWord(word)) continue
        if (effective.has(word)) continue
        let covered = false
        for (let index = start; index < start + length; index += 1) {
          if (knownWord[index]) {
            covered = true
            break
          }
        }
        if (covered) continue
        oovSegments.push({ word, start })
      }
      if (!oovSegments.length && !hasSandhiPair) continue

      let alignment: PinyinItem[]
      try {
        alignment = pinyin(sentence, { ...PINYIN_OPTIONS, type: 'all' }) as unknown as PinyinItem[]
      } catch {
        continue
      }
      if (alignment.length !== chars.length) continue

      for (let index = 0; index < chars.length - 1; index += 1) {
        if (!SANDHI_EXEMPT.has(chars[index]) || !HAN.test(chars[index + 1])) continue
        const word = `${chars[index]}${chars[index + 1]}`
        const readings = sandhiPairs.get(word)
        if (!readings || coveredSandhiPairs.has(word)) continue
        if (effective.has(word) || discarded.has(word)) continue
        const first = alignment[index]
        const second = alignment[index + 1]
        if (!first?.isZh || !first.pinyin || !second?.isZh || !second.pinyin) continue
        readings.add(readingsKey([splitPhone(first.pinyin), splitPhone(second.pinyin)]))
        sandhiCounts.set(word, (sandhiCounts.get(word) ?? 0) + 1)
      }

      for (const { word, start } of oovSegments) {
        stats.oov += 1
        if (discarded.has(word) || discardedReadings.has(word)) continue
        const length = Array.from(word).length
        const span: Phone[] = []
        let aligned = true
        for (let index = start; index < start + length; index += 1) {
          const item = alignment[index]
          if (!item?.isZh || !item.pinyin) {
            aligned = false
            break
          }
          span.push(splitPhone(item.pinyin))
        }
        if (!aligned) continue

        const standalone = standaloneReading(word)
        if (
          readingsKey(span) !== readingsKey(standalone) &&
          !isApprovedDivergence(word, span, standalone, approved)
        ) {
          // Context and dictionary disagree: the word's reading is ambiguous.
          discardedReadings.add(word)
          candidates.delete(word)
          stats.discarded += 1
          continue
        }

        const wordChars = Array.from(word)
        const engine: Phone[] = []
        let fallback = true
        for (const char of wordChars) {
          const reading = effective.get(char)
          const phone = reading ? phonesOf(reading)[0] : null
          if (!phone) {
            fallback = false
            break
          }
          engine.push(phone)
        }
        if (!fallback) continue

        const changed: number[] = []
        for (let index = 0; index < length; index += 1) {
          if (
            engine[index].base !== span[index].base ||
            engine[index].tone !== span[index].tone
          ) {
            changed.push(index)
          }
        }
        if (!changed.length) continue

        let accepted = true
        for (const index of changed) {
          const char = wordChars[index]
          const preferred = reserved.get(char)
          if (preferred) {
            // The curated table already pins this base; the context reading
            // agrees with the hand-verified choice, so it may be generated.
            if (preferred.has(span[index].base)) continue
            accepted = false
            break
          }
          const reference = span[index]
          const current = engine[index]
          if (reference.tone === null && current.tone !== null) continue
          if (SANDHI_EXEMPT.has(char)) continue
          if (!isPolyphonic(char)) {
            accepted = false
            break
          }
        }
        if (!accepted) {
          reject(word)
          continue
        }

        const output = applySandhi(span)
        let valid = true
        for (const phone of output) {
          if (!tokens.has(phoneText(phone))) {
            valid = false
            break
          }
          if (phone.tone === null && !neutrals.has(phone.base)) {
            valid = false
            break
          }
        }
        if (!valid) {
          reject(word)
          continue
        }

        const reading = readingsKey(output)
        const existing = candidates.get(word)
        if (existing) {
          existing.count += 1
        } else {
          candidates.set(word, {
            word, reading, count: 1,
            polyphonic: isCandidatePolyphonic(word),
            changedBases: changed.filter((index) =>
              engine[index]!.base !== span[index]!.base).length,
            changedTones: changed.filter((index) =>
              engine[index]!.base === span[index]!.base
              && engine[index]!.tone !== span[index]!.tone).length,
            properNoun: isProperNounCandidate(word, chars, start),
            adverbialDe: false,
          })
        }
      }

    }
  }

  for (const [word, contexts] of sandhiPairs) {
    if (!contexts.size || coveredSandhiPairs.has(word)) continue
    if (effective.has(word) || discarded.has(word)) continue
    if (approved?.rejectedWords.includes(word)) {
      reject(word)
      continue
    }
    if (contexts.size !== 1) {
      discardedReadings.add(word)
      candidates.delete(word)
      reject(word)
      continue
    }
    const chars = Array.from(word)
    const engine: Phone[] = []
    for (const char of chars) {
      const reading = effective.get(char)
      const phone = reading ? phonesOf(reading)[0] : null
      if (!phone) break
      engine.push(phone)
    }
    if (engine.length !== chars.length) continue
    const first = engine[0]!
    const second = engine[1]!
    const fallbackReading = readingsKey(engine)
    if (chars[0] === '一' && first.base === 'yi') {
      first.tone = second.tone === 4 ? 2 : 4
    } else if (chars[0] === '不' && first.base === 'bu') {
      first.tone = second.tone === 4 ? 2 : 4
    } else {
      continue
    }
    if (second.tone === null) continue
    const reading = readingsKey(engine)
    const [context] = contexts
    if (context !== reading || reading === fallbackReading) continue
    const existing = candidates.get(word)
    if (existing) {
      if (existing.reading !== reading) {
        candidates.delete(word)
        reject(word)
      }
      continue
    }
    if (engine.some((phone) => !tokens.has(phoneText(phone)))) {
      reject(word)
      continue
    }
    candidates.set(word, {
      word,
      reading,
      count: sandhiCounts.get(word) ?? 0,
      polyphonic: isCandidatePolyphonic(word),
      changedBases: 0,
      changedTones: 1,
      properNoun: false,
      adverbialDe: false,
    })
  }

  const byCountThenLength = (a: Candidate, b: Candidate): number => {
    if (a.count !== b.count) return b.count - a.count
    const lengthDiff = Array.from(b.word).length - Array.from(a.word).length
    if (lengthDiff !== 0) return lengthDiff
    return a.word.localeCompare(b.word, 'zh')
  }
  const tier = (entry: Candidate): number => {
    if (entry.properNoun && entry.polyphonic) return 0
    if (entry.polyphonic && entry.changedBases > 0) return 1
    if (entry.polyphonic) return 2
    return 3
  }
  const all = Array.from(candidates.values())
  // 状语「地」先按上限取，避免大量副词短语把多音专名的配额吃光。
  const deQuota = maxEntries > 0 ? Math.floor(maxEntries * ADVERBIAL_DE_QUOTA_RATIO) : 0
  const adverbialSorted = all.filter((entry) => entry.adverbialDe).sort(byCountThenLength)
  const otherSorted = all.filter((entry) => !entry.adverbialDe)
    .sort((a, b) => tier(a) - tier(b) || byCountThenLength(a, b))
  const adverbialPicked = adverbialSorted.slice(0, deQuota)
  const otherPicked = otherSorted.slice(0, Math.max(0, maxEntries - adverbialPicked.length))
  const selected = maxEntries > 0 ? [...adverbialPicked, ...otherPicked] : []
  const sorted = [...adverbialSorted, ...otherSorted]
  const selectedSet = new Set(selected)
  const dropped = sorted.filter((entry) => !selectedSet.has(entry))
  stats.truncated = all.length - selected.length
  stats.entries = selected.length
  stats.truncatedWords = dropped.slice(0, 20).map((entry) => entry.word)
  stats.truncatedByCategory = {
    adverbialDe: dropped.filter((entry) => entry.adverbialDe).length,
    properNounPolyphone: dropped.filter((entry) =>
      entry.properNoun && entry.polyphonic).length,
    polyphoneBaseChange: dropped.filter((entry) =>
      entry.polyphonic && entry.changedBases > 0).length,
    polyphone: dropped.filter((entry) =>
      entry.polyphonic && !entry.changedBases).length,
    other: dropped.filter((entry) => !entry.polyphonic).length,
  }

  const lines = selected
    .slice()
    .sort((left, right) => left.word.localeCompare(right.word, 'zh'))
    .map((entry) => `${entry.word} ${entry.reading}`)
  const overlay = lines.length
    ? `# 本书自动读音补充：词库未收录的词条，以及状语“地”的轻声读法。\n${lines.join('\n')}\n`
    : ''

  return { overlay, entries: selected, stats }
}
