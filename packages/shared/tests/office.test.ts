import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  convertOfficeToPdf,
  findSoffice,
  officeKind,
  pdfCacheKey,
  renderOffice,
} from '../src/index.js'

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-office-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** A stand-in for `soffice`: honours `--outdir`, records each run, writes ~1KB of "PDF". */
async function fakeSoffice(dir: string): Promise<{ binary: string; marker: string }> {
  const marker = join(dir, 'runs.txt')
  const binary = join(dir, 'soffice')
  await writeFile(binary, `#!/bin/sh
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --outdir) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
echo run >> "${marker}"
[ -n "$out" ] || exit 2
{
  printf '%%PDF-1.4\\n'
  i=0
  while [ "$i" -lt 200 ]; do printf 'padding padding padding padding padding\\n'; i=$((i + 1)); done
} > "$out/out.pdf"
`, 'utf8')
  await chmod(binary, 0o755)
  return { binary, marker }
}

async function writeXlsx(dir: string): Promise<string> {
  const mod: any = await import('xlsx')
  const XLSX = mod.default ?? mod
  const file = join(dir, 'book.xlsx')
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['name', 'note'], ['a', '<b>']]), 'Sheet1')
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['x'], ['y']]), 'Sheet2')
  XLSX.writeFile(book, file)
  return file
}

test('officeKind classifies the three render paths', () => {
  assert.equal(officeKind('.docx'), 'docx')
  assert.equal(officeKind('xlsx'), 'excel')
  assert.equal(officeKind('.ods'), 'excel')
  assert.equal(officeKind('pptx'), 'text')
  assert.equal(officeKind('.epub'), 'text')
  assert.equal(officeKind('pdf'), null)
  assert.equal(officeKind(''), null)
})

test('findSoffice honours an explicit env path before probing', () => {
  assert.equal(findSoffice({ COCKPIT_SOFFICE: '/opt/soffice' }, (path) => path === '/opt/soffice'), '/opt/soffice')
  assert.equal(findSoffice({ DSH_SOFFICE: '/opt/dsh-soffice' }, (path) => path === '/opt/dsh-soffice'), '/opt/dsh-soffice')
  // Nothing on disk still yields the PATH-resolved name, so a spawn decides.
  assert.equal(findSoffice({}, () => false), 'soffice')
})

test('pdfCacheKey changes with content identity, not just the name', () => {
  const a = pdfCacheKey({ file: '/tmp/a.pptx', mtimeMs: 1, size: 10 })
  const b = pdfCacheKey({ file: '/tmp/a.pptx', mtimeMs: 2, size: 10 })
  const c = pdfCacheKey({ file: '/tmp/a.pptx', mtimeMs: 1, size: 10 })
  assert.equal(a, c)
  assert.notEqual(a, b)
})

test('renderOffice caps spreadsheet rows and marks the result truncated', async () => {
  await withDir(async (dir) => {
    const file = await writeXlsx(dir)
    const value = await renderOffice({ file, format: 'html', maxRows: 1, maxCols: 10 })
    assert.equal(value.ok, true)
    if (!value.ok) return
    assert.equal(value.format, 'html')
    assert.equal(value.kind, 'excel')
    assert.equal(value.truncated, true)
    assert.match(value.html || '', /Sheet1/)
    assert.match(value.html || '', /Sheet2/)
    // One data row per sheet, not the whole sheet.
    assert.equal((value.html || '').match(/<tr>/g)?.length, 2)
  })
})

test('renderOffice keeps every row when the sheet fits the cap', async () => {
  await withDir(async (dir) => {
    const file = await writeXlsx(dir)
    const value = await renderOffice({ file, format: 'html', maxRows: 5 })
    assert.equal(value.ok, true)
    if (!value.ok) return
    assert.equal(value.truncated, false)
    assert.equal((value.html || '').match(/<tr>/g)?.length, 4)
    // Cell text is escaped, so a document cannot inject markup into the preview.
    assert.match(value.html || '', /&lt;b&gt;/)
    assert.doesNotMatch(value.html || '', /<b>/)
  })
})

test('renderOffice refuses non-Office extensions and oversize files', async () => {
  await withDir(async (dir) => {
    const text = join(dir, 'note.md')
    await writeFile(text, 'hello', 'utf8')
    const unsupported = await renderOffice({ file: text, format: 'auto' })
    assert.equal(unsupported.ok, false)
    if (!unsupported.ok) assert.equal(unsupported.code, 'unsupported')

    const big = join(dir, 'big.docx')
    await writeFile(big, 'x'.repeat(64), 'utf8')
    const tooLarge = await renderOffice({ file: big, format: 'html', maxBytes: 8 })
    assert.equal(tooLarge.ok, false)
    if (!tooLarge.ok) assert.equal(tooLarge.code, 'too-large')
  })
})

test('convertOfficeToPdf caches by file identity and can be forced off', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'deck.pptx')
    await writeFile(file, 'not really a deck', 'utf8')
    const { binary, marker } = await fakeSoffice(dir)
    const cacheDir = join(dir, 'cache')

    const first = await convertOfficeToPdf({ file, cacheDir, soffice: binary })
    assert.ok(first.endsWith('.pdf'))
    assert.ok((await readFile(first)).length > 1024)

    const second = await convertOfficeToPdf({ file, cacheDir, soffice: binary })
    assert.equal(second, first)
    assert.equal((await readFile(marker, 'utf8')).trim().split('\n').length, 1)

    // A new mtime is a new cache key, so the conversion runs again.
    await writeFile(file, 'not really a deck, v2', 'utf8')
    const third = await convertOfficeToPdf({ file, cacheDir, soffice: binary })
    assert.notEqual(third, first)
    assert.equal((await readFile(marker, 'utf8')).trim().split('\n').length, 2)

    const disabled = await renderOffice({ file, format: 'pdf', cacheDir, enableLibreOffice: false })
    assert.equal(disabled.ok, false)
    if (!disabled.ok) assert.equal(disabled.code, 'libreoffice-disabled')
  })
})

test('renderOffice auto mode falls back to HTML when LibreOffice cannot run', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'deck.pptx')
    await writeFile(file, 'not really a deck', 'utf8')
    const value = await renderOffice({
      file,
      format: 'auto',
      cacheDir: join(dir, 'cache'),
      soffice: join(dir, 'missing-soffice'),
      enableLibreOffice: true,
    })
    // No soffice and no officeparser text either: either a text render or a
    // coded failure, never a thrown error.
    if (value.ok) assert.equal(value.format, 'html')
    else assert.ok(['convert-failed', 'missing-dependency', 'libreoffice-missing'].includes(value.code))
  })
})

test('renderOffice returns a PDF path when a soffice binary is available', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'deck.pptx')
    await writeFile(file, 'not really a deck', 'utf8')
    const { binary } = await fakeSoffice(dir)
    const value = await renderOffice({
      file,
      format: 'auto',
      cacheDir: join(dir, 'cache'),
      soffice: binary,
      enableLibreOffice: true,
    })
    assert.equal(value.ok, true)
    if (!value.ok) return
    assert.equal(value.format, 'pdf')
    assert.equal(value.kind, 'pdf:pptx')
    assert.ok(value.pdfPath?.endsWith('.pdf'))
  })
})
