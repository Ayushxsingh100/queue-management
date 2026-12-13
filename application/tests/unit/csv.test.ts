import { expect, test } from 'vitest'
import { csvDocument } from '../../src/domain/csv'

test('CSV escapes fields and neutralises text formulas but preserves numeric values', () => {
  const output=csvDocument([['Name','Contact','Time'],['=HYPERLINK("example")','+919000000000',-5],['\t@SUM(1)','Plain, quoted',null]])
  expect(output).toBe('"Name","Contact","Time"\r\n'+
    '"\'=HYPERLINK(""example"")","\'+919000000000","-5"\r\n'+'"\'\t@SUM(1)","Plain, quoted",""\r\n')
})
