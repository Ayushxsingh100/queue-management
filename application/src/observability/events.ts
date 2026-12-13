export type Diagnostic = Readonly<{
  event: 'foundation_request_failed' | 'foundation_config_invalid' | 'phase2_request_failed'
  requestId: string
}>

export type DiagnosticSink = (event: Diagnostic) => void

// Allowlisted diagnostics carry no raw exception, URL, headers, body, or secret.
export const standardDiagnostics: DiagnosticSink = diagnostic => console.error(JSON.stringify(diagnostic))
