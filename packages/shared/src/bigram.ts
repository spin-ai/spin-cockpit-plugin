/**
 * CJK bigram tokenization, ported from Cockpit Harness
 * `electron/knowledge/bigram.mjs`.
 *
 * FTS5's unicode61 treats a whole Chinese run as one token and trigram requires
 * three characters, so both fail for common two-character queries. Index and
 * query text are therefore cut into CJK bigrams; latin words are kept whole.
 */

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/
const WORD_RE = /[a-z0-9_]+/g

export function isCjk(ch: string): boolean {
  return CJK_RE.test(ch)
}

function runs(text: string): Array<{ cjk: boolean; value: string }> {
  const out: Array<{ cjk: boolean; value: string }> = []
  let current = ''
  let currentCjk: boolean | null = null
  for (const ch of text) {
    const cjk = isCjk(ch)
    if (currentCjk === null || cjk === currentCjk) {
      current += ch
      currentCjk = cjk
    } else {
      out.push({ cjk: currentCjk, value: current })
      current = ch
      currentCjk = cjk
    }
  }
  if (current) out.push({ cjk: currentCjk ?? false, value: current })
  return out
}

/** Text to tokens; CJK runs become overlapping bigrams (single chars stay single). */
export function bigramTokens(text: string, options: { maxTokens?: number } = {}): string[] {
  const maxTokens = options.maxTokens ?? 4000
  const out: string[] = []
  for (const run of runs(String(text ?? '').toLowerCase())) {
    if (run.cjk) {
      const chars = [...run.value]
      if (chars.length === 1) out.push(chars[0] as string)
      else for (let index = 0; index + 1 < chars.length; index += 1) out.push(`${chars[index]}${chars[index + 1]}`)
    } else {
      for (const match of run.value.matchAll(WORD_RE)) {
        if ((match[0] || '').length >= 2) out.push(match[0] as string)
      }
    }
    if (out.length >= maxTokens) break
  }
  return out.slice(0, maxTokens)
}

/** Index text: keep duplicates so term frequency still informs bm25. */
export function bigramText(text: string, options?: { maxTokens?: number }): string {
  return bigramTokens(text, options).join(' ')
}

/** Query text: de-duplicate; repeated query terms add nothing. */
export function queryText(text: string, options?: { maxTokens?: number }): string {
  return [...new Set(bigramTokens(text, options))].join(' ')
}

/** Debug helper: show how a string is cut. */
export function explainBigram(text: string): string {
  return bigramTokens(text).join(' ')
}
