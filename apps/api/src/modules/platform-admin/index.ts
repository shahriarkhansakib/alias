import type { AuditLogPort } from '../../shared/audit.js';
import type { TransactionContext, UnitOfWork } from '../../shared/unit-of-work.js';
import type { AuthUserLookupPort } from '../authn/index.js';
import type { AuthorizationRepositoryPort } from '../authz/index.js';
import { createBootstrapSuperAdminUseCase } from './application/bootstrap-super-admin.js';
import { createGetPlatformStatusUseCase } from './application/get-platform-status.js';
import { createListPlatformAdminsUseCase } from './application/list-platform-admins.js';
import { createProvisionPlatformAdminUseCase } from './application/provision-platform-admin.js';
import { createUpdatePlatformSecuritySettingsUseCase } from './application/update-platform-security-settings.js';

export type {
  BootstrapSuperAdminResult,
  PlatformAdminRosterItem,
  PlatformSecuritySettingsResult,
  PlatformStatusSummary,
  ProvisionPlatformAdminInput,
  UpdatePlatformSecuritySettingsInput,
} from './domain/types.js';
export { createPlatformAdminRouter } from './http/routes.js';

export interface PlatformAdminUseCasesDeps {
  unitOfWork: UnitOfWork;
  authorizationRepository: AuthorizationRepositoryPort;
  authUserLookup: AuthUserLookupPort;
  auditLog: AuditLogPort;
  isPlatformMfaRequired: (tx?: TransactionContext) => Promise<boolean>;
}

export type PlatformAdminUseCases = ReturnType<typeof createPlatformAdminUseCases>;

/** Builds the module's use cases. No HTTP: the router is built separately from these. */
export function createPlatformAdminUseCases(deps: PlatformAdminUseCasesDeps) {
  return {
    getPlatformStatus: createGetPlatformStatusUseCase({
      authorizationRepository: deps.authorizationRepository,
      isPlatformMfaRequired: deps.isPlatformMfaRequired,
    }),
    listPlatformAdmins: createListPlatformAdminsUseCase({
      authorizationRepository: deps.authorizationRepository,
      authUserLookup: deps.authUserLookup,
    }),
    provisionPlatformAdmin: createProvisionPlatformAdminUseCase({
      unitOfWork: deps.unitOfWork,
      authorizationRepository: deps.authorizationRepository,
      authUserLookup: deps.authUserLookup,
      auditLog: deps.auditLog,
    }),
    bootstrapSuperAdmin: createBootstrapSuperAdminUseCase({
      unitOfWork: deps.unitOfWork,
      authorizationRepository: deps.authorizationRepository,
      authUserLookup: deps.authUserLookup,
      auditLog: deps.auditLog,
    }),
    updatePlatformSecuritySettings: createUpdatePlatformSecuritySettingsUseCase({
      unitOfWork: deps.unitOfWork,
      authorizationRepository: deps.authorizationRepository,
      auditLog: deps.auditLog,
      isPlatformMfaRequired: deps.isPlatformMfaRequired,
    }),
  };
}
