import { describe, expect, it } from 'vitest'
import { planSpeechPhrasing } from '../src/core/text/SpeechPhrasing'

const LONG_BUT = '他本来想今天早上去图书馆把上周借的那本关于中国古代建筑史的书还掉可是走到半路发现借书卡忘在家里了。'
const LONG_BECAUSE = '他之所以没有立即回答是因为他需要时间整理自己的思绪并且确认这句话不会伤害到对方。'
const LONG_IF = '如果一个人总是习惯于在遇到问题的时候逃避那么他最终失去的可能不仅仅是解决问题的机会还有改变自己的能力。'
const LONG_CLAUSE_RESET = '\u2063'

describe('2026-11-25 第十二轮：自然度与音素前端', () => {
  it('在直接称呼语后插入停顿，只改朗读文本', () => {
    expect(planSpeechPhrasing('叔叔您觉得做得到吗？')).toBe('叔叔，您觉得做得到吗？')
    expect(planSpeechPhrasing('“老师您先请。”')).toBe('“老师，您先请。”')
    expect(planSpeechPhrasing('阿姨你觉得累不累？')).toBe('阿姨，你觉得累不累？')
    expect(planSpeechPhrasing('叔叔您觉得做得到吗？', { maxBreaths: 0 }))
      .toBe('叔叔您觉得做得到吗？')
  })

  it('称呼语规则幂等，不误改亲属关系或普通叙述', () => {
    expect(planSpeechPhrasing('叔叔，您觉得做得到吗？')).toBe('叔叔，您觉得做得到吗？')
    expect(planSpeechPhrasing('叔叔您的书找到了。')).toBe('叔叔您的书找到了。')
    expect(planSpeechPhrasing('叔叔说这本书很好看。')).toBe('叔叔说这本书很好看。')
    expect(planSpeechPhrasing('他问叔叔您好。')).toBe('他问叔叔您好。')
    expect(planSpeechPhrasing('老师您先请，“阿姨您再来。”')).toBe('老师，您先请，“阿姨您再来。”')
  })
})

describe('C4 长无标点分句短气口', () => {
  it('在「了 + 单字指示代词」 boundary 插入可控短气口', () => {
    expect(planSpeechPhrasing('可惜汤川看穿了此偷梁换柱之法。')).toBe(
      `可惜汤川看穿了${LONG_CLAUSE_RESET}此偷梁换柱之法。`,
    )
    expect(planSpeechPhrasing('可惜汤川看穿了此偷梁换柱之法，石神因而向警方自首。')).toBe(
      `可惜汤川看穿了${LONG_CLAUSE_RESET}此偷梁换柱之法，石神因而向警方自首。`,
    )
  })

  it('泛化到之/其/该和四字短语，不硬编码单个字', () => {
    expect(planSpeechPhrasing('调查人员仔细查过了其档案之后才明白真相。')).toBe(
      `调查人员仔细查过了${LONG_CLAUSE_RESET}其档案之后才明白真相。`,
    )
    expect(planSpeechPhrasing('调查人员仔细查过了那些旧档案之后才明白真相。')).toBe(
      `调查人员仔细查过了${LONG_CLAUSE_RESET}那些旧档案之后才明白真相。`,
    )
  })

  it('短句、已有标点和重复执行不插入', () => {
    expect(planSpeechPhrasing('他看了这本书。')).toBe('他看了这本书。')
    expect(planSpeechPhrasing('可惜汤川看穿了此，偷梁换柱之法。')).toBe(
      '可惜汤川看穿了此，偷梁换柱之法。',
    )
    const planned = planSpeechPhrasing('可惜汤川看穿了此偷梁换柱之法。')
    expect(planSpeechPhrasing(planned)).toBe(planned)
  })

  it('不拆固定词：了解/了结/为了、过去/过来/经过/通过、着急/着迷/接着', () => {
    for (const text of [
      '村子里的老一辈人过去常常在这里散步。',
      '整个项目组为了这件事情忙得团团转。',
      '调查人员其实早就了解这件事情的来龙去脉。',
      '他们反复讨论之后了结这桩旧案。',
      '他始终接着刚才的话题继续往下说。',
      '孩子们听到这个消息着急得团团转。',
      '她很快就着迷于这门古老的手艺。',
    ]) {
      expect(planSpeechPhrasing(text)).toBe(text)
    }
  })
})

describe('2026-11-23 第十一轮：长句语义停顿', () => {
  it('在长分句的转折/递进连接词前插入一个语义逗号', () => {
    expect(planSpeechPhrasing(LONG_BUT)).toContain('，可是')
    expect(planSpeechPhrasing(LONG_BECAUSE)).toContain('，并且')
    expect(planSpeechPhrasing(LONG_IF)).toContain('，那么')
  })

  it('不改动任何汉字，只增加标点', () => {
    for (const sentence of [LONG_BUT, LONG_BECAUSE, LONG_IF]) {
      const planned = planSpeechPhrasing(sentence)
      expect(planned.replaceAll('，', '')).toBe(sentence.replaceAll('，', ''))
    }
  })

  it('短分句、已有标点、句首连接词不插入', () => {
    expect(planSpeechPhrasing('他不是不想去而是不能去。')).toBe('他不是不想去而是不能去。')
    expect(planSpeechPhrasing('如果下雨，那么我们就不去了。')).toBe('如果下雨，那么我们就不去了。')
    expect(planSpeechPhrasing('但是我还是去了。')).toBe('但是我还是去了。')
    // 之所以 contains 所以; the planner must not split it.
    expect(planSpeechPhrasing(LONG_BECAUSE)).not.toContain('之所，以')
  })

  it('最多一次，且幂等', () => {
    const long = '他本来想今天早上去图书馆把上周借的那本关于中国古代建筑史的书还掉可是走到半路发现借书卡忘在家里了因此只能原路返回并且重新安排时间。'
    const planned = planSpeechPhrasing(long)
    expect(planned.split('，')).toHaveLength(2)
    expect(planSpeechPhrasing(planned)).toBe(planned)
  })
})

describe('D2 阈值收紧（听测定案：16/8 通用 · 12/6 指示代词）', () => {
  const SPLIT = '\u2063'
  const hasSplit = (text: string) => Array.from(text).some((ch) => ch === SPLIT)

  it('通用「了/过/着 + 4字以上短语」在 16 字以下不再插入微气口', () => {
    // 15 汉字：< GENERIC_MIN_CHARS(16)，旧规则（12）会拆，新规则不拆。
    expect(hasSplit(planSpeechPhrasing('调查仔细查过了旧档案之后才明白。'))).toBe(false)
  })

  it('通用分支达到 16/8 仍插入一次微气口', () => {
    // 17 汉字，before>=8，after>=4。
    const planned = planSpeechPhrasing('调查人员仔细查过了旧档案之后才明白。')
    expect(hasSplit(planned)).toBe(true)
    expect(planSpeechPhrasing(planned)).toBe(planned) // 幂等
  })

  it('了/过/着 + 单字指示代词(此/之/其/该) 维持 12/6 门槛', () => {
    // 14 字 / 7 字前缀：旧门槛 12/6 继续触发（FullChainIntegration 依赖此句）。
    const planned = planSpeechPhrasing('可惜汤川看穿了此偷梁换柱之法，石神因而向警方自首。')
    expect(planned).toBe(
      `可惜汤川看穿了${SPLIT}此偷梁换柱之法，石神因而向警方自首。`,
    )
    // 之/其 同样走 12/6 保留分支。
    expect(hasSplit(planSpeechPhrasing('调查人员仔细查过了其档案之后才明白真相。'))).toBe(true)
  })
})
