/**
 * Rule-based fact extraction, ported from Cockpit Harness
 * `electron/persona/index.mjs`. Only high-confidence phrasings are recognized;
 * everything lands in `pending` and needs human confirmation.
 */

import type { ChatMessage } from './chat-import.js'

export interface ExtractedFact {
  speaker: string
  field: string
  value: string
  quote: string
  at: number | null
  sensitive: boolean
  relationTo?: string
}

const CONFLICT_LABELS: Record<string, string> = {
  不跟你争: '回避争执',
  不争这个: '回避争执',
  你定吧: '回避决策',
  你们定: '回避决策',
  都行: '回避决策',
  随便: '回避决策',
  这事我不掺和: '回避冲突',
  先放着: '拖延处理',
  听你的: '顺应对方',
  我不同意: '直接表达反对',
  必须按: '坚持己见',
  一起看看: '倾向协作',
}

export function extractFacts(messages: readonly ChatMessage[], options: { selfName?: string } = {}): ExtractedFact[] {
  const facts: ExtractedFact[] = []
  const push = (speaker: string, field: string, value: string, quote: string, at: number | null, sensitive = false) => {
    if (!value || value.length < 2) return
    facts.push({ speaker, field, value: value.slice(0, 200), quote: quote.slice(0, 240), at, sensitive })
  }
  for (const message of messages) {
    const text = message.text
    const speaker = message.speaker
    const self = Boolean(options.selfName && (speaker === options.selfName || speaker.includes(options.selfName)))
    const subject = self ? '__self__' : speaker

    const preference = text.match(/(?:我|他|她)?(?:很|比较|特别)?(?:喜欢|偏好|习惯)([^，。！？;]{2,30})/)
    if (preference?.[1]) push(subject, 'preference', preference[1].trim(), text, message.at)

    const dislike = text.match(/(?:不喜欢|讨厌|反感)([^，。！？;]{2,30})/)
    if (dislike?.[1]) push(subject, 'preference', `不喜欢${dislike[1].trim()}`, text, message.at)

    const must = text.match(/(不能|不要|必须|务必|禁止)([^，。！？;]{2,40})/)
    if (must?.[1] && must[2]) push(subject, 'constraint', `${must[1]}${must[2].trim()}`, text, message.at)

    const goal = text.match(/(?:目标|计划|打算|想要|希望)([^，。！？;]{2,40})/)
    if (goal?.[1]) push(subject, 'goal', goal[1].trim(), text, message.at)

    const relation = text.match(/(?:是我的|是我|我的)(老板|领导|同事|下属|客户|partner|家人|朋友|妻子|丈夫|父亲|母亲|儿子|女儿)/)
    if (relation?.[1] && !self) {
      facts.push({ speaker: subject, field: 'relation', value: relation[1], quote: text.slice(0, 240), at: message.at, sensitive: false, relationTo: '__self__' })
    }

    const event = text.match(/(生日|入职|离职|结婚|毕业|面试|出差)[^，。！？;]{0,20}/)
    if (event?.[0]) push(subject, 'event', event[0], text, message.at)

    const stance = text.match(/(支持|反对|倾向|担心|不看好)([^，。！？;]{0,30})/)
    if (stance?.[1]) push(subject, 'stance', `${stance[1]}${stance[2] || ''}`.trim(), text, message.at)

    const role = text.match(/(?:我是|现在是|现任|负责的是?|带领?)([^，。！？;\s]{2,16}?(?:负责人|经理|总监|主管|VP|工程师|设计师|产品))[^，。！？;]?/)
    if (role?.[1]) push(subject, 'role', role[1], text, message.at)

    const capability = text.match(/(不擅长|擅长|不太懂|不懂|熟悉)([^，。！？;]{2,16})/)
    if (capability?.[1] && capability[2]) push(subject, 'capability', `${capability[1]}${capability[2].trim()}`, text, message.at)

    const decision = text.match(/(?:看|凭|靠)(数据|直觉|感觉|经验|指标|证据)/)
    if (decision?.[1]) push(subject, 'decision', `依赖${decision[1]}`, text, message.at)
    if (/(拍板|当场定|直接定|一句话的事)/.test(text)) push(subject, 'decision', '拍板快', text, message.at)
    if (/(等|要)(老板|领导|上级|上面|VP|老周)[^，。！？;]{0,8}(定|拍|批|签)/.test(text)) push(subject, 'decision', '关键决定要上级拍板', text, message.at)

    const conflict = text.match(/(不跟你争|不争这个|你定吧|你们定|都行|随便|这事我不掺和|先放着|听你的|我不同意|必须按|一起看看)/)
    if (conflict?.[1]) push(subject, 'conflict', CONFLICT_LABELS[conflict[1]] || conflict[1], text, message.at)

    if (/(这周先别找我|别找我|忙不过来|处理不完|做不完|焦头烂额)/.test(text)) push(subject, 'stress', '承压时会收窄沟通面', text, message.at)
    if (/(答应你的|我记着)/.test(text)) push(subject, 'commitment', '答应了会做', text, message.at)
    if (/(下个?迭代|排期|下周给|尽快给)/.test(text)) push(subject, 'commitment', '承诺要落到排期才算数', text, message.at)
    if (/(别给我打(?:电话|语音))/i.test(text)) push(subject, 'communication', '不接受电话 / 语音', text, message.at)
    if (/(发文字|文字说|看文字)/.test(text)) push(subject, 'communication', '偏好文字', text, message.at)
    if (/(开个会|开会)/.test(text)) push(subject, 'communication', '常用会议沟通', text, message.at)
    if (/(发邮件|走邮件)/.test(text)) push(subject, 'communication', '偏好邮件', text, message.at)

    const taboo = text.match(/(别跟我提|别问|别提|不想聊|不要问)/)
    if (taboo?.[1]) {
      const start = text.indexOf(taboo[1]) + taboo[1].length
      push(subject, 'taboo', `不愿谈：${text.slice(start, start + 12).trim()}`, text, message.at)
    }

    if (/结论先行|直接说结论|先说结论/.test(text)) push(subject, 'style', '习惯结论先行', text, message.at)
    if (/(?:^|[，。])(?:[一两三]是|[一两三]条|[一两三]点|首先)/.test(text)) push(subject, 'style', '习惯分条编号', text, message.at)
    if (/——/.test(text)) push(subject, 'style', '用破折号断句', text, message.at)
    if (/\p{Extended_Pictographic}/u.test(text)) push(subject, 'style', '会用表情', text, message.at)
    if (/(可能|也许|大概|应该是)/.test(text)) push(subject, 'style', '说话留余地', text, message.at)
  }

  const voice = new Map<string, ExtractedFact[]>()
  for (const message of messages) {
    const text = String(message.text || '').trim()
    if (text.length < 16 || text.length > 90 || !/[，。！？,.]/.test(text)) continue
    const self = Boolean(options.selfName && (message.speaker === options.selfName || message.speaker.includes(options.selfName)))
    const subject = self ? '__self__' : message.speaker
    const list = voice.get(subject) || []
    if (list.length >= 2) continue
    list.push({ speaker: subject, field: 'voice', value: text.slice(0, 24), quote: text.slice(0, 240), at: message.at, sensitive: false })
    voice.set(subject, list)
  }
  facts.push(...[...voice.values()].flat())
  return facts
}
