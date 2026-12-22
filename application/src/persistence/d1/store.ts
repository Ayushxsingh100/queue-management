export type Value = string | number | null | ArrayBuffer
export type Query = Readonly<{ text: string; values: readonly Value[] }>

export function query(text: string, ...values: Value[]): Query {
  return { text, values }
}

export class Store {
  readonly usage = { statements: 0, bindingCalls: 0, rowsRead: 0, rowsWritten: 0, metadataStatements: 0 }

  constructor(private readonly db: D1Database) {}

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
    this.usage.statements++
    this.usage.bindingCalls++
    const result = await this.prepare(statement).all<T>()
    this.record([result])
    return result.results
  }

  async first<T>(statement: Query): Promise<T | undefined> {
    return (await this.list<T>(statement))[0]
  }

  async batch(statements: readonly Query[]): Promise<readonly D1Result<unknown>[]> {
    this.usage.statements+=statements.length
    this.usage.bindingCalls++
    const result = await this.db.batch(statements.map(statement => this.prepare(statement)))
    this.record(result)
    return result
  }
}
