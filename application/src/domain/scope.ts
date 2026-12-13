export type Permission = 'branch:read' | 'branch:manage'

export interface ScopeRequest {
  readonly businessId: string
  readonly branchId: string
  readonly actorId: string
  readonly permission: Permission
}

export interface PermissionDirectory {
  grants(scope: ScopeRequest): Promise<boolean>
}

export class VerifiedScope {
  private constructor(private readonly scope: Readonly<ScopeRequest>) {}

  static async verify(directory: PermissionDirectory, request: ScopeRequest): Promise<VerifiedScope | undefined> {
    const scope = Object.freeze({ ...request })
    if (await directory.grants(scope)) return Object.freeze(new VerifiedScope(scope)) as VerifiedScope
  }

  get businessId() { return this.scope.businessId }
  get branchId() { return this.scope.branchId }
  get actorId() { return this.scope.actorId }
  get permission() { return this.scope.permission }
}

export function privateCacheKey(scope: VerifiedScope, authorityVersion: number, view: 'branch'): string {
  return JSON.stringify([scope.businessId, scope.branchId, scope.actorId, scope.permission, authorityVersion, view])
}
