import { crc32, inflateRawSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { pdfReport } from '../../src/domain/pdf'
import { xlsxWorkbook } from '../../src/domain/xlsx'

interface ParsedZip {
  files: Map<string, string>
  eocdEntries: number
}

function parseStrictZip(bytes: Uint8Array): ParsedZip {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const decoder = new TextDecoder()

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocd = -1
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  expect(eocd).toBeGreaterThanOrEqual(0)
  const eocdEntries = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  expect(cdOffset + cdSize).toBe(eocd)

  const files = new Map<string, string>()
  let cursor = cdOffset
  for (let index = 0; index < eocdEntries; index++) {
    expect(view.getUint32(cursor, true)).toBe(0x02014b50)
    const method = view.getUint16(cursor + 10, true)
    const expectedCrc = view.getUint32(cursor + 16, true)
    const compSize = view.getUint32(cursor + 20, true)
    const uncompSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen))

    // Verify corresponding local file header & payload CRC-32
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50)
    const localNameLen = view.getUint16(localOffset + 26, true)
    const localExtraLen = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize)
    const inflated = method === 0 ? rawSlice : method === 8 ? inflateRawSync(rawSlice) : (() => { throw new Error(`Unsupported compression ${method}`) })()
    expect(inflated.length).toBe(uncompSize)
    expect(crc32(inflated)).toBe(expectedCrc)
    files.set(name, decoder.decode(inflated))

    cursor += 46 + nameLen + extraLen + commentLen
  }
  expect(cursor).toBe(eocd)
  return { files, eocdEntries }
}

function parseCells(sheetXml: string) {
  const cells = new Map<string, { type: string; value: string }>()
  const cellRegex = /<c r="([A-Z]+\d+)"(?: t="([^"]+)")?>(?:<v>([^<]*)<\/v>|<is><t>([^<]*)<\/t><\/is>)<\/c>/g
  for (const match of sheetXml.matchAll(cellRegex)) {
    const ref = match[1]!
    const type = match[2] ?? 'n'
    const rawVal = (match[3] ?? match[4] ?? '')
      .replaceAll('&apos;', "'")
      .replaceAll('&quot;', '"')
      .replaceAll('&gt;', '>')
      .replaceAll('&lt;', '<')
      .replaceAll('&amp;', '&')
    cells.set(ref, { type, value: rawVal })
  }
  return cells
}

it('builds a valid multi-sheet OOXML workbook with verified ZIP structures, relationships, types, and formula neutralisation', () => {
  const bytes = xlsxWorkbook([
    {
      name: 'Summary',
      rows: [
        ['Metric', 'Value'],
        ['Appointments', 12],
        ['Flag', true],
        ['Blank', null],
      ],
    },
    {
      name: 'Formula<Safety>Test_LongNameOver31',
      rows: [
        ['User Input', 'Formula'],
        ['=CMD()', '+SUM(A1:A2)'],
        ['-1+1', '@HYPERLINK("x")'],
      ],
    },
  ])
  expect(bytes[0]).toBe(0x50)
  expect(bytes[1]).toBe(0x4b)
  const { files, eocdEntries } = parseStrictZip(bytes)
  expect(eocdEntries).toBe(6)
  expect(files.has('[Content_Types].xml')).toBe(true)
  expect(files.has('_rels/.rels')).toBe(true)
  expect(files.has('xl/workbook.xml')).toBe(true)
  expect(files.has('xl/_rels/workbook.xml.rels')).toBe(true)

  // Verify OPC package & workbook relationship graph points cleanly to both sheets
  const rootRels = files.get('_rels/.rels')!
  expect(rootRels).toContain('Target="xl/workbook.xml"')
  const workbookRels = files.get('xl/_rels/workbook.xml.rels')!
  const relTargets = [...workbookRels.matchAll(/Id="(rId\d+)"[^>]*Target="([^"]+)"/g)].map(([, id, target]) => ({ id, target }))
  expect(relTargets).toEqual([
    { id: 'rId1', target: 'worksheets/sheet1.xml' },
    { id: 'rId2', target: 'worksheets/sheet2.xml' },
  ])
  const contentTypes = files.get('[Content_Types].xml')!
  expect(contentTypes).toContain('/xl/workbook.xml')
  expect(contentTypes).toContain('/xl/worksheets/sheet1.xml')
  expect(contentTypes).toContain('/xl/worksheets/sheet2.xml')

  const workbookXml = files.get('xl/workbook.xml')!
  const unescapeXml = (v: string) => v.replaceAll('&apos;', "'").replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&')
  const sheets = [...workbookXml.matchAll(/<sheet name="([^"]+)" sheetId="(\d+)" r:id="(rId\d+)"/g)]
  expect(sheets.length).toBe(2)
  expect(unescapeXml(sheets[0]![1]!)).toBe('Summary')
  expect(unescapeXml(sheets[1]![1]!).length).toBeLessThanOrEqual(31)

  // Parse worksheet XML cell types & decoded values
  const s1Cells = parseCells(files.get('xl/worksheets/sheet1.xml')!)
  expect(s1Cells.get('A1')).toEqual({ type: 'inlineStr', value: 'Metric' })
  expect(s1Cells.get('B2')).toEqual({ type: 'n', value: '12' })
  expect(s1Cells.get('B3')).toEqual({ type: 'b', value: '1' })
  expect(s1Cells.get('B4')).toEqual({ type: 'inlineStr', value: '' })

  const s2Cells = parseCells(files.get('xl/worksheets/sheet2.xml')!)
  expect(s2Cells.get('A2')).toEqual({ type: 'inlineStr', value: "'=CMD()" })
  expect(s2Cells.get('B2')).toEqual({ type: 'inlineStr', value: "'+SUM(A1:A2)" })
  expect(s2Cells.get('A3')).toEqual({ type: 'inlineStr', value: "'-1+1" })
  expect(s2Cells.get('B3')).toEqual({ type: 'inlineStr', value: '\'@HYPERLINK("x")' })
})

it('builds a valid downloadable PDF-1.4 report with cross-reference table and escaped text', () => {
  const bytes = pdfReport('Operational Summary (2027)', '2027-01-04T10:00:00Z', [
    { title: 'Retention Cohort', lines: ['Repeat visitors: 14', 'Returning customers: 58%'] },
  ])
  const text = new TextDecoder('latin1').decode(bytes)
  expect(text.startsWith('%PDF-1.4\n')).toBe(true)
  expect(text).toContain('Operational Summary \\(2027\\)')
  expect(text).toContain('Retention Cohort')
  expect(text).toContain('Repeat visitors: 14')
  expect(text).toContain('\nxref\n')
  expect(text.trimEnd().endsWith('%%EOF')).toBe(true)
})
