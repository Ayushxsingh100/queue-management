import type { PermissionDirectory, VerifiedScope } from '../domain/scope'

export interface BranchView {
  id: string
  displayName: string
  version: number
}

export interface RenameBranch {
  key: string
  commandId: string
  fingerprint: string
  displayName: string
  occurredAt: number
}

export type RenameResult =
  | { kind: 'applied' | 'replayed'; branch: BranchView }
  | { kind: 'conflict' | 'denied' }

export interface BranchRepository extends PermissionDirectory {
  read(scope: VerifiedScope): Promise<BranchView | undefined>
  rename(scope: VerifiedScope, command: RenameBranch): Promise<RenameResult>
}

export async function renameBranch(
  repository: BranchRepository,
  scope: VerifiedScope,
  key: string,
  displayName: string,
): Promise<RenameResult> {
  const encoded = new TextEncoder().encode(JSON.stringify([
    'branch.rename.v1', scope.businessId, scope.branchId, displayName,
  ]))
  const digest = await crypto.subtle.digest('SHA-256', encoded)
  const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return repository.rename(scope, {
    key, displayName, fingerprint, commandId: crypto.randomUUID(), occurredAt: Date.now(),
  })
}
