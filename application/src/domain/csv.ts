type Cell = string | number | null | undefined

export function csvDocument(rows: readonly (readonly Cell[])[]) {
  return rows.map(row=>row.map(value=>{
    let display=String(value ?? '')
    if(typeof value==='string' && /^[\p{White_Space}\p{Cf}]*[=+\-@]/u.test(display)) display="'"+display
    return '"' + display.replaceAll('"','""') + '"'
  }).join(',')).join('\r\n')+'\r\n'
}
