export interface PdfSection {
  readonly title: string
  readonly lines: readonly string[]
}

function escapePdfText(input: string): string {
  return input
    .normalize('NFKC')
    .replace(/[^\x20-\x7e]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .slice(0, 120)
}

/**
 * Generates a bounded, single-stream uncompressed PDF 1.4 report using standard Type1 Helvetica.
 * Zero external runtime dependencies; all text streams include valid xref byte offsets.
 */
export function pdfReport(title: string, generatedAt: string, sections: readonly PdfSection[]): Uint8Array {
  const rawLines: { text: string; heading: boolean }[] = [
    { text: title, heading: true },
    { text: `Generated: ${generatedAt}`, heading: false },
  ]
  for (const section of sections.slice(0, 12)) {
    rawLines.push({ text: '', heading: false })
    rawLines.push({ text: section.title, heading: true })
    for (const line of section.lines.slice(0, 40)) {
      rawLines.push({ text: line, heading: false })
    }
  }

  const linesPerPage = 44
  const pages: { text: string; heading: boolean }[][] = []
  for (let i = 0; i < rawLines.length && pages.length < 5; i += linesPerPage) {
    pages.push(rawLines.slice(i, i + linesPerPage))
  }
  if (!pages.length) pages.push([{ text: title, heading: true }])

  const objects: string[] = []
  const pageIds: number[] = []
  const contentIds: number[] = []
  // 1: Catalog, 2: Pages, 3: Font (Helvetica)
  let nextId = 4
  for (let i = 0; i < pages.length; i++) {
    pageIds.push(nextId++)
    contentIds.push(nextId++)
  }

  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>\nendobj\n`)
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n')

  pages.forEach((pageLines, idx) => {
    const ops = ['BT', '/F1 10 Tf']
    let y = 760
    for (const entry of pageLines) {
      if (entry.text) {
        const size = entry.heading ? 12 : 9.5
        ops.push(`/F1 ${size} Tf 1 0 0 1 48 ${y} Tm (${escapePdfText(entry.text)}) Tj`)
      }
      y -= entry.heading ? 18 : 15
    }
    ops.push('ET')
    const stream = ops.join('\n')
    objects.push(
      `${pageIds[idx]} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentIds[idx]} 0 R >>\nendobj\n`,
    )
    objects.push(`${contentIds[idx]} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`)
  })

  const header = '%PDF-1.4\n'
  const offsets: number[] = [0]
  const chunks = [header]
  let pos = header.length
  for (const obj of objects) {
    offsets.push(pos)
    chunks.push(obj)
    pos += obj.length
  }
  const xrefStart = pos
  const xrefLines = [`xref\n0 ${offsets.length}\n0000000000 65535 f \n`]
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(String(offsets[i]).padStart(10, '0') + ' 00000 n \n')
  }
  const trailer = `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  return new TextEncoder().encode(chunks.join('') + xrefLines.join('') + trailer)
}
