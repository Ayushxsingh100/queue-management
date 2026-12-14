import { expect, it } from 'vitest'
import { xlsxWorkbook } from '../../src/domain/xlsx'

function readZipEntries(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const decoder = new TextDecoder()
  const files = new Map<string, string>()
  let offset = 0
  while (offset + 30 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
    const nameLen = view.getUint16(offset + 26, true)
    const extraLen = view.getUint16(offset + 28, true)
    const size = view.getUint32(offset + 18, true)
    const name = decoder.decode(bytes.subarray(offset + 30, offset + 30 + nameLen))
    const start = offset + 30 + nameLen + extraLen
    const data = decoder.decode(bytes.subarray(start, start + size))
    files.set(name, data)
    offset = start + size
  }
  return files
}

it('builds a valid multi-sheet OOXML workbook and neutralises spreadsheet formulas', () => {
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
  const files = readZipEntries(bytes)
  expect(files.has('[Content_Types].xml')).toBe(true)
  expect(files.has('_rels/.rels')).toBe(true)
  expect(files.has('xl/workbook.xml')).toBe(true)
  expect(files.has('xl/worksheets/sheet1.xml')).toBe(true)
  expect(files.has('xl/worksheets/sheet2.xml')).toBe(true)
  expect(files.get('xl/workbook.xml')).toContain('Summary')
  expect(files.get('xl/worksheets/sheet2.xml')).toContain("&apos;=CMD()")
  expect(files.get('xl/worksheets/sheet2.xml')).toContain("&apos;+SUM(A1:A2)")
  expect(files.get('xl/worksheets/sheet2.xml')).toContain("&apos;-1+1")
  expect(files.get('xl/worksheets/sheet2.xml')).toContain("&apos;@HYPERLINK")
})
