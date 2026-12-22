export type Value = string | number | null | ArrayBuffer
export type Query = Readonly<{ text: string; values: readonly Value[] }>

export function query(text: string, ...values: Value[]): Query {
  return { text, values }
}

type Usage = {statements:number;bindingCalls:number;rowsRead:number;rowsWritten:number;metadataStatements:number}
type Limit = Pick<Usage,'statements'|'bindingCalls'>

export class Store {
  constructor(private readonly db: D1Database,
    readonly usage:Usage={statements:0,bindingCalls:0,rowsRead:0,rowsWritten:0,metadataStatements:0},
    private readonly ceiling?:Limit) {}

  bounded(limit:Limit):Store {
    return new Store(this.db,this.usage,{
      statements:Math.min(this.ceiling?.statements??Infinity,this.usage.statements+limit.statements),
      bindingCalls:Math.min(this.ceiling?.bindingCalls??Infinity,this.usage.bindingCalls+limit.bindingCalls),
    })
  }

  private charge(statements:number) {
    if(this.ceiling && (this.usage.statements+statements>this.ceiling.statements ||
      this.usage.bindingCalls+1>this.ceiling.bindingCalls)) throw new RangeError('Local D1 work budget exhausted')
    this.usage.statements+=statements
    this.usage.bindingCalls++
  }

  private prepare(statement: Query) {
    return this.db.prepare(statement.text).bind(...statement.values)
  }

  private record(results: readonly D1Result<unknown>[]): void {
    for (const result of results) {
      if (typeof result.meta.rows_read === 'number' && typeof result.meta.rows_written === 'number') {
        this.usage.rowsRead += result.meta.rows_read
        this.usage.rowsWritten += result.meta.rows_written
        this.usage.metadataStatements++
      }
    }
  }

  async list<T>(statement: Query): Promise<T[]> {
    this.charge(1)
    const result = await this.prepare(statement).all<T>()
    this.record([result])
    return result.results
  }

  async first<T>(statement: Query): Promise<T | undefined> {
    return (await this.list<T>(statement))[0]
  }

  async batch(statements: readonly Query[]): Promise<readonly D1Result<unknown>[]> {
    this.charge(statements.length)
    const result = await this.db.batch(statements.map(statement => this.prepare(statement)))
    this.record(result)
    return result
  }
}
